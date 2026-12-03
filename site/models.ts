// 这个站用哪些模型。框架自带一个 `default`：环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 指定的模型。
// 这里再列出具名的模型（每个用自己的地址和密钥环境变量），以及每一步默认用哪个；没写的步骤用 default。
// 部署时还可以用环境变量（PREFILTER_MODEL、SCORE_MODEL……）或后台的“模型与评测”页逐步改选。

import type { ModelPreset } from "@aihot/contracts/site-config";
export type { ModelPreset } from "@aihot/contracts/site-config";

const PRIMARY_MODEL = "kimi-3";
const DEFAULT_CHAIN_CAPABILITIES = [
  "prefilter", "score", "understand", "summarize", "wording", "structure", "group", "groupReview",
  "digest", "report", "translate", "feedback", "stockTelegraph", "stockXwlb", "stockReport", "stockDaily",
  "stockTradePlan", "stockReview",
];
const DEEPSEEK_FALLBACKS = Object.fromEntries(DEFAULT_CHAIN_CAPABILITIES.map(capability => [capability, PRIMARY_MODEL]));

/** 具名的模型示例（每个要配自己的密钥）。用不上可以删掉。 */
export const PRESETS: Record<string, ModelPreset> = {
  // GLM 5.3 Flash always reasons; the lowest effort keeps short structured tasks fast.
  "glm-5.3-flash": {
    service: "zhipu", model: "glm-5.3-flash", baseUrlEnv: "ZHIPU_BASE_URL", apiKeyEnv: "ZHIPU_API_KEY",
    extra: { thinking: { type: "enabled" }, reasoning_effort: "low" }, jsonMode: true, vision: true,
  },
  // The scorer's parameters for glm-5.3-flash: temperature 1 with high reasoning, up to 180 s per call.
  "glm-5.3-flash-selection": {
    service: "zhipu", model: "glm-5.3-flash", baseUrlEnv: "ZHIPU_BASE_URL", apiKeyEnv: "ZHIPU_API_KEY",
    extra: { thinking: { type: "enabled", clear_thinking: false }, reasoning_effort: "high", top_p: 0.95 }, jsonMode: true, vision: true,
    scoreCall: { temperature: 1, maxTokens: 65_536, timeoutMs: 180_000 },
  },
  "kimi-3": {
    service: "kimi", model: "k3", baseUrlEnv: "KIMI_BASE_URL", apiKeyEnv: "KIMI_API_KEY",
    extra: { temperature: 1 }, reasoningTokens: 16000, jsonMode: true,
    fallbackChain: ["deepseek-flash"],
  },
  "kimi-3.1-pro": {
    service: "kimi", model: "k3.1-pro", baseUrlEnv: "KIMI_BASE_URL", apiKeyEnv: "KIMI_API_KEY",
    extra: { temperature: 1 }, reasoningTokens: 16000, jsonMode: true,
    fallbackChain: ["deepseek-flash"],
  },
  "gemini-4-neon": {
    service: "gemini-api", model: "gemini-4-neon", baseUrlEnv: "GEMINI_API_CLI_PATH", apiKeyEnv: "GEMINI_API_KEY",
    reasoningTokens: 8000, jsonMode: true, fallbackChain: ["deepseek-flash"],
  },
  // DeepSeek Flash reasons by default; structured tasks switch it off. deepseek-flash-think keeps it on,
  // with room in the output for the reasoning.
  "deepseek-flash": {
    service: "deepseek", model: "deepseek-flash", baseUrlEnv: "DEEPSEEK_BASE_URL", apiKeyEnv: "DEEPSEEK_API_KEY",
    extra: { thinking: { type: "disabled" } }, jsonMode: true, fallbackFor: DEEPSEEK_FALLBACKS,
  },
  "deepseek-flash-think": {
    service: "deepseek", model: "deepseek-flash", baseUrlEnv: "DEEPSEEK_BASE_URL", apiKeyEnv: "DEEPSEEK_API_KEY", reasoningTokens: 4000, jsonMode: true,
  },
  "qwen3.7-flash": {
    service: "dashscope", model: "qwen3.7-flash", baseUrlEnv: "DASHSCOPE_BASE_URL", apiKeyEnv: "DASHSCOPE_API_KEY",
    extra: { enable_thinking: false }, jsonMode: true,
  },
  "qwen3.8-flash": {
    service: "dashscope", model: "qwen3.8-flash", baseUrlEnv: "DASHSCOPE_BASE_URL", apiKeyEnv: "DASHSCOPE_API_KEY",
    extra: { enable_thinking: false }, jsonMode: true,
  },
  "decision-model": {
    service: "dashscope", model: "decision-model", baseUrlEnv: "DASHSCOPE_BASE_URL", apiKeyEnv: "DASHSCOPE_API_KEY",
    jsonMode: true,
  },
  "qwen4-max": {
    service: "dashscope", model: "qwen4-max", baseUrlEnv: "DASHSCOPE_BASE_URL", apiKeyEnv: "DASHSCOPE_API_KEY",
    reasoningTokens: 6000, jsonMode: true,
  },
  "mimo-v2.6-flash": {
    service: "mimo", model: "mimo-v2.6-flash", baseUrlEnv: "XIAOMI_MIMO_BASE_URL", apiKeyEnv: "XIAOMI_MIMO_API_KEY",
    extra: { thinking: { type: "disabled" } }, jsonMode: true,
  },
  "qwen3-vl-flash": {
    service: "dashscope", model: "qwen3-vl-flash", baseUrlEnv: "DASHSCOPE_BASE_URL", apiKeyEnv: "DASHSCOPE_API_KEY",
    extra: { enable_thinking: false }, jsonMode: false, vision: true,
  },
};

/**
 * 每一步默认用的模型（步骤见后台“模型与评测”页），值是上面的名字或 default。没写的步骤用 default。
 * 例：{ score: "glm-5.3-flash-selection", groupReview: "mimo-v2.6-flash" }
 */
export const DEFAULTS: Record<string, string> = {
  ...Object.fromEntries(DEFAULT_CHAIN_CAPABILITIES.map(capability => [capability, PRIMARY_MODEL])),
  // 阿里云百炼决策模型（decision-model，System One noul 是/否判断），不走通用文本大模型。
  stockJevGate: "decision-model",
};
