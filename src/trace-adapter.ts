import type { LangfuseClient } from "@langfuse/client";
import { setTimeout as sleep } from "node:timers/promises";
import type { createEvalAgent } from "./agent.js";

type Session = Awaited<ReturnType<typeof createEvalAgent>>;
type Observation = Awaited<ReturnType<LangfuseClient["api"]["observations"]["getMany"]>>["data"][number];

// 只记录最低覆盖校验所需的计数和 ID；不再次采集消息内容。
export function observeExpectedTrajectory(session: Session) {
  const expected = { assistantMessages: 0, toolIds: new Set<string>() };
  const unsubscribe = session.subscribe(event => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      expected.assistantMessages++;
    }
    if (event.type === "tool_execution_end") expected.toolIds.add(event.toolCallId);
  });
  return { expected, unsubscribe };
}
type Expected = ReturnType<typeof observeExpectedTrajectory>["expected"];
type QueryWindow = { fromStartTime: string; toStartTime: string };

function parse(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}
function object(value: unknown): Record<string, unknown> {
  const parsed = parse(value);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : {};
}
function timestamp(value: unknown): number {
  return Date.parse(String(value ?? ""));
}
function metadata(o: Observation) {
  return Object.fromEntries(Object.entries(object(o.metadata)).filter(([key]) =>
    !key.startsWith("resourceAttributes.") && !key.startsWith("scope.")
  ));
}
function toNode(o: Observation) {
  return {
    id: o.id, parentObservationId: o.parentObservationId ?? null,
    type: o.type, name: o.name, startTime: o.startTime, endTime: o.endTime,
    level: o.level, statusMessage: o.statusMessage,
    input: parse(o.input), output: o.type === "TOOL" ? o.output : parse(o.output),
    metadata: metadata(o),
  };
}

// 官方 v2 API：限定任务时间窗口、选择字段、按 cursor 分页。
async function readChildren(client: LangfuseClient, traceId: string, rootId: string,
  window: QueryWindow, fields: string, signal: AbortSignal) {
  const rows = new Map<string, Observation>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const page = await client.api.observations.getMany({
      traceId, ...window, fields, limit: 100,
      expandMetadata: "tool_id,tool_name,is_error,output_meta,assistant_text_meta,user_text_meta",
      ...(cursor ? { cursor } : {}),
    }, { abortSignal: signal, timeoutInSeconds: 5, maxRetries: 0 });
    for (const row of page.data) {
      if (row.traceId !== traceId) throw new Error("返回了其他 Trace 的节点");
      if (row.id !== rootId) rows.set(row.id, row);
    }
    cursor = page.meta?.cursor || undefined;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error("分页游标重复");
      cursors.add(cursor);
    }
  } while (cursor);
  return [...rows.values()].sort((a, b) => timestamp(a.startTime) - timestamp(b.startTime) || a.id.localeCompare(b.id));
}

// 最低覆盖检查：不是服务端入库完成的证明。允许多轮、额外 Generation，
// 不要求 assistant_index 连续，不要求每条任务必须调用工具。
function check(rows: Observation[], rootId: string, expected: Expected): string | null {
  const byId = new Map(rows.map(o => [o.id, o]));
  for (const o of rows) {
    const start = timestamp(o.startTime), end = timestamp(o.endTime);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "节点未结束或时间戳无效";
    const seen = new Set([o.id]);
    let parent = o.parentObservationId;
    while (parent !== rootId) {
      if (!parent || seen.has(parent) || !byId.has(parent)) return "节点父子关系不完整";
      seen.add(parent);
      parent = byId.get(parent)!.parentObservationId;
    }
  }
  const turns = rows.filter(o => o.parentObservationId === rootId && o.type === "SPAN" &&
    ["Agent Turn", "Subagent Turn"].includes(o.name ?? ""));
  if (!turns.length) return "尚未观察到顶层 Agent Turn";
  const turnIds = new Set(turns.map(o => o.id));
  const direct = rows.filter(o => o.parentObservationId && turnIds.has(o.parentObservationId));
  const calls = direct.filter(o => o.type === "GENERATION" && o.name === "LLM Call");
  if (calls.length < Math.max(1, expected.assistantMessages)) return "模型消息覆盖不足";
  const toolIds = new Set(direct.filter(o => o.type === "TOOL").map(o => metadata(o).tool_id));
  if ([...expected.toolIds].some(id => !toolIds.has(id))) return "工具执行记录覆盖不足";
  return null;
}

// 轻量签名：只比对节点身份和结束时间，不反复序列化长正文。
function signature(rows: Observation[]) {
  return JSON.stringify(rows.map(o => [o.id, o.parentObservationId, o.type, o.startTime, o.endTime]));
}

// 仅对有确定关联且已确认是重复内容的 tool result 做去重。
// 保留可还原的引用和原有截断长度，不将缺失内容当作实际模型输入。
function compact(rows: Observation[]) {
  const nodes = rows.map(toNode);
  const tools = new Map<string, typeof nodes[number] | null>();
  for (const o of nodes) {
    const id = o.metadata.tool_id;
    if (o.type === "TOOL" && typeof id === "string") {
      const key = `${o.parentObservationId}:${id}`;
      tools.set(key, tools.has(key) ? null : o);
    }
  }
  for (const o of nodes) {
    if (o.type !== "GENERATION") continue;
    const input = object(o.input);
    if (!Array.isArray(input.tool_results)) continue;
    o.input = { ...input, tool_results: input.tool_results.map(value => {
      const result = object(value);
      const tool = typeof result.tool_call_id === "string" ? tools.get(`${o.parentObservationId}:${result.tool_call_id}`) : undefined;
      if (!tool || typeof result.content !== "string" || !result.content.length ||
          typeof tool.output !== "string" || !tool.output.startsWith(result.content)) return value;
      const { content, ...rest } = result;
      return { ...rest, content_ref: { observation_id: tool.id, field: "output", prefix_chars: content.length } };
    }) };
  }
  return nodes;
}

export async function collectTrajectory(client: LangfuseClient, traceId: string, rootId: string,
  expected: Expected, window: QueryWindow) {
  const started = Date.now();
  // 工程默认值，并非官方规定。可通过环境变量调整。
  const budget = Number(process.env.TRAJECTORY_TIMEOUT_MS ?? "30000");
  if (!Number.isSafeInteger(budget) || budget < 1000 || budget > 300000) {
    throw new Error("TRAJECTORY_TIMEOUT_MS 必须为 1000～300000 的整数");
  }
  const signal = AbortSignal.timeout(budget);
  let previous: string | undefined;
  let observed = 0, polls = 0, fullReads = 0, interval = 500;
  let reason = "未获取到可用轨迹";
  const status = (ready: boolean, error: string | null) => ({
    schema_version: 2, ready, wait_ms: Date.now() - started, observed_nodes: observed,
    expected_assistant_messages: expected.assistantMessages,
    expected_tool_calls: expected.toolIds.size, polls, full_reads: fullReads, reason: error,
  });
  const unavailable = (error: string) => ({ trajectory: null, trajectory_status: status(false, error) });
  while (!signal.aborted) {
    try {
      polls++;
      const rows = await readChildren(client, traceId, rootId, window, "core,basic,metadata", signal);
      observed = rows.length;
      const issue = check(rows, rootId, expected);
      if (!issue) {
        const current = signature(rows);
        if (current === previous) {
          fullReads++;
          const full = await readChildren(client, traceId, rootId, window, "core,basic,io,metadata", signal);
          const fullIssue = check(full, rootId, expected);
          const topTurnIds = new Set(full.filter(o => o.parentObservationId === rootId &&
            o.type === "SPAN" && ["Agent Turn", "Subagent Turn"].includes(o.name ?? "")).map(o => o.id));
          const completedCalls = full.filter(o => o.parentObservationId && topTurnIds.has(o.parentObservationId) &&
            o.type === "GENERATION" && o.name === "LLM Call" && object(o.output).role === "assistant");
          if (!fullIssue && signature(full) === current &&
              completedCalls.length >= Math.max(1, expected.assistantMessages)) {
            const nodes = compact(full);
            // 2 MiB 是保守的适配数据预算，不保证 Judge 上下文或完整 dispatch payload 一定可容纳。
            // 超限不截断伪装成完整轨迹；原 Trace 保持不变。
            if (Buffer.byteLength(JSON.stringify(nodes), "utf8") > 2 * 1024 * 1024) {
              return unavailable("trajectory 超过 2 MiB 适配预算");
            }
            return { trajectory: nodes, trajectory_status: status(true, null) };
          }
          previous = undefined;
          reason = fullIssue ?? "完整查询的节点集合或模型输出尚未满足最低覆盖检查";
        } else {
          previous = current;
          reason = "等待下一次轻量查询确认";
        }
      } else {
        previous = undefined;
        reason = issue;
      }
    } catch (error) {
      previous = undefined;
      reason = `Observation 查询或适配失败：${error instanceof Error ? error.message : String(error)}`;
    }
    try { await sleep(interval, undefined, { signal }); } catch { break; }
    interval = Math.min(interval * 2, 2000);
  }
  return unavailable(reason);
}
