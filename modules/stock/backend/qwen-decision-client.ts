import { z } from "zod";
import { config, credential } from "@aihot/backend/config";
import { runStockChatJson } from "./llm.ts";

/**
 * 阿里云百炼 Qwen 投资决策引擎（双系统协同）：
 * 1. System One（Jev 决策模型 `decision-model-preview`）：
 *    若配置了百炼 SystemOne 端点（DASHSCOPE_SYSTEMONE_URL 或 DASHSCOPE_WORKSPACE_ID）且账号已开通预览权限，
 *    直接通过官方 System One 协议一次前向传播输出严格校准的动作选择、风险是非判断与信心评分概率分布。
 * 2. System Two 兜底与深度推演（Qwen 旗舰模型 `qwen4-max`）：
 *    当 `decision-model-preview` 尚未开通或返回 403/404 时，无缝降级为百炼 `qwen4-max` 执行同构 Jev 结构化概率决策，
 *    并保留可追溯的模型路由标记（`protocol` / `modelUsed`）。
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

export interface JevStructuredDecision {
  modelUsed: string;
  protocol: "systemone_jev" | "qwen_jev_compatible" | "deterministic_fallback";
  actionChoice: "BUY" | "HOLD" | "SELL" | "SKIP";
  riskVeto: boolean;
  convictionScore: number; // 1..5
  probabilities: {
    buy: number;
    hold: number;
    sell: number;
    skip: number;
  };
  confidence: number; // 0..1
  rationale: string;
}

const QwenJevBatchSchema = z.object({
  decisions: z.array(
    z.object({
      instrument: z.string().min(6),
      action_choice: z.enum(["BUY", "HOLD", "SELL", "SKIP"]),
      risk_veto: z.boolean().default(false),
      conviction_score: z.number().min(1).max(5).default(3),
      prob_buy: z.number().min(0).max(1).default(0.25),
      prob_hold: z.number().min(0).max(1).default(0.25),
      prob_sell: z.number().min(0).max(1).default(0.25),
      prob_skip: z.number().min(0).max(1).default(0.25),
      confidence: z.number().min(0).max(1).default(0.6),
      rationale: z.string().min(4),
    }),
  ).default([]),
});

function resolveSystemOneUrl(): string | null {
  const direct = process.env.DASHSCOPE_SYSTEMONE_URL?.trim();
  if (direct) return direct;
  const ws = process.env.DASHSCOPE_WORKSPACE_ID?.trim();
  if (ws) return `https://${ws}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone`;
  return null;
}

async function tryNativeSystemOneJev(
  candidate: JevDecisionCandidateInput,
): Promise<JevStructuredDecision | null> {
  const endpoint = resolveSystemOneUrl();
  const apiKey = credential("models", "DASHSCOPE_API_KEY");
  if (!endpoint || !apiKey) return null;

  const state = JSON.stringify({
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
  });

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: process.env.DASHSCOPE_JEV_MODEL?.trim() || "decision-model-preview",
        state,
        questions: {
          action_choice: {
            type: "choice",
            instructions: "结合 A 股 T+1 量化排名、下行风险与市场风险温度，判断该标的最优操作动作",
            criteria: {
              BUY: "高胜率与合理风报比，适合午后买入",
              HOLD: "已持仓且动量与排名仍在保留区，适合继续持有",
              SELL: "已持仓但跌出保留区或风险上升，适合早盘卖出",
              SKIP: "当前性价比不足或大盘环境偏弱，暂不介入",
            },
          },
          risk_veto: {
            type: "noul",
            instructions: "该标的是否存在应一票否决买入的高危风险",
          },
          conviction_level: {
            type: "score",
            criteria: ["极低", "偏低", "中性", "较高", "极高"],
          },
        },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as Record<string, unknown>;
    const answers = (json.answers ?? json.results ?? json) as Record<string, Record<string, unknown>>;
    const actionObj = answers.action_choice ?? {};
    const vetoObj = answers.risk_veto ?? {};
    const convObj = answers.conviction_level ?? {};

    const rawChoice = String(actionObj.answer ?? actionObj.choice ?? "SKIP").toUpperCase();
    const actionChoice = (["BUY", "HOLD", "SELL", "SKIP"].includes(rawChoice) ? rawChoice : "SKIP") as JevStructuredDecision["actionChoice"];
    const probs = (actionObj.probabilities ?? {}) as Record<string, number>;

    return {
      modelUsed: process.env.DASHSCOPE_JEV_MODEL?.trim() || "decision-model-preview",
      protocol: "systemone_jev",
      actionChoice,
      riskVeto: Boolean(vetoObj.answer === true || vetoObj.answer === "yes"),
      convictionScore: Math.max(1, Math.min(5, Number(convObj.score ?? convObj.answer ?? 3) || 3)),
      probabilities: {
        buy: Number(probs.BUY ?? (actionChoice === "BUY" ? 0.7 : 0.1)),
        hold: Number(probs.HOLD ?? (actionChoice === "HOLD" ? 0.7 : 0.1)),
        sell: Number(probs.SELL ?? (actionChoice === "SELL" ? 0.7 : 0.1)),
        skip: Number(probs.SKIP ?? (actionChoice === "SKIP" ? 0.7 : 0.1)),
      },
      confidence: Number(actionObj.confidence ?? 0.75),
      rationale: `百炼 SystemOne Jev 决策模型给出 ${actionChoice}（置信度 ${(Number(actionObj.confidence ?? 0.75) * 100).toFixed(0)}%）`,
    };
  } catch {
    return null;
  }
}

/**
 * 批量执行 Jev 风格结构化投资决策评估：
 * 优先尝试原生百炼 System One `decision-model-preview`，未开通时无缝切换至百炼 `qwen4-max` 同构校准评估。
 */
export async function evaluateCandidatesWithQwenJev(opts: {
  businessDate: string;
  candidates: JevDecisionCandidateInput[];
  marketContext: Record<string, unknown>;
  attemptTag?: string;
}): Promise<Record<string, JevStructuredDecision>> {
  const out: Record<string, JevStructuredDecision> = {};
  if (opts.candidates.length === 0) return out;

  // 1. Try native DashScope System One Jev if workspace URL is configured
  const remaining: JevDecisionCandidateInput[] = [];
  for (const c of opts.candidates) {
    const nativeRes = await tryNativeSystemOneJev(c);
    if (nativeRes) out[c.instrument] = nativeRes;
    else remaining.push(c);
  }
  if (remaining.length === 0) return out;

  // 2. Fallback to Qwen flagship (`qwen4-max` via DashScope) emitting Jev-calibrated System-1 probability judgments
  if (config.modelCallsEnabled) {
    try {
      const res = await runStockChatJson({
        capability: "stockTradePlan",
        purpose: "stock_jev_decision_eval",
        subject: `jev_eval:${opts.businessDate}`,
        promptVersion: "stock-jev-eval-v1",
        system:
          "你是基于 Qwen 架构的 A 股结构化投资决策模型（Jev/System-1 校准风格）。你必须严格依据输入的量化排名、10%下行分位、点时情感与市场温度输出客观概率分布与明确决策理由，严禁编造输入之外的标的，只输出合法 JSON。",
        user: `请对以下候选与持仓标的逐一输出 Jev 结构化决策（动作选择、风险否决、1-5 信心评分、四类动作校准概率分布与核心判断依据）：
{
  "decisions": [
    {
      "instrument": "SH600050",
      "action_choice": "BUY | HOLD | SELL | SKIP",
      "risk_veto": false,
      "conviction_score": 4,
      "prob_buy": 0.62,
      "prob_hold": 0.18,
      "prob_sell": 0.05,
      "prob_skip": 0.15,
      "confidence": 0.74,
      "rationale": "简洁具体的量化+情感+风控决策依据（30-70字）"
    }
  ]
}

【宏观与账户上下文】
${JSON.stringify(opts.marketContext, null, 2)}

【待评估标的列表】
${JSON.stringify(remaining, null, 2)}`,
        schema: QwenJevBatchSchema,
        maxTokens: 2600,
        temperature: 0.1,
        attemptTag: opts.attemptTag,
      });

      const modelLabel = `${res.model} (qwen-jev)`;
      for (const d of res.data.decisions) {
        const inst = d.instrument.trim().toUpperCase();
        out[inst] = {
          modelUsed: modelLabel,
          protocol: "qwen_jev_compatible",
          actionChoice: d.action_choice,
          riskVeto: d.risk_veto,
          convictionScore: d.conviction_score,
          probabilities: {
            buy: Number(d.prob_buy.toFixed(3)),
            hold: Number(d.prob_hold.toFixed(3)),
            sell: Number(d.prob_sell.toFixed(3)),
            skip: Number(d.prob_skip.toFixed(3)),
          },
          confidence: Number(d.confidence.toFixed(3)),
          rationale: d.rationale,
        };
      }
    } catch (err) {
      console.warn("[stock/jev] Qwen Jev evaluation fell back to deterministic rules:", err instanceof Error ? err.message : String(err));
    }
  }

  // 3. Ensure every candidate has a deterministic fallback record if model skipped it
  for (const c of remaining) {
    if (out[c.instrument]) continue;
    const hasRisk = c.riskFlags.length > 0;
    const actionChoice: JevStructuredDecision["actionChoice"] = hasRisk
      ? c.isHeld ? "SELL" : "SKIP"
      : c.isHeld
        ? c.quantRank <= 5 ? "HOLD" : "SELL"
        : c.quantRank <= 5 ? "BUY" : "SKIP";
    out[c.instrument] = {
      modelUsed: "deterministic-jev-fallback",
      protocol: "deterministic_fallback",
      actionChoice,
      riskVeto: hasRisk,
      convictionScore: hasRisk ? 1 : c.quantRank <= 3 ? 4 : 3,
      probabilities: {
        buy: actionChoice === "BUY" ? 0.65 : 0.1,
        hold: actionChoice === "HOLD" ? 0.65 : 0.1,
        sell: actionChoice === "SELL" ? 0.65 : 0.1,
        skip: actionChoice === "SKIP" ? 0.65 : 0.1,
      },
      confidence: 0.65,
      rationale: hasRisk
        ? `命中风控标记（${c.riskFlags.join(",")}），判定 ${actionChoice}`
        : `量化融合排名 #${c.quantRank}（评分 ${(c.quantScore * 100).toFixed(1)}），判定 ${actionChoice}`,
    };
  }
  return out;
}
