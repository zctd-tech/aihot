import { config, credential } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { modelFor } from "@aihot/backend/editorial/models";
import { sha256 } from "@aihot/backend/lib/ids";
import { MODELS } from "@aihot/backend/providers/llm";
import {
  assertAccepted,
  completeReceipt,
  paidRequest,
  ProviderRejectedError,
} from "@aihot/backend/providers/receipts";

/**
 * 阿里云百炼决策模型（decision-model）二元门禁（严格只做「是 / 否」判断）：
 * - 协议：TypeSafe System One（POST /compatible-mode/v1/systemone）
 * - 文档：https://docs.bailian.console.aliyun.com/zh/model-studio/decision-model-api
 * - 职责边界：仅提交 `type: "noul"` 是/否问题，单次前向直接返回 `P(yes)` 概率，不生成任何自由文本；
 *   绝不降级到 qwen3.8 等通用文本生成模型，仅在未启用或接口不可用时降级到确定性规则兜底。
 */

export interface JevDecisionCandidateInput {
  instrument: string;
  stockName: string;
  sectorName: string;
  quantRank: number;
  quantScore: number;
  expectedReturn: number;
  downsideQ10: number;
  sentimentScore: number;
  riskTemp: number;
  isHeld: boolean;
  riskFlags: string[];
}

export interface JevBinaryJudgment {
  modelUsed: string;
  protocol: "systemone_jev_noul" | "deterministic_fallback";
  pass: boolean;
  riskVeto: boolean;
  yesProb: number;
  noProb: number;
  verdict: "是" | "否";
}

function normalizeSystemOneEndpoint(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/systemone")) return trimmed;
  return `${trimmed}/systemone`;
}

export function resolveSystemOneUrl(): string | null {
  const direct = credential("models", "DASHSCOPE_SYSTEMONE_URL");
  if (direct) return normalizeSystemOneEndpoint(direct);
  const ws = credential("models", "DASHSCOPE_WORKSPACE_ID");
  if (ws) {
    const region = process.env.DASHSCOPE_REGION?.trim() || "cn-beijing";
    return `https://${ws.trim()}.${region}.maas.aliyuncs.com/compatible-mode/v1/systemone`;
  }
  const base = credential("models", "DASHSCOPE_BASE_URL");
  if (base) return normalizeSystemOneEndpoint(base);
  return null;
}

async function resolveDecisionModelName(): Promise<string> {
  const explicit = process.env.DASHSCOPE_JEV_MODEL?.trim();
  if (explicit) return explicit;
  const chosenKey = await modelFor("stockJevGate");
  const spec = MODELS[chosenKey];
  if (spec?.model) return spec.model;
  return "decision-model";
}

function clampProb(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/**
 * 解析百炼 System One `type: "noul"` 响应对象。
 * 官方返回格式：`{ "type": "noul", "noul": 0.99 }`，其中 `noul` 为 P(yes)（0=否，1=是）。
 */
export function parseNoulBool(obj: unknown): { answer: boolean; yesProb: number } | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;

  if (typeof rec.noul === "number" && Number.isFinite(rec.noul)) {
    const yesProb = clampProb(rec.noul);
    return { answer: yesProb >= 0.5, yesProb };
  }
  if (typeof rec.noul === "string" && rec.noul.trim() !== "") {
    const parsed = Number(rec.noul);
    if (Number.isFinite(parsed)) {
      const yesProb = clampProb(parsed);
      return { answer: yesProb >= 0.5, yesProb };
    }
  }

  // 兼容旧版或自定义代理返回 probabilities / answer 的情况
  if (rec.probabilities && typeof rec.probabilities === "object") {
    const probs = rec.probabilities as Record<string, unknown>;
    const rawProb = probs.yes ?? probs.YES ?? probs.true;
    if (typeof rawProb === "number" && Number.isFinite(rawProb)) {
      const yesProb = clampProb(rawProb);
      return { answer: yesProb >= 0.5, yesProb };
    }
  }
  if (rec.answer !== undefined) {
    const raw = rec.answer;
    const answer = raw === true || String(raw).toLowerCase() === "yes" || String(raw) === "是";
    return { answer, yesProb: answer ? 0.75 : 0.25 };
  }

  return null;
}

async function callDashScopeDecisionModel(opts: {
  businessDate: string;
  candidate: JevDecisionCandidateInput;
  reviewRules: string[];
  modelName: string;
  endpoint: string;
  apiKey: string;
  attemptTag?: string;
}): Promise<JevBinaryJudgment | null> {
  const { candidate, reviewRules, modelName, endpoint, apiKey } = opts;

  const state = {
    instrument: candidate.instrument,
    name: candidate.stockName,
    sector: candidate.sectorName,
    quantRank: candidate.quantRank,
    quantScore: candidate.quantScore,
    expectedT1ExcessReturn: candidate.expectedReturn,
    downsideQ10: candidate.downsideQ10,
    sentimentScore: candidate.sentimentScore,
    marketRiskTemp: candidate.riskTemp,
    currentlyHeld: candidate.isHeld,
    riskFlags: candidate.riskFlags,
    ...(reviewRules.length > 0 ? { reviewInsights: reviewRules } : {}),
  };

  const questions = {
    pass: {
      type: "noul",
      instructions: candidate.isHeld
        ? "在当前量化排名、下行分位、市场风险温度及已沉淀复盘心得约束下，该持仓标的是否继续保留？"
        : "在当前量化排名、下行分位、市场风险温度及已沉淀复盘心得约束下，该候选标的是否通过买入准入判断？",
      criteria: candidate.isHeld
        ? {
            true: "趋势与排名仍具优势、无高危风险标记且不违背复盘心得约束，应继续持有",
            false: "排名显著走弱、市场温度偏低、存在高危风险或触犯复盘心得约束，应卖出/退出",
          }
        : {
            true: "量化排名与盈亏比靠前、无高危风险标记、符合当前市场风险温度及复盘心得约束，允许买入",
            false: "排名/盈亏比不足、市场风险温度过低、存在高危风险或违背复盘心得约束，拒绝买入",
          },
    },
    risk_veto: {
      type: "noul",
      instructions: "该标的是否存在应一票否决的高危风险（如 riskFlags 非空、ST/退市/频繁跌停或严重违背复盘风控铁律）？",
      criteria: {
        true: "存在高危风险或风控红线，必须一票否决禁止买入/强制撤出",
        false: "不存在一票否决级别的高危风险",
      },
    },
  };

  const requestBody = {
    model: modelName,
    state,
    questions,
  };
  const bodyJson = JSON.stringify(requestBody);

  try {
    const receipt = await paidRequest(
      {
        service: "dashscope",
        model: modelName,
        purpose: "stock_jev_binary_gate",
        subject: `jev_binary:${opts.businessDate}:${candidate.instrument}`,
        attemptTag: opts.attemptTag,
        identity: {
          protocol: "systemone_jev_noul",
          model: modelName,
          promptVersion: "stock-jev-systemone-v3",
          bodyHash: sha256(bodyJson),
        },
        requestSummary: {
          endpoint,
          instrument: candidate.instrument,
          isHeld: candidate.isHeld,
          reviewRulesCount: reviewRules.length,
        },
      },
      async () => {
        const started = performance.now();
        let res: Response;
        try {
          res = await fetch(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${apiKey}`,
            },
            body: bodyJson,
            signal: AbortSignal.timeout(15_000),
          });
        } catch (error) {
          throw new ProviderRejectedError(`connect failed: ${String(error)}`, null, true);
        }

        if (!res.ok) {
          const errBody = await res.text();
          assertAccepted("dashscope", res.status, errBody);
        }

        const json = (await res.json()) as Record<string, unknown>;
        const usage = json.usage && typeof json.usage === "object"
          ? (json.usage as Record<string, unknown>)
          : null;
        return {
          response: { ...json, _latencyMs: Math.round(performance.now() - started) },
          requestId: typeof json.request_id === "string" ? json.request_id : res.headers.get("x-request-id"),
          usage,
          cost: null,
        };
      },
    );

    await completeReceipt(sql, receipt.receiptId);

    const json = (receipt.response ?? {}) as Record<string, unknown>;
    const answers = (json.answers ?? json.results ?? json) as Record<string, unknown>;
    const passParsed = parseNoulBool(answers.pass);
    const vetoParsed = parseNoulBool(answers.risk_veto);
    if (!passParsed || !vetoParsed) {
      console.warn(
        `[stock/jev] decision-model returned incomplete noul answers for ${candidate.instrument}, falling back to deterministic rules`,
      );
      return null;
    }

    const finalPass = passParsed.answer && !vetoParsed.answer;
    const yesProb = Number(passParsed.yesProb.toFixed(3));
    const echoedModel = typeof json.model === "string" && json.model.trim() ? json.model.trim() : modelName;

    return {
      modelUsed: echoedModel,
      protocol: "systemone_jev_noul",
      pass: passParsed.answer,
      riskVeto: vetoParsed.answer,
      yesProb,
      noProb: Number((1 - yesProb).toFixed(3)),
      verdict: finalPass ? "是" : "否",
    };
  } catch (err) {
    console.warn(
      `[stock/jev] decision-model (${modelName} @ ${endpoint}) failed for ${candidate.instrument}, falling back to deterministic rules:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/**
 * 批量执行百炼决策模型（decision-model）严格「是 / 否」二元判断：
 * 绝不生成分析文本、仓位或复盘，仅输出布尔判断与是/否概率，供后续规划层消费。
 */
export async function evaluateCandidatesWithQwenJev(opts: {
  businessDate: string;
  candidates: JevDecisionCandidateInput[];
  marketContext: Record<string, unknown>;
  attemptTag?: string;
}): Promise<Record<string, JevBinaryJudgment>> {
  const out: Record<string, JevBinaryJudgment> = {};
  if (opts.candidates.length === 0) return out;

  const reviewRules = Array.isArray(opts.marketContext.reviewInsights)
    ? (opts.marketContext.reviewInsights as unknown[]).map((x) => String(x)).filter(Boolean).slice(0, 6)
    : [];

  // 1. 调用阿里云百炼 System One 决策模型（decision-model，纯 noul 是/否原语）
  const endpoint = resolveSystemOneUrl();
  const apiKey = credential("models", "DASHSCOPE_API_KEY");
  const remaining: JevDecisionCandidateInput[] = [];

  if (config.modelCallsEnabled && endpoint && apiKey) {
    const modelName = await resolveDecisionModelName();
    for (const c of opts.candidates) {
      const nativeRes = await callDashScopeDecisionModel({
        businessDate: opts.businessDate,
        candidate: c,
        reviewRules,
        modelName,
        endpoint,
        apiKey,
        attemptTag: opts.attemptTag,
      });
      if (nativeRes) out[c.instrument] = nativeRes;
      else remaining.push(c);
    }
  } else {
    remaining.push(...opts.candidates);
  }

  // 2. 确定性兜底，确保每只候选都有完整的是/否裁决记录
  for (const c of remaining) {
    if (out[c.instrument]) continue;
    const hasRisk = c.riskFlags.length > 0;
    const pass = !hasRisk && c.quantRank <= 5;
    const yesProb = hasRisk ? 0.05 : pass ? 0.68 : 0.25;
    out[c.instrument] = {
      modelUsed: "deterministic-jev-fallback",
      protocol: "deterministic_fallback",
      pass,
      riskVeto: hasRisk,
      yesProb,
      noProb: Number((1 - yesProb).toFixed(3)),
      verdict: pass ? "是" : "否",
    };
  }

  return out;
}
