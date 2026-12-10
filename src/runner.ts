
import { config } from "./config.js";

import { LangfuseClient } from "@langfuse/client";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { NodeSDK } from "@opentelemetry/sdk-node";

import {
  trace,
  isSpanContextValid,
  TraceFlags,
} from "@opentelemetry/api";

import {
  getLangfuseTracerProvider,
  setLangfuseTracerProvider,
  updateActiveObservation,
} from "@langfuse/tracing";

import {
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";

import path from "node:path";

import {
  createEvalAgent,
  executePrompt,
  evalModes,
  type EvalMode,
} from "./agent.js";

import { extractJson } from "./extractor.js";
import { collectTrajectory, observeExpectedTrajectory } from "./trace-adapter.js";
import {
  collectGitMetadata,
  resolveDatasetVersion,
  getAgentMetadata,
  collectEvaluationMetadata,
} from "./metadata.js";


// ==========================================
// 1. 初始化 Langfuse SDK
// ==========================================

const otelSdk = new NodeSDK({
  spanProcessors: [
    new LangfuseSpanProcessor()
  ]
});

otelSdk.start();

const langfuse = new LangfuseClient();


// ==========================================
// 2. 校验 Dataset Input
// ==========================================

function getPrompt(input: unknown): string {

  if (
    input !== null &&
    typeof input === "object" &&
    "prompt" in input &&
    typeof input.prompt === "string" &&
    input.prompt.trim()
  ) {
    return input.prompt;
  }

  throw new Error(
    "Dataset Input 必须为包含非空 prompt 的 JSON 对象"
  );
}


// ==========================================
// 3. Trace Context Bridge
// ==========================================

// 复用官方 Pi Observability Plugin v0.1.2
// 将 Pi Agent 内部 Trace 关联到实验根 Span。
// 当前保持串行执行 maxConcurrency: 1。

async function withPiTrace<T>(
  run: () => Promise<T>
): Promise<T> {

  // 获取 Langfuse Experiment 根 Span
  const parent =
    trace.getActiveSpan()?.spanContext();

  if (
    !parent ||
    !isSpanContextValid(parent) ||
    !(parent.traceFlags & TraceFlags.SAMPLED)
  ) {
    throw new Error(
      "没有有效且已采样的 Experiment 根 Span"
    );
  }

  // 保存 Runner 原有 TracerProvider
  const previous =
    getLangfuseTracerProvider();

  // 保存插件相关环境变量
  const keys = [
    "LANGFUSE_PI_PARENT_TRACE_ID",
    "LANGFUSE_PI_PARENT_SPAN_ID",
    "LANGFUSE_PI_PARENT_SESSION_ID",
    "LANGFUSE_PI_PARENT_DEPTH",
  ];

  const saved = keys.map(
    key => [key, process.env[key]] as const
  );

  // 将实验根 Span 的 Context 传递给 Pi Plugin
  process.env.LANGFUSE_PI_PARENT_TRACE_ID =
    parent.traceId;

  process.env.LANGFUSE_PI_PARENT_SPAN_ID =
    parent.spanId;

  delete process.env.LANGFUSE_PI_PARENT_SESSION_ID;
  delete process.env.LANGFUSE_PI_PARENT_DEPTH;

  console.log(
    "Experiment traceId:",
    parent.traceId,
    "parentSpanId:",
    parent.spanId
  );

  try {

    // 执行 Agent 任务
    const result = await run();

    // 检查插件是否初始化了 TracerProvider
    if (
      getLangfuseTracerProvider() === previous
    ) {
      throw new Error(
        "官方插件未创建独立 TracerProvider，" +
        "请检查插件生命周期及 Langfuse 配置"
      );
    }

    return result;

  } finally {

    // 获取插件创建的 Provider
    const current =
      getLangfuseTracerProvider();

    try {

      // 关闭插件 Provider，但不关闭 Runner Provider
      if (
        current !== previous &&
        current !== trace.getTracerProvider()
      ) {

        const owned = current as
          typeof current & {
            shutdown?: () => Promise<void>;
          };

        await owned.shutdown?.();
      }

    } finally {

      // 恢复 Runner 的 TracerProvider
      setLangfuseTracerProvider(
        previous === trace.getTracerProvider()
          ? null
          : previous
      );

      // 恢复环境变量，防止污染下一条测试用例
      for (const [key, value] of saved) {

        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }

      }
    }
  }
}


// ==========================================
// 4. Experiment Runner
// ==========================================

const descriptions: Record<EvalMode, string> = {
  baseline: "不加载被测 Skill；作为能力基线。",
  forced: "通过 Pi 原生 /skill 命令强制展开被测 Skill。",
  auto: "提供被测 Skill，由 Agent 自主决定是否使用。",
};

async function main() {
  const timeout = Number(process.env.TRAJECTORY_TIMEOUT_MS ?? "30000");
  if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 300000) {
    throw new Error("TRAJECTORY_TIMEOUT_MS 必须为 1000～300000 的整数");
  }
  const selected = process.argv[2];
  if (selected && selected !== "all" && !evalModes.includes(selected as EvalMode)) {
    throw new Error("实验模式必须为 all / baseline / forced / auto");
  }
  const modes = selected && selected !== "all" ? [selected as EvalMode] : evalModes;
  // 可选第二个参数：仅用于小规模集成验证；默认执行全量 Dataset。
  const limitArg = process.argv[3];
  const limit = limitArg === undefined ? undefined : Number(limitArg);
  if (process.argv.length > 4 || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) {
    throw new Error("用法：npm run eval -- [all|baseline|forced|auto] [正整数用例上限]");
  }

  // 同一批实验共享 Git 版本、Dataset 快照和评分配置。
  const gitMetadata = collectGitMetadata();
  const datasetVersion = resolveDatasetVersion();
  const dataset = await langfuse.dataset.get(config.langfuse.dataset, {
    version: datasetVersion,
  });
  if (!dataset.items.length) throw new Error("Dataset 为空");
  const items = limit === undefined ? dataset.items : dataset.items.slice(0, limit);
  for (const item of items) getPrompt(item.input);

  console.log(`Dataset: ${dataset.name}; version: ${datasetVersion}; items: ${items.length}/${dataset.items.length}`);
  const evaluationMetadata = await collectEvaluationMetadata(dataset.id, dataset.name);

  mkdirSync(config.evaluation.outputDir, { recursive: true });

  // 在创建 Experiment 之前检查实际 Session 配置，不发送模型请求，
  // 不在 Experiment 根 Span 之外启动 Observability Plugin。
  let agent: ReturnType<typeof getAgentMetadata> | undefined;
  for (const mode of modes) {
    const workDir = mkdtempSync(path.join(config.evaluation.outputDir, `preflight-${mode}-`));
    let session: Awaited<ReturnType<typeof createEvalAgent>> | undefined;
    try {
      session = await createEvalAgent(mode, workDir, false);
      const actual = getAgentMetadata(session);
      if (agent && JSON.stringify(actual) !== JSON.stringify(agent)) {
        throw new Error("实验组之间的 Pi SDK、模型、推理级别或工具配置不一致");
      }
      agent = actual;
    } finally {
      try { session?.dispose(); } finally { rmSync(workDir, { recursive: true, force: true }); }
    }
  }
  if (!agent) throw new Error("未获取 Agent 实际配置");
  const agentSignature = JSON.stringify(agent);
  let failedRuns = 0;
  let incompleteTrajectories = 0;

  for (let repeat = 1; repeat <= config.evaluation.repeat; repeat++) {
    for (const mode of modes) {
      const metadata = {
        git_commit: gitMetadata.git_commit,
        mode,
        repeat,
        smoke_test: limit !== undefined,
        item_count: items.length,
        skill: { ...gitMetadata.skill, enabled: mode !== "baseline" },
        dataset: { name: dataset.name, version: datasetVersion },
        ...evaluationMetadata,
        agent,
      };
      console.log("Experiment Metadata:", JSON.stringify(metadata, null, 2));

      // 与 v6.2.0 的 dataset.runExperiment 封装一致；保留原始 DatasetItem 及版本。
      const result = await langfuse.experiment.run({
        data: items,
        datasetVersion,
        name: `${config.skill.name}-${mode}${limit !== undefined ? "-smoke" : ""}`,
        description: descriptions[mode],
        metadata,
        // Trace Context Bridge 使用进程级共享状态，必须串行。
        maxConcurrency: 1,
        task: async (item) => {
          const parent = trace.getActiveSpan()?.spanContext();
          try {
            if (!parent || !isSpanContextValid(parent)) {
              throw new Error("缺少有效的实验根 Span");
            }

            // 查询只覆盖本次任务期间；留 1 秒边界余量，兼容毫秒舍入。
            const fromStartTime = new Date(Date.now() - 1000).toISOString();
            const { raw, expected } = await withPiTrace(async () => {
              // Expected Output 不传给 Agent。
              const prompt = getPrompt(item.input);
              const workDir = mkdtempSync(path.join(config.evaluation.outputDir, `${mode}-`));
              const session = await createEvalAgent(mode, workDir, true);
              try {
                if (JSON.stringify(getAgentMetadata(session)) !== agentSignature) {
                  throw new Error("实验中 Pi SDK、模型、推理级别或工具配置发生变化");
                }
                const evidence = observeExpectedTrajectory(session);
                try {
                  const raw = await executePrompt(session, mode, prompt);
                  return { raw, expected: evidence.expected };
                } finally {
                  evidence.unsubscribe();
                }
              } finally {
                session.dispose();
              }
            });

            // 此时插件 Provider 已 shutdown，Runner 的根 Span 尚未结束。
            const adapted = await collectTrajectory(
              langfuse, parent.traceId, parent.spanId, expected,
              { fromStartTime, toStartTime: new Date(Date.now() + 1000).toISOString() }
            );
            // 官方 API：在根 Observation 结束前提供 Rule 可筛选的就绪标识。
            updateActiveObservation({ metadata: { trajectory_ready: String(adapted.trajectory_status.ready) } });
            console.log("Trajectory status:", adapted.trajectory_status);
            if (!adapted.trajectory_status.ready) {
              incompleteTrajectories++;
              console.error(`轨迹未就绪（${mode}, traceId=${parent.traceId}），保留答案，过程评分无效`);
            }

            return {
              answer: config.evaluation.outputType === "json" ? extractJson(raw) : raw,
              raw_output: raw,
              ...adapted,
            };
          } catch (err) {
            failedRuns++;
            console.error(`执行异常（${mode}, traceId=${parent?.traceId ?? "unknown"}）:`, err);
            throw err;
          }
        },
      });
      // 避免在控制台重复打印完整 trajectory；详细数据统一在 Langfuse 查看。
      console.log(await result.format({ includeItemResults: false }));
    }
  }
  if (failedRuns || incompleteTrajectories) {
    throw new Error(`任务执行异常 ${failedRuns} 次；轨迹未就绪 ${incompleteTrajectories} 次。请检查日志`);
  }
}


// ==========================================
// 5. 启动实验及资源清理
// ==========================================

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await otelSdk.shutdown();
  })
  .catch(error => {
    console.error("Trace flush failed:", error);
    process.exitCode = 1;
  });
