import crypto from "node:crypto";
import { z } from "zod";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { beijingDate } from "@aihot/contracts/time";
import { recordDecisionLog, syncDecisionOutcomesFromLedger } from "./investment-journal-service.ts";
import { runStockChatJson } from "./llm.ts";
import { fetchMarketSignals } from "./market-signals-fetcher.ts";
import { evaluateCandidatesWithQwenJev, type JevDecisionCandidateInput } from "./qwen-decision-client.ts";
import { runQuantCli } from "./quant-bridge.ts";
import { evaluateTradePlanRisk, persistRiskEvents, type RiskCheckCandidate } from "./risk-engine.ts";

export const TRADE_PLAN_PROMPT_VERSION = "stock-trade-plan-v1";

export interface TradePlanItem {
  instrument: string;
  code: string;
  stockName: string;
  sectorName: string;
  action: "BUY" | "SELL" | "HOLD";
  executionWindow: "MORNING_SELL" | "AFTERNOON_BUY";
  targetWeightPct: number;
  priceBand: string;
  rank: number | null;
  quantScore: number | null;
  downsideQ10: number | null;
  sentimentScore: number | null;
  rationale: string;
  invalidationRule: string;
  riskBlocked?: boolean;
}

const AgentTradePlanSchema = z.object({
  summary: z.string().min(8),
  market_regime: z.string().min(2),
  items: z.array(
    z.object({
      instrument: z.string().min(6),
      action: z.enum(["BUY", "SELL", "HOLD"]),
      target_weight_pct: z.number().min(0).max(100),
      price_band: z.string().default("按盘口五档分阶段限价"),
      rationale: z.string().min(4),
      invalidation_rule: z.string().min(4),
    }),
  ).default([]),
});

export class TradePlanStateError extends Error {
  readonly code = "conflict";
}

function allowedPrefixesFromEnv(): string[] {
  return (process.env.STOCK_QUANT_ALLOWED_PREFIXES || "SH60,SZ00")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

/**
 * 证据冻结型 Agent 交易计划生成器：
 * 1. 先从 PostgreSQL 冻结确定性 EvidenceBundle（量化融合 Top15、当前持仓、账户资金、股市日报温度/偏离度、盘面情绪）并计算 SHA-256；
 * 2. 若开启模型调用，受控调用 `stockTradePlan`（经由 paidRequest 预算回执）生成组合计划；否则使用确定性规则生成标准基线计划；
 * 3. TradePlanValidator 强校验：禁止大模型输出冻结候选池/持仓池之外的任何标的；
 * 4. 经由 L1–L4 四层确定性风控防火墙裁剪仓位并记录 `stock_risk_events`；
 * 5. 写入 `stock_trade_plans`（状态 `PENDING_REVIEW`，待管理员审批或由模拟盘消费）。
 */
export async function generateEvidenceFrozenTradePlan(opts: {
  businessDate?: string;
  generatedBy?: "schedule" | "admin" | "open-arena";
  attemptTag?: string;
} = {}) {
  const businessDate = opts.businessDate ?? beijingDate(Date.now());
  const executionMode = (process.env.STOCK_EXECUTION_MODE || "paper").toLowerCase();
  const accountKey = process.env.STOCK_TRADING_ACCOUNT_KEY || `${executionMode}:default`;

  const [acctRows, posRows, rankRows, dailyRows, liveSignals] = await Promise.all([
    sql<{
      account_key: string;
      execution_mode: string;
      initial_cash: number;
      available_cash: number;
      kill_switch_active: boolean;
      kill_switch_reason: string | null;
    }[]>`SELECT * FROM stock_trading_accounts WHERE account_key = ${accountKey} LIMIT 1`,
    sql<{
      instrument: string;
      stock_name: string;
      quantity: number;
      available_quantity: number;
      avg_cost: number;
      last_price: number;
      buy_date: string;
    }[]>`
      SELECT instrument, stock_name, quantity, available_quantity, avg_cost, last_price,
             to_char(buy_date, 'YYYY-MM-DD') AS buy_date
      FROM stock_trading_positions
      WHERE account_key = ${accountKey} AND quantity > 0
      ORDER BY buy_date ASC
    `,
    sql<{
      model_version_id: string;
      prediction_date: string;
      execution_date: string;
      instrument: string;
      stock_name: string;
      rank: number;
      score: number;
      expected_return: number;
      up_prob: number;
      downside_quantile: number;
      sentiment_score: number;
      sector_name: string;
      meta_json: Record<string, unknown>;
    }[]>`
      SELECT model_version_id, to_char(prediction_date, 'YYYY-MM-DD') AS prediction_date,
             to_char(execution_date, 'YYYY-MM-DD') AS execution_date,
             instrument, stock_name, rank, score, expected_return, up_prob,
             downside_quantile, sentiment_score, sector_name, meta_json
      FROM stock_prediction_ranks
      WHERE model_id = 'ENSEMBLE_FUSION'
        AND prediction_date = (SELECT max(prediction_date) FROM stock_prediction_ranks WHERE model_id = 'ENSEMBLE_FUSION')
      ORDER BY rank ASC
      LIMIT 20
    `,
    sql<{
      report_date: string;
      wind_direction: string;
      risk_appetite_score: number;
      xwlb_divergence_direction: string;
      xwlb_divergence_score: number;
    }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, wind_direction,
             risk_appetite_score, xwlb_divergence_direction, xwlb_divergence_score
      FROM stock_daily_editions
      ORDER BY report_date DESC
      LIMIT 1
    `,
    fetchMarketSignals().catch(() => null),
  ]);

  if (rankRows.length === 0) {
    throw new Error("WAITING_DATA：尚未生成横截面量化排名，请先运行量化流水线");
  }

  const account = acctRows[0] ?? {
    account_key: accountKey,
    execution_mode: executionMode,
    initial_cash: 100_000,
    available_cash: 100_000,
    kill_switch_active: false,
    kill_switch_reason: null,
  };
  const daily = dailyRows[0];
  const riskTemp = daily?.risk_appetite_score ?? 55;
  const breakRate = liveSignals?.sentiment.breakRate ?? 20;
  const dtCount = liveSignals?.sentiment.dtCount ?? 5;

  // Freeze immutable EvidenceBundle
  const evidence = {
    businessDate,
    predictionDate: rankRows[0]!.prediction_date,
    executionDate: rankRows[0]!.execution_date,
    modelVersionId: Number(rankRows[0]!.model_version_id),
    account: {
      accountKey: account.account_key,
      executionMode: account.execution_mode,
      availableCash: account.available_cash,
      killSwitchActive: account.kill_switch_active,
    },
    macro: {
      windDirection: daily?.wind_direction ?? "结构轮动",
      riskAppetiteScore: riskTemp,
      xwlbDivergenceDirection: daily?.xwlb_divergence_direction ?? "结构分化",
      xwlbDivergenceScore: daily?.xwlb_divergence_score ?? 0,
      breakRate,
      dtCount,
    },
    positions: posRows,
    topCandidates: rankRows.slice(0, 12).map((r) => ({
      instrument: r.instrument,
      stockName: r.stock_name,
      sectorName: r.sector_name,
      rank: r.rank,
      score: r.score,
      expectedReturn: r.expected_return,
      upProb: r.up_prob,
      downsideQuantile: r.downside_quantile,
      sentimentScore: r.sentiment_score,
      meta: r.meta_json,
    })),
  };

  const evidenceHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(evidence))
    .digest("hex")
    .slice(0, 16);
  const planId = `plan_${businessDate.replace(/-/g, "")}_${evidenceHash.slice(0, 8)}`;

  const allowedSet = new Set<string>([
    ...posRows.map((p) => p.instrument),
    ...rankRows.slice(0, 15).map((r) => r.instrument),
  ]);
  const rankByInst = new Map(rankRows.map((r) => [r.instrument, r]));
  const posByInst = new Map(posRows.map((p) => [p.instrument, p]));

  // Step 1: Qwen Jev (System One `decision-model-preview` or `qwen4-max` Jev-calibrated) structured probability evaluation
  const jevInputs: JevDecisionCandidateInput[] = [];
  const seenInst = new Set<string>();
  for (const p of posRows) {
    const r = rankByInst.get(p.instrument);
    const meta = r?.meta_json ?? {};
    const flags: string[] = [];
    if (meta.isSt) flags.push("ST");
    if (meta.riskOnlyVeto) flags.push("RISK_ONLY");
    if (Number(meta.recentLimitDowns10d ?? 0) > 2) flags.push("LIMIT_DOWN_FREQ");
    seenInst.add(p.instrument);
    jevInputs.push({
      instrument: p.instrument,
      stockName: r?.stock_name ?? p.stock_name,
      sectorName: r?.sector_name ?? "",
      quantRank: r?.rank ?? 999,
      quantScore: r?.score ?? 0,
      expectedReturn: r?.expected_return ?? 0,
      downsideQ10: r?.downside_quantile ?? -0.05,
      sentimentScore: r?.sentiment_score ?? 0,
      riskTemp,
      isHeld: true,
      riskFlags: flags,
    });
  }
  for (const r of rankRows.slice(0, 10)) {
    if (seenInst.has(r.instrument)) continue;
    const meta = r.meta_json ?? {};
    const flags: string[] = [];
    if (meta.isSt) flags.push("ST");
    if (meta.isStale) flags.push("STALE");
    if (meta.riskOnlyVeto) flags.push("RISK_ONLY");
    if (Number(meta.recentLimitDowns10d ?? 0) > 2) flags.push("LIMIT_DOWN_FREQ");
    seenInst.add(r.instrument);
    jevInputs.push({
      instrument: r.instrument,
      stockName: r.stock_name,
      sectorName: r.sector_name,
      quantRank: r.rank,
      quantScore: r.score,
      expectedReturn: r.expected_return,
      downsideQ10: r.downside_quantile,
      sentimentScore: r.sentiment_score,
      riskTemp,
      isHeld: false,
      riskFlags: flags,
    });
  }

  const jevMap = await evaluateCandidatesWithQwenJev({
    businessDate,
    candidates: jevInputs,
    marketContext: {
      riskTemp,
      windDirection: evidence.macro.windDirection,
      xwlbDivergenceDirection: evidence.macro.xwlbDivergenceDirection,
      xwlbDivergenceScore: evidence.macro.xwlbDivergenceScore,
      breakRate,
      dtCount,
      availableCash: account.available_cash,
      openPositions: posRows.length,
    },
    attemptTag: opts.attemptTag,
  });

  const jevGateModel = Object.values(jevMap)[0]?.modelUsed ?? "deterministic-jev-fallback";
  let planModelUsed = "deterministic-quant-v1";
  let rawSummary = "";
  let rawRegime = evidence.macro.windDirection;
  let draftItems: Array<{
    instrument: string;
    action: "BUY" | "SELL" | "HOLD";
    targetWeightPct: number;
    priceBand: string;
    rationale: string;
    invalidationRule: string;
  }> = [];

  if (config.modelCallsEnabled) {
    try {
      const promptSystem =
        "你是严谨的 A 股量化组合经理（由 DeepSeek 驱动）。Qwen Jev 门禁模型已完成每个标的的严格「是/否」二元准入判断；你负责结合冻结证据 EvidenceBundle 与 Qwen Jev 是/否结果，完成组合配置、仓位、限价带、分析理由与证伪条件设计。严禁编造列表之外的股票代码，只输出合法 JSON。";
      const promptUser = `请结合以下已冻结的【EvidenceBundle】与【Qwen Jev 是/否二元裁决】生成次日交易计划草案（输出 JSON）：
{
  "summary": "60字内核心执行概要（结合市场风险温度、联播偏离度、Qwen Jev 是/否门禁通过情况与量化融合 Top 候选）",
  "market_regime": "市场状态标签（如 进攻偏多 / 结构轮动 / 震荡控仓 / 冰点防御）",
  "items": [
    {
      "instrument": "必须严格来自持仓或 Top12 候选池（如 SH600519）",
      "action": "BUY | SELL | HOLD",
      "target_weight_pct": 25,
      "price_band": "盘口限价区间说明",
      "rationale": "结合 LightGBM/Ranking-LSTM 排名、下行风险分位、情感与板块共振的完整分析依据",
      "invalidation_rule": "明确的证伪或止损退仓条件"
    }
  ]
}
硬约束：
1. BUY 标的最多选 3 只，优先从 Qwen Jev 裁决为「是」（verdict="是" 且 riskVeto=false）的标的中挑选；严禁买入 isSt=true、riskOnlyVeto=true、Jev riskVeto=true 或近 10 日跌停 >2 次的标的；
2. 现有持仓若排名跌出前 5、Jev 裁决为「否」或达到最长持仓期应给出 SELL；仍在 Top5 内且 Jev 为「是」可给出 HOLD；
3. 单票 target_weight_pct <= 35，总仓位结合 riskAppetiteScore 合理克制。

【Qwen Jev 是/否二元裁决结果（仅含是/否与概率）】
${JSON.stringify(jevMap, null, 2)}

【EvidenceBundle】
${JSON.stringify(evidence, null, 2)}`;

      const llmRes = await runStockChatJson({
        capability: "stockTradePlan",
        purpose: "stock_trade_plan_generate",
        subject: `trade_plan:${businessDate}`,
        promptVersion: TRADE_PLAN_PROMPT_VERSION,
        system: promptSystem,
        user: promptUser,
        schema: AgentTradePlanSchema,
        maxTokens: 2400,
        temperature: 0.15,
        attemptTag: opts.attemptTag,
      });

      planModelUsed = llmRes.model;
      rawSummary = llmRes.data.summary;
      rawRegime = llmRes.data.market_regime;
      // TradePlanValidator: strictly reject any ticker outside frozen EvidenceBundle
      for (const it of llmRes.data.items) {
        const norm = it.instrument.trim().toUpperCase();
        if (!allowedSet.has(norm)) continue;
        draftItems.push({
          instrument: norm,
          action: it.action,
          targetWeightPct: it.target_weight_pct,
          priceBand: it.price_band,
          rationale: it.rationale,
          invalidationRule: it.invalidation_rule,
        });
      }
    } catch (err) {
      console.warn("[stock/trade-plan] LLM plan generation fell back to deterministic rules:", err instanceof Error ? err.message : String(err));
    }
  }

  // Deterministic fallback / supplement when LLM is disabled or produced empty valid items
  if (draftItems.length === 0) {
    rawRegime = riskTemp >= 60 ? "结构偏多" : riskTemp >= 40 ? "震荡轮动" : "防御控仓";
    // 1. Evaluate open positions for exit/hold
    for (const p of posRows) {
      const r = rankByInst.get(p.instrument);
      const keep = r && r.rank <= 5;
      draftItems.push({
        instrument: p.instrument,
        action: keep ? "HOLD" : "SELL",
        targetWeightPct: keep ? 30 : 0,
        priceBand: keep ? "继续持有观察" : "09:30–11:30 按五档时间紧迫度分批卖出",
        rationale: keep
          ? `最新融合排名 #${r!.rank} 位于 Top5 保留区，继续持有`
          : `排名跌出前 5 保留区（当前 ${r ? `#${r.rank}` : "榜外"}），触发 T+1 确定性退仓`,
        invalidationRule: "次日跌出 Top20 或触发 RISK_ONLY 负面公告立即清仓",
      });
    }
    // 2. Pick top 3 clean BUY candidates
    const prefixes = allowedPrefixesFromEnv();
    let buyAdded = 0;
    for (const r of rankRows) {
      if (buyAdded >= 3) break;
      if (posByInst.has(r.instrument)) continue;
      if (prefixes.length > 0 && !prefixes.some((p) => r.instrument.startsWith(p))) continue;
      const meta = r.meta_json || {};
      if (meta.isSt || meta.isStale || meta.riskOnlyVeto || Number(meta.recentLimitDowns10d ?? 0) > 2) continue;
      const closePx = Number(meta.close ?? 0);
      draftItems.push({
        instrument: r.instrument,
        action: "BUY",
        targetWeightPct: 28,
        priceBand: closePx > 0 ? `${(closePx * 0.985).toFixed(2)} ~ ${(closePx * 1.015).toFixed(2)}（14:00 五档动态限价）` : "14:00–15:00 五档限价",
        rationale: `融合排名 #${r.rank}（综合分 ${(r.score * 100).toFixed(1)}，预期 T+1 超额 ${(r.expected_return * 100).toFixed(2)}%，10% 下行分位 ${(r.downside_quantile * 100).toFixed(2)}%）`,
        invalidationRule: "跌出 Top20 观察区、持仓满 5 交易日或触发 L2 暴雷否决强制离场",
      });
      buyAdded++;
    }
    rawSummary = `基于 ${evidence.predictionDate} LightGBM×XGBoost×Ranking-LSTM 融合排名与风险温度 ${riskTemp}/100，生成 ${draftItems.length} 项确定性调仓计划。`;
  }

  // Run L1–L4 Deterministic Risk Firewall
  const riskCandidates: RiskCheckCandidate[] = draftItems.map((it) => {
    const r = rankByInst.get(it.instrument);
    const p = posByInst.get(it.instrument);
    const meta = r?.meta_json ?? {};
    return {
      instrument: it.instrument,
      stockName: r?.stock_name ?? p?.stock_name ?? it.instrument,
      sectorName: r?.sector_name ?? "",
      action: it.action,
      targetWeightPct: it.targetWeightPct,
      isSt: Boolean(meta.isSt),
      isStale: Boolean(meta.isStale),
      riskOnlyVeto: Boolean(meta.riskOnlyVeto),
      recentLimitDowns10d: Number(meta.recentLimitDowns10d ?? 0),
      downsideQuantile: r?.downside_quantile,
    };
  });

  const riskAudit = evaluateTradePlanRisk({
    businessDate,
    planId,
    macro: {
      riskAppetiteScore: riskTemp,
      breakRate,
      dtCount,
      killSwitchActive: Boolean(account.kill_switch_active),
      killSwitchReason: account.kill_switch_reason,
    },
    candidates: riskCandidates,
    allowedPrefixes: allowedPrefixesFromEnv(),
  });

  await persistRiskEvents(riskAudit.events);

  const blockedSet = new Set(riskAudit.blockedInstruments);
  const finalItems: TradePlanItem[] = draftItems.map((it) => {
    const r = rankByInst.get(it.instrument);
    const p = posByInst.get(it.instrument);
    const blocked = blockedSet.has(it.instrument);
    return {
      instrument: it.instrument,
      code: it.instrument.slice(2),
      stockName: r?.stock_name ?? p?.stock_name ?? it.instrument,
      sectorName: r?.sector_name ?? "",
      action: it.action,
      executionWindow: it.action === "SELL" ? "MORNING_SELL" : "AFTERNOON_BUY",
      targetWeightPct: blocked ? 0 : (riskAudit.cappedWeights[it.instrument] ?? it.targetWeightPct),
      priceBand: it.priceBand,
      rank: r?.rank ?? null,
      quantScore: r?.score ?? null,
      downsideQ10: r?.downside_quantile ?? null,
      sentimentScore: r?.sentiment_score ?? null,
      rationale: it.rationale,
      invalidationRule: it.invalidationRule,
      riskBlocked: blocked,
    };
  });

  const autoApprovePaper = executionMode === "paper" && process.env.STOCK_OPEN_PAPER_AUTO !== "false";
  const initialStatus = autoApprovePaper ? "AUTO_APPROVED" : "PENDING_REVIEW";

  const [saved] = await sql<{
    plan_id: string;
    business_date: string;
    execution_mode: string;
    status: string;
    evidence_hash: string;
    summary: string;
    market_regime: string;
    max_exposure_pct: number;
    items_json: TradePlanItem[];
    risk_audit_json: Record<string, unknown>;
    created_at: Date;
  }[]>`
    INSERT INTO stock_trade_plans (
      plan_id, business_date, execution_mode, status, model_version_id,
      evidence_hash, evidence_json, summary, market_regime, max_exposure_pct,
      items_json, risk_audit_json, generated_by, reviewed_by, review_note, reviewed_at, expires_at, updated_at
    )
    VALUES (
      ${planId}, ${businessDate}::date, ${executionMode}, ${initialStatus}, ${evidence.modelVersionId},
      ${evidenceHash}, ${sql.json(evidence as never)}, ${rawSummary.slice(0, 300)}, ${rawRegime},
      ${riskAudit.macroMaxExposurePct}, ${sql.json(finalItems as never)},
      ${sql.json({ ...riskAudit, modelUsed: planModelUsed, jevGateModel, jevDecisions: jevMap } as never)},
      ${opts.generatedBy ?? "schedule"},
      ${autoApprovePaper ? "system:open-paper-auto" : null},
      ${autoApprovePaper ? "开放式模拟验证自动放行（仍受 L1–L4 硬风控约束）" : null},
      ${autoApprovePaper ? sql`now()` : null},
      now() + interval '24 hours', now()
    )
    ON CONFLICT (plan_id) DO UPDATE SET
      status = CASE
        WHEN stock_trade_plans.status IN ('DRAFT', 'PENDING_REVIEW') AND EXCLUDED.status = 'AUTO_APPROVED'
          THEN EXCLUDED.status
        ELSE stock_trade_plans.status
      END,
      reviewed_by = CASE
        WHEN stock_trade_plans.status IN ('DRAFT', 'PENDING_REVIEW') AND EXCLUDED.status = 'AUTO_APPROVED'
          THEN EXCLUDED.reviewed_by
        ELSE stock_trade_plans.reviewed_by
      END,
      review_note = CASE
        WHEN stock_trade_plans.status IN ('DRAFT', 'PENDING_REVIEW') AND EXCLUDED.status = 'AUTO_APPROVED'
          THEN EXCLUDED.review_note
        ELSE stock_trade_plans.review_note
      END,
      reviewed_at = CASE
        WHEN stock_trade_plans.status IN ('DRAFT', 'PENDING_REVIEW') AND EXCLUDED.status = 'AUTO_APPROVED'
          THEN EXCLUDED.reviewed_at
        ELSE stock_trade_plans.reviewed_at
      END,
      summary = EXCLUDED.summary,
      market_regime = EXCLUDED.market_regime,
      max_exposure_pct = EXCLUDED.max_exposure_pct,
      items_json = EXCLUDED.items_json,
      risk_audit_json = EXCLUDED.risk_audit_json,
      updated_at = now()
    RETURNING plan_id, to_char(business_date, 'YYYY-MM-DD') AS business_date, execution_mode, status,
              evidence_hash, summary, market_regime, max_exposure_pct, items_json, risk_audit_json, created_at
  `;

  // Persist every single investment decision into stock_decision_logs for permanent study & review
  for (const it of finalItems) {
    const r = rankByInst.get(it.instrument);
    const jev = jevMap[it.instrument];
    const dType = it.riskBlocked
      ? "RISK_BLOCKED"
      : it.action === "BUY"
        ? "BUY_DECISION"
        : it.action === "SELL"
          ? "SELL_DECISION"
          : "HOLD_DECISION";
    await recordDecisionLog({
      decisionKey: `plan:${planId}:${it.instrument}:${it.action}`,
      businessDate,
      decisionType: dType,
      planId,
      instrument: it.instrument,
      stockName: it.stockName,
      sectorName: it.sectorName,
      action: it.riskBlocked ? "RISK_BLOCKED" : it.action,
      modelUsed: `${planModelUsed} + ${jev?.modelUsed ?? jevGateModel}`,
      jevDecision: (jev ?? {}) as unknown as Record<string, unknown>,
      quantRank: it.rank,
      quantScore: it.quantScore,
      sentimentScore: it.sentimentScore,
      riskTemp,
      evidence: {
        evidenceHash,
        macro: evidence.macro,
        targetWeightPct: it.targetWeightPct,
        priceBand: it.priceBand,
        invalidationRule: it.invalidationRule,
        candidateMeta: r?.meta_json ?? {},
      },
      reasoningMd: `${it.rationale}${jev ? `\n\n**Qwen Jev 是/否裁决**：${jev.verdict}（P(是)=${(jev.yesProb * 100).toFixed(0)}% · 风险否决=${jev.riskVeto ? "是" : "否"}）` : ""}\n\n**证伪条件**：${it.invalidationRule}`,
      riskVerdict: it.riskBlocked ? "BLOCK" : riskAudit.macroMaxExposurePct < 85 ? "CAP" : "ALLOW",
    });
  }

  return saved!;
}

export async function reviewTradePlan(opts: {
  planId: string;
  decision: "APPROVED" | "REJECTED";
  reviewedBy: string;
  note?: string;
}) {
  const [existing] = await sql<{ plan_id: string; status: string }[]>`
    SELECT plan_id, status FROM stock_trade_plans WHERE plan_id = ${opts.planId} LIMIT 1
  `;
  if (!existing) throw new Error("交易计划不存在");
  if (existing.status !== "PENDING_REVIEW" && existing.status !== "DRAFT" && existing.status !== "AUTO_APPROVED") {
    throw new TradePlanStateError(`当前状态为 ${existing.status}，无法重复复核`);
  }
  const [updated] = await sql`
    UPDATE stock_trade_plans
    SET status = ${opts.decision},
        reviewed_by = ${opts.reviewedBy},
        review_note = ${opts.note ?? null},
        reviewed_at = now(),
        updated_at = now()
    WHERE plan_id = ${opts.planId}
    RETURNING plan_id, to_char(business_date, 'YYYY-MM-DD') AS business_date, status, reviewed_by, review_note, reviewed_at
  `;
  return updated;
}

export async function executeTradePlanNow(opts: {
  planId: string;
  side: "BUY" | "SELL";
}) {
  const [plan] = await sql<{
    plan_id: string;
    status: string;
    items_json: TradePlanItem[];
  }[]>`
    SELECT plan_id, status, items_json FROM stock_trade_plans WHERE plan_id = ${opts.planId} LIMIT 1
  `;
  if (!plan) throw new Error("交易计划不存在");
  if (plan.status !== "APPROVED" && plan.status !== "AUTO_APPROVED" && plan.status !== "EXECUTING") {
    throw new TradePlanStateError(`仅允许执行已批准 (APPROVED/AUTO_APPROVED) 的交易计划，当前状态：${plan.status}`);
  }

  const prevStatus = plan.status;
  const activeItems = (plan.items_json || []).filter((i) => !i.riskBlocked && i.action === opts.side);
  await sql`UPDATE stock_trade_plans SET status = 'EXECUTING', updated_at = now() WHERE plan_id = ${opts.planId}`;

  try {
    const result = await runQuantCli<{ orders?: Array<Record<string, unknown>> }>([
      "execute",
      "--side",
      opts.side,
      "--plan-id",
      opts.planId,
      "--plan-items",
      JSON.stringify(activeItems),
    ]);
    await sql`UPDATE stock_trade_plans SET status = 'COMPLETED', updated_at = now() WHERE plan_id = ${opts.planId}`;

    // Record execution fills/rejections directly into stock_decision_logs for complete auditability
    for (const o of result.orders ?? []) {
      const inst = String(o.instrument ?? "");
      if (!inst) continue;
      await recordDecisionLog({
        decisionKey: `exec:${String(o.client_order_id ?? `${opts.planId}:${inst}:${opts.side}`)}`,
        businessDate: String(o.business_date ?? beijingDate(Date.now())),
        decisionType: "EXECUTION_RESULT",
        planId: opts.planId,
        clientOrderId: String(o.client_order_id ?? ""),
        instrument: inst,
        stockName: String(o.stock_name ?? inst),
        action: opts.side,
        modelUsed: "paper-five-level-executor",
        reasoningMd: `执行状态 **${String(o.status)}** · ${String(o.urgency_stage ?? "NORMAL")}/${String(o.price_level ?? "")} · 委托 ${String(o.quantity)} 股 @ ¥${String(o.price)}，成交 ${String(o.filled_quantity ?? 0)} 股 @ ¥${String(o.average_fill_price ?? 0)}（费用 ¥${String(o.fee_total ?? 0)}）${o.error_message ? ` · 原因：${String(o.error_message)}` : ""}`,
        riskVerdict: o.status === "REJECTED" ? "BLOCK" : "ALLOW",
        executionResult: o,
      });
    }
    await syncDecisionOutcomesFromLedger();
    return result;
  } catch (err) {
    await sql`UPDATE stock_trade_plans SET status = ${prevStatus}, updated_at = now() WHERE plan_id = ${opts.planId}`;
    throw err;
  }
}
