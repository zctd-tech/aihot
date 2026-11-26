import { z } from "zod";
import { config, credential } from "@aihot/backend/config";
import { runStockChatJson } from "./llm.ts";

/**
 * 阿里云百炼 Qwen Jev 二元决策门禁（严格只做「是 / 否」判断）：
 * - 职责边界：仅输出每个候选/持仓标的的「是 / 否」二元裁决（是否通过准入、是否触发一票否决）及校准概率；
 *   不写任何分析长文、不生成仓位/价格/复盘心得——其余全部工作交由 DeepSeek 处理。
 * - 双通道执行：
 *   1. 原生百炼 System One Jev（`decision-model-preview`，需配置 `DASHSCOPE_WORKSPACE_ID` / `DASHSCOPE_SYSTEMONE_URL`）：
 *      仅提交 `type: "noul"` 的严格是/否二元问题；
 *   2. 百炼 Qwen 同构兜底通道（`stockJevGate` 能力，默认 `qwen3.8-max` 非思考模式）：
 *      在 `decision-model-preview` 未开通时，输出同构纯布尔 `{ pass, risk_veto, yes_prob }`，绝不输出自由文本。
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
  protocol: "systemone_jev_noul" | "qwen_jev_noul_fallback" | "deterministic_fallback";
  pass: boolean;
  riskVeto: boolean;
  yesProb: number;
  noProb: number;
  verdict: "是" | "否";
}

const QwenJevBinaryBatchSchema = z.object({
  judgments: z.array(
    z.object({
      instrument: z.string().min(6),
      pass: z.boolean(),
      risk_veto: z.boolean().default(false),
      yes_prob: z.number().min(0).max(1).default(0.5),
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

function parseNoulBool(obj: Record<string, unknown>): { answer: boolean; yesProb: number } {
  const raw = obj.answer;
  const answer = raw === true || String(raw).toLowerCase() === "yes" || String(raw) === "是";
  const probs = (obj.probabilities ?? {}) as Record<string, number>;
  const yesProb = Number(probs.yes ?? probs.YES ?? probs.true ?? (answer ? 0.75 : 0.25));
  return {
    answer,
    yesProb: Math.max(0, Math.min(1, Number.isFinite(yesProb) ? yesProb : answer ? 0.75 : 0.25)),
  };
}

async function tryNativeSystemOneJevBinary(
  candidate: JevDecisionCandidateInput,
): Promise<JevBinaryJudgment | null> {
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
    const modelName = process.env.DASHSCOPE_JEV_MODEL?.trim() || "decision-model-preview";
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: modelName,
        state,
        questions: {
          pass: {
            type: "noul",
            instructions: candidate.isHeld
              ? "在当前量化排名与风险温度下，该持仓标的是否继续保留（是=保留，否=卖出）"
              : "在当前量化排名、下行分位与市场温度下，该候选标的是否通过买入准入判断（是=通过，否=不买）",
          },
          risk_veto: {
            type: "noul",
            instructions: "该标的是否存在应一票否决的高危风险（是=否决，否=无一票否决风险）",
          },
        },
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as Record<string, unknown>;
    const answers = (json.answers ?? json.results ?? json) as Record<string, Record<string, unknown>>;
    const passParsed = parseNoulBool(answers.pass ?? {});
    const vetoParsed = parseNoulBool(answers.risk_veto ?? {});
    const finalPass = passParsed.answer && !vetoParsed.answer;
    const yesProb = Number(passParsed.yesProb.toFixed(3));

    return {
      modelUsed: modelName,
      protocol: "systemone_jev_noul",
      pass: passParsed.answer,
      riskVeto: vetoParsed.answer,
      yesProb,
      noProb: Number((1 - yesProb).toFixed(3)),
      verdict: finalPass ? "是" : "否",
    };
  } catch {
    return null;
  }
}

/**
 * 批量执行 Qwen Jev 严格「是 / 否」二元判断：
 * 绝不生成分析文本、仓位或复盘，仅输出布尔判断与是/否概率，供后续 DeepSeek 规划层消费。
 */
export async function evaluateCandidatesWithQwenJev(opts: {
  businessDate: string;
  candidates: JevDecisionCandidateInput[];
  marketContext: Record<string, unknown>;
  attemptTag?: string;
}): Promise<Record<string, JevBinaryJudgment>> {
  const out: Record<string, JevBinaryJudgment> = {};
  if (opts.candidates.length === 0) return out;

  // 1. 优先尝试原生百炼 System One Jev（纯 noul 是/否原语）
  const remaining: JevDecisionCandidateInput[] = [];
  for (const c of opts.candidates) {
    const nativeRes = await tryNativeSystemOneJevBinary(c);
    if (nativeRes) out[c.instrument] = nativeRes;
    else remaining.push(c);
  }
  if (remaining.length === 0) return out;

  // 2. 降级调用 Qwen 专属二元门禁能力（stockJevGate），严格仅返回是/否布尔值与概率
  if (config.modelCallsEnabled) {
    try {
      const res = await runStockChatJson({
        capability: "stockJevGate",
        purpose: "stock_jev_binary_gate",
        subject: `jev_binary:${opts.businessDate}`,
        promptVersion: "stock-jev-binary-v2",
        system:
          "你是 Qwen Jev 是/否二元裁决器。你只做严格的布尔「是/否」判断（pass、risk_veto、yes_prob），严禁输出任何分析文字、理由、仓位或价格建议，只返回合法 JSON。",
        user: `请对下列每只标的仅做「是/否」判断（未持仓判断：是否通过买入准入；已持仓判断：是否继续保留），只输出 JSON：
{
  "judgments": [
    { "instrument": "SH600050", "pass": true, "risk_veto": false, "yes_prob": 0.68 }
  ]
}
判断原则：
- riskFlags 非空（ST/RISK_ONLY/LIMIT_DOWN_FREQ）必须 risk_veto=true 且 pass=false；
- 市场风险温度偏低或盈亏比/排名不足时应果断给 pass=false。

【市场上下文】
${JSON.stringify(opts.marketContext)}

【标的列表】
${JSON.stringify(remaining)}`,
        schema: QwenJevBinaryBatchSchema,
        maxTokens: 1200,
        temperature: 0.0,
        attemptTag: opts.attemptTag,
      });

      const modelLabel = `${res.model} (jev-yes/no)`;
      for (const j of res.data.judgments) {
        const inst = j.instrument.trim().toUpperCase();
        const finalPass = j.pass && !j.risk_veto;
        const yesProb = Number(Math.max(0, Math.min(1, j.yes_prob)).toFixed(3));
        out[inst] = {
          modelUsed: modelLabel,
          protocol: "qwen_jev_noul_fallback",
          pass: j.pass,
          riskVeto: j.risk_veto,
          yesProb,
          noProb: Number((1 - yesProb).toFixed(3)),
          verdict: finalPass ? "是" : "否",
        };
      }
    } catch (err) {
      console.warn("[stock/jev] Qwen Jev yes/no gate fell back to deterministic rules:", err instanceof Error ? err.message : String(err));
    }
  }

  // 3. 确定性兜底，确保每只候选都有完整的是/否裁决记录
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
