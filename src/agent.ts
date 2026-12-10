
import {
  createAgentSessionServices,
  createAgentSessionFromServices,
  SessionManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";

export type EvalMode = "baseline" | "forced" | "auto";
export const evalModes: EvalMode[] = ["baseline", "forced", "auto"];

export async function createEvalAgent(
  mode: EvalMode, workDir: string, enableTracing = false,
) {
  const agentDir = getAgentDir();
  const skillFile = path.join(config.skill.path, "SKILL.md");
  if (mode !== "baseline" && !existsSync(skillFile)) {
    throw new Error(`Skill 文件不存在: ${skillFile}`);
  }

  // 仅在实验 Runner 中显式加载官方插件；独立 smoke test 保持原行为。
  const pluginPath = process.env.PI_EVAL_PLUGIN_PATH || path.join(
    agentDir, "npm", "node_modules", "@langfuse", "pi-observability-plugin", "src", "index.ts",
  );
  if (enableTracing && !existsSync(pluginPath)) {
    throw new Error(`Observability Plugin 不存在: ${pluginPath}`);
  }

  // 复用 Pi 的认证、模型目录和 settings.json；禁用其他扩展。
  const services = await createAgentSessionServices({
    cwd: workDir,
    agentDir,
    resourceLoaderOptions: {
      noSkills: true,
      noExtensions: true,
      additionalExtensionPaths: enableTracing ? [pluginPath] : [],
      noPromptTemplates: true,
      noContextFiles: true,
      additionalSkillPaths: mode === "baseline" ? [] : [config.skill.path],
      skillsOverride: (current) => ({
        skills: mode === "baseline" ? [] : current.skills.filter(s =>
          s.name === config.skill.name &&
          realpathSync(s.filePath) === realpathSync(skillFile)
        ),
        diagnostics: current.diagnostics,
      }),
    },
  });

  if (enableTracing) {
    const loaded = services.resourceLoader.getExtensions();
    if (loaded.extensions.length !== 1 || loaded.errors.length > 0) {
      throw new Error(`Observability Plugin 加载异常: ${JSON.stringify(loaded.errors)}`);
    }
    console.log("Observability Plugin:", loaded.extensions.map(e => e.path));
  }

  const skills = services.resourceLoader.getSkills().skills;
  if (skills.length !== (mode === "baseline" ? 0 : 1)) {
    throw new Error(`Skill 加载异常: ${skills.map(s => s.name).join(", ")}`);
  }

  // 显式选择 Pi settings 中的默认模型，避免无声切换模型。
  const settings = services.settingsManager;
  const provider = settings.getDefaultProvider();
  const modelId = settings.getDefaultModel();
  const thinkingLevel = settings.getDefaultThinkingLevel();
  if (!provider || !modelId) {
    throw new Error("Pi settings.json 没有配置默认 Provider / Model");
  }
  const model = services.modelRuntime.getModel(provider, modelId);
  if (!model) throw new Error(`找不到模型: ${provider}/${modelId}`);

  const { session } = await createAgentSessionFromServices({
    services,
    model,
    thinkingLevel,
    sessionManager: SessionManager.inMemory(workDir),
  });

  if (session.model?.provider !== provider || session.model?.id !== modelId) {
    session.dispose();
    throw new Error("实际运行模型与配置不一致");
  }

  if (enableTracing) {
    try {
      await session.bindExtensions({});
    } catch (error) {
      session.dispose();
      throw error;
    }
  }

  console.log({ mode, agentDir, provider, model: modelId,
    thinking: session.thinkingLevel, tools: session.getActiveToolNames(),
    skills: skills.map(s => s.name) });
  return session;
}

export async function executePrompt(
  session: Awaited<ReturnType<typeof createEvalAgent>>,
  mode: EvalMode,
  prompt: string,
) {
  // forced 使用 Pi SDK 原生 /skill 命令展开正文。
  const request = mode === "forced" ? `/skill:${config.skill.name} ${prompt}` : prompt;
  await session.prompt(request, { expandPromptTemplates: mode === "forced" });
  await session.waitForIdle();
  const last = session.messages.slice().reverse().find(m => m.role === "assistant");
  if (!last || last.role !== "assistant") throw new Error("Agent 未返回消息");
  if (last.stopReason === "error" || last.stopReason === "aborted") {
    throw new Error(`模型执行失败: ${last.errorMessage || last.stopReason}`);
  }
  return session.getLastAssistantText() ?? "";
}
