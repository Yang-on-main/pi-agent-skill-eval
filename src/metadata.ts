import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import type { createEvalAgent } from "./agent.js";

const root = fileURLToPath(new URL("../", import.meta.url));

function git(...args: string[]): string {
  return execFileSync("git", ["-c", "i18n.logOutputEncoding=UTF-8", ...args], {
    cwd: root,
    encoding: "utf8",
  }).trim();
}

// 正式评测前调用：要求工程及 Skill 已提交，避免记录错误的版本。
export function collectGitMetadata() {
  const changes = git("status", "--porcelain", "--untracked-files=all");
  if (changes) throw new Error(`请先提交工程修改：\n${changes}`);

  const relative = path.relative(root, config.skill.path);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("被测 Skill 必须位于当前 Git 工程内");
  }
  const skillPath = relative.split(path.sep).join("/");
  if (!git("ls-files", "--", `${skillPath}/SKILL.md`)) {
    throw new Error(`SKILL.md 尚未纳入 Git: ${skillPath}`);
  }
  const commit = git("log", "-1", "--format=%H", "--", skillPath);
  if (!commit) throw new Error(`未找到 Skill 的 Git 提交: ${skillPath}`);
  if (git("diff", "--name-only", commit, "HEAD", "--", skillPath)) {
    throw new Error("Skill 最近相关提交与 HEAD 内容不一致");
  }
  return {
    git_commit: git("rev-parse", "HEAD"),
    skill: {
      name: config.skill.name,
      commit,
      message: git("show", "-s", "--format=%s", commit),
    },
  };
}

// 最新版本也转为固定的 as-of UTC 时间戳；Runner 必须用返回值加载 Dataset。
// 该时间戳是实际查询时点，不一定等于 UI 中最近一次修改的时间戳。
export function resolveDatasetVersion(): string {
  const requested = config.langfuse.datasetVersion;
  if (!requested) return new Date().toISOString();
  if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(requested) || !Number.isFinite(Date.parse(requested))) {
    throw new Error("DATASET_VERSION 必须为含时区的 ISO 8601 时间戳");
  }
  return new Date(requested).toISOString();
}

let piSdkVersion: string | undefined;
function getPiSdkVersion(): string {
  if (piSdkVersion) return piSdkVersion;
  const name = "@earendil-works/pi-coding-agent";
  let dir = path.dirname(fileURLToPath(import.meta.resolve(name)));
  while (true) {
    const file = path.join(dir, "package.json");
    if (existsSync(file)) {
      const pkg = JSON.parse(readFileSync(file, "utf8"));
      const version: unknown = pkg.version;
      if (pkg.name === name && typeof version === "string") {
        piSdkVersion = version;
        return version;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`无法确定实际安装的 ${name} 版本`);
    dir = parent;
  }
}

// 从实际 AgentSession 获取，不重新读取或覆盖 Pi 用户设置。
export function getAgentMetadata(session: Awaited<ReturnType<typeof createEvalAgent>>) {
  if (!session.model) throw new Error("Agent 未配置模型");
  return {
    sdk_version: getPiSdkVersion(),
    provider: session.model.provider,
    model: session.model.id,
    thinking: session.thinkingLevel,
    tools: session.getActiveToolNames().slice().sort(),
  };
}

// 官方 Public API：只读查询，按 meta.cursor 完成分页。
type Row = Record<string, unknown>;
type Resource = "evaluators" | "evaluation-rules";

function asRow(value: unknown, label: string): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} 格式异常`);
  }
  return value as Row;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} 缺失或无效`);
  }
  return value;
}

async function readEvaluationPages(resource: Resource): Promise<Row[]> {
  const baseUrl = config.langfuse.baseUrl;
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;
  if (!baseUrl || !publicKey || !secretKey) throw new Error("Langfuse 连接配置不完整");

  const rows: Row[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const url = new URL(`${baseUrl.replace(/\/+$/, "")}/api/public/v2/${resource}`);
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetch(url, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(20000),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Langfuse ${resource} 查询失败: HTTP ${response.status}`);
    const page = asRow(await response.json(), resource);
    if (!Array.isArray(page.data)) throw new Error(`${resource}.data 不是数组`);
    rows.push(...page.data.map(item => asRow(item, resource)));
    const meta = asRow(page.meta, `${resource}.meta`);
    const next = meta.cursor;
    cursor = next === undefined || next === null || next === ""
      ? undefined : requiredString(next, `${resource}.meta.cursor`);
    if (cursor) {
      if (seen.has(cursor)) throw new Error(`${resource} 返回重复分页游标`);
      seen.add(cursor);
    }
  } while (cursor);
  return rows;
}

// 只保存项目级配置快照，不模拟 Langfuse Rule 匹配器。
// 这些是实验启动时启用的规则及关联评分器，非实际执行的评分器版本证明。
export async function collectEvaluationMetadata(_datasetId: string, datasetName: string) {
  const [ruleRows, evaluatorRows] = await Promise.all([
    readEvaluationPages("evaluation-rules"),
    readEvaluationPages("evaluators"),
  ]);
  const rules = [];
  const evaluatorIds = new Set<string>();
  for (const rule of ruleRows) {
    if (rule.enabled !== true) continue;
    const id = requiredString(rule.id, "Rule.id");
    const name = requiredString(rule.name, "Rule.name");
    const sampling = rule.sampling;
    if (typeof sampling !== "number" || !Number.isFinite(sampling) || sampling < 0 || sampling > 1) {
      throw new Error(`Rule ${name} 的 sampling 无效`);
    }
    if (sampling === 0) continue;
    if (!Array.isArray(rule.evaluatorAssignments)) throw new Error(`Rule ${name} 缺少 evaluatorAssignments`);
    const ids = [...new Set(rule.evaluatorAssignments.map(value =>
      requiredString(asRow(value, "evaluatorAssignment").evaluatorId, "evaluatorId")
    ))].sort();
    for (const evaluatorId of ids) evaluatorIds.add(evaluatorId);
    rules.push({ id, name, sampling_rate: sampling, evaluator_ids: ids });
  }
  if (!rules.length) console.warn(`项目暂无启用的评分规则，仍可执行 ${datasetName} 的采集验证`);
  const evaluatorById = new Map(evaluatorRows.map(row => [row.id, row]));
  const evaluators = [...evaluatorIds].sort().map(id => {
    const row = evaluatorById.get(id);
    if (!row) throw new Error(`Evaluator ${id} 缺失`);
    if (typeof row.version !== "number" || !Number.isSafeInteger(row.version) || row.version < 1) {
      throw new Error(`Evaluator ${id} 的 version 无效`);
    }
    return { id, name: requiredString(row.name, "Evaluator.name"), version: row.version };
  });
  return {
    evaluation_snapshot_scope: "project_enabled_rules_at_start",
    evaluation_snapshot_at: new Date().toISOString(),
    evaluators,
    rules: rules.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

// 保留原有诊断入口，便于核查本地 API；不输出评分器源码或 Prompt。
export async function inspectEvaluationSetup() {
  const [rules, evaluators] = await Promise.all([
    readEvaluationPages("evaluation-rules"),
    readEvaluationPages("evaluators"),
  ]);
  return {
    rules: rules.map(({ id, name, enabled, sampling, filter, evaluatorAssignments }) =>
      ({ id, name, enabled, sampling, filter, evaluatorAssignments })),
    evaluators: evaluators.map(({ id, name, version, type }) => ({ id, name, version, type })),
  };
}
