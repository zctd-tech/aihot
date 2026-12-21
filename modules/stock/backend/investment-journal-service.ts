import { getPaperLedgerSummary } from "./paper-ledger-summary.ts";
import { acquireStockTaskLock } from "./stock-task-lock.ts";
import { z } from "zod";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { BEIJING_TIMEZONE, beijingDate, isValidDate } from "@aihot/contracts/time";
import { runStockChatJson } from "./llm.ts";
import { getQuantDashboardData, getTradingConsoleData } from "./quant-console-service.ts";
import {
  listDistilledInsights,
  persistDistilledReviewInsights,
  type DistilledInsightInput,
  type DistilledInsightView,
} from "./review-insights-service.ts";

export { listDistilledInsights, type DistilledInsightView } from "./review-insights-service.ts";

export const INVESTMENT_REVIEW_PROMPT_VERSION = "stock-investment-review-v6";

export interface DecisionLogInput {
  decisionKey: string;
  businessDate: string;
  decisionType: "PLAN_GENERATED" | "BUY_DECISION" | "SELL_DECISION" | "HOLD_DECISION" | "RISK_BLOCKED" | "EXECUTION_RESULT";
  planId?: string | null;
  clientOrderId?: string | null;
  instrument?: string | null;
  stockName?: string;
  sectorName?: string;
  action: string;
  modelUsed: string;
  jevDecision?: Record<string, unknown>;
  quantRank?: number | null;
  quantScore?: number | null;
  sentimentScore?: number | null;
  riskTemp?: number | null;
  evidence?: Record<string, unknown>;
  reasoningMd: string;
  riskVerdict?: string;
  executionResult?: Record<string, unknown>;
}

export interface InvestmentLesson {
  tag: string;
  title: string;
  detail: string;
  ruleUpdate: string;
}

// Check reader-facing text before a model result can enter the journal or the rule library.
const internalNotation = /\b(?:null|undefined|NaN|N\/A|totalEquity|initialCash|availableCash|marketValue|openPositionsCount|closedTrades|winRate|grossProfit|netProfit|totalFees|riskAppetiteScore|windDirection|xwlbDivergenceScore|ensembleRankIc|top3Quant|sourceVersion|modelInsightsComplete|decisionCount|riskBlocksCount)\b|[a-z][a-z0-9_]{2,}\s*=|[a-z]+(?:_[a-z]+)+|(?:^|\n)\s*(?:```|~~~)|"[^"\n]+"\s*:/i;
const reviewText = (min: number) => z.string().trim().min(min).refine((text) => !internalNotation.test(text), {
  message: "投资复盘正文含内部字段或数据占位符",
});

const DailyReviewBodySchema = z.object({
  headline: reviewText(6),
  daily_review_md: reviewText(20),
  insights_md: reviewText(20),
  decision_reflections: z.array(
    z.object({
      decision_key: z.string(),
      reflection: reviewText(2),
    }),
  ).default([]),
});

/** 归一化模型输出的置信度：支持小数、>0.95、百分制（如 98 / "95%"）并自动 clamp 到 [0.4, 0.95]。 */
export function normalizeInsightConfidence(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  let num: number;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string") {
    const cleaned = value.trim().replace(/%$/, "").trim();
    if (!cleaned) return undefined;
    num = Number(cleaned);
  } else {
    return undefined;
  }
  if (!Number.isFinite(num)) return undefined;
  if (num > 1) num = num / 100;
  return Number(Math.max(0.4, Math.min(0.95, num)).toFixed(4));
}

export const DailyReviewInsightsSchema = z.object({
  lessons: z.array(
    z.object({
      tag: reviewText(1),
      title: reviewText(2),
      detail: reviewText(6),
      rule_update: reviewText(0).default(""),
    }),
  ).default([]),
  distilled_insights: z.array(
    z.object({
      insight_key: z.string().optional(),
      category: reviewText(1),
      title: reviewText(2),
      summary: reviewText(6),
      action_rule: reviewText(4),
      applies_to: z.enum(["BUY", "SELL", "HOLD", "RISK", "ALL"]).default("ALL"),
      confidence: z
        .union([z.number(), z.string()])
        .nullable()
        .optional()
        .transform((v) => normalizeInsightConfidence(v)),
    }),
  ).default([]),
  next_day_focus: z.array(reviewText(2)).default([]),
});

/** 幂等写入或更新单条投资决策档案，确保每一笔买/卖/持有/风控拦截都可追溯学习。 */
export async function recordDecisionLog(input: DecisionLogInput): Promise<void> {
  await sql`
    INSERT INTO stock_decision_logs (
      decision_key, business_date, decision_type, plan_id, client_order_id,
      instrument, stock_name, sector_name, action, model_used,
      jev_decision_json, quant_rank, quant_score, sentiment_score, risk_temp,
      evidence_json, reasoning_md, risk_verdict, execution_result_json, updated_at
    )
    VALUES (
      ${input.decisionKey}, ${input.businessDate}::date, ${input.decisionType},
      ${input.planId ?? null}, ${input.clientOrderId ?? null},
      ${input.instrument ?? null}, ${input.stockName ?? ""}, ${input.sectorName ?? ""},
      ${input.action}, ${input.modelUsed},
      ${sql.json((input.jevDecision ?? {}) as never)},
      ${input.quantRank ?? null}, ${input.quantScore ?? null},
      ${input.sentimentScore ?? null}, ${input.riskTemp ?? null},
      ${sql.json((input.evidence ?? {}) as never)},
      ${input.reasoningMd}, ${input.riskVerdict ?? "ALLOW"},
      ${sql.json((input.executionResult ?? {}) as never)}, now()
    )
    ON CONFLICT (decision_key) DO UPDATE SET
      business_date = EXCLUDED.business_date,
      client_order_id = COALESCE(EXCLUDED.client_order_id, stock_decision_logs.client_order_id),
      model_used = EXCLUDED.model_used,
      jev_decision_json = EXCLUDED.jev_decision_json,
      reasoning_md = EXCLUDED.reasoning_md,
      risk_verdict = EXCLUDED.risk_verdict,
      execution_result_json = CASE
        WHEN EXCLUDED.execution_result_json::text <> '{}' THEN EXCLUDED.execution_result_json
        ELSE stock_decision_logs.execution_result_json
      END,
      updated_at = now()
  `;
}

/** 仅回写既有决策档案的执行结果回执，保留原决策的推理、Jev 裁决与风控结论。 */
export async function recordDecisionExecutionResult(
  decisionKey: string,
  executionResult: Record<string, unknown>,
): Promise<number> {
  const status = String(executionResult.status ?? "");
  const reason = String(executionResult.reason ?? "");
  const lastPrice = executionResult.last_price == null ? null : String(executionResult.last_price);
  const res = await sql`
    UPDATE stock_decision_logs
    SET execution_result_json = ${sql.json(executionResult as never)},
        updated_at = now()
    WHERE decision_key = ${decisionKey}
      AND (
        execution_result_json = '{}'::jsonb
        OR execution_result_json->>'status' IS DISTINCT FROM ${status}
        OR execution_result_json->>'reason' IS DISTINCT FROM ${reason}
        OR execution_result_json->>'last_price' IS DISTINCT FROM ${lastPrice}
      )
  `;
  return res.count;
}

function ledgerOutcomes(asOf: string | null) {
  return sql`
    SELECT decision.id, sum(trade.net_profit) AS net_profit,
           sum(trade.net_profit) / NULLIF(sum(trade.cost_basis + trade.buy_fee), 0) AS realized_return
    FROM stock_realized_trades trade
    CROSS JOIN LATERAL (VALUES (trade.buy_order_id, 'BUY', 'BUY_DECISION'),
                               (trade.sell_order_id, 'SELL', 'SELL_DECISION')) AS fill(order_id, side, kind)
    JOIN stock_order_attempts ord ON ord.client_order_id = fill.order_id AND ord.status = 'FILLED'
      AND ord.account_key = trade.account_key AND ord.instrument = trade.instrument AND ord.side = fill.side
    JOIN stock_decision_logs decision ON decision.instrument = trade.instrument AND decision.action = fill.side
      AND decision.risk_verdict <> 'BLOCK'
      AND (
        (decision.decision_type = 'EXECUTION_RESULT' AND decision.client_order_id = ord.client_order_id)
        OR (ord.plan_id IS NOT NULL AND decision.decision_type = fill.kind AND decision.plan_id = ord.plan_id)
        OR (
          ord.plan_id IS NULL
          AND decision.plan_id IS NOT NULL
          AND decision.decision_type = fill.kind
          AND decision.business_date = ord.business_date
          AND NOT EXISTS (
            SELECT 1 FROM stock_decision_logs d2
            WHERE d2.instrument = decision.instrument
              AND d2.business_date = decision.business_date
              AND d2.action = decision.action
              AND d2.decision_type = decision.decision_type
              AND d2.risk_verdict <> 'BLOCK'
              AND d2.plan_id IS NOT NULL
              AND (d2.created_at, d2.id) > (decision.created_at, decision.id)
          )
        )
      )
    WHERE (${asOf}::date IS NULL OR trade.sell_date <= ${asOf}::date)
      AND trade.account_key = 'paper:default'
    GROUP BY decision.id
  `;
}

/** Reconcile only decisions tied to filled orders in the FIFO ledger, including prior bad attributions. */
export async function syncDecisionOutcomesFromLedger(): Promise<number> {
  const updated = await sql`
    WITH outcomes AS (${ledgerOutcomes(null)}), states AS (
      SELECT decision.id,
             CASE WHEN outcomes.net_profit > 0 THEN 'WIN' WHEN outcomes.net_profit < 0 THEN 'LOSS'
                  WHEN outcomes.id IS NOT NULL THEN 'NEUTRAL' ELSE 'PENDING' END AS status,
             outcomes.realized_return
      FROM stock_decision_logs decision LEFT JOIN outcomes USING (id)
      WHERE decision.outcome_status IN ('PENDING', 'WIN', 'LOSS', 'NEUTRAL')
    )
    UPDATE stock_decision_logs decision
    SET outcome_status = states.status, realized_return = states.realized_return, updated_at = now()
    FROM states WHERE states.id = decision.id AND
      (decision.outcome_status, decision.realized_return) IS DISTINCT FROM (states.status, states.realized_return)
  `;
  return updated.count;
}

async function getHistoricalReviewRankings(reviewDate: string): Promise<{
  rankings: string[];
  predictionDate: string | null;
}> {
  const rows = await sql<{ stock_name: string; instrument: string; rank: number; prediction_date: string }[]>`
    WITH latest_run AS (
      SELECT model_version_id, prediction_date FROM stock_prediction_ranks
      WHERE model_id = 'ENSEMBLE_FUSION' AND prediction_date <= ${reviewDate}::date
        AND created_at < (${reviewDate}::date + 1)::timestamp AT TIME ZONE ${BEIJING_TIMEZONE}
      ORDER BY prediction_date DESC, created_at DESC, id DESC LIMIT 1
    )
    SELECT r.stock_name, r.instrument, r.rank, to_char(r.prediction_date, 'YYYY-MM-DD') AS prediction_date
    FROM stock_prediction_ranks r
    JOIN latest_run USING (model_version_id, prediction_date)
    WHERE r.created_at < (${reviewDate}::date + 1)::timestamp AT TIME ZONE ${BEIJING_TIMEZONE}
    ORDER BY r.rank ASC LIMIT 3
  `;
  return {
    rankings: rows.map((row) => `${row.stock_name}(${row.instrument.slice(2)})#${row.rank}`),
    predictionDate: rows[0]?.prediction_date ?? null,
  };
}

async function getDatedReviewEvidence(reviewDate: string) {
  const [orders, trades, notes] = await Promise.all([
    sql<{ stock: string; side: string; quantity: number; price: number; fees: number }[]>`
      SELECT coalesce(nullif(stock_name, ''), instrument) AS stock, side,
             filled_quantity AS quantity, average_fill_price AS price, fee_total AS fees
      FROM stock_order_attempts
      WHERE business_date = ${reviewDate}::date AND account_key = 'paper:default' AND status = 'FILLED'
      ORDER BY created_at DESC, client_order_id LIMIT 10
    `,
    sql<{ stock: string; quantity: number; gross: number; fees: number; net: number }[]>`
      SELECT coalesce(nullif(max(stock_name), ''), instrument) AS stock, sum(quantity)::int AS quantity,
             sum(gross_profit) AS gross, sum(buy_fee + sell_fee) AS fees, sum(net_profit) AS net
      FROM stock_realized_trades
      WHERE sell_date = ${reviewDate}::date AND account_key = 'paper:default'
      GROUP BY instrument, sell_order_id
      ORDER BY abs(sum(net_profit)) DESC, sell_order_id LIMIT 6
    `,
    sql<{ stock: string; phase: string; entry_change: number | null; exit_change: number | null; analysis: string }[]>`
      SELECT coalesce(nullif(w.stock_name, ''), n.instrument) AS stock, n.phase,
             n.pnl_since_entry_pct AS entry_change, n.change_since_exit_pct AS exit_change,
             left(n.analysis_md, 420) AS analysis
      FROM stock_tracking_notes n JOIN stock_tracking_watches w ON w.id = n.watch_id
      WHERE n.track_date = ${reviewDate}::date
        AND n.updated_at < (${reviewDate}::date + 1)::timestamp AT TIME ZONE ${BEIJING_TIMEZONE}
      ORDER BY n.instrument LIMIT 12
    `,
  ]);
  return { orders, trades, notes };
}

const amount = (value: number) => `${value.toFixed(2)} 元`;
const percentage = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;

function ledgerText(summary: Awaited<ReturnType<typeof getPaperLedgerSummary>>) {
  return summary.closedTrades === 0 ? "没有已实现卖出记录"
    : `${summary.closedTrades} 笔卖单结算，毛盈亏 ${amount(summary.grossProfit)}，费用 ${amount(summary.totalFees)}，净盈亏 ${amount(summary.netProfit)}，净盈利笔数占比 ${percentage(summary.winRate)}`;
}

function reviewJson(value: unknown) {
  return JSON.stringify(value, (_key, field) => {
    if (field === null || (typeof field === "number" && !Number.isFinite(field))) return undefined;
    return field;
  });
}

/**
 * 每日投资数据总结、复盘与投资心得生成（`stockReview` 能力，完整记账）。
 * 拆成两次模型调用：第一次出复盘正文，第二次基于正文沉淀教训与心得规则，避免单次长 JSON 超输出预算被截断。
 */
type InvestmentReviewSource = { version: string; rankings: string[] };

/** Keep the readiness check and the ranking snapshot in one database read. */
async function getInvestmentReviewSource(reviewDate: string): Promise<InvestmentReviewSource | null> {
  const [source] = await sql<InvestmentReviewSource[]>`
    SELECT concat(edition.updated_at::text, '/', rank_run.model_version_id::text, '/',
                  md5(to_jsonb(top.rankings)::text)) AS version, top.rankings
    FROM stock_daily_editions edition
    JOIN LATERAL (
      SELECT ranks.model_version_id
      FROM stock_prediction_ranks ranks
      JOIN stock_model_versions model ON model.id = ranks.model_version_id
      WHERE ranks.model_id = 'ENSEMBLE_FUSION' AND ranks.prediction_date = edition.report_date
      ORDER BY model.created_at DESC, model.id DESC LIMIT 1
    ) rank_run ON true
    JOIN LATERAL (
      SELECT array_agg(concat(r.stock_name, '(', substring(r.instrument from 3), ')#', r.rank)
                       ORDER BY r.rank, r.instrument) AS rankings
      FROM (
        SELECT stock_name, instrument, rank FROM stock_prediction_ranks
        WHERE model_id = 'ENSEMBLE_FUSION' AND prediction_date = edition.report_date
          AND model_version_id = rank_run.model_version_id
        ORDER BY rank, instrument LIMIT 3
      ) r
    ) top ON true
    WHERE edition.report_date = ${reviewDate}::date AND edition.is_trading_day
  `;
  return source ?? null;
}

export async function getInvestmentReviewSourceVersion(reviewDate: string): Promise<string | null> {
  return (await getInvestmentReviewSource(reviewDate))?.version ?? null;
}

export async function generateScheduledInvestmentReview(reviewDate: string) {
  const source = await getInvestmentReviewSource(reviewDate);
  if (!source) return null;
  return generateDailyInvestmentReview({ reviewDate, onlyIfIncomplete: true, source, attemptTag: source.version });
}

export async function generateDailyInvestmentReview(opts: {
  reviewDate?: string;
  attemptTag?: string;
  onlyIfIncomplete?: boolean;
  source?: InvestmentReviewSource;
} = {}) {
  const today = beijingDate(Date.now());
  const reviewDate = opts.reviewDate ?? today;
  if (!isValidDate(reviewDate) || reviewDate > today) throw new Error("复盘日期无效");
  const release = await acquireStockTaskLock(`investment-review:${reviewDate}`, () =>
    new Error(`${reviewDate} 投资复盘正在生成`),
  );
  try {
    return await generateInvestmentReview(reviewDate, opts);
  } finally {
    await release();
  }
}

function summarizeDecisionExecutionReceipt(decision: {
  decision_type: string;
  stock_name: string;
  instrument: string | null;
  execution_result_json: Record<string, unknown>;
}): string | null {
  const exec = decision.execution_result_json ?? {};
  const label = decision.stock_name || decision.instrument || "未知标的";
  const status = typeof exec.status === "string" ? exec.status : "";
  const reason = typeof exec.reason === "string" ? exec.reason : "";

  if (decision.decision_type === "HOLD_DECISION") {
    if (status === "RETAINED" || reason === "PLAN_HOLD_RETAINED") {
      const qty = typeof exec.quantity === "number" ? `${exec.quantity} 股` : "现有持仓";
      const price = typeof exec.last_price === "number" ? `，盘中核验价 ${exec.last_price.toFixed(2)} 元` : "";
      return `${label}：盘中已核验并按计划继续持有（留仓 ${qty}${price}），不产生买卖委托与成交回执属正常执行。`;
    }
    if (status === "OVERRIDDEN_BY_SELL") {
      const filled = typeof exec.filled_quantity === "number" ? `（卖出成交 ${exec.filled_quantity} 股）` : "";
      return `${label}：原持有计划已被当日卖出委托覆盖成交${filled}。`;
    }
    if (status === "NO_HELD_POSITION") {
      return `${label}：盘中核验时当前账户无对应持仓。`;
    }
    if (Object.keys(exec).length === 0) {
      return `${label}：盘中持仓核验回执尚未落盘，暂未核实执行状态。`;
    }
    return `${label}：已记录持有核验状态（${status || reason}）。`;
  }

  if (decision.decision_type === "BUY_DECISION" || decision.decision_type === "SELL_DECISION") {
    if (status === "FILLED") {
      const qty = typeof exec.filled_quantity === "number" ? ` ${exec.filled_quantity} 股` : "";
      const avg = typeof exec.average_fill_price === "number" ? `，成交均价 ${exec.average_fill_price.toFixed(2)} 元` : "";
      return `${label}：已成交${qty}${avg}。`;
    }
    if (Object.keys(exec).length === 0) {
      return `${label}：决策回执尚未记录成交状态，需以当日成交样本为准核实。`;
    }
  }

  return null;
}

async function generateInvestmentReview(reviewDate: string, opts: {
  attemptTag?: string;
  onlyIfIncomplete?: boolean;
  source?: InvestmentReviewSource;
}) {
  const [previous] = await sql`
    SELECT *, to_char(review_date, 'YYYY-MM-DD') AS review_date
    FROM stock_investment_reviews WHERE review_date = ${reviewDate}::date
  `;
  const previousHasModelBody = previous && previous.model_used !== "deterministic-review-v1";
  const previousHasInsights = previousHasModelBody && (
    previous.data_summary_json?.modelInsightsComplete ??
    (previous.lessons_json.length > 0 && previous.lessons_json[0]?.title !== "市场冰点期严守 L1 仓位阀门")
  );
  if (opts.onlyIfIncomplete && previousHasInsights &&
      previous.data_summary_json?.promptVersion === INVESTMENT_REVIEW_PROMPT_VERSION &&
      (!opts.source || previous.data_summary_json?.sourceVersion === opts.source.version)) return previous;

  await syncDecisionOutcomesFromLedger();

  const historical = reviewDate !== beijingDate(Date.now());
  const [quant, trading, dayDecisions, dailyRows, prevReviews, existingInsights, realized, historicalRanks, dayLedger, dated] = await Promise.all([
    historical ? null : getQuantDashboardData(),
    historical ? null : getTradingConsoleData(),
    sql<{
      decision_key: string;
      decision_type: string;
      instrument: string | null;
      stock_name: string;
      sector_name: string;
      action: string;
      model_used: string;
      quant_rank: number | null;
      quant_score: number | null;
      sentiment_score: number | null;
      risk_temp: number | null;
      reasoning_md: string;
      risk_verdict: string;
      jev_decision_json: Record<string, unknown>;
      execution_result_json: Record<string, unknown>;
      outcome_status: string;
      realized_return: number | null;
    }[]>`
      SELECT decision_key, decision_type, instrument, stock_name, sector_name, action,
             model_used, quant_rank, quant_score, sentiment_score, risk_temp,
             reasoning_md, risk_verdict, jev_decision_json, execution_result_json,
             CASE WHEN outcomes.net_profit > 0 THEN 'WIN' WHEN outcomes.net_profit < 0 THEN 'LOSS'
                  WHEN outcomes.id IS NOT NULL THEN 'NEUTRAL' WHEN decision.outcome_status = 'SKIPPED' THEN 'SKIPPED'
                  ELSE 'PENDING' END AS outcome_status,
             outcomes.realized_return
      FROM stock_decision_logs decision
      LEFT JOIN (${ledgerOutcomes(reviewDate)}) outcomes ON outcomes.id = decision.id
      WHERE decision.business_date = ${reviewDate}::date
        AND NOT EXISTS (
          SELECT 1 FROM stock_trade_plans plan WHERE plan.plan_id = decision.plan_id
            AND plan.target_execution_date > ${reviewDate}::date
        )
      ORDER BY created_at DESC, decision.id DESC
    `,
    sql<{
      report_date: string;
      wind_direction: string;
      risk_appetite_score: number;
      xwlb_divergence_direction: string;
      xwlb_divergence_score: number;
      lead_paragraph: string;
    }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, wind_direction,
             risk_appetite_score, xwlb_divergence_direction, xwlb_divergence_score, lead_paragraph
      FROM stock_daily_editions
      WHERE is_trading_day AND report_date = ${reviewDate}::date
    `,
    sql<{ review_date: string; headline: string; lessons_json: InvestmentLesson[] }[]>`
      SELECT to_char(review_date, 'YYYY-MM-DD') AS review_date, headline, lessons_json
      FROM stock_investment_reviews
      WHERE review_date < ${reviewDate}::date
      ORDER BY review_date DESC
      LIMIT 3
    `,
    historical ? [] : listDistilledInsights({ status: "ACTIVE", limit: 15 }).catch(() => [] as DistilledInsightView[]),
    getPaperLedgerSummary(reviewDate),
    historical && !opts.source ? getHistoricalReviewRankings(reviewDate) : { rankings: [], predictionDate: null },
    getPaperLedgerSummary(reviewDate, true),
    getDatedReviewEvidence(reviewDate),
  ]);

  const dailyEd = dailyRows[0];
  const ensModel = quant?.models.find((m) => m.modelId === "ENSEMBLE_FUSION");
  // These values are only measured on the review date. Reuse the saved snapshot on reruns.
  const archived = previous?.data_summary_json;
  const dataSummary = {
    reviewDate,
    promptVersion: INVESTMENT_REVIEW_PROMPT_VERSION,
    sourceVersion: opts.source?.version ?? null,
    totalEquity: trading?.account.totalEquity ?? (archived?.totalEquity ?? null) as number | null,
    initialCash: trading?.account.initialCash ?? (archived?.initialCash ?? null) as number | null,
    availableCash: trading?.account.availableCash ?? (archived?.availableCash ?? null) as number | null,
    marketValue: trading?.account.marketValue ?? (archived?.marketValue ?? null) as number | null,
    openPositionsCount: trading?.positions.length ?? (archived?.openPositionsCount ?? null) as number | null,
    closedTrades: realized.closedTrades,
    winRate: realized.winRate,
    grossProfit: realized.grossProfit,
    netProfit: realized.netProfit,
    totalFees: realized.totalFees,
    decisionCount: dayDecisions.length,
    riskBlocksCount: dayDecisions.filter((d) => d.risk_verdict === "BLOCK").length,
    riskAppetiteScore: dailyEd?.risk_appetite_score ?? null,
    windDirection: dailyEd?.wind_direction ?? null,
    xwlbDivergenceScore: dailyEd?.xwlb_divergence_score ?? null,
    ensembleRankIc: ensModel?.metrics?.rankIcMean == null ? null : Number(ensModel.metrics.rankIcMean),
    top3Quant: opts.source?.rankings ?? quant?.rankings.slice(0, 3).map((r) => `${r.stockName}(${r.code})#${r.rank}`) ?? historicalRanks.rankings,
    modelInsightsComplete: false,
  };

  const marketText = dailyEd
    ? `${dailyEd.wind_direction}，风险偏好 ${dailyEd.risk_appetite_score}/100。新闻联播与盘面偏离度 ${dailyEd.xwlb_divergence_score}（${dailyEd.xwlb_divergence_direction}）。`
    : "";
  const accountFacts = [
    dataSummary.totalEquity != null && `总权益 ${amount(dataSummary.totalEquity)}`,
    dataSummary.availableCash != null && `可用资金 ${amount(dataSummary.availableCash)}`,
    dataSummary.openPositionsCount != null && `持仓 ${dataSummary.openPositionsCount} 只`,
  ].filter(Boolean);
  const accountText = accountFacts.length > 0 ? `当日模拟盘账户快照：${accountFacts.join("，")}。` : "";
  const missingRankText = historical && !opts.source && historicalRanks.predictionDate !== reviewDate
    ? (historicalRanks.predictionDate
      ? `当日盘后量化模型排名缺失，下文量化候选取自上一期 ${historicalRanks.predictionDate} 盘后排名，仅供前序背景参考，不可当作当日新排名。`
      : "当日盘后量化模型排名缺失。")
    : "";
  const evidenceSummary = [
    `复盘日期 ${reviewDate}，模拟盘。`,
    `当日已实现账本：${ledgerText(dayLedger)}。`,
    `截至当日累计已实现账本：${ledgerText(realized)}。`,
    historical && !accountText ? "没有归档的历史账户快照，日志里的仓位和现金数字只是当时记载，不能当作成交后的账户状态。" : "",
    missingRankText,
    accountText,
    marketText,
    `记录 ${dayDecisions.length} 条决策日志，其中明确风控拦截 ${dataSummary.riskBlocksCount} 条。日志条数不等于成交笔数。`,
  ].filter(Boolean).join("\n");
  const sampledDecisions = dayDecisions.slice(0, 15).map((d) => {
    const receiptSummary = summarizeDecisionExecutionReceipt(d);
    const { execution_result_json: _rawExec, ...rest } = d;
    return {
      ...rest,
      execution_receipt: receiptSummary ?? (Object.keys(d.execution_result_json ?? {}).length > 0 ? "已记录执行结果" : "尚未落盘"),
    };
  });
  const holdReceiptLines = dayDecisions
    .filter((d) => d.decision_type === "HOLD_DECISION")
    .map((d) => summarizeDecisionExecutionReceipt(d))
    .filter((line): line is string => Boolean(line));
  const hasRetainedHold = dayDecisions.some((d) =>
    d.decision_type === "HOLD_DECISION"
    && (d.execution_result_json?.status === "RETAINED" || d.execution_result_json?.reason === "PLAN_HOLD_RETAINED"),
  );

  let modelUsed = "deterministic-review-v1";
  let headline = dataSummary.totalEquity === null
    ? `${reviewDate} 投资复盘：记录 ${dayDecisions.length} 项决策`
    : `${reviewDate} 投资复盘：总权益 ¥${dataSummary.totalEquity.toFixed(2)}，记录 ${dayDecisions.length} 项决策`;
  let dailyReviewMd = "";
  let insightsMd = "";
  let decisionReflections: Array<{ decision_key: string; reflection: string }> = [];
  let lessons: InvestmentLesson[] = [];
  let distilledInputs: DistilledInsightInput[] = [];
  let nextDayFocus: string[] = [];

  if (config.modelCallsEnabled) {
    try {
      const res = await runStockChatJson({
        capability: "stockReview",
        purpose: "stock_daily_investment_review",
        subject: `investment_review:${reviewDate}`,
        promptVersion: `${INVESTMENT_REVIEW_PROMPT_VERSION}-body`,
        system:
          "你是写给普通投资者看的模拟盘复盘编辑。只根据所附证据，用简明中文解释哪里判断得对、哪里执行走样，以及下一交易日怎样检验。只输出约定的 JSON，字段里的文字须可以直接发布。",
        user: `写一篇简短、有明确主线的复盘。输出 JSON：
{
  "headline": "一句话概括最重要的发现，35 字内",
  "daily_review_md": "使用两个二级小标题「今天发生了什么」和「最值得复盘的一笔或一个决定」，先说结论，再用 1–2 个关键数字或案例说明。前者写市场与真实成交，后者按原来怎么判断、实际怎么执行、结果如何、下一次怎么核对来写。",
  "insights_md": "用 1–2 个短段写出一条可迁移的经验。给出触发条件、要核对的记录和证据变化时推翻判断的条件，不重复正文数字。",
  "decision_reflections": [{ "decision_key": "原始决策键", "reflection": "40 字内的中文点评" }]
}
写作规则：
- 标题、正文、心得和点评使用自然中文。内部变量、原始 JSON、枚举值、ID、代码块和空值占位符不得出现在读者文案。股票优先写简称，只有可能混淆时带一次证券代码。
- 明确区别当日已实现与累计已实现、计划与成交、候选排名与持仓、结果与推测。累计收益不能归因于今天。无成交时复盘一项有记录的观望、延期或风控决定。无执行回执时只说明未核实，不能断言漏单或违反纪律。
- 区分买卖成交回执与持有续跟回执：若「当日持仓续跟与执行回执」已说明某只持仓盘中核验并按计划继续持有，则表示该持有计划已完成核验并按计划留仓，不产生买卖委托和成交记录属于正常执行，严禁写成「无回执」「持有回执为空」或「计划与成交的对应关系尚未核实」；只有执行回执显示尚未落盘且无对应成交记录时，才说明尚未核实执行结果。成交样本能证明买卖已发生，日志里的仓位和现金比例只作为原计划的记载，不代表收盘或成交后的实际比例。没有成交后快照时，不判定是否清仓、超卖、达到仓位目标或回补现金垫。
- 正的已实现盈亏只证明卖价覆盖了成本及费用。卖后涨跌和排名变化单独陈述。缺少可比较的基准、时间窗口和持有对照时，禁用「躲过下跌」「避险成功」「卖飞」「规则验证通过」等定性。盘弱或排名下滑本身不能证明卖出有利，也不能作为调整仓位阈值的依据。
- 账本的费用是成交记录中的买卖费用。滑点应另用执行基准价对照成交价估算，不能当成费用的组成项来拆。不能从累计盈亏推断交易频率过高，也不能用小样本写出通用买卖阈值。零笔平仓时不写胜率。
- 缺资料时只交代它影响哪条结论、需要核对哪份记录。下一步是核对动作，未经验证的假设不得写成交易指令。少用套话，短段落内直接叙述事实和判断。

【账本、账户与市场】
${evidenceSummary}
${dailyEd?.lead_paragraph ?? ""}

【当日成交样本】
${dated.orders.length
  ? dated.orders.map((o) => `${o.stock} ${o.side === "BUY" ? "买入" : "卖出"} ${o.quantity} 股，成交均价 ${amount(o.price)}，本单费用 ${amount(o.fees)}。`).join("\n")
  : hasRetainedHold
    ? "当日无买卖委托成交（持仓续跟计划已按盘中核验留仓，不产生买卖成交属正常现象）。"
    : "无成交回执。"}

${holdReceiptLines.length ? `【当日持仓续跟与执行回执】\n${holdReceiptLines.join("\n")}\n\n` : ""}【当日已结算卖单样本】
${dated.trades.map((t) => `${t.stock} ${t.quantity} 股，毛盈亏 ${amount(t.gross)}，买卖费用 ${amount(t.fees)}，净盈亏 ${amount(t.net)}。`).join("\n")}

【同日跟踪笔记】
${reviewJson(dated.notes.map((n) => ({
  标的: n.stock,
  跟踪阶段: n.phase === "POST_SELL" ? "卖出后" : "持有中",
  买入后涨跌: n.entry_change == null ? undefined : `${n.entry_change.toFixed(1)}%`,
  卖出后涨跌: n.exit_change == null ? undefined : `${n.exit_change.toFixed(1)}%`,
  笔记: n.analysis,
})))}

【当前持仓（有账户快照时）与该期量化候选】
${reviewJson({ 当前持仓: trading?.positions.map((p) => p.stockName), 量化候选: dataSummary.top3Quant })}

【当日决策样本，决策键仅用于回填点评】
${reviewJson(sampledDecisions)}`,
        schema: DailyReviewBodySchema,
        maxTokens: 8192,
        temperature: 0.25,
        attemptTag: opts.attemptTag,
      });

      modelUsed = res.model;
      headline = res.data.headline.trim();
      dailyReviewMd = res.data.daily_review_md.trim();
      insightsMd = res.data.insights_md.trim();
      decisionReflections = res.data.decision_reflections;

    } catch (err) {
      console.warn("[stock/journal] daily review body call fell back to deterministic summary:", err instanceof Error ? err.message : String(err));
    }

    if (dailyReviewMd) {
      try {
        const res = await runStockChatJson({
          capability: "stockReview",
          purpose: "stock_daily_investment_review",
          subject: `investment_review_insights:${reviewDate}`,
          promptVersion: `${INVESTMENT_REVIEW_PROMPT_VERSION}-insights`,
          system:
            "你负责从模拟盘复盘提炼有证据的经验。所有读者文案用自然中文，不写内部字段、代码、枚举或数据占位符。只输出约定的 JSON。",
          user: `基于下面的复盘和账本，最多提炼两条心得和两项下一交易日观察。每条须有可核验的事实、适用条件和核对动作。
${historical ? "这是历史复盘。distilled_insights 留空，只写复盘观察和记录核对，不修改当前交易规则。" : "长期心得只沉淀已核实且能重复验证的记录核对项。不得从单日仓位记载或单笔成交提炼新的买卖条件。"}
已完成成交与原计划是否按比例执行，是两个不同的问题。盈利不证明卖出后的走势判断正确，未核实执行结果的目标、仓位与现金比例不能写成已验证。禁止建议冻结权限、调整仓位或改变买卖门槛。缺少充分证据时相应数组留空。不要复述正文或编造数据。输出 JSON：
{
  "lessons": [
    {
      "tag": "仓位管理 | 情绪周期 | 风控纪律 | 量化因子 | 择时执行 | 长期跟踪",
      "title": "简短心得标题",
      "detail": "具体观察与原因剖析",
      "rule_update": "可沉淀为下一交易日规则或检查项的具体动作"
    }
  ],
  "distilled_insights": [
    {
      "insight_key": "可选：若本次复盘再次印证或修正了【已沉淀复盘心得库】里的某条心得，请原样填入其 insight_key 以完成强化沉淀；全新心得留空",
      "category": "买点纪律 | 卖点纪律 | 仓位管理 | 风控纪律 | 情绪周期 | 量化因子 | 长期跟踪",
      "title": "18字内精炼可复用心得标题",
      "summary": "60字内提炼的底层经验与适用场景",
      "action_rule": "60字内说明要核对的原始记录与判断标准，不新增买卖规则或门槛",
      "applies_to": "BUY | SELL | HOLD | RISK | ALL",
      "confidence": 0.78
    }
  ],
  "next_day_focus": ["明日重点观察项1", "明日重点观察项2", "明日重点观察项3"]
}

【上一步已生成的今日复盘前半段（请承接此内容续写）】
${JSON.stringify({ headline, daily_review_md: dailyReviewMd, insights_md: insightsMd, decision_reflections: decisionReflections })}

【账本、账户与市场】
${evidenceSummary}

【已沉淀的长期复盘心得库（请在此基础上强化、迭代或补充新心得，避免重复造词）】
${JSON.stringify(
  existingInsights.map((ins) => ({
    insight_key: ins.insightKey,
    category: ins.category,
    applies_to: ins.appliesTo,
    title: ins.title,
    summary: ins.summary,
    action_rule: ins.actionRule,
    reinforce_count: ins.reinforceCount,
    applied_count: ins.appliedCount,
    last_review_date: ins.lastReviewDate,
  })),
)}

【最近历史复盘（用于连续进化，避免重复废话）】
${reviewJson(prevReviews)}`,
          schema: DailyReviewInsightsSchema,
          maxTokens: 6144,
          temperature: 0.25,
          attemptTag: opts.attemptTag,
        });

        if (res.model !== modelUsed) modelUsed = `${modelUsed} + ${res.model}`;
        lessons = res.data.lessons.slice(0, 2).map((l) => ({
          tag: l.tag,
          title: l.title,
          detail: l.detail,
          ruleUpdate: l.rule_update,
        }));
        distilledInputs = res.data.distilled_insights.slice(0, 2).map((d) => ({
          insightKey: d.insight_key,
          category: d.category,
          title: d.title,
          summary: d.summary,
          actionRule: d.action_rule,
          appliesTo: d.applies_to,
          confidence: d.confidence,
        }));
        nextDayFocus = res.data.next_day_focus.slice(0, 2);
        dataSummary.modelInsightsComplete = true;
      } catch (err) {
        console.warn("[stock/journal] daily review insights generation failed:", err instanceof Error ? err.message : String(err));
      }
    }
  }

  if (!dailyReviewMd) {
    dailyReviewMd = [
      "## 今天发生了什么",
      marketText,
      `当日模拟盘${ledgerText(dayLedger)}。`,
      `截至当日，模拟盘累计${ledgerText(realized)}。`,
      accountText,
      "## 下一步核对",
      dayLedger.closedTrades > 0
        ? "逐笔对照成交回执和账单，找出扣费后由盈转亏的交易。"
        : "逐项对照决策日志和成交回执，核实哪些决定已执行，哪些仍待确认。",
    ].filter(Boolean).join("\n\n");
    insightsMd = realized.grossProfit > 0 && realized.netProfit < 0
      ? "截至当日，累计毛盈亏为正，扣除费用后转亏。下一次复盘按卖单核对扣费前后的结果，确认成本集中在哪些成交，再判断是否需要调整执行。"
      : "复盘先核对原决策、成交回执和结算账单。只有当三者能对应到同一笔交易时，才用盈亏检验原判断。";
  }

  if ((previousHasModelBody && modelUsed === "deterministic-review-v1") ||
      (previousHasInsights && !dataSummary.modelInsightsComplete)) {
    return previous;
  }

  return sql.begin(async (tx) => {
    const [saved] = await tx`
      INSERT INTO stock_investment_reviews (
        review_date, model_used, headline, data_summary_json,
        daily_review_md, insights_md, lessons_json, next_day_focus_json,
        decision_count, updated_at
      )
      VALUES (
        ${reviewDate}::date, ${modelUsed}, ${headline}, ${tx.json(dataSummary as never)},
        ${dailyReviewMd}, ${insightsMd}, ${tx.json(lessons as never)},
        ${tx.json(nextDayFocus as never)}, ${dayDecisions.length}, now()
      )
      ON CONFLICT (review_date) DO UPDATE SET
        model_used = EXCLUDED.model_used,
        headline = EXCLUDED.headline,
        data_summary_json = EXCLUDED.data_summary_json,
        daily_review_md = EXCLUDED.daily_review_md,
        insights_md = EXCLUDED.insights_md,
        lessons_json = EXCLUDED.lessons_json,
        next_day_focus_json = EXCLUDED.next_day_focus_json,
        decision_count = EXCLUDED.decision_count,
        updated_at = now()
      RETURNING id, to_char(review_date, 'YYYY-MM-DD') AS review_date, model_used, headline,
                data_summary_json, daily_review_md, insights_md, lessons_json,
                next_day_focus_json, decision_count, created_at, updated_at
    `;

    const reflectionKeys = new Set(sampledDecisions.map((decision) => decision.decision_key));
    for (const ref of decisionReflections) {
      if (!ref.reflection || !reflectionKeys.has(ref.decision_key)) continue;
      if (historical) continue;
      await tx`
        UPDATE stock_decision_logs SET post_reflection = ${ref.reflection}, updated_at = now()
        WHERE decision_key = ${ref.decision_key} AND business_date = ${reviewDate}::date
      `;
    }
    if (!historical && dataSummary.modelInsightsComplete && distilledInputs.length > 0) {
      await persistDistilledReviewInsights({
        reviewDate,
        insights: distilledInputs,
      }, tx);
    }

    return saved!;
  });
}

/** 开放只读查询：投资决策学习档案（支持代码/名称搜索、动作与结果筛选）。 */
export async function queryDecisionLogs(opts: {
  q?: string;
  action?: string;
  outcome?: string;
  date?: string;
  limit?: number;
} = {}) {
  const limit = Math.max(1, Math.min(opts.limit !== undefined && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 60, 200));
  const q = (opts.q ?? "").trim();
  const action = (opts.action ?? "").trim().toUpperCase();
  const outcome = (opts.outcome ?? "").trim().toUpperCase();
  const dateFilter = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : null;

  const rows = await sql<{
    id: string;
    decision_key: string;
    business_date: string;
    decision_type: string;
    plan_id: string | null;
    client_order_id: string | null;
    instrument: string | null;
    stock_name: string;
    sector_name: string;
    action: string;
    model_used: string;
    jev_decision_json: Record<string, unknown>;
    quant_rank: number | null;
    quant_score: number | null;
    sentiment_score: number | null;
    risk_temp: number | null;
    evidence_json: Record<string, unknown>;
    reasoning_md: string;
    risk_verdict: string;
    execution_result_json: Record<string, unknown>;
    outcome_status: string;
    realized_return: number | null;
    post_reflection: string | null;
    created_at: Date;
  }[]>`
    SELECT id, decision_key, to_char(business_date, 'YYYY-MM-DD') AS business_date,
           decision_type, plan_id, client_order_id, instrument, stock_name, sector_name,
           action, model_used, jev_decision_json, quant_rank, quant_score, sentiment_score,
           risk_temp, evidence_json, reasoning_md, risk_verdict, execution_result_json,
           outcome_status, realized_return, post_reflection, created_at
    FROM stock_decision_logs
    WHERE (${dateFilter}::date IS NULL OR business_date = ${dateFilter}::date)
      AND (${action} = '' OR action = ${action})
      AND (${outcome} = '' OR outcome_status = ${outcome})
      AND (${q} = '' OR stock_name ILIKE ${`%${q}%`} OR coalesce(instrument, '') ILIKE ${`%${q}%`} OR reasoning_md ILIKE ${`%${q}%`})
    ORDER BY business_date DESC, created_at DESC
    LIMIT ${limit}
  `;

  return rows.map((r) => ({
    id: Number(r.id),
    decisionKey: r.decision_key,
    businessDate: r.business_date,
    decisionType: r.decision_type,
    planId: r.plan_id,
    clientOrderId: r.client_order_id,
    instrument: r.instrument,
    code: r.instrument ? r.instrument.slice(2) : "",
    stockName: r.stock_name,
    sectorName: r.sector_name,
    action: r.action,
    modelUsed: r.model_used,
    jevDecision: r.jev_decision_json,
    quantRank: r.quant_rank,
    quantScore: r.quant_score,
    sentimentScore: r.sentiment_score,
    riskTemp: r.risk_temp,
    evidence: r.evidence_json,
    reasoningMd: r.reasoning_md,
    riskVerdict: r.risk_verdict,
    executionResult: r.execution_result_json,
    outcomeStatus: r.outcome_status,
    realizedReturn: r.realized_return,
    postReflection: r.post_reflection,
    createdAt: r.created_at.toISOString(),
  }));
}

/** 开放只读查询：复盘学习主页数据（每日复盘归档 + 指定/最新复盘详情 + 沉淀复盘心得库 + 决策统计与列表）。 */
export async function getInvestmentJournalPage(opts: { date?: string; q?: string; action?: string; outcome?: string } = {}) {
  const statsDate = opts.date && isValidDate(opts.date) ? opts.date : null;
  const [archiveRows, statsRows, decisions, distilledInsights, tradeSummary] = await Promise.all([
    sql<{
      review_date: string;
      headline: string;
      model_used: string;
      decision_count: number;
    }[]>`
      SELECT to_char(review_date, 'YYYY-MM-DD') AS review_date, headline, model_used, decision_count
      FROM stock_investment_reviews
      ORDER BY review_date DESC
      LIMIT 60
    `,
    sql<{ total: number; blocked: number; buy_cnt: number; sell_cnt: number }[]>`
      SELECT
        (SELECT count(*)::int FROM stock_decision_logs WHERE (${statsDate}::date IS NULL OR business_date = ${statsDate}::date)) AS total,
        (SELECT count(*)::int FROM stock_decision_logs WHERE decision_type = 'RISK_BLOCKED'
          AND (${statsDate}::date IS NULL OR business_date = ${statsDate}::date)) AS blocked,
        count(*) FILTER (WHERE side = 'BUY')::int AS buy_cnt,
        count(*) FILTER (WHERE side = 'SELL')::int AS sell_cnt
      FROM stock_order_attempts
      WHERE account_key = 'paper:default' AND status = 'FILLED'
        AND (${statsDate}::date IS NULL OR business_date = ${statsDate}::date)
    `,
    queryDecisionLogs({ q: opts.q, action: opts.action, outcome: opts.outcome, date: opts.date, limit: 80 }),
    listDistilledInsights({ status: "ACTIVE", limit: 24 }),
    getPaperLedgerSummary(statsDate, Boolean(statsDate)),
  ]);

  const targetDate = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date)
    ? opts.date
    : (archiveRows[0]?.review_date ?? null);

  const [activeReview] = targetDate
    ? await sql<{
        id: string;
        review_date: string;
        model_used: string;
        headline: string;
        data_summary_json: Record<string, unknown>;
        daily_review_md: string;
        insights_md: string;
        lessons_json: InvestmentLesson[];
        next_day_focus_json: string[];
        decision_count: number;
        updated_at: Date;
      }[]>`
        SELECT id, to_char(review_date, 'YYYY-MM-DD') AS review_date, model_used, headline,
               data_summary_json, daily_review_md, insights_md, lessons_json,
               next_day_focus_json, decision_count, updated_at
        FROM stock_investment_reviews
        WHERE review_date = ${targetDate}::date
        LIMIT 1
      `
    : [];

  const st = statsRows[0];
  return {
    today: beijingDate(Date.now()),
    archive: archiveRows.map((a) => ({
      reviewDate: a.review_date,
      headline: a.headline,
      modelUsed: a.model_used,
      decisionCount: a.decision_count,
    })),
    review: activeReview
      ? {
          id: Number(activeReview.id),
          reviewDate: activeReview.review_date,
          modelUsed: activeReview.model_used,
          headline: activeReview.headline,
          dataSummary: activeReview.data_summary_json,
          dailyReviewMd: activeReview.daily_review_md,
          insightsMd: activeReview.insights_md,
          lessons: Array.isArray(activeReview.lessons_json) ? activeReview.lessons_json : [],
          nextDayFocus: Array.isArray(activeReview.next_day_focus_json) ? activeReview.next_day_focus_json : [],
          decisionCount: activeReview.decision_count,
          updatedAt: activeReview.updated_at.toISOString(),
        }
      : null,
    decisionStats: {
      total: Number(st?.total ?? 0),
      wins: tradeSummary.wins,
      losses: tradeSummary.losses,
      blocked: Number(st?.blocked ?? 0),
      buyCount: Number(st?.buy_cnt ?? 0),
      sellCount: Number(st?.sell_cnt ?? 0),
    },
    distilledInsights,
    decisions,
  };
}
