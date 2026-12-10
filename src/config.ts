
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

// 实验对象和输出格式必须显式指定，不根据 Skill 推断 Dataset。
function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`请在 .env 中配置 ${name}`);
  return value;
}

const skillName = requiredEnv("SKILL_NAME");

if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skillName)) {
  throw new Error("SKILL_NAME 必须为小写字母、数字及连字符组成的 Skill 名称");
}

const datasetName = requiredEnv("DATASET_NAME");

const outputType = requiredEnv("OUTPUT_TYPE");

if (outputType !== "json" && outputType !== "text") {
  throw new Error("OUTPUT_TYPE 必须为 json 或 text");
}

const repeat = Number(process.env.EVAL_REPEAT ?? "1");

if (!Number.isSafeInteger(repeat) || repeat < 1) {
  throw new Error("EVAL_REPEAT 必须是正整数");
}

export const config = {
  langfuse: {
    dataset: datasetName,
    datasetVersion: process.env.DATASET_VERSION?.trim() || undefined,
    baseUrl: process.env.LANGFUSE_BASE_URL,
  },
  skill: {
    name: skillName,
    path: path.resolve(
      root,
      process.env.SKILLS_DIR || "./skills",
      skillName
    ),
  },
  evaluation: {
    outputDir: path.resolve(
      root,
      process.env.OUTPUT_DIR || "./outputs",
      skillName
    ),
    repeat,
    outputType,
  },
};
