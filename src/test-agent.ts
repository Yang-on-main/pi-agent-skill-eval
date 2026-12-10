import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { createEvalAgent, executePrompt, evalModes, type EvalMode } from "./agent.js";

async function main() {
  const mode = (process.argv[2] || "auto") as EvalMode;
  if (!evalModes.includes(mode)) throw new Error("模式必须为 baseline / forced / auto");
  mkdirSync(config.evaluation.outputDir, { recursive: true });
  const workDir = mkdtempSync(path.join(config.evaluation.outputDir, "smoke-"));
  const session = await createEvalAgent(mode, workDir);
  try {
    const raw = await executePrompt(session, mode, "你好，请只回复 OK。");
    console.log("Agent 回复:", raw);
    if (!raw.trim()) throw new Error("Agent 回复为空");
  } finally {
    session.dispose();
  }
}
main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
