import { freezeForPlan, observationFor, observationNote, readPaperSources } from "./paper-funds.ts";
import { acquireStockTaskLock } from "./stock-task-lock.ts";
import { getNextConfirmedTradingDate, getPreviousConfirmedTradingDate, isConfirmedTradingDay } from "./trading-calendar.ts";
import crypto from "node:crypto";
import { z } from "zod";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { BEIJING_TIMEZONE, beijingDate, beijingTime } from "@aihot/contracts/time";
import {
  recordDecisionExecutionResult,
  recordDecisionLog,
  syncDecisionOutcomesFromLedger,
} from "./investment-journal-service.ts";
import { runStockChatJson } from "./llm.ts";
import { fetchMacroRadar } from "./macro-fetcher.ts";
import { getReportMarketSignals } from "./market-signals-fetcher.ts";
import { getTrackingDashboardData, syncTrackedStocksFromPortfolio, type TrackingWatchView } from "./position-tracking-service.ts";
import { evaluateCandidatesWithQwenJev, type JevBinaryJudgment, type JevDecisionCandidateInput } from "./qwen-decision-client.ts";
import { runQuantCli } from "./quant-bridge.ts";
import { evaluateTradePlanRisk, persistRiskEvents, type RiskCheckCandidate } from "./risk-engine.ts";
import { fetchRiskRadar } from "./risk-radar-fetcher.ts";
import { enrichMarketSignalsWithXwlb } from "./resonance-matcher.ts";
import { getSectorRanking } from "./sector-service.ts";
import { STANDARD_SECTORS } from "./sectors-seed.ts";
import {
  listDistilledInsights,
  recordDistilledInsightsApplied,
  selectRelevantInsights,
  type DistilledInsightView,
} from "./review-insights-service.ts";

export const TRADE_PLAN_PROMPT_VERSION = "stock-trade-plan-v5";

/** 强买入 / 强卖出信号门槛（0–100，宁缺毋滥；达标才允许开仓或平仓） */
export const STRONG_BUY_SIGNAL_THRESHOLD = Number(process.env.STOCK_STRONG_BUY_THRESHOLD || 72);
export const STRONG_SELL_SIGNAL_THRESHOLD = Number(process.env.STOCK_STRONG_SELL_THRESHOLD || 72);

export function activeTradingAccount(): { executionMode: string; accountKey: string } {
  const executionMode = (process.env.STOCK_EXECUTION_MODE || "paper").toLowerCase();
  const accountKey = process.env.STOCK_TRADING_ACCOUNT_KEY || `${executionMode}:default`;
  return { executionMode, accountKey };
}

export interface TradePlanItem {
  instrument: string;
  code: string;
  stockName: string;
  sectorName: string;
  action: "BUY" | "SELL" | "HOLD";
  executionWindow: "INTRADAY_SELL" | "INTRADAY_BUY" | "HOLD_WATCH" | "MORNING_SELL" | "AFTERNOON_BUY";
  targetWeightPct: number;
  priceBand: string;
  rank: number | null;
  quantScore: number | null;
  downsideQ10: number | null;
  sentimentScore: number | null;
  signalScore?: number | null;
  signalLevel?: "STRONG_BUY" | "STRONG_SELL" | "HOLD_TRACK" | "FILTERED";
  signalReasons?: string[];
  rationale: string;
  invalidationRule: string;
  riskBlocked?: boolean;
}

export interface SignalEvaluation {
  instrument: string;
  signalScore: number;
  triggered: boolean;
  level: "STRONG_BUY" | "STRONG_SELL" | "HOLD_TRACK" | "FILTERED";
  reasons: string[];
}

const AgentTradePlanSchema = z.object({
  summary: z.string().min(8),
  market_regime: z.string().min(2),
  applied_insight_keys: z.array(z.string()).default([]),
  review_insight_note: z.string().default(""),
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
 * 强买入信号确定性评分（0–100）：
 * 只有多维度共振（量化头部排名 + 二元准入高置信度 + 板块/联播/研报催化 + 零雷区）全部达标，才认定为“非常强烈的买入信号”。
 */
export function evaluateStrongBuySignal(opts: {
  instrument: string;
  rank: number;
  score: number;
  expectedReturn: number;
  sentimentScore: number;
  riskTemp: number;
  riskFlags: string[];
  jev?: JevBinaryJudgment;
  sectorResonanceScore: number;
  xwlbSectorHits: number;
  reportMentioned: boolean;
  sectorMainNetYi: number | null;
}): SignalEvaluation {
  const reasons: string[] = [];
  if (opts.riskFlags.length > 0) {
    return {
      instrument: opts.instrument,
      signalScore: 0,
      triggered: false,
      level: "FILTERED",
      reasons: [`命中风控雷区(${opts.riskFlags.join("/")})`],
    };
  }

  let pts = 0;

  // 1. 量化横截面强度（满分 35）
  if (opts.rank <= 3) {
    pts += 24;
    reasons.push(`量化融合排名 #${opts.rank}`);
  } else if (opts.rank <= 5) {
    pts += 19;
    reasons.push(`量化融合排名 #${opts.rank}`);
  } else if (opts.rank <= 8) {
    pts += 12;
  } else {
    pts += 5;
  }
  if (opts.score >= 0.8) pts += 7;
  else if (opts.score >= 0.7) pts += 4;
  if (opts.expectedReturn > 0.005) pts += 4;

  // 2. 二元准入裁决强度（满分 32；未通过或置信度不足直接阻断强买）
  const jevPass = Boolean(opts.jev?.pass && !opts.jev?.riskVeto);
  const yesProb = opts.jev?.yesProb ?? 0;
  if (jevPass && yesProb >= 0.78) {
    pts += 32;
    reasons.push(`AI 准入强通过(${(yesProb * 100).toFixed(0)}%)`);
  } else if (jevPass && yesProb >= 0.65) {
    pts += 26;
    reasons.push(`AI 准入高置信通过(${(yesProb * 100).toFixed(0)}%)`);
  } else if (jevPass && yesProb >= 0.55) {
    pts += 16;
  } else {
    reasons.push(`AI 准入未达强信号(${opts.jev ? `${opts.jev.verdict}/${(yesProb * 100).toFixed(0)}%` : "缺失"})`);
  }

  // 3. 板块资金与《新闻联播》政策共振（满分 20）
  if (opts.sectorResonanceScore >= 60) {
    pts += 12;
    reasons.push("板块政策×资金共振");
  } else if (opts.sectorMainNetYi !== null && opts.sectorMainNetYi >= 5) {
    pts += 8;
    reasons.push(`板块主力净流入 ${opts.sectorMainNetYi.toFixed(1)}亿`);
  }
  if (opts.xwlbSectorHits >= 2) {
    pts += 8;
    reasons.push(`近7日新闻联播板块催化(${opts.xwlbSectorHits}次)`);
  } else if (opts.xwlbSectorHits === 1) {
    pts += 5;
    reasons.push("新闻联播政策提及");
  }

  // 4. 投资洞察 / 研报点名 / 新闻情绪（满分 13）
  if (opts.reportMentioned) {
    pts += 7;
    reasons.push("近期股市研报重点提及");
  }
  if (opts.sentimentScore >= 0.15) {
    pts += 6;
    reasons.push(`情绪偏强(+${opts.sentimentScore.toFixed(2)})`);
  } else if (opts.sentimentScore >= 0.03) {
    pts += 3;
  }

  // 5. 市场冰点惩罚：风险温度 < 25 时提高强买难度，避免逆势接飞刀
  if (opts.riskTemp < 20) {
    pts -= 15;
    reasons.push(`市场极度冰点(温度${opts.riskTemp})严控开仓`);
  } else if (opts.riskTemp < 30) {
    pts -= 6;
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(pts)));
  const triggered =
    jevPass &&
    yesProb >= 0.65 &&
    opts.rank <= 6 &&
    opts.expectedReturn >= 0 &&
    finalScore >= STRONG_BUY_SIGNAL_THRESHOLD;

  return {
    instrument: opts.instrument,
    signalScore: finalScore,
    triggered,
    level: triggered ? "STRONG_BUY" : "FILTERED",
    reasons,
  };
}

/**
 * 强卖出信号确定性评分（0–100）：
 * 持仓股不再因为小幅排名波动就盲目卖出；只有触发高危风控、硬止损、长期跟踪逻辑证伪、或深度转弱形成强烈卖出信号时才果断离场。
 */
export function evaluateStrongSellSignal(opts: {
  instrument: string;
  rank: number | null;
  sentimentScore: number;
  pnlPct: number | null;
  riskFlags: string[];
  jev?: JevBinaryJudgment;
  tracking?: TrackingWatchView;
  sectorMainNetYi: number | null;
}): SignalEvaluation {
  const reasons: string[] = [];

  // 硬风控暴雷一票否决 -> 立即强卖
  if (opts.riskFlags.length > 0) {
    return {
      instrument: opts.instrument,
      signalScore: 96,
      triggered: true,
      level: "STRONG_SELL",
      reasons: [`触发硬风控雷区(${opts.riskFlags.join("/")})，必须清仓避险`],
    };
  }

  // 硬止损线保护 -> 立即强卖
  if (opts.pnlPct !== null && opts.pnlPct <= -7) {
    return {
      instrument: opts.instrument,
      signalScore: 90,
      triggered: true,
      level: "STRONG_SELL",
      reasons: [`持仓浮亏 ${opts.pnlPct.toFixed(2)}% 触发 -7% 硬止损保护线`],
    };
  }

  // 长期跟踪已确认逻辑证伪（STRONG_SELL 高分且亏损扩大或 ≥80 分）-> 不允许被短期量化排名掩盖
  if (
    opts.tracking?.latestStance === "STRONG_SELL" &&
    ((opts.tracking.latestSignalScore ?? 0) >= 80 || (opts.pnlPct !== null && opts.pnlPct <= -5))
  ) {
    return {
      instrument: opts.instrument,
      signalScore: Math.max(85, Math.round(opts.tracking.latestSignalScore ?? 85)),
      triggered: true,
      level: "STRONG_SELL",
      reasons: [`长期跟踪确认 STRONG_SELL(${opts.tracking.latestSignalScore ?? 85}分)：${opts.tracking.latestSummary.slice(0, 32)}`],
    };
  }

  let pts = 0;

  // 1. 长期跟踪分析结论（融合板块、联播、投资洞察、复盘）
  if (opts.tracking?.latestStance === "STRONG_SELL") {
    pts += 48;
    reasons.push(`长期跟踪研判逻辑证伪(${opts.tracking.latestSummary.slice(0, 28)})`);
  } else if (opts.tracking?.latestStance === "WARN_EXIT") {
    pts += 24;
    reasons.push("长期跟踪发出减仓/离场预警");
  } else if (opts.tracking?.latestStance === "STRONG_HOLD") {
    pts -= 12;
    reasons.push("长期跟踪逻辑持续强化");
  }

  // 2. 二元准入裁决（是否继续保留）
  const jevDeny = opts.jev ? !opts.jev.pass || opts.jev.riskVeto : false;
  const yesProb = opts.jev?.yesProb ?? 0.5;
  if (opts.jev?.riskVeto) {
    pts += 50;
    reasons.push("AI 准入触发风险一票否决");
  } else if (jevDeny && yesProb <= 0.3) {
    pts += 32;
    reasons.push(`AI 准入强烈建议离场(保留概率 ${(yesProb * 100).toFixed(0)}%)`);
  } else if (jevDeny && yesProb <= 0.45) {
    pts += 18;
    reasons.push(`AI 准入偏向离场(${(yesProb * 100).toFixed(0)}%)`);
  }

  // 3. 量化排名与情绪深度转弱
  if (opts.rank === null || opts.rank > 18) {
    pts += 24;
    reasons.push(`量化排名跌出前 18 观察区(${opts.rank ? `#${opts.rank}` : "榜外"})`);
  } else if (opts.rank > 12) {
    pts += 14;
    reasons.push(`量化排名走弱至 #${opts.rank}`);
  }
  if (opts.sentimentScore <= -0.15) {
    pts += 12;
    reasons.push(`舆情显著转空(${opts.sentimentScore.toFixed(2)})`);
  }

  // 4. 板块资金大幅流出或高位止盈兑现
  if (opts.sectorMainNetYi !== null && opts.sectorMainNetYi <= -8) {
    pts += 10;
    reasons.push(`所属板块主力净流出 ${opts.sectorMainNetYi.toFixed(1)}亿`);
  }
  if (opts.pnlPct !== null && opts.pnlPct >= 12 && (opts.rank === null || opts.rank > 10)) {
    pts += 26;
    reasons.push(`累计浮盈 +${opts.pnlPct.toFixed(2)}% 且动能转弱，触发止盈保护`);
  }

  const finalScore = Math.max(0, Math.min(100, Math.round(pts)));
  const triggered = finalScore >= STRONG_SELL_SIGNAL_THRESHOLD;

  return {
    instrument: opts.instrument,
    signalScore: finalScore,
    triggered,
    level: triggered ? "STRONG_SELL" : "HOLD_TRACK",
    reasons: reasons.length > 0 ? reasons : ["未出现强烈卖出信号，继续持有并长期跟踪"],
  };
}

/**
 * 强信号驱动的证据冻结型 AI 交易计划生成器：
 * 1. 从 PostgreSQL 冻结确定性 EvidenceBundle（量化融合 Top20、持仓、股市日报投资洞察、新闻联播、近期复盘教训、板块资金共振、长期跟踪档案）并计算 SHA-256；
 * 2. 结合二元准入裁决与多维强信号门禁，分别计算每只候选的「强买入信号分」与每只持仓的「强卖出信号分」；
 * 3. 严格贯彻「宁缺毋滥」：仅允许对达到强买入阈值的标的开仓、仅对达到强卖出阈值的持仓卖出；若当日无强信号则明确空仓观望或继续持有跟踪；
 * 4. 经由 L1–L4 四层确定性风控防火墙裁剪仓位并记录 `stock_risk_events`；
 * 5. 写入 `stock_trade_plans` 与永久决策档案 `stock_decision_logs`。
 */
export async function generateEvidenceFrozenTradePlan(opts: {
  businessDate?: string;
  generatedBy?: "schedule" | "admin" | "open-arena";
  attemptTag?: string;
} = {}) {
  const businessDate = opts.businessDate ?? beijingDate(Date.now());
  const targetExecutionDate = opts.generatedBy === "schedule" ? await getNextConfirmedTradingDate(businessDate) : null;
  if (opts.generatedBy === "schedule" && !targetExecutionDate) throw new Error("无法确认计划的下一交易日");
  const { executionMode, accountKey } = activeTradingAccount();

  const [
    acctRows,
    posRows,
    rankRows,
    dailyRows,
    rawSignals,
    rank7d,
    rank1d,
    riskRadar,
    macroRadar,
    xwlbDays,
    xwlbMentions,
    recentReviews,
    distilledInsights,
    recentReports,
    trackingData,
    realizedRows,
    riskVetoRows,
  ] = await Promise.all([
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
      WITH target_run AS (
        SELECT r2.prediction_date, r2.model_version_id
        FROM stock_prediction_ranks r2
        JOIN stock_model_versions mv ON mv.id = r2.model_version_id
        WHERE r2.model_id = 'ENSEMBLE_FUSION'
          AND r2.prediction_date = (
            SELECT max(prediction_date)
            FROM stock_prediction_ranks
            WHERE model_id = 'ENSEMBLE_FUSION' AND prediction_date <= ${businessDate}::date
          )
        ORDER BY mv.created_at DESC, mv.id DESC
        LIMIT 1
      )
      SELECT r.model_version_id, to_char(r.prediction_date, 'YYYY-MM-DD') AS prediction_date,
             to_char(r.execution_date, 'YYYY-MM-DD') AS execution_date,
             r.instrument, r.stock_name, r.rank, r.score, r.expected_return, r.up_prob,
             r.downside_quantile, r.sentiment_score, r.sector_name, r.meta_json
      FROM stock_prediction_ranks r
      JOIN target_run tr ON tr.prediction_date = r.prediction_date AND tr.model_version_id = r.model_version_id
      WHERE r.model_id = 'ENSEMBLE_FUSION'
        AND (r.rank <= 20 OR EXISTS (
          SELECT 1 FROM stock_trading_positions p
          WHERE p.account_key = ${accountKey} AND p.quantity > 0 AND p.instrument = r.instrument
        ))
      ORDER BY r.rank ASC
    `,
    sql<{
      report_date: string;
      title: string;
      lead_paragraph: string;
      wind_direction: string;
      risk_appetite_score: number;
      market_snapshot_json: { sentiment?: { breakRate?: number; dtCount?: number } };
      xwlb_divergence_direction: string;
      xwlb_divergence_score: number;
    }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, title, lead_paragraph,
             wind_direction, risk_appetite_score, market_snapshot_json, xwlb_divergence_direction, xwlb_divergence_score
      FROM stock_daily_editions
      WHERE is_trading_day AND report_date <= ${businessDate}::date
      ORDER BY report_date DESC
      LIMIT 1
    `,
    getReportMarketSignals(businessDate, "daily"),
    getSectorRanking("7d", businessDate).catch(() => ({ window: "7d" as const, startDate: "", endDate: "", items: [] })),
    getSectorRanking("1d", businessDate).catch(() => ({ window: "1d" as const, startDate: "", endDate: "", items: [] })),
    fetchRiskRadar({ waitForFresh: false }).catch(() => null),
    fetchMacroRadar({ waitForFresh: false }).catch(() => null),
    sql<{ report_date: string; summary: string; market_mood: string }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, summary, market_mood
      FROM stock_xwlb_days
      WHERE status = 'done' AND report_date <= ${businessDate}::date
      ORDER BY report_date DESC
      LIMIT 2
    `,
    sql<{ sector_name: string; cnt: string }[]>`
      SELECT s.name AS sector_name, count(*)::text AS cnt
      FROM stock_sector_mentions m
      JOIN stock_sectors s ON s.slug = m.sector_slug
      WHERE m.report_date >= (${businessDate}::date - interval '7 days')
        AND m.report_date <= ${businessDate}::date AND m.direction <> '利空'
      GROUP BY s.name
    `,
    sql<{ review_date: string; headline: string; insights_md: string; lessons_json: unknown[]; next_day_focus_json: string[] }[]>`
      SELECT to_char(review_date, 'YYYY-MM-DD') AS review_date, headline, insights_md, lessons_json, next_day_focus_json
      FROM stock_investment_reviews
      WHERE review_date <= ${businessDate}::date
      ORDER BY review_date DESC
      LIMIT 2
    `,
    listDistilledInsights({ status: "ACTIVE", limit: 12 }).catch(() => [] as DistilledInsightView[]),
    sql<{ report_date: string; slot: string; stocks_json: Array<Record<string, unknown>> }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, slot, stocks_json
      FROM stock_reports
      WHERE report_date BETWEEN (${businessDate}::date - 3) AND ${businessDate}::date
      ORDER BY report_date DESC, id DESC
      LIMIT 6
    `,
    getTrackingDashboardData().catch(() => ({
      holding: [] as TrackingWatchView[],
      postSell: [] as TrackingWatchView[],
      stats: { holdingCount: 0, postSellCount: 0, strongSellAlerts: 0, validatedExits: 0, missedExits: 0 },
    })),
    sql<{ gross_profit: number; buy_fee: number; sell_fee: number }[]>`
      SELECT gross_profit, buy_fee, sell_fee
      FROM stock_realized_trades
      WHERE account_key = ${accountKey} AND sell_date BETWEEN (COALESCE(${targetExecutionDate}::date, ${businessDate}::date) - 6) AND ${businessDate}::date
      ORDER BY sell_date DESC, created_at DESC
      LIMIT 30
    `,
    sql<{ instrument: string }[]>`
      SELECT DISTINCT unnest(instruments) AS instrument FROM stock_event_facts
      WHERE event_role = 'RISK_ONLY'
        AND published_at > ((${businessDate}::date + 1)::timestamp AT TIME ZONE ${BEIJING_TIMEZONE}) - interval '72 hours'
        AND published_at <= LEAST(now(), (${businessDate}::date + 1)::timestamp AT TIME ZONE ${BEIJING_TIMEZONE})
    `,
  ]);

  if (rankRows.length === 0) {
    throw new Error("WAITING_DATA：尚未生成横截面量化排名，请先运行量化流水线");
  }

  const activeRiskVetoes = new Set(riskVetoRows.map((row) => row.instrument));
  const account = acctRows[0] ?? {
    account_key: accountKey,
    execution_mode: executionMode,
    initial_cash: 100_000,
    available_cash: 100_000,
    kill_switch_active: false,
    kill_switch_reason: null,
  };
  const trackingByInst = new Map<string, TrackingWatchView>();
  for (const w of trackingData.holding) trackingByInst.set(w.instrument, w);
  for (const w of trackingData.postSell) {
    if (!trackingByInst.has(w.instrument)) trackingByInst.set(w.instrument, w);
  }
  const positionValue = (p: (typeof posRows)[number]) => {
    const livePx = trackingByInst.get(p.instrument)?.lastPrice;
    const px = livePx && livePx > 0 ? livePx : (p.last_price > 0 ? p.last_price : p.avg_cost);
    return px * p.quantity;
  };
  const marketValue = posRows.reduce((total, p) => total + positionValue(p), 0);
  const totalEquity = Math.max(1, account.available_cash + marketValue);
  const currentExposurePct = Number(((marketValue / totalEquity) * 100).toFixed(2));
  const cashCushionPct = Number(((account.available_cash / totalEquity) * 100).toFixed(2));
  const realizedGross = realizedRows.reduce((acc, r) => acc + Number(r.gross_profit || 0), 0);
  const realizedFees = realizedRows.reduce((acc, r) => acc + Number(r.buy_fee || 0) + Number(r.sell_fee || 0), 0);
  const feeToGrossRatio =
    realizedRows.length >= 3
      ? realizedGross > 0
        ? Number((realizedFees / realizedGross).toFixed(4))
        : realizedFees > 0
          ? 99
          : 0
      : null;

  const liveSignals =
    rawSignals && !rawSignals.degraded && rawSignals.date === businessDate
      ? {
          ...enrichMarketSignalsWithXwlb({
            signals: rawSignals,
            allSectors: STANDARD_SECTORS,
            rank7d: rank7d.items,
            rank1d: rank1d.items,
            focusStocks: [],
          }),
          // Preserve full 30-row flow lists for per-sector mainNetYi lookup (enrich slices to 12).
          industryFlows: rawSignals.industryFlows,
          conceptFlows: rawSignals.conceptFlows,
        }
      : rawSignals;

  const daily = dailyRows[0];
  const riskTemp = daily?.risk_appetite_score ?? 55;
  const marketSentiment = daily?.report_date === businessDate ? daily.market_snapshot_json?.sentiment : null;
  const liveSentiment = liveSignals?.date === businessDate && !liveSignals.degraded ? liveSignals.sentiment : null;
  const breakRate = marketSentiment?.breakRate ?? liveSentiment?.breakRate ?? 20;
  const dtCount = marketSentiment?.dtCount ?? liveSentiment?.dtCount ?? 5;

  // 构建板块政策催化与研报点名索引
  const xwlbHitsBySector = new Map(xwlbMentions.map((x) => [x.sector_name, Number(x.cnt)]));
  const reportMentionedCodes = new Set<string>();
  for (const rep of recentReports) {
    for (const p of Array.isArray(rep.stocks_json) ? rep.stocks_json : []) {
      const c = String(p.code ?? "").replace(/\D/g, "");
      if (c.length === 6) reportMentionedCodes.add(c);
    }
  }

  const findBySectorName = <T extends { name: string }>(items: readonly T[] | undefined, target: string): T | undefined => {
    if (!items || !target) return undefined;
    return (
      items.find((item) => item.name === target) ??
      items.find((item) => item.name.includes(target) || target.includes(item.name))
    );
  };

  const lookupSectorSignals = (sectorName: string) => {
    if (!sectorName) return { resonanceScore: 0, xwlbHits: 0, mainNetYi: null as number | null };
    let xwlbHits = xwlbHitsBySector.get(sectorName) ?? 0;
    if (xwlbHits === 0) {
      for (const [sec, cnt] of xwlbHitsBySector.entries()) {
        if (sec.includes(sectorName) || sectorName.includes(sec)) xwlbHits = Math.max(xwlbHits, cnt);
      }
    }
    const res = findBySectorName(liveSignals?.resonances, sectorName);
    const flow =
      findBySectorName(liveSignals?.industryFlows, sectorName) ??
      findBySectorName(liveSignals?.conceptFlows, sectorName);
    let mainNetYi: number | null = flow ? flow.mainNetYi : null;
    if (mainNetYi === null && liveSignals?.boardFlowIndex) {
      const exact = liveSignals.boardFlowIndex[sectorName];
      if (exact) {
        mainNetYi = exact.mainNetYi;
      } else {
        const hit = Object.entries(liveSignals.boardFlowIndex).find(
          ([name]) => name.includes(sectorName) || sectorName.includes(name),
        );
        if (hit) mainNetYi = hit[1].mainNetYi;
      }
    }
    return {
      resonanceScore: res?.score ?? 0,
      xwlbHits,
      mainNetYi,
    };
  };

  const rankByInst = new Map(rankRows.map((r) => [r.instrument, r]));
  const paperOnly = executionMode === "paper" && account.execution_mode === "paper";
  const fundsObservation = paperOnly ? freezeForPlan(
    await readPaperSources(), businessDate, rankRows[0]!.prediction_date,
    [
      ...rankRows.slice(0, 12).map(r => ({ instrument: r.instrument, sectorName: r.sector_name ?? "" })),
      ...posRows.map(p => ({
        instrument: p.instrument,
        sectorName: rankByInst.get(p.instrument)?.sector_name || trackingByInst.get(p.instrument)?.sectorName || "",
      })),
    ], Date.now(),
  ) : null;

  // Freeze immutable EvidenceBundle（完整融合量化 + 投资洞察 + 复盘 + 板块 + 新闻联播 + 长期跟踪档案）
  const evidence = {
    businessDate,
    predictionDate: rankRows[0]!.prediction_date,
    executionDate: rankRows[0]!.execution_date,
    modelVersionId: Number(rankRows[0]!.model_version_id),
    ...(fundsObservation && { fundsObservation }),
    account: {
      accountKey: account.account_key,
      executionMode: account.execution_mode,
      availableCash: account.available_cash,
      marketValue: Number(marketValue.toFixed(2)),
      totalEquity: Number(totalEquity.toFixed(2)),
      currentExposurePct,
      cashCushionPct,
      feeToGrossRatio,
      killSwitchActive: account.kill_switch_active,
    },
    macro: {
      windDirection: daily?.wind_direction ?? "结构轮动",
      riskAppetiteScore: riskTemp,
      dailyTitle: daily?.title ?? "",
      dailyInsightLead: daily?.lead_paragraph?.slice(0, 200) ?? "",
      xwlbDivergenceDirection: daily?.xwlb_divergence_direction ?? "结构分化",
      xwlbDivergenceScore: daily?.xwlb_divergence_score ?? 0,
      breakRate,
      dtCount,
      a50ChangePct: macroRadar?.a50?.changePct ?? null,
      bond10yPct: macroRadar?.yieldCurve?.y10 ?? null,
      equityRiskPremiumPct: macroRadar?.equityRiskPremiumPct ?? null,
      monitorPoolCount: riskRadar?.monitorPool.length ?? 0,
      anomalyPoolCount: riskRadar?.anomalyPool.length ?? 0,
    },
    xwlbHighlights: xwlbDays.map((x) => ({
      date: x.report_date,
      mood: x.market_mood,
      summary: x.summary.slice(0, 160),
    })),
    hotSectors: (liveSignals?.resonances ?? []).slice(0, 6).map((r) => ({
      name: r.name,
      level: r.level,
      score: r.score,
      mainNetYi: r.mainNetYi,
      xwlb7dCount: r.xwlb7dCount,
    })),
    recentReviewLessons: recentReviews.map((rv) => ({
      date: rv.review_date,
      headline: rv.headline,
      insightsSummary: rv.insights_md.slice(0, 260),
      lessons: Array.isArray(rv.lessons_json) ? rv.lessons_json.slice(0, 3) : [],
      nextDayFocus: Array.isArray(rv.next_day_focus_json) ? rv.next_day_focus_json.slice(0, 3) : [],
    })),
    distilledReviewInsights: distilledInsights.map((ins) => ({
      insightKey: ins.insightKey,
      category: ins.category,
      appliesTo: ins.appliesTo,
      title: ins.title,
      summary: ins.summary,
      actionRule: ins.actionRule,
      reinforceCount: ins.reinforceCount,
      confidence: ins.confidence,
      lastReviewDate: ins.lastReviewDate,
    })),
    longTermTracking: {
      holding: trackingData.holding.map((w) => ({
        instrument: w.instrument,
        stockName: w.stockName,
        sectorName: w.sectorName,
        sinceEntryPct: w.sinceEntryPct,
        latestStance: w.latestStance,
        latestSignalScore: w.latestSignalScore,
        latestSummary: w.latestSummary,
        trackingDays: w.trackingDays,
      })),
      postSell: trackingData.postSell.slice(0, 6).map((w) => ({
        instrument: w.instrument,
        stockName: w.stockName,
        sinceExitPct: w.sinceExitPct,
        latestStance: w.latestStance,
        latestSummary: w.latestSummary,
      })),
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
  const posByInst = new Map(posRows.map((p) => [p.instrument, p]));

  // Step 1: 二元准入与风险否决裁决（融合 a-stock-data 监控池/异动池/解禁/高质押排雷）
  const riskByCode = riskRadar?.riskByCode ?? {};
  const extractRadarFlags = (inst: string): string[] => {
    const badge = riskByCode[inst.slice(2)];
    if (!badge) return [];
    const out: string[] = [];
    if (badge.inMonitorPool) out.push("MONITOR_POOL");
    if (badge.hasPriceAnomaly && badge.inMonitorPool) out.push("CRITICAL_ANOMALY");
    if ((badge.lockupRatioPct ?? 0) >= 10 && (badge.lockupDaysAway ?? 99) <= 7) out.push("IMMINENT_LARGE_LOCKUP");
    if ((badge.pledgeRatioPct ?? 0) >= 50) out.push("HIGH_PLEDGE");
    return out;
  };
  const jevInputs: JevDecisionCandidateInput[] = [];
  const flagsByInst = new Map<string, string[]>();
  const seenInst = new Set<string>();
  for (const p of posRows) {
    const r = rankByInst.get(p.instrument);
    const meta = r?.meta_json ?? {};
    const flags: string[] = [];
    if (meta.isSt) flags.push("ST");
    if (meta.riskOnlyVeto || activeRiskVetoes.has(p.instrument)) flags.push("RISK_ONLY");
    if (Number(meta.recentLimitDowns10d ?? 0) > 2) flags.push("LIMIT_DOWN_FREQ");
    flags.push(...extractRadarFlags(p.instrument));
    flagsByInst.set(p.instrument, flags);
    seenInst.add(p.instrument);
    jevInputs.push({
      instrument: p.instrument,
      stockName: r?.stock_name ?? p.stock_name,
      sectorName: r?.sector_name ?? trackingByInst.get(p.instrument)?.sectorName ?? "",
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
  for (const r of rankRows.slice(0, 12)) {
    if (seenInst.has(r.instrument)) continue;
    const meta = r.meta_json ?? {};
    const flags: string[] = [];
    if (meta.isSt) flags.push("ST");
    if (meta.isStale) flags.push("STALE");
    if (meta.riskOnlyVeto || activeRiskVetoes.has(r.instrument)) flags.push("RISK_ONLY");
    if (Number(meta.recentLimitDowns10d ?? 0) > 2) flags.push("LIMIT_DOWN_FREQ");
    flags.push(...extractRadarFlags(r.instrument));
    flagsByInst.set(r.instrument, flags);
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

  const jevReviewRules = selectRelevantInsights(
    distilledInsights,
    posRows.length > 0 ? ["BUY", "SELL", "HOLD", "RISK"] : ["BUY", "RISK"],
    6,
  ).map((ins) => `[${ins.appliesTo}/${ins.category}] ${ins.title}：${ins.actionRule}`);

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
      reviewInsights: jevReviewRules,
    },
    attemptTag: opts.attemptTag,
  });

  // Step 2: 计算所有候选的强买入信号分 & 所有持仓的强卖出信号分
  const signalEvalByInst = new Map<string, SignalEvaluation>();
  for (const p of posRows) {
    const r = rankByInst.get(p.instrument);
    const tracking = trackingByInst.get(p.instrument);
    const secName = r?.sector_name ?? tracking?.sectorName ?? "";
    const secSig = lookupSectorSignals(secName);
    const posPnl = p.avg_cost > 0 && p.last_price > 0 ? ((p.last_price - p.avg_cost) / p.avg_cost) * 100 : null;
    const trackPnl = tracking?.sinceEntryPct ?? null;
    const pnlPct =
      posPnl !== null && trackPnl !== null
        ? Math.min(posPnl, trackPnl)
        : (trackPnl ?? posPnl);
    signalEvalByInst.set(
      p.instrument,
      evaluateStrongSellSignal({
        instrument: p.instrument,
        rank: r?.rank ?? null,
        sentimentScore: r?.sentiment_score ?? 0,
        pnlPct,
        riskFlags: flagsByInst.get(p.instrument) ?? [],
        jev: jevMap[p.instrument],
        tracking,
        sectorMainNetYi: secSig.mainNetYi,
      }),
    );
  }
  for (const r of rankRows.slice(0, 12)) {
    if (posByInst.has(r.instrument)) continue;
    const secSig = lookupSectorSignals(r.sector_name);
    signalEvalByInst.set(
      r.instrument,
      evaluateStrongBuySignal({
        instrument: r.instrument,
        rank: r.rank,
        score: r.score,
        expectedReturn: r.expected_return,
        sentimentScore: r.sentiment_score,
        riskTemp,
        riskFlags: flagsByInst.get(r.instrument) ?? [],
        jev: jevMap[r.instrument],
        sectorResonanceScore: secSig.resonanceScore,
        xwlbSectorHits: secSig.xwlbHits,
        reportMentioned: reportMentionedCodes.has(r.instrument.slice(2)),
        sectorMainNetYi: secSig.mainNetYi,
      }),
    );
  }

  const strongBuySet = new Set(
    Array.from(signalEvalByInst.values())
      .filter((s) => s.level === "STRONG_BUY" && s.triggered)
      .map((s) => s.instrument),
  );
  const strongSellSet = new Set(
    Array.from(signalEvalByInst.values())
      .filter((s) => s.level === "STRONG_SELL" && s.triggered)
      .map((s) => s.instrument),
  );

  const jevGateModel = Object.values(jevMap)[0]?.modelUsed ?? "deterministic-jev-fallback";
  let planModelUsed = "deterministic-strong-signal-v2";
  let rawSummary = "";
  let rawRegime = evidence.macro.windDirection;
  let llmAppliedInsightKeys: string[] = [];
  let reviewInsightNote = "";
  let draftItems: Array<{
    instrument: string;
    action: "BUY" | "SELL" | "HOLD";
    targetWeightPct: number;
    priceBand: string;
    rationale: string;
    invalidationRule: string;
  }> = [];
  let llmSucceeded = false;

  if (config.modelCallsEnabled) {
    try {
      const promptSystem =
        "你是极其克制、宁缺毋滥的 A 股 AI 量化组合总监。你必须严格遵循「强信号才买入、强信号才卖出、无强信号空仓/继续持有跟踪」的铁律，综合冻结的量化排名、AI 准入裁决、投资板块资金、新闻联播政策、股市日报投资洞察、已沉淀的长期复盘心得库以及持仓/卖后长期跟踪结论，制定次日交易计划。严禁编造列表之外的股票代码，只输出合法 JSON。";
      // Keep the complete bundle for hashing and audit. The prompt already has a dedicated insight section.
      const { distilledReviewInsights, ...planEvidence } = evidence;
      const promptUser = `请结合【EvidenceBundle（含投资洞察/复盘/板块/新闻联播/长期跟踪档案）】、【已沉淀的长期复盘心得库】、【强信号预评估结果】与【AI 二元准入裁决】生成次日交易计划草案（输出 JSON）：
{
  "summary": "65字内核心执行概要（若今日无强买入信号请明确说明空仓观望或维持持仓跟踪）",
  "market_regime": "市场状态标签（如 进攻偏多 / 结构轮动 / 震荡控仓 / 冰点防御）",
  "applied_insight_keys": ["本次开放验证决策实际参考并执行的沉淀复盘心得 insight_key 列表"],
  "review_insight_note": "45字内说明本次计划如何运用沉淀复盘心得约束开仓、持仓或风控",
  "items": [
    {
      "instrument": "必须严格来自持仓或 Top12 候选池（如 SH600519）",
      "action": "BUY | SELL | HOLD",
      "target_weight_pct": 25,
      "price_band": "盘口限价区间说明",
      "rationale": "结合强信号得分、板块资金流、新闻联播催化、投资洞察/沉淀复盘心得与长期跟踪结论的完整分析依据",
      "invalidation_rule": "明确的证伪或止损退仓条件"
    }
  ]
}

硬性纪律（必须严格遵守）：
1. **强买入才开仓**：只允许对【强信号预评估】中 level="STRONG_BUY" 且 triggered=true 的标的给出 BUY（最多 3 只）；如果今日没有任何标的达到 STRONG_BUY 门槛，**不要硬买**，不输出任何 BUY 项！
2. **强卖出才离场**：现有持仓只有当【强信号预评估】为 level="STRONG_SELL"（triggered=true）时才给出 SELL；否则给出 HOLD 并说明继续长期跟踪的关注点；
3. **单票与仓位克制**：单票 target_weight_pct <= 35，总仓位结合 riskAppetiteScore 与沉淀复盘心得合理控制；
4. **强制运用沉淀复盘心得**：必须逐条对照【已沉淀的长期复盘心得库】中的 actionRule 审视每笔买卖/持有/空仓决定，并在 applied_insight_keys、review_insight_note 及每条 rationale 中体现对应复盘心得的落地执行。

${fundsObservation ? "5. 仅供模拟验证。对照 fundsObservation 中的联播方向、市场环境与首日资金，仅使用 instruments 明确匹配的板块。若相关，在理由中说明是否同向。板块信号不能重复计分、放宽准入、改变仓位上限或单独触发买卖。数据缺失不作反向判断。" : ""}
【已沉淀的长期复盘心得库（开放验证必须对照遵守）】
${JSON.stringify(distilledReviewInsights)}

【强信号预评估结果（强买阈值=${STRONG_BUY_SIGNAL_THRESHOLD}，强卖阈值=${STRONG_SELL_SIGNAL_THRESHOLD}）】
${JSON.stringify(Object.fromEntries(signalEvalByInst))}

【AI 二元准入裁决结果】
${JSON.stringify(jevMap)}

【EvidenceBundle（含新闻联播、板块共振、股市日报洞察、历史复盘与长期跟踪档案）】
${JSON.stringify(planEvidence)}`;

      const llmRes = await runStockChatJson({
        capability: "stockTradePlan",
        purpose: "stock_trade_plan_generate",
        subject: `trade_plan:${businessDate}`,
        promptVersion: fundsObservation ? "stock-trade-plan-v5-paper-funds" : TRADE_PLAN_PROMPT_VERSION,
        system: promptSystem,
        user: promptUser,
        schema: AgentTradePlanSchema,
        maxTokens: 2500,
        temperature: 0.15,
        attemptTag: opts.attemptTag,
      });

      planModelUsed = llmRes.model;
      rawSummary = llmRes.data.summary;
      rawRegime = llmRes.data.market_regime;
      llmAppliedInsightKeys = llmRes.data.applied_insight_keys ?? [];
      reviewInsightNote = (llmRes.data.review_insight_note ?? "").trim();
      llmSucceeded = true;

      // TradePlanValidator: 强制执行强信号门槛，防止模型绕过强买/强卖门禁
      const seenOut = new Set<string>();
      for (const it of llmRes.data.items) {
        const norm = it.instrument.trim().toUpperCase();
        if (!allowedSet.has(norm) || seenOut.has(norm)) continue;
        if (it.action === "BUY" && !strongBuySet.has(norm)) continue;
        if (posByInst.has(norm) && strongSellSet.has(norm) && it.action !== "SELL") {
          const ev = signalEvalByInst.get(norm);
          seenOut.add(norm);
          draftItems.push({
            instrument: norm,
            action: "SELL",
            targetWeightPct: 0,
            priceBand: "盘中动态分阶段五档限价卖出离场",
            rationale: `${ev?.reasons.join("；") || "触发强卖出信号"}（系统门禁已将原建议 ${it.action} 强制升级为 SELL）`,
            invalidationRule: it.invalidation_rule,
          });
          continue;
        }
        if (it.action === "SELL" && posByInst.has(norm) && !strongSellSet.has(norm)) {
          // 未达强卖出门槛的持仓自动降级为 HOLD 继续跟踪
          seenOut.add(norm);
          draftItems.push({
            instrument: norm,
            action: "HOLD",
            targetWeightPct: 25,
            priceBand: "继续持有并长期跟踪",
            rationale: "未达到强卖出阈值，继续跟踪板块与联播变化。",
            invalidationRule: "后续出现独立的强卖出信号、风险否决或硬止损时复核离场。",
          });
          continue;
        }
        seenOut.add(norm);
        draftItems.push({
          instrument: norm,
          action: it.action,
          targetWeightPct: it.target_weight_pct,
          priceBand: it.price_band,
          rationale: it.rationale,
          invalidationRule: it.invalidation_rule,
        });
      }

      // 确保所有强卖出持仓不会被模型漏掉
      for (const p of posRows) {
        if (seenOut.has(p.instrument)) continue;
        const ev = signalEvalByInst.get(p.instrument);
        const isStrongSell = Boolean(ev?.level === "STRONG_SELL" && ev.triggered);
        draftItems.push({
          instrument: p.instrument,
          action: isStrongSell ? "SELL" : "HOLD",
          targetWeightPct: isStrongSell ? 0 : 25,
          priceBand: isStrongSell ? "盘中动态分阶段五档限价卖出离场" : "继续持有并长期跟踪",
          rationale: ev?.reasons.join("；") || (isStrongSell ? "触发强卖出信号，执行离场" : "未触发强卖出信号，继续跟踪"),
          invalidationRule: "触发高危负面事件、跌破 -7% 硬止损或长期跟踪确认逻辑证伪时卖出",
        });
      }
    } catch (err) {
      console.warn("[stock/trade-plan] LLM plan generation fell back to deterministic strong-signal rules:", err instanceof Error ? err.message : String(err));
    }
  }

  // Deterministic fallback when LLM is disabled or failed
  if (!llmSucceeded) {
    rawRegime = riskTemp >= 60 ? "结构偏多" : riskTemp >= 40 ? "震荡轮动" : "防御控仓";
    // 1. 持仓仅在触发强卖出信号时 SELL，否则 HOLD 长期跟踪
    for (const p of posRows) {
      const ev = signalEvalByInst.get(p.instrument);
      const isStrongSell = Boolean(ev?.level === "STRONG_SELL" && ev.triggered);
      draftItems.push({
        instrument: p.instrument,
        action: isStrongSell ? "SELL" : "HOLD",
        targetWeightPct: isStrongSell ? 0 : 25,
        priceBand: isStrongSell ? "盘中动态分阶段五档限价离场" : "继续持有并长期跟踪",
        rationale: ev?.reasons.join("；") || (isStrongSell ? "触发强烈卖出信号" : "未出现强烈卖出信号，继续持有跟踪"),
        invalidationRule: "触发高危负面事件、跌破 -7% 止损线或长期跟踪确认逻辑证伪时卖出",
      });
    }
    // 2. 候选池仅对达到强买入阈值的标的开仓（宁缺毋滥，最多 3 只）
    const prefixes = allowedPrefixesFromEnv();
    let buyAdded = 0;
    const sortedStrongBuys = rankRows
      .filter((r) => strongBuySet.has(r.instrument) && !posByInst.has(r.instrument))
      .sort((a, b) => (signalEvalByInst.get(b.instrument)?.signalScore ?? 0) - (signalEvalByInst.get(a.instrument)?.signalScore ?? 0));

    for (const r of sortedStrongBuys) {
      if (buyAdded >= 3) break;
      if (prefixes.length > 0 && !prefixes.some((p) => r.instrument.startsWith(p))) continue;
      const ev = signalEvalByInst.get(r.instrument);
      const closePx = Number(r.meta_json?.close ?? 0);
      draftItems.push({
        instrument: r.instrument,
        action: "BUY",
        targetWeightPct: 28,
        priceBand: closePx > 0 ? `${(closePx * 0.985).toFixed(2)} ~ ${(closePx * 1.015).toFixed(2)}（盘中动态五档限价）` : "盘中动态五档限价",
        rationale: `触发强买入信号（${ev?.signalScore ?? 0}分）：${ev?.reasons.join("；") || `量化排名 #${r.rank}`}`,
        invalidationRule: "买入后转入长期跟踪：触发高危负面事件、跌破 -7% 止损线或板块/联播逻辑证伪时卖出",
      });
      buyAdded++;
    }

    if (draftItems.length === 0) {
      rawSummary = `今日（${evidence.predictionDate}）市场风险温度 ${riskTemp}/100，全部候选均未达到强买入信号门槛（≥${STRONG_BUY_SIGNAL_THRESHOLD}分），AI 严格执行宁缺毋滥纪律，保持空仓观望。`;
    } else {
      const buys = draftItems.filter((i) => i.action === "BUY").length;
      const sells = draftItems.filter((i) => i.action === "SELL").length;
      const holds = draftItems.filter((i) => i.action === "HOLD").length;
      rawSummary = `基于 ${evidence.predictionDate} 强信号门禁与多维情报融合：触发强买入 ${buys} 只、强卖出 ${sells} 只、继续持有跟踪 ${holds} 只（风险温度 ${riskTemp}/100）。`;
    }
  }

  // Run L1–L4 Deterministic Risk Firewall
  const riskCandidates: RiskCheckCandidate[] = draftItems.map((it) => {
    const r = rankByInst.get(it.instrument);
    const p = posByInst.get(it.instrument);
    const meta = r?.meta_json ?? {};
    const badge = riskByCode[it.instrument.slice(2)];
    return {
      instrument: it.instrument,
      stockName: r?.stock_name ?? p?.stock_name ?? it.instrument,
      sectorName: r?.sector_name ?? trackingByInst.get(it.instrument)?.sectorName ?? "",
      action: it.action,
      targetWeightPct: it.targetWeightPct,
      isSt: Boolean(meta.isSt),
      isStale: Boolean(meta.isStale),
      riskOnlyVeto: Boolean(meta.riskOnlyVeto) || activeRiskVetoes.has(it.instrument),
      recentLimitDowns10d: Number(meta.recentLimitDowns10d ?? 0),
      downsideQuantile: r?.downside_quantile,
      inMonitorPool: badge?.inMonitorPool ?? false,
      hasPriceAnomaly: badge?.hasPriceAnomaly ?? false,
      anomalyRule: badge?.anomalyRule ?? null,
      upcomingLockupRatioPct: badge?.lockupRatioPct ?? null,
      upcomingLockupDays: badge?.lockupDaysAway ?? null,
      highPledgeRatioPct: badge?.pledgeRatioPct ?? null,
      recentReductionPct: badge?.reductionPctTotal ?? null,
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
      currentExposurePct,
      cashCushionPct,
      feeToGrossRatio,
    },
    candidates: riskCandidates,
    positions: posRows.map((p) => ({
      instrument: p.instrument,
      sectorName: rankByInst.get(p.instrument)?.sector_name || trackingByInst.get(p.instrument)?.sectorName || "",
      weightPct: positionValue(p) / totalEquity * 100,
      // Allow a conservative fee estimate here. The buy window rechecks settled proceeds.
      projectedSaleFeePct: Math.max(5, positionValue(p) * 0.002) / totalEquity * 100,
    })),
    allowedPrefixes: allowedPrefixesFromEnv(),
  });

  await persistRiskEvents(riskAudit.events);

  const blockedSet = new Set(riskAudit.blockedInstruments);
  const insightByKey = new Map(distilledInsights.map((ins) => [ins.insightKey, ins]));
  const activeStages = new Set<string>(draftItems.filter((item) => !blockedSet.has(item.instrument) && item.action !== "HOLD").map((item) => item.action));
  const appliedInsights = llmSucceeded && activeStages.size > 0
    ? [...new Set(llmAppliedInsightKeys.map((key) => key.trim().toLowerCase()))]
      .map((key) => insightByKey.get(key))
      .filter((ins): ins is DistilledInsightView => Boolean(ins &&
        (ins.appliesTo === "ALL" || ins.appliesTo === "RISK" || activeStages.has(ins.appliesTo))))
      .slice(0, 6)
    : [];
  const appliedInsightsSnapshot = appliedInsights.map((ins) => ({
    insightKey: ins.insightKey,
    category: ins.category,
    appliesTo: ins.appliesTo,
    title: ins.title,
    actionRule: ins.actionRule,
    reinforceCount: ins.reinforceCount,
  }));
  if (appliedInsights.length === 0) reviewInsightNote = "";
  if (!reviewInsightNote && appliedInsights.length > 0) {
    reviewInsightNote = `本次开放验证已对照执行 ${appliedInsights.length} 条沉淀复盘心得：${appliedInsights
      .slice(0, 2)
      .map((i) => `「${i.title}」`)
      .join("、")}。`;
  }

  const finalItems: TradePlanItem[] = draftItems.map((it) => {
    const r = rankByInst.get(it.instrument);
    const p = posByInst.get(it.instrument);
    const sigEv = signalEvalByInst.get(it.instrument);
    const blocked = blockedSet.has(it.instrument);
    const observation = observationFor(fundsObservation, it.instrument);
    return {
      instrument: it.instrument,
      code: it.instrument.slice(2),
      stockName: r?.stock_name ?? p?.stock_name ?? it.instrument,
      sectorName: r?.sector_name ?? trackingByInst.get(it.instrument)?.sectorName ?? "",
      action: it.action,
      executionWindow: it.action === "SELL" ? "INTRADAY_SELL" : it.action === "BUY" ? "INTRADAY_BUY" : "HOLD_WATCH",
      targetWeightPct: blocked ? 0 : (riskAudit.cappedWeights[it.instrument] ?? it.targetWeightPct),
      priceBand: it.priceBand,
      rank: r?.rank ?? null,
      quantScore: r?.score ?? null,
      downsideQ10: r?.downside_quantile ?? null,
      sentimentScore: r?.sentiment_score ?? null,
      signalScore: sigEv?.signalScore ?? null,
      signalLevel: sigEv?.level ?? (it.action === "HOLD" ? "HOLD_TRACK" : undefined),
      signalReasons: observation ? [...(sigEv?.reasons ?? []), observationNote(observation)] : sigEv?.reasons ?? [],
      rationale: it.rationale,
      invalidationRule: it.invalidationRule,
      riskBlocked: blocked,
    };
  });

  const autoApprovePaper = executionMode === "paper" && process.env.STOCK_OPEN_PAPER_AUTO !== "false";
  const initialStatus = autoApprovePaper ? "AUTO_APPROVED" : "PENDING_REVIEW";

  const [savedRow] = await sql<{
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
    wrote_plan: boolean;
  }[]>`
    WITH attempt AS (
      INSERT INTO stock_trade_plans (
        plan_id, business_date, target_execution_date, execution_mode, status, model_version_id,
        evidence_hash, evidence_json, summary, market_regime, max_exposure_pct,
        items_json, risk_audit_json, generated_by, reviewed_by, review_note, reviewed_at, expires_at, updated_at
      )
      VALUES (
        ${planId}, ${businessDate}::date, ${targetExecutionDate}::date, ${executionMode}, ${initialStatus}, ${evidence.modelVersionId},
        ${evidenceHash}, ${sql.json(evidence as never)}, ${rawSummary.slice(0, 300)}, ${rawRegime},
        ${riskAudit.macroMaxExposurePct}, ${sql.json(finalItems as never)},
        ${sql.json({
          ...riskAudit,
          modelUsed: planModelUsed,
          jevGateModel,
          jevDecisions: jevMap,
          signalThresholds: { buy: STRONG_BUY_SIGNAL_THRESHOLD, sell: STRONG_SELL_SIGNAL_THRESHOLD },
          signalEvaluations: Object.fromEntries(signalEvalByInst),
          appliedReviewInsights: appliedInsightsSnapshot,
          insightApplication: "explicit-model",
          reviewInsightNote,
        } as never)},
        ${opts.generatedBy ?? "schedule"},
        ${autoApprovePaper ? "system:open-paper-auto" : null},
        ${autoApprovePaper ? "AI 强信号门禁自动放行（受 L1–L4 硬风控约束）" : null},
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
        target_execution_date = COALESCE(stock_trade_plans.target_execution_date, EXCLUDED.target_execution_date),
        summary = EXCLUDED.summary,
        market_regime = EXCLUDED.market_regime,
        max_exposure_pct = EXCLUDED.max_exposure_pct,
        items_json = EXCLUDED.items_json,
        risk_audit_json = EXCLUDED.risk_audit_json,
        updated_at = now()
      WHERE stock_trade_plans.status IN ('DRAFT', 'PENDING_REVIEW')
      RETURNING plan_id, to_char(business_date, 'YYYY-MM-DD') AS business_date, execution_mode, status,
                evidence_hash, summary, market_regime, max_exposure_pct, items_json, risk_audit_json, created_at,
                true AS wrote_plan
    )
    SELECT * FROM attempt
    UNION ALL
    SELECT plan_id, to_char(business_date, 'YYYY-MM-DD') AS business_date, execution_mode, status,
           evidence_hash, summary, market_regime, max_exposure_pct, items_json, risk_audit_json, created_at,
           false AS wrote_plan
    FROM stock_trade_plans
    WHERE plan_id = ${planId} AND NOT EXISTS (SELECT 1 FROM attempt)
  `;
  const { wrote_plan: wrotePlan, ...saved } = savedRow!;
  if (!wrotePlan) return saved;

  // Persist every single investment decision into stock_decision_logs for permanent study & review
  const activeDecisionKeys: string[] = [];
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
    const decisionKey = `plan:${planId}:${it.instrument}:${it.action}`;
    activeDecisionKeys.push(decisionKey);
    await recordDecisionLog({
      decisionKey,
      businessDate: targetExecutionDate ?? businessDate,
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
        signalScore: it.signalScore,
        signalLevel: it.signalLevel,
        signalReasons: it.signalReasons,
        appliedReviewInsights: appliedInsightsSnapshot,
        ...(fundsObservation && { fundsBoard: observationFor(fundsObservation, it.instrument) }),
        candidateMeta: r?.meta_json ?? {},
      },
      reasoningMd: `${it.rationale}${it.signalScore !== null && it.signalScore !== undefined ? `\n\n**信号强度**：${it.signalScore}/100（${(it.signalReasons ?? []).join("；")}）` : ""}${jev ? `\n\n**AI 准入裁决**：${jev.verdict}（P(是)=${(jev.yesProb * 100).toFixed(0)}% · 风险否决=${jev.riskVeto ? "是" : "否"}）` : ""}${appliedInsights.length > 0 ? `\n\n**参考沉淀复盘心得**：${appliedInsights.slice(0, 3).map((ins) => `「${ins.title}」`).join("、")}` : ""}\n\n**证伪条件**：${it.invalidationRule}`,
      riskVerdict: it.riskBlocked ? "BLOCK" : riskAudit.macroMaxExposurePct < 85 ? "CAP" : "ALLOW",
    });
  }

  // 若当日无任何强信号导致空仓观望，同样记录一条总决策日志，方便日后复盘“为何没出手”
  if (finalItems.length === 0) {
    const emptyKey = `plan:${planId}:NO_STRONG_SIGNAL`;
    activeDecisionKeys.push(emptyKey);
    await recordDecisionLog({
      decisionKey: emptyKey,
      businessDate: targetExecutionDate ?? businessDate,
      decisionType: "PLAN_GENERATED",
      planId,
      instrument: null,
      stockName: "全市场观望",
      sectorName: "",
      action: "HOLD",
      modelUsed: planModelUsed,
      riskTemp,
      evidence: {
        evidenceHash,
        macro: evidence.macro,
        ...(fundsObservation && { fundsBoardCount: fundsObservation.boards.length }),
        signalThresholds: { buy: STRONG_BUY_SIGNAL_THRESHOLD, sell: STRONG_SELL_SIGNAL_THRESHOLD },
        appliedReviewInsights: appliedInsightsSnapshot,
      },
      reasoningMd: `${rawSummary}${reviewInsightNote ? `\n\n**复盘心得约束**：${reviewInsightNote}` : ""}`,
      riskVerdict: "ALLOW",
    });
  }

  // Remove stale plan-level decision logs when regenerating an existing planId with changed items.
  await sql`
    DELETE FROM stock_decision_logs
    WHERE plan_id = ${planId}
      AND decision_type IN ('PLAN_GENERATED', 'BUY_DECISION', 'SELL_DECISION', 'HOLD_DECISION', 'RISK_BLOCKED')
      AND NOT (decision_key = ANY(${activeDecisionKeys}))
  `;

  return saved;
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
    WHERE plan_id = ${opts.planId} AND status = ${existing.status}
    RETURNING plan_id, to_char(business_date, 'YYYY-MM-DD') AS business_date, status, reviewed_by, review_note, reviewed_at
  `;
  if (!updated) throw new TradePlanStateError("交易计划状态已变化，请刷新后重试");
  return updated;
}

type QuantSkippedEntry = {
  instrument?: string;
  reason?: string;
  stock_name?: string;
  quantity?: number;
  available_quantity?: number;
  avg_cost?: number;
  last_price?: number;
  pnl_pct?: number | null;
  hold_days?: number;
  cur_rank?: number | null;
};

type QuantExecutionResult = {
  status?: string;
  reason?: string;
  executionMode?: string;
  riskTemp?: number;
  maxExposureRatio?: number;
  orders?: Array<Record<string, unknown>>;
  skipped?: QuantSkippedEntry[];
  deferred?: unknown[];
  pendingCount?: number;
};

export async function persistHoldExecutionReceipts(opts: {
  planId: string;
  today: string;
  intraday: boolean;
  activeItems: Array<Pick<TradePlanItem, "instrument" | "stockName" | "action">>;
  orders: Array<Record<string, unknown>>;
  result: QuantExecutionResult;
}): Promise<void> {
  if (opts.result.status !== "SUCCESS") return;
  const holdItems = opts.activeItems.filter((item) => item.action === "HOLD");
  if (holdItems.length === 0) return;

  const executionMode = opts.result.executionMode ?? (process.env.STOCK_EXECUTION_MODE || "paper");
  const checkedAt = new Date().toISOString();
  const orderByInst = new Map<string, Record<string, unknown>>();
  for (const o of opts.orders) {
    const inst = String(o.instrument ?? "");
    if (inst) orderByInst.set(inst, o);
  }
  const skippedByInst = new Map<string, QuantSkippedEntry>();
  for (const s of opts.result.skipped ?? []) {
    if (s.instrument) skippedByInst.set(s.instrument, s);
  }
  const deferredInsts = new Set(
    (opts.result.deferred ?? [])
      .map((d) => (d && typeof d === "object" ? String((d as { instrument?: unknown }).instrument ?? "") : ""))
      .filter(Boolean),
  );

  for (const item of holdItems) {
    const decisionKey = `plan:${opts.planId}:${item.instrument}:HOLD`;
    const order = orderByInst.get(item.instrument);
    if (order) {
      if (order.status === "PENDING") continue;
      await recordDecisionExecutionResult(decisionKey, {
        status: "OVERRIDDEN_BY_SELL",
        reason: "SELL_TRIGGERED",
        side: "SELL",
        plan_id: opts.planId,
        instrument: item.instrument,
        stock_name: String(order.stock_name ?? item.stockName),
        business_date: opts.today,
        execution_mode: executionMode,
        client_order_id: order.client_order_id ?? null,
        order_status: order.status ?? null,
        quantity: order.quantity ?? null,
        filled_quantity: order.filled_quantity ?? null,
        price: order.price ?? null,
        average_fill_price: order.average_fill_price ?? null,
        fee_total: order.fee_total ?? null,
        last_price: order.average_fill_price ?? order.price ?? null,
        intraday: opts.intraday,
        checked_at: checkedAt,
      });
      continue;
    }

    if (deferredInsts.has(item.instrument)) continue;

    const skip = skippedByInst.get(item.instrument);
    if (skip) {
      await recordDecisionExecutionResult(decisionKey, {
        status: "RETAINED",
        reason: skip.reason ?? "PLAN_HOLD_RETAINED",
        side: "HOLD",
        plan_id: opts.planId,
        instrument: item.instrument,
        stock_name: skip.stock_name || item.stockName,
        business_date: opts.today,
        execution_mode: executionMode,
        quantity: skip.quantity ?? null,
        available_quantity: skip.available_quantity ?? null,
        avg_cost: skip.avg_cost ?? null,
        last_price: skip.last_price ?? null,
        pnl_pct: skip.pnl_pct ?? null,
        hold_days: skip.hold_days ?? null,
        cur_rank: skip.cur_rank ?? null,
        risk_temp: opts.result.riskTemp ?? null,
        max_exposure_ratio: opts.result.maxExposureRatio ?? null,
        intraday: opts.intraday,
        checked_at: checkedAt,
      });
      continue;
    }

    await recordDecisionExecutionResult(decisionKey, {
      status: "NO_HELD_POSITION",
      reason: "NO_HELD_POSITION",
      side: "HOLD",
      plan_id: opts.planId,
      instrument: item.instrument,
      stock_name: item.stockName,
      business_date: opts.today,
      execution_mode: executionMode,
      last_price: null,
      intraday: opts.intraday,
      checked_at: checkedAt,
    });
  }
}

export async function executeTradePlanNow(opts: {
  planId: string;
  side: "BUY" | "SELL";
  intraday?: boolean;
}) {
  const release = await acquireStockTaskLock(`plan-execution:${opts.planId}`, () =>
    new TradePlanStateError("交易计划正在执行，请稍后重试"),
  );
  try {
    const today = beijingDate(Date.now());
    if (!(await isConfirmedTradingDay(today))) {
      return { status: "SKIPPED", reason: "TRADING_DAY_NOT_CONFIRMED", orders: [] };
    }
    const { executionMode, accountKey } = activeTradingAccount();
    const previousDate = await getPreviousConfirmedTradingDate(today);
    // Holding the plan lock proves any persisted EXECUTING state is from an interrupted run.
    // COMPLETED means the BUY phase is done; SELL and HOLD monitoring must stay runnable manually and intraday.
    const allowedStatuses = opts.side === "SELL"
      ? ["APPROVED", "AUTO_APPROVED", "EXECUTING", "COMPLETED"]
      : ["APPROVED", "AUTO_APPROVED", "EXECUTING"];
    const [plan] = await sql<{
      approval_status: string;
      max_exposure_pct: number;
      risk_audit_json: { insightApplication?: string; appliedReviewInsights?: Array<{ insightKey: string; appliesTo: string }> };
      items_json: TradePlanItem[];
    }[]>`
      WITH prev AS (
        SELECT plan_id, status AS prev_status
        FROM stock_trade_plans
        WHERE plan_id = ${opts.planId}
          AND status = ANY(${allowedStatuses})
          AND (target_execution_date = ${today}::date OR
            (target_execution_date IS NULL AND business_date IN (${today}::date, ${previousDate}::date)))
          AND execution_mode = ${executionMode}
        FOR UPDATE
      )
      UPDATE stock_trade_plans p
      SET status = 'EXECUTING', updated_at = now()
      FROM prev
      WHERE p.plan_id = prev.plan_id
      RETURNING p.items_json, p.max_exposure_pct, p.risk_audit_json,
        CASE
          WHEN prev.prev_status = 'COMPLETED' THEN 'COMPLETED'
          WHEN p.reviewed_by = 'system:open-paper-auto' THEN 'AUTO_APPROVED'
          ELSE 'APPROVED'
        END AS approval_status
    `;
    if (!plan) throw new TradePlanStateError("仅允许执行当前交易模式下当日或上一交易日已批准的计划");

    const activeItems = plan.items_json.filter((item) =>
      !item.riskBlocked && (item.action === opts.side || (opts.side === "SELL" && item.action === "HOLD")),
    );
    try {
      if (opts.intraday && opts.side === "BUY") {
        const pendingSellInsts = plan.items_json
          .filter((item) => !item.riskBlocked && item.action === "SELL")
          .map((item) => item.instrument);
        const holdInsts = plan.items_json
          .filter((item) => !item.riskBlocked && item.action === "HOLD")
          .map((item) => item.instrument);
        const [bjH, bjM] = beijingTime(Date.now()).split(":").map(Number);
        const bjMinutes = bjH! * 60 + bjM!;
        if (bjMinutes < 14 * 60 + 30) {
          const terminalSellRejectReasons = [
            "STALE_OR_SUSPENDED",
            "LIMIT_DOWN_LOCKED",
            "NO_LIVE_QUOTE",
            "INVALID_LOT_SIZE",
            "EXPIRED_AT_CLOSE",
            "EXPIRED_STALE_PRIOR_DAY",
          ];
          const openSellPositions = await sql<{ instrument: string }[]>`
            SELECT p.instrument
            FROM stock_trading_positions p
            WHERE p.account_key = ${accountKey}
              AND p.available_quantity > 0
              AND (
                EXISTS (
                  SELECT 1 FROM stock_order_attempts oa
                  WHERE oa.account_key = p.account_key
                    AND oa.business_date = ${today}::date
                    AND oa.side = 'SELL'
                    AND oa.status = 'PENDING'
                    AND oa.instrument = p.instrument
                )
                OR (
                  (
                    p.instrument = ANY(${pendingSellInsts})
                    OR (
                      p.instrument = ANY(${holdInsts})
                      AND (
                        (p.avg_cost > 0 AND p.last_price > 0 AND (p.last_price / p.avg_cost - 1.0) <= -0.07)
                        OR EXISTS (
                          SELECT 1 FROM stock_event_facts ef
                          WHERE ef.event_role = 'RISK_ONLY'
                            AND ef.published_at BETWEEN now() - interval '72 hours' AND now()
                            AND p.instrument = ANY(ef.instruments)
                        )
                      )
                    )
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM stock_order_attempts oa
                    WHERE oa.account_key = p.account_key
                      AND oa.business_date = ${today}::date
                      AND oa.side = 'SELL'
                      AND oa.instrument = p.instrument
                      AND oa.status = 'REJECTED'
                      AND oa.error_message = ANY(${terminalSellRejectReasons})
                  )
                )
              )
            LIMIT 1
          `;
          if (openSellPositions.length > 0) {
            await sql`UPDATE stock_trade_plans SET status = ${plan.approval_status}, updated_at = now() WHERE plan_id = ${opts.planId}`;
            return { status: "DEFERRED", reason: "WAITING_FOR_SELL_PROCEEDS", orders: [], deferred: [{ reason: "WAITING_FOR_SELL_PROCEEDS" }] };
          }
        }
      }

      const cliArgs = [
        "execute", "--side", opts.side, "--plan-id", opts.planId,
        "--plan-items", JSON.stringify(activeItems), "--plan-cap", String(plan.max_exposure_pct),
      ];
      if (opts.intraday) cliArgs.push("--intraday");

      const result: QuantExecutionResult = opts.side === "BUY" && activeItems.length === 0
        ? { status: "SKIPPED", reason: "PLAN_NO_BUY_SIGNALS", orders: [], skipped: [], deferred: [], pendingCount: 0 }
        : await runQuantCli<QuantExecutionResult>(cliArgs);
      // A retry can find the positions already changed. Read all persisted attempts for this window.
      const orders = await sql<Record<string, unknown>[]>`
        SELECT *, to_char(business_date, 'YYYY-MM-DD') AS business_date
        FROM stock_order_attempts
        WHERE plan_id = ${opts.planId} AND side = ${opts.side} AND business_date = ${today}::date
      `;
      for (const o of orders) {
        if (o.status === "PENDING") continue;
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
      if (opts.side === "SELL") {
        await persistHoldExecutionReceipts({
          planId: opts.planId,
          today,
          intraday: Boolean(opts.intraday),
          activeItems,
          orders,
          result,
        });
      }
      if (plan.risk_audit_json?.insightApplication === "explicit-model" && orders.some((order) => order.status === "FILLED")) {
        const confirmedRuleKeys = (plan.risk_audit_json?.appliedReviewInsights ?? [])
          .filter((insight) => ["ALL", "RISK", opts.side].includes(insight.appliesTo))
          .map((insight) => insight.insightKey);
        await recordDistilledInsightsApplied(confirmedRuleKeys, today);
      }
      await syncDecisionOutcomesFromLedger();
      const deferredCount = Array.isArray(result.deferred) ? result.deferred.length : 0;
      const pendingCount = Number(result.pendingCount ?? 0);
      const hasPendingOrDeferred =
        result.status === "DEFERRED" ||
        deferredCount > 0 ||
        pendingCount > 0 ||
        orders.some((order) => order.status === "PENDING");
      const terminalRejections = new Set([
        "INVALID_LOT_SIZE",
        "STALE_OR_SUSPENDED",
        "STOCK_ST",
        "KILL_SWITCH_ACTIVE",
        "INSUFFICIENT_CASH",
        "RISK_ONLY_VETO",
        "PREFIX_NOT_ALLOWED",
        "PRICE_OUT_OF_RANGE",
        "RECENT_LIMIT_DOWNS",
        "INSUFFICIENT_SLOT_CASH",
        "MAX_POSITIONS_REACHED",
        "MACRO_EXPOSURE_CAP",
        "CASH_CUSHION_BELOW_FLOOR",
        "FEE_TO_GROSS_THROTTLE",
        "EXPIRED_AT_CLOSE",
        "EXPIRED_STALE_PRIOR_DAY",
      ]);
      const retryableBuyBlockReasons = new Set([
        "OUTSIDE_TRADING_HOURS",
        "PORTFOLIO_MARKS_UNCONFIRMED",
        "KILL_SWITCH_ACTIVE",
        "MAX_POSITIONS_REACHED",
        "CASH_CUSHION_BELOW_FLOOR",
        "FEE_TO_GROSS_THROTTLE",
        "MACRO_EXPOSURE_CAP",
      ]);
      const notYetFinished =
        hasPendingOrDeferred ||
        (opts.side === "BUY" && retryableBuyBlockReasons.has(String(result.reason ?? ""))) ||
        result.reason === "OUTSIDE_TRADING_HOURS" ||
        result.reason === "PORTFOLIO_MARKS_UNCONFIRMED" ||
        orders.some((order) => order.status === "REJECTED" && !terminalRejections.has(String(order.error_message ?? "")));
      const nextStatus = opts.side === "BUY" && !notYetFinished ? "COMPLETED" : plan.approval_status;
      await sql`UPDATE stock_trade_plans SET status = ${nextStatus}, updated_at = now() WHERE plan_id = ${opts.planId}`;
      await syncTrackedStocksFromPortfolio(accountKey).catch(() => {});
      return result;
    } catch (error) {
      await sql`UPDATE stock_trade_plans SET status = ${plan.approval_status}, updated_at = now() WHERE plan_id = ${opts.planId}`;
      throw error;
    }
  } finally {
    await release();
  }
}

/** Scheduled orders can only use the latest plan for this or the previous trading day. */
export async function executeScheduledPlanSide(
  side: "BUY" | "SELL",
  businessDate = beijingDate(Date.now()),
  opts: { intraday?: boolean } = {},
) {
  if (businessDate !== beijingDate(Date.now()) || !(await isConfirmedTradingDay(businessDate))) {
    return { status: "SKIPPED", reason: "TRADING_DAY_NOT_CONFIRMED", orders: [] };
  }
  const { executionMode } = activeTradingAccount();
  const previousDate = await getPreviousConfirmedTradingDate(businessDate);
  const [latestPlan] = await sql<{ plan_id: string; status: string }[]>`
    SELECT plan_id, status
    FROM stock_trade_plans
    WHERE (target_execution_date = ${businessDate}::date OR
      (target_execution_date IS NULL AND business_date IN (${businessDate}::date, ${previousDate}::date)))
      AND execution_mode = ${executionMode}
    ORDER BY business_date DESC, created_at DESC, plan_id DESC
    LIMIT 1
  `;
  const runnableStatuses = side === "SELL"
    ? ["APPROVED", "AUTO_APPROVED", "EXECUTING", "COMPLETED"]
    : ["APPROVED", "AUTO_APPROVED", "EXECUTING"];
  if (!latestPlan || !runnableStatuses.includes(latestPlan.status)) {
    return { status: "SKIPPED", reason: "NO_APPROVED_CURRENT_PLAN", orders: [] };
  }
  return executeTradePlanNow({ planId: latestPlan.plan_id, side, intraday: opts.intraday });
}
