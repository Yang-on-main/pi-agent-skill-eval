import { config } from "../config.js";
import { LangfuseClient } from "@langfuse/client";
import { parse } from "csv-parse/sync";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";

// 用法：npm run dataset:sync -- <CSV路径> [--apply] [--archive-missing]
// 默认只预览。--apply 执行；--archive-missing 显式允许归档 CSV 中已移除的用例。

type RemoteItem = Awaited<ReturnType<LangfuseClient["dataset"]["get"]>>["items"][number];
type JsonObject = Record<string, unknown>;
type Case = {
  caseId: string;
  id?: string;
  input: JsonObject;
  expectedOutput: unknown;
  metadata: JsonObject;
};

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function caseIdOf(metadata: unknown): string {
  const id = object(metadata) ? metadata.case_id : undefined;
  if (typeof id !== "string" || !id.trim() || id !== id.trim()) {
    throw new Error("metadata.case_id 必须是非空字符串，且首尾不能有空格");
  }
  return id;
}

function readCases(file: string): Case[] {
  // 兼容 input,expected_output,metadata 及导出的 Expected Output / Item ID 等列名。
  const rows = parse(readFileSync(file, "utf8"), {
    bom: true,
    skip_empty_lines: true,
    columns: (headers: string[]) => {
      const names = headers.map(h => {
        const key = h.toLowerCase().replace(/[\s_-]/g, "");
        return ["itemid", "datasetitemid"].includes(key) ? "id" : key;
      });
      if (new Set(names).size !== names.length) throw new Error("CSV 有重复列名");
      for (const key of ["input", "expectedoutput", "metadata"]) {
        if (!names.includes(key)) throw new Error(`CSV 缺少列：${key}`);
      }
      return names;
    },
  }) as Record<string, string>[];

  if (!rows.length) throw new Error("CSV 没有测试用例，拒绝同步空测试集");
  const seen = new Set<string>();
  const ids = new Set<string>();
  return rows.map((row, i) => {
    try {
      if (row.status?.trim() && row.status.trim().toUpperCase() !== "ACTIVE") {
        throw new Error("请仅保留需要参与评测的 Active 用例；不要在 CSV 中保留归档行");
      }
      const input: unknown = JSON.parse(row.input!);
      const expectedOutput: unknown = JSON.parse(row.expectedoutput!);
      const metadata: unknown = JSON.parse(row.metadata!);
      if (!object(input) || typeof input.prompt !== "string" || !input.prompt.trim()) {
        throw new Error("input 必须是包含非空 prompt 的 JSON 对象");
      }
      if (expectedOutput === null) throw new Error("expected_output 不允许为 null");
      if (!object(metadata)) throw new Error("metadata 必须是 JSON 对象");
      const caseId = caseIdOf(metadata);
      const id = row.id?.trim() || undefined;
      if (seen.has(caseId)) throw new Error(`case_id 重复：${caseId}`);
      if (id && ids.has(id)) throw new Error(`Item ID 重复：${id}`);
      seen.add(caseId);
      if (id) ids.add(id);
      return { caseId, id, input, expectedOutput, metadata };
    } catch (error) {
      throw new Error(`CSV 第 ${i + 1} 条数据：${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

// 新用例采用稳定 ID，避免重试或归档后重新添加时重复创建。
function newItemId(dataset: string, caseId: string): string {
  return "csv-" + createHash("sha256")
    .update(JSON.stringify([dataset, caseId]))
    .digest("hex");
}

function sameContent(a: Case, b: Pick<RemoteItem, "input" | "expectedOutput" | "metadata">): boolean {
  return isDeepStrictEqual(a.input, b.input)
    && isDeepStrictEqual(a.expectedOutput, b.expectedOutput)
    && isDeepStrictEqual(a.metadata, b.metadata);
}

async function main() {
  const args = process.argv.slice(2);
  const files = args.filter(a => !a.startsWith("--"));
  if (files.length !== 1 || args.some(a => a.startsWith("--") && !["--apply", "--archive-missing"].includes(a))) {
    throw new Error("用法：npm run dataset:sync -- <CSV路径> [--apply] [--archive-missing]");
  }
  const apply = args.includes("--apply");
  const allowArchive = args.includes("--archive-missing");
  const file = path.resolve(files[0]!);
  const local = readCases(file);
  // 与现有 runner 使用相同的 Dataset；同步总是读取最新版本。
  const datasetName = config.langfuse.dataset;
  const langfuse = new LangfuseClient();
  const dataset = await langfuse.dataset.get(datasetName);
  const remote = dataset.items.filter(item => item.status === "ACTIVE");
  type Item = (typeof remote)[number];
  const remoteByCase = new Map<string, Item>();
  for (const item of remote) {
    const caseId = caseIdOf(item.metadata);
    if (remoteByCase.has(caseId)) throw new Error(`Langfuse 中存在重复 case_id：${caseId}，请先处理`);
    remoteByCase.set(caseId, item);
  }

  const plan: { action: "新增/恢复" | "更新" | "不变"; row: Case; id: string }[] = [];
  const usedIds = new Set<string>();
  for (const row of local) {
    const old = remoteByCase.get(row.caseId);
    if (old && row.id && old.id !== row.id) throw new Error(`case_id 与 Item ID 不匹配：${row.caseId}`);
    const id = old?.id || row.id || newItemId(datasetName, row.caseId);
    if (usedIds.has(id)) throw new Error(`多个用例指向同一 Item ID：${id}`);
    usedIds.add(id);
    // 如果 CSV 保留了历史 Item ID，可恢复已归档的旧用例。
    if (!old && row.id) {
      const historical = await langfuse.api.datasetItems.get(row.id);
      if (historical.datasetName !== datasetName || caseIdOf(historical.metadata) !== row.caseId) {
        throw new Error(`历史 Item ID 不属于当前 Dataset 或 case_id 不一致：${row.caseId}`);
      }
    }
    plan.push({ action: !old ? "新增/恢复" : sameContent(row, old) ? "不变" : "更新", row, id });
  }
  const localKeys = new Set(local.map(row => row.caseId));
  const missing = [...remoteByCase.entries()].filter(([caseId]) => !localKeys.has(caseId));
  const writes = plan.filter(p => p.action !== "不变");

  console.log(`\nDataset: ${datasetName}\nCSV: ${file}\n本地: ${local.length} 条；Langfuse Active: ${remote.length} 条`);
  console.table([
    ...plan.map(p => ({ action: p.action, case_id: p.row.caseId, item_id: p.id })),
    ...missing.map(([key, item]) => ({ action: "待归档", case_id: key, item_id: item.id })),
  ]);
  console.log(`新增/恢复 ${plan.filter(p => p.action === "新增/恢复").length}；更新 ${plan.filter(p => p.action === "更新").length}；不变 ${plan.filter(p => p.action === "不变").length}；待归档 ${missing.length}`);

  if (!apply) {
    console.log("仅预览，未写入 Langfuse。确认后加 --apply；存在待归档项时还需 --archive-missing。");
    return;
  }
  if (missing.length && !allowArchive) {
    throw new Error("CSV 缺少部分现有 Active 用例，未执行任何写入。确认要归档它们后加 --archive-missing。");
  }

  // 串行 Upsert；先完成新增/更新，再归档。失败即停止，不做物理删除。
  for (const p of writes) {
    await langfuse.api.datasetItems.create({
      datasetName,
      id: p.id,
      input: p.row.input,
      expectedOutput: p.row.expectedOutput,
      metadata: p.row.metadata,
      status: "ACTIVE",
    });
    console.log(`已${p.action}：${p.row.caseId}`);
  }
  for (const [caseId, item] of missing) {
    await langfuse.api.datasetItems.create({
      datasetName, id: item.id, input: item.input,
      expectedOutput: item.expectedOutput, metadata: item.metadata, status: "ARCHIVED",
    });
    console.log(`已归档：${caseId} (${item.id})`);
  }

  // 重新读取，验证 Active 用例数量、ID 和内容是否与 CSV 一致。
  const latest = await langfuse.dataset.get(datasetName);
  const active = latest.items.filter(item => item.status === "ACTIVE");
  const byId = new Map(active.map(item => [item.id, item]));
  if (active.length !== local.length || plan.some(p => {
    const item = byId.get(p.id);
    return !item || !sameContent(p.row, item);
  })) {
    throw new Error("同步后读取结果与 CSV 不一致，请检查 Langfuse 并重新预览；不要直接开始评测");
  }
  console.log(`同步完成：${active.length} 条 Active 用例，与 CSV 一致。`);
  console.log("请在 Langfuse Version History 复制最新 UTC 时间戳用于正式实验。");
}

main().catch(error => {
  console.error("同步失败：", error instanceof Error ? error.message : String(error));
  console.error("若已开始写入，部分变更可能已成功；修正问题后重新预览再同步。");
  process.exitCode = 1;
});
