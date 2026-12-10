import { config } from "../config.js";
import { LangfuseClient } from "@langfuse/client";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

function cell(value: string): string {
  return '"' + value.replace(/"/g, '""') + '"';
}

async function main() {
  const target = process.argv[2];
  if (!target || process.argv.length !== 3) {
    throw new Error("用法：npm run dataset:export -- <CSV路径>");
  }
  const client = new LangfuseClient();
  const dataset = await client.dataset.get(config.langfuse.dataset);
  const items = dataset.items.filter(item => item.status === "ACTIVE");
  if (!items.length) throw new Error("Dataset 中没有 Active 用例");
  const lines = ["id,input,expected_output,metadata"];
  for (const item of items) {
    lines.push([
      item.id,
      JSON.stringify(item.input ?? null),
      JSON.stringify(item.expectedOutput ?? null),
      JSON.stringify(item.metadata ?? null),
    ].map(cell).join(","));
  }
  const file = path.resolve(target);
  mkdirSync(path.dirname(file), { recursive: true });
  // UTF-8 BOM 便于 Windows Excel 识别中文；wx 防止覆盖本地维护源。
  writeFileSync(file, "\uFEFF" + lines.join("\r\n") + "\r\n", { encoding: "utf8", flag: "wx" });
  console.log(`Dataset: ${dataset.name}`);
  console.log(`已导出 ${items.length} 条 Active 用例至 ${file}`);
}

main().catch(error => {
  console.error("导出失败：", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
