import { acquireStockTaskLock } from "./stock-task-lock.ts";
import { z } from "zod";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { beijingDate } from "@aihot/contracts/time";
import { runStockChatJson } from "./llm.ts";
import { fetchMarketSignals } from "./market-signals-fetcher.ts";
import { enrichMarketSignalsWithXwlb } from "./resonance-matcher.ts";
import { listDistilledInsights, type DistilledInsightView } from "./review-insights-service.ts";
import { getSectorRanking } from "./sector-service.ts";
import { STANDARD_SECTORS } from "./sectors-seed.ts";
import { fetchTencentQuotes } from "./tencent-quote-fetcher.ts";

export const TRACKING_ANALYSIS_PROMPT_VERSION = "stock-longterm-tracking-v3";
const POST_SELL_TRACK_CALENDAR_DAYS = 30;

export type TrackingWatchStatus = "HOLDING" | "POST_SELL" | "ARCHIVED";

export type TrackingStance =
  | "STRONG_HOLD"
  | "WATCH"
  | "WARN_EXIT"
  | "STRONG_SELL"
  | "POST_SELL_VALIDATED"
  | "POST_SELL_MISSED"
  | "POST_SELL_TRACKING";

const HOLDING_STANCES = ["STRONG_HOLD", "WATCH", "WARN_EXIT", "STRONG_SELL"] as const;
const POST_SELL_STANCES = ["POST_SELL_VALIDATED", "POST_SELL_MISSED", "POST_SELL_TRACKING"] as const;

function trackingNoteSchema(holding: boolean, fallback: TrackingStance) {
  const allowed: readonly TrackingStance[] = holding ? HOLDING_STANCES : POST_SELL_STANCES;
  return z.object({
    stance: z.string().transform((value) => {
      const canonical = value.trim().toUpperCase().replace(/[\s-]+/g, "_") as TrackingStance;
      return allowed.includes(canonical) ? canonical : fallback;
    }),
    signal_strength: z.coerce.number().finite().transform((value) => Math.max(0, Math.min(100, value))),
    summary: z.string().trim().min(6),
    analysis_md: z.string().trim().min(20),
    action_suggestion: z.string().trim().min(4),
  });
}

export interface TrackingNoteView {
  id: number;
  instrument: string;
  trackDate: string;
  phase: "HOLDING" | "POST_SELL";
  stance: TrackingStance;
  signalStrength: number;
  priceSnapshot: number;
  pnlSinceEntryPct: number | null;
  changeSinceExitPct: number | null;
  quantRank: number | null;
  quantScore: number | null;
  sentimentScore: number | null;
  sectorContext: Record<string, unknown>;
  xwlbContext: Record<string, unknown>;
  insightContext: Record<string, unknown>;
  analysisMd: string;
  actionSuggestion: string;
  modelUsed: string;
  updatedAt: string;
}

export interface TrackingWatchView {
  id: number;
  instrument: string;
  code: string;
  stockName: string;
  sectorName: string;
  status: TrackingWatchStatus;
  entryDate: string | null;
  entryTime: string | null;
  entryPrice: number;
  entrySignalScore: number | null;
  entryThesis: string;
  exitDate: string | null;
  exitTime: string | null;
  exitPrice: number | null;
  exitSignalScore: number | null;
  exitThesis: string;
  lastPrice: number;
  sinceEntryPct: number | null;
  sinceExitPct: number | null;
  latestStance: TrackingStance;
  latestSignalScore: number | null;
  latestSummary: string;
  lastTrackedDate: string | null;
  trackingDays: number;
  trackUntilDate: string | null;
  updatedAt: string;
  notes: TrackingNoteView[];
}

function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return dt.toISOString().slice(0, 10);
}

function calcPct(nowPx: number, basePx: number | null | undefined): number | null {
  if (!basePx || basePx <= 0 || !nowPx || nowPx <= 0) return null;
  return Number((((nowPx - basePx) / basePx) * 100).toFixed(2));
}

/**
 * 将当前模拟盘持仓、近期已成交买单、以及已闭环卖单自动同步进长期跟踪档案 `stock_tracking_watches`：
 * - 只要买入成交，立刻进入 `HOLDING` 长期跟踪；
 * - 只要卖出清仓，自动切换为 `POST_SELL` 继续跟踪 30 自然日（约 20 交易日），检验卖后走势与复盘；
 * - 自动拉取腾讯实时行情更新当前价、买入以来盈亏与卖出后涨跌幅。
 */
export async function syncTrackedStocksFromPortfolio(accountKey = "paper:default"): Promise<{
  holdingCount: number;
  postSellCount: number;
}> {
  const today = beijingDate(Date.now());

  const [positions, realizedTrades, latestDecisions, rankMeta] = await Promise.all([
    sql<{
      instrument: string;
      stock_name: string;
      quantity: number;
      avg_cost: number;
      last_price: number;
      buy_date: string;
      plan_id: string | null;
    }[]>`
      SELECT instrument, stock_name, quantity, avg_cost, last_price,
             to_char(buy_date, 'YYYY-MM-DD') AS buy_date, plan_id
      FROM stock_trading_positions
      WHERE account_key = ${accountKey} AND quantity > 0
    `,
    sql<{
      instrument: string;
      stock_name: string;
      buy_date: string;
      sell_date: string;
      buy_price: number;
      sell_price: number;
      buy_plan_id: string | null;
      sell_plan_id: string | null;
      buy_order_id: string;
      sell_order_id: string;
    }[]>`
      SELECT DISTINCT ON (t.instrument)
             t.instrument, t.stock_name,
             to_char(buy_date, 'YYYY-MM-DD') AS buy_date,
             to_char(sell_date, 'YYYY-MM-DD') AS sell_date,
             t.buy_price, t.sell_price, t.buy_order_id, t.sell_order_id,
             bo.plan_id AS buy_plan_id, so.plan_id AS sell_plan_id
      FROM stock_realized_trades t
      LEFT JOIN stock_order_attempts bo ON bo.client_order_id = t.buy_order_id
      LEFT JOIN stock_order_attempts so ON so.client_order_id = t.sell_order_id
      WHERE t.account_key = ${accountKey}
      ORDER BY t.instrument, t.sell_date DESC, t.created_at DESC
    `,
    sql<{
      instrument: string;
      action: string;
      plan_id: string | null;
      client_order_id: string | null;
      decision_type: string;
      business_date: string;
      sector_name: string;
      reasoning_md: string;
      evidence_json: Record<string, unknown>;
    }[]>`
      SELECT instrument, action, plan_id, client_order_id, decision_type, to_char(business_date, 'YYYY-MM-DD') AS business_date, sector_name, reasoning_md, evidence_json
      FROM stock_decision_logs
      WHERE instrument IS NOT NULL AND decision_type IN ('BUY_DECISION', 'SELL_DECISION', 'EXECUTION_RESULT') AND risk_verdict <> 'BLOCK'
      ORDER BY business_date DESC, created_at DESC, id DESC
    `,
    sql<{ instrument: string; sector_name: string; stock_name: string }[]>`
      SELECT DISTINCT ON (r.instrument) r.instrument, r.sector_name, r.stock_name
      FROM stock_prediction_ranks r
      JOIN stock_model_versions mv ON mv.id = r.model_version_id
      WHERE r.model_id = 'ENSEMBLE_FUSION'
      ORDER BY r.instrument, r.prediction_date DESC, mv.created_at DESC, mv.id DESC
    `,
  ]);

  const buyDecisionByPlan = new Map([...latestDecisions].reverse().filter((d) => d.decision_type === "BUY_DECISION")
    .map((d) => [`${d.instrument}:${d.plan_id}`, d]));
  const sectorByInst = new Map(rankMeta.map((r) => [r.instrument, r.sector_name]));
  const heldSet = new Set(positions.map((p) => p.instrument));

  const newEntry = sql`(stock_tracking_watches.status <> 'HOLDING' OR
    stock_tracking_watches.entry_date IS DISTINCT FROM EXCLUDED.entry_date)`;

  // 1. 同步所有持有中持仓 -> HOLDING
  for (const p of positions) {
    const buyDec = p.plan_id ? buyDecisionByPlan.get(`${p.instrument}:${p.plan_id}`) : undefined;
    const sector = buyDec?.sector_name || sectorByInst.get(p.instrument) || "";
    const entryThesis = buyDec?.reasoning_md?.slice(0, 1500) || "由 AI 强买入信号触发建仓，进入持续跟踪观察。";
    const entrySignalScore = Number(buyDec?.evidence_json?.signalScore ?? NaN);
    const px = p.last_price > 0 ? p.last_price : p.avg_cost;
    const sinceEntry = calcPct(px, p.avg_cost);

    await sql`
      INSERT INTO stock_tracking_watches (
        instrument, code, stock_name, sector_name, status,
        entry_date, entry_price, entry_signal_score, entry_thesis,
        last_price, since_entry_pct, latest_stance, updated_at
      )
      VALUES (
        ${p.instrument}, ${p.instrument.slice(2)}, ${p.stock_name}, ${sector}, 'HOLDING',
        ${p.buy_date}::date, ${p.avg_cost}, ${Number.isFinite(entrySignalScore) ? entrySignalScore : null}, ${entryThesis},
        ${px}, ${sinceEntry}, 'WATCH', now()
      )
      ON CONFLICT (instrument) DO UPDATE SET
        stock_name = COALESCE(NULLIF(EXCLUDED.stock_name, ''), stock_tracking_watches.stock_name),
        sector_name = COALESCE(NULLIF(EXCLUDED.sector_name, ''), stock_tracking_watches.sector_name),
        status = 'HOLDING',
        entry_date = COALESCE(EXCLUDED.entry_date, stock_tracking_watches.entry_date),
        entry_price = CASE WHEN EXCLUDED.entry_price > 0 THEN EXCLUDED.entry_price ELSE stock_tracking_watches.entry_price END,
        entry_signal_score = CASE WHEN ${newEntry} THEN EXCLUDED.entry_signal_score ELSE stock_tracking_watches.entry_signal_score END,
        entry_thesis = CASE WHEN ${newEntry} OR stock_tracking_watches.entry_thesis = '' THEN EXCLUDED.entry_thesis ELSE stock_tracking_watches.entry_thesis END,
        exit_date = NULL,
        exit_price = NULL,
        exit_signal_score = NULL,
        exit_thesis = '',
        since_exit_pct = NULL,
        latest_stance = CASE WHEN ${newEntry} THEN 'WATCH' ELSE stock_tracking_watches.latest_stance END,
        latest_signal_score = CASE WHEN ${newEntry} THEN NULL ELSE stock_tracking_watches.latest_signal_score END,
        latest_summary = CASE WHEN ${newEntry} THEN '' ELSE stock_tracking_watches.latest_summary END,
        last_tracked_date = CASE WHEN ${newEntry} THEN NULL ELSE stock_tracking_watches.last_tracked_date END,
        tracking_days = CASE WHEN ${newEntry} THEN 0 ELSE stock_tracking_watches.tracking_days END,
        track_until_date = NULL,
        last_price = CASE WHEN EXCLUDED.last_price > 0 THEN EXCLUDED.last_price ELSE stock_tracking_watches.last_price END,
        since_entry_pct = COALESCE(EXCLUDED.since_entry_pct, stock_tracking_watches.since_entry_pct),
        updated_at = now()
    `;
  }

  function evidenceForFill(instrument: string, action: "BUY" | "SELL", planId: string | null, orderId: string, date: string) {
    const decisions = latestDecisions.filter((row) => row.instrument === instrument && row.action === action);
    const exactPlan = planId && decisions.find((row) => row.plan_id === planId && row.decision_type === `${action}_DECISION`);
    const exactFill = decisions.find((row) => row.client_order_id === orderId && row.decision_type === "EXECUTION_RESULT");
    const sameDayPlans = decisions.filter((row) => row.business_date === date && row.decision_type === `${action}_DECISION`);
    return exactPlan || exactFill || (!planId && sameDayPlans.length === 1 ? sameDayPlans[0] : undefined);
  }

  const newExit = sql`(stock_tracking_watches.status = 'HOLDING' OR
    stock_tracking_watches.exit_date IS DISTINCT FROM EXCLUDED.exit_date)`;

  // 2. 同步已卖出清仓标的 -> POST_SELL（保留 30 自然日卖后跟踪）
  for (const t of realizedTrades) {
    if (heldSet.has(t.instrument)) continue;
    const buyDec = evidenceForFill(t.instrument, "BUY", t.buy_plan_id, t.buy_order_id, t.buy_date);
    const sellDec = evidenceForFill(t.instrument, "SELL", t.sell_plan_id, t.sell_order_id, t.sell_date);
    const sector = sellDec?.sector_name || buyDec?.sector_name || sectorByInst.get(t.instrument) || "";
    const entryThesis = buyDec?.reasoning_md?.slice(0, 1500) || "";
    const exitThesis = sellDec?.reasoning_md?.slice(0, 1500) || "已核对平仓成交，原卖出依据未留档。";
    const exitSignalScore = Number(sellDec?.evidence_json?.signalScore ?? NaN);
    const trackUntil = addDays(t.sell_date, POST_SELL_TRACK_CALENDAR_DAYS);
    const status: TrackingWatchStatus = today <= trackUntil ? "POST_SELL" : "ARCHIVED";

    await sql`
      INSERT INTO stock_tracking_watches (
        instrument, code, stock_name, sector_name, status,
        entry_date, entry_price, entry_thesis,
        exit_date, exit_price, exit_signal_score, exit_thesis,
        last_price, since_entry_pct, since_exit_pct, latest_stance, track_until_date, updated_at
      )
      VALUES (
        ${t.instrument}, ${t.instrument.slice(2)}, ${t.stock_name}, ${sector}, ${status},
        ${t.buy_date}::date, ${t.buy_price}, ${entryThesis},
        ${t.sell_date}::date, ${t.sell_price}, ${Number.isFinite(exitSignalScore) ? exitSignalScore : null}, ${exitThesis},
        ${t.sell_price}, ${calcPct(t.sell_price, t.buy_price)}, 0, 'POST_SELL_TRACKING', ${trackUntil}::date, now()
      )
      ON CONFLICT (instrument) DO UPDATE SET
        stock_name = COALESCE(NULLIF(EXCLUDED.stock_name, ''), stock_tracking_watches.stock_name),
        sector_name = COALESCE(NULLIF(EXCLUDED.sector_name, ''), stock_tracking_watches.sector_name),
        status = EXCLUDED.status,
        exit_date = EXCLUDED.exit_date,
        exit_price = EXCLUDED.exit_price,
        exit_signal_score = EXCLUDED.exit_signal_score,
        exit_thesis = EXCLUDED.exit_thesis,
        track_until_date = EXCLUDED.track_until_date,
        since_exit_pct = CASE WHEN ${newExit} THEN 0 ELSE stock_tracking_watches.since_exit_pct END,
        latest_stance = CASE WHEN ${newExit} THEN 'POST_SELL_TRACKING' ELSE stock_tracking_watches.latest_stance END,
        latest_signal_score = CASE WHEN ${newExit} THEN NULL ELSE stock_tracking_watches.latest_signal_score END,
        latest_summary = CASE WHEN ${newExit} THEN '' ELSE stock_tracking_watches.latest_summary END,
        last_tracked_date = CASE WHEN ${newExit} THEN NULL ELSE stock_tracking_watches.last_tracked_date END,
        tracking_days = CASE WHEN ${newExit} THEN 0 ELSE stock_tracking_watches.tracking_days END,
        updated_at = now()
    `;
  }

  // 3. 把不在当前持仓里但状态仍为 HOLDING 的条目转为 POST_SELL（兜底防漏）
  const activeWatches = await sql<{
    id: string;
    instrument: string;
    code: string;
    status: TrackingWatchStatus;
    entry_price: number;
    exit_price: number | null;
    last_price: number;
    track_until_date: string | null;
  }[]>`
    SELECT id, instrument, code, status, entry_price, exit_price, last_price,
           to_char(track_until_date, 'YYYY-MM-DD') AS track_until_date
    FROM stock_tracking_watches
    WHERE status IN ('HOLDING', 'POST_SELL')
  `;

  for (const w of activeWatches) {
    if (w.status === "HOLDING" && !heldSet.has(w.instrument)) {
      const trackUntil = addDays(today, POST_SELL_TRACK_CALENDAR_DAYS);
      await sql`
        UPDATE stock_tracking_watches
        SET status = 'POST_SELL',
            exit_date = COALESCE(exit_date, ${today}::date),
            exit_price = COALESCE(exit_price, NULLIF(last_price, 0)),
            track_until_date = COALESCE(track_until_date, ${trackUntil}::date),
            updated_at = now()
        WHERE id = ${w.id} AND status = ${w.status}
      `;
      w.status = "POST_SELL";
    } else if (w.status === "POST_SELL" && w.track_until_date && today > w.track_until_date) {
      await sql`
        UPDATE stock_tracking_watches SET status = 'ARCHIVED', updated_at = now() WHERE id = ${w.id}
      `;
      w.status = "ARCHIVED";
    }
  }

  // 4. 拉取腾讯实时最新行情，更新所有活跃跟踪股的最新价格、持有盈亏与卖后涨跌幅
  const liveTargets = activeWatches.filter((w) => w.status === "HOLDING" || w.status === "POST_SELL");
  if (liveTargets.length > 0) {
    const quotes = await fetchTencentQuotes(liveTargets.map((w) => w.code || w.instrument.slice(2))).catch(() => ({}));
    for (const w of liveTargets) {
      const code = w.code || w.instrument.slice(2);
      const q = (quotes as Awaited<ReturnType<typeof fetchTencentQuotes>>)[code];
      const quotedPrice = q && !q.isStale && q.price > 0 ? q.price : null;
      const px = quotedPrice ?? w.last_price;
      if (quotedPrice !== null && w.status === "HOLDING") {
        await sql`UPDATE stock_trading_positions SET last_price = ${quotedPrice}, updated_at = now()
          WHERE account_key = ${accountKey} AND instrument = ${w.instrument} AND last_price IS DISTINCT FROM ${quotedPrice}`;
      }
      if (px > 0) {
        const sinceEntry = calcPct(px, w.entry_price);
        const sinceExit = w.exit_price ? calcPct(px, w.exit_price) : null;
        await sql`
          UPDATE stock_tracking_watches
          SET last_price = ${px},
              since_entry_pct = COALESCE(${sinceEntry}, since_entry_pct),
              since_exit_pct = COALESCE(${sinceExit}, since_exit_pct),
              updated_at = now()
          WHERE id = ${w.id}
        `;
      }
    }
  }

  return {
    holdingCount: liveTargets.filter((w) => w.status === "HOLDING").length,
    postSellCount: liveTargets.filter((w) => w.status === "POST_SELL").length,
  };
}

/**
 * 采集单只跟踪股票的全维度上下文：
 * 1) 量化排名/综合分/下行风险/点时情感；
 * 2) 投资洞察（最新股市日报核心观点与风向 + 近 5 日 AI 研报提及）；
 * 3) 历史复盘（近 3 期每日复盘心得教训 + 该股历次决策日志）；
 * 4) 投资板块（同花顺板块主力资金流 + 板块近期政策提及频次）；
 * 5) 新闻联播（近 7 日新闻联播与该股/所属板块相关的政策信号与摘要）；
 * 6) 个股与板块近 72 小时财联社电报 + 高危事件库（stock_event_facts）。
 */
export async function collectStockIntelligenceContext(opts: {
  instrument: string;
  code: string;
  stockName: string;
  sectorName: string;
  trackDate: string;
}) {
  const { instrument, code, stockName, sectorName, trackDate } = opts;
  const kwName = stockName ? `%${stockName}%` : `%${code}%`;
  const kwSector = sectorName ? `%${sectorName.slice(0, 4)}%` : "";

  const [
    rankRows,
    dailyRows,
    recentReports,
    recentReviews,
    distilledInsights,
    pastDecisions,
    xwlbDays,
    xwlbSectorMentions,
    recentTelegraphs,
    recentEvents,
    rawSignals,
    rank7d,
    rank1d,
  ] = await Promise.all([
    sql<{
      prediction_date: string;
      rank: number;
      score: number;
      expected_return: number;
      up_prob: number;
      downside_quantile: number;
      sentiment_score: number;
      sector_name: string;
      meta_json: Record<string, unknown>;
    }[]>`
      SELECT DISTINCT ON (r.prediction_date)
             to_char(r.prediction_date, 'YYYY-MM-DD') AS prediction_date,
             r.rank, r.score, r.expected_return, r.up_prob, r.downside_quantile,
             r.sentiment_score, r.sector_name, r.meta_json
      FROM stock_prediction_ranks r
      JOIN stock_model_versions mv ON mv.id = r.model_version_id
      WHERE r.model_id = 'ENSEMBLE_FUSION' AND r.instrument = ${instrument}
      ORDER BY r.prediction_date DESC, mv.created_at DESC, mv.id DESC
      LIMIT 5
    `,
    sql<{
      report_date: string;
      title: string;
      lead_paragraph: string;
      wind_direction: string;
      risk_appetite_score: number;
      xwlb_divergence_direction: string;
      xwlb_divergence_score: number;
      content_json: Record<string, unknown>;
    }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, title, lead_paragraph,
             wind_direction, risk_appetite_score, xwlb_divergence_direction,
             xwlb_divergence_score, content_json
      FROM stock_daily_editions
      ORDER BY report_date DESC
      LIMIT 2
    `,
    sql<{
      report_date: string;
      slot: string;
      summary: string;
      market_mood: string;
      stocks_json: Array<Record<string, unknown>>;
    }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, slot, summary, market_mood, stocks_json
      FROM stock_reports
      WHERE report_date >= (${trackDate}::date - interval '5 days')
      ORDER BY report_date DESC, id DESC
      LIMIT 8
    `,
    sql<{
      review_date: string;
      headline: string;
      insights_md: string;
      lessons_json: unknown[];
      next_day_focus_json: string[];
    }[]>`
      SELECT to_char(review_date, 'YYYY-MM-DD') AS review_date, headline, insights_md,
             lessons_json, next_day_focus_json
      FROM stock_investment_reviews
      ORDER BY review_date DESC
      LIMIT 3
    `,
    listDistilledInsights({ status: "ACTIVE", limit: 10 }).catch(() => [] as DistilledInsightView[]),
    sql<{
      business_date: string;
      action: string;
      quant_rank: number | null;
      risk_verdict: string;
      reasoning_md: string;
      outcome_status: string;
      realized_return: number | null;
      post_reflection: string | null;
    }[]>`
      SELECT to_char(business_date, 'YYYY-MM-DD') AS business_date, action, quant_rank,
             risk_verdict, reasoning_md, outcome_status, realized_return, post_reflection
      FROM stock_decision_logs
      WHERE instrument = ${instrument}
      ORDER BY business_date DESC, created_at DESC
      LIMIT 6
    `,
    sql<{
      report_date: string;
      summary: string;
      market_mood: string;
      insight_md: string;
    }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, summary, market_mood, insight_md
      FROM stock_xwlb_days
      WHERE status = 'done'
      ORDER BY report_date DESC
      LIMIT 3
    `,
    kwSector
      ? sql<{
          report_date: string;
          sector_name: string;
          direction: string;
          excerpt: string;
          sub_concepts: unknown[];
        }[]>`
          SELECT to_char(m.report_date, 'YYYY-MM-DD') AS report_date,
                 s.name AS sector_name, m.direction, m.excerpt, m.sub_concepts
          FROM stock_sector_mentions m
          JOIN stock_sectors s ON s.slug = m.sector_slug
          WHERE m.report_date >= (${trackDate}::date - interval '10 days')
            AND (s.name ILIKE ${kwSector} OR m.excerpt ILIKE ${kwName})
          ORDER BY m.report_date DESC
          LIMIT 6
        `
      : Promise.resolve([]),
    sql<{
      ctime: number;
      level: string;
      title: string | null;
      content: string;
      ai_summary: string | null;
    }[]>`
      SELECT ctime, level, title, content, ai_summary
      FROM stock_telegraphs
      WHERE ctime >= extract(epoch from (now() - interval '72 hours'))
        AND (
          content ILIKE ${kwName}
          OR title ILIKE ${kwName}
          OR content ILIKE ${`%${code}%`}
          OR (${kwSector !== ""} AND (content ILIKE ${kwSector} OR title ILIKE ${kwSector}))
        )
      ORDER BY ctime DESC
      LIMIT 6
    `,
    sql<{
      published_at: Date;
      source_type: string;
      event_role: string;
      title: string;
    }[]>`
      SELECT published_at, source_type, event_role, title
      FROM stock_event_facts
      WHERE published_at >= now() - interval '7 days'
        AND (${instrument} = ANY(instruments) OR title ILIKE ${kwName})
      ORDER BY published_at DESC
      LIMIT 8
    `,
    fetchMarketSignals().catch(() => null),
    getSectorRanking("7d", trackDate).catch(() => ({ window: "7d" as const, startDate: "", endDate: "", items: [] })),
    getSectorRanking("1d", trackDate).catch(() => ({ window: "1d" as const, startDate: "", endDate: "", items: [] })),
  ]);

  const liveSignals =
    rawSignals && !rawSignals.degraded && rawSignals.date === trackDate
      ? {
          ...enrichMarketSignalsWithXwlb({
            signals: rawSignals,
            allSectors: STANDARD_SECTORS,
            rank7d: rank7d.items,
            rank1d: rank1d.items,
            focusStocks: [],
          }),
          // Preserve full flow lists alongside boardFlowIndex lookup for sectors outside Top12.
          industryFlows: rawSignals.industryFlows,
          conceptFlows: rawSignals.conceptFlows,
        }
      : null;

  const effectiveSector = sectorName || rankRows[0]?.sector_name || "";

  const findBySectorName = <T extends { name: string }>(items: readonly T[] | undefined, target: string): T | undefined => {
    if (!items || !target) return undefined;
    return (
      items.find((item) => item.name === target) ??
      items.find((item) => item.name.includes(target) || target.includes(item.name))
    );
  };

  // 匹配投资板块资金流与热点共振（优先精确匹配；未命中 Top30 时回退全量 boardFlowIndex）
  const matchedIndustry = findBySectorName(liveSignals?.industryFlows, effectiveSector);
  const matchedConcept = findBySectorName(liveSignals?.conceptFlows, effectiveSector);
  const indexFlowEntry =
    !matchedIndustry && !matchedConcept && effectiveSector && liveSignals?.boardFlowIndex
      ? liveSignals.boardFlowIndex[effectiveSector]
        ? ([effectiveSector, liveSignals.boardFlowIndex[effectiveSector]] as const)
        : Object.entries(liveSignals.boardFlowIndex).find(
            ([name]) => name.includes(effectiveSector) || effectiveSector.includes(name),
          )
      : undefined;
  const matchedResonance = findBySectorName(liveSignals?.resonances, effectiveSector);

  // 匹配近期 AI 研报里对该股或所属板块的直接提及
  const reportHits: Array<{ date: string; slot: string; matchType: string; summary: string }> = [];
  for (const rep of recentReports) {
    const picks = Array.isArray(rep.stocks_json) ? rep.stocks_json : [];
    const directPick = picks.find(
      (p) => String(p.code ?? "") === code || (stockName && String(p.name ?? "").includes(stockName)),
    );
    if (directPick) {
      reportHits.push({
        date: rep.report_date,
        slot: rep.slot,
        matchType: `研报点名(${String(directPick.strength ?? "")})`,
        summary: `${String(directPick.logic ?? "")} | 风险: ${String(directPick.risk ?? "")}`.slice(0, 280),
      });
    } else if (effectiveSector && picks.some((p) => String(p.sector ?? "").includes(effectiveSector.slice(0, 3)))) {
      reportHits.push({
        date: rep.report_date,
        slot: rep.slot,
        matchType: "同板块研报催化",
        summary: rep.summary.slice(0, 220),
      });
    }
  }

  const latestDaily = dailyRows[0] ?? null;
  const riskOnlyEvents = recentEvents.filter((e) => e.event_role === "RISK_ONLY");
  const quantHistory = rankRows.map((r) => ({
    date: r.prediction_date,
    rank: r.rank,
    score: Number((r.score * 100).toFixed(1)),
    expectedReturnPct: Number((r.expected_return * 100).toFixed(2)),
    downsideQ10Pct: Number((r.downside_quantile * 100).toFixed(2)),
    sentimentScore: Number(r.sentiment_score.toFixed(2)),
    riskOnlyVeto: Boolean(r.meta_json?.riskOnlyVeto),
    isSt: Boolean(r.meta_json?.isSt),
  }));

  return {
    effectiveSector,
    sectorContext: {
      sectorName: effectiveSector || "未分类",
      industryFlow: matchedIndustry
        ? {
            name: matchedIndustry.name,
            changePct: matchedIndustry.changePct,
            mainNetYi: matchedIndustry.mainNetYi,
            leader: matchedIndustry.leader,
          }
        : indexFlowEntry
          ? {
              name: indexFlowEntry[0],
              changePct: indexFlowEntry[1].changePct,
              mainNetYi: indexFlowEntry[1].mainNetYi,
              leader: indexFlowEntry[1].leader,
            }
          : null,
      conceptFlow: matchedConcept
        ? {
            name: matchedConcept.name,
            changePct: matchedConcept.changePct,
            mainNetYi: matchedConcept.mainNetYi,
            leader: matchedConcept.leader,
          }
        : null,
      policyCapitalResonance: matchedResonance
        ? {
            level: matchedResonance.level,
            score: matchedResonance.score,
            xwlb7dCount: matchedResonance.xwlb7dCount,
            xwlbTrend: matchedResonance.xwlbTrend,
          }
        : null,
      marketHotThemes: (liveSignals?.hotThemes ?? []).slice(0, 5).map((h) => `${h.theme}(${h.count})`),
    },
    xwlbContext: {
      latestDays: xwlbDays.map((x) => ({
        date: x.report_date,
        mood: x.market_mood,
        summary: x.summary.slice(0, 220),
      })),
      sectorMentions: xwlbSectorMentions.map((m) => ({
        date: m.report_date,
        sector: m.sector_name,
        direction: m.direction,
        excerpt: m.excerpt.slice(0, 200),
      })),
      divergenceDirection: latestDaily?.xwlb_divergence_direction ?? "结构分化",
      divergenceScore: latestDaily?.xwlb_divergence_score ?? 0,
    },
    insightContext: {
      quantHistory,
      latestDaily: latestDaily
        ? {
            date: latestDaily.report_date,
            title: latestDaily.title,
            windDirection: latestDaily.wind_direction,
            riskAppetiteScore: latestDaily.risk_appetite_score,
            lead: latestDaily.lead_paragraph.slice(0, 260),
          }
        : null,
      reportHits: reportHits.slice(0, 6),
      recentReviews: recentReviews.map((rv) => ({
        date: rv.review_date,
        headline: rv.headline,
        lessons: Array.isArray(rv.lessons_json) ? rv.lessons_json.slice(0, 3) : [],
        nextDayFocus: Array.isArray(rv.next_day_focus_json) ? rv.next_day_focus_json.slice(0, 3) : [],
      })),
      distilledInsights: distilledInsights.map((ins) => ({
        insightKey: ins.insightKey,
        category: ins.category,
        appliesTo: ins.appliesTo,
        title: ins.title,
        actionRule: ins.actionRule,
        reinforceCount: ins.reinforceCount,
      })),
      pastDecisions: pastDecisions.map((d) => ({
        date: d.business_date,
        action: d.action,
        rank: d.quant_rank,
        verdict: d.risk_verdict,
        outcome: d.outcome_status,
        realizedReturn: d.realized_return,
        reflection: d.post_reflection,
        reasoning: d.reasoning_md.slice(0, 240),
      })),
      telegraphs: recentTelegraphs.map((t) => ({
        ctime: t.ctime,
        level: t.level,
        title: (t.title || t.content).slice(0, 140),
        aiSummary: t.ai_summary?.slice(0, 160) ?? null,
      })),
      riskOnlyCount: riskOnlyEvents.length,
      riskOnlyTitles: riskOnlyEvents.map((e) => e.title.slice(0, 120)),
    },
  };
}

/**
 * 对所有活跃跟踪标的（持有中 HOLDING + 卖后追踪中 POST_SELL）执行一轮深度多维长期跟踪分析：
 * 结合投资洞察、每日复盘、投资板块、新闻联播、电报与量化因子，输出结构化跟踪日志并落库。
 */
export async function runLongTermTrackingUpdate(opts: {
  trackDate?: string;
  attemptTag?: string;
  accountKey?: string;
} = {}): Promise<{ updated: number; holdingCount: number; postSellCount: number }> {
  const release = await acquireStockTaskLock("position-tracking", () => new Error("持仓跟踪正在运行"));
  try {
    return await updateTrackingWatches(opts);
  } finally {
    await release();
  }
}

async function updateTrackingWatches(opts: { trackDate?: string; attemptTag?: string; accountKey?: string }) {
  const trackDate = opts.trackDate ?? beijingDate(Date.now());
  const syncRes = await syncTrackedStocksFromPortfolio(opts.accountKey ?? "paper:default");

  const watches = await sql<{
    id: string;
    instrument: string;
    code: string;
    stock_name: string;
    sector_name: string;
    status: "HOLDING" | "POST_SELL";
    entry_date: string | null;
    entry_price: number;
    entry_thesis: string;
    exit_date: string | null;
    exit_price: number | null;
    exit_thesis: string;
    last_price: number;
    since_entry_pct: number | null;
    since_exit_pct: number | null;
    tracking_days: number;
  }[]>`
    SELECT id, instrument, code, stock_name, sector_name, status,
           to_char(entry_date, 'YYYY-MM-DD') AS entry_date, entry_price, entry_thesis,
           to_char(exit_date, 'YYYY-MM-DD') AS exit_date, exit_price, exit_thesis,
           last_price, since_entry_pct, since_exit_pct, tracking_days
    FROM stock_tracking_watches
    WHERE status IN ('HOLDING', 'POST_SELL')
    ORDER BY last_tracked_date ASC NULLS FIRST,
      (SELECT max(n.updated_at) FROM stock_tracking_notes n WHERE n.watch_id = stock_tracking_watches.id) ASC NULLS FIRST,
      id ASC
    LIMIT 16
  `;

  let updated = 0;

  for (const w of watches) {
    const intel = await collectStockIntelligenceContext({
      instrument: w.instrument,
      code: w.code || w.instrument.slice(2),
      stockName: w.stock_name,
      sectorName: w.sector_name,
      trackDate,
    });
    const { quantHistory } = intel.insightContext;
    const latestQuant = quantHistory[0] ?? null;

    // 确定性基线研判（无 LLM 或失败时保底）
    let stance: TrackingStance = w.status === "HOLDING" ? "WATCH" : "POST_SELL_TRACKING";
    let signalStrength = 50;
    let summary = "";
    let analysisMd = "";
    let actionSuggestion = "";
    let modelUsed = "deterministic-tracker-v1";

    const pnl = w.since_entry_pct;
    const postExitChg = w.since_exit_pct;
    const hasRiskVeto = intel.insightContext.riskOnlyCount > 0 || Boolean(latestQuant?.riskOnlyVeto || latestQuant?.isSt);

    const fmtSigned = (v: number | null | undefined) =>
      v === null || v === undefined || !Number.isFinite(v) ? "--" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
    const prevQuant = quantHistory[1] ?? null;
    const rankDeltaText =
      latestQuant && prevQuant
        ? prevQuant.rank === latestQuant.rank
          ? "较前日持平"
          : prevQuant.rank > latestQuant.rank
            ? `较前日上升 ${prevQuant.rank - latestQuant.rank} 位`
            : `较前日回落 ${latestQuant.rank - prevQuant.rank} 位`
        : "暂无前日对比";
    const indFlow = intel.sectorContext.industryFlow;
    const conFlow = intel.sectorContext.conceptFlow;
    const reso = intel.sectorContext.policyCapitalResonance;
    const daily = intel.insightContext.latestDaily;
    const stopLossRef = w.entry_price > 0 ? (w.entry_price * 0.94).toFixed(2) : "--";

    if (w.status === "HOLDING") {
      if (hasRiskVeto || (pnl !== null && pnl <= -7)) {
        stance = "STRONG_SELL";
        signalStrength = 88;
        summary = hasRiskVeto
          ? `触发高危负面事件拦截，建议执行强卖出离场`
          : `浮亏 ${pnl?.toFixed(2)}% 触及止损保护线，触发强卖出信号`;
        actionSuggestion = hasRiskVeto
          ? "触发高危负面风控信号，纳入次日早盘强卖出计划，不抱幻想。"
          : `浮亏已触及止损线（参考保护位 ¥${stopLossRef}），纳入次日早盘卖出计划控制回撤。`;
      } else if (latestQuant && latestQuant.rank <= 5 && (reso || latestQuant.sentimentScore >= 0.05)) {
        stance = "STRONG_HOLD";
        signalStrength = 80;
        summary = `量化排名前列(#${latestQuant.rank})且板块/舆情共振良好，核心逻辑延续`;
        actionSuggestion = `逻辑强化继续持有，守住 ¥${stopLossRef} 保护位，未放量突破或排名掉出前 10 前不盲目调仓。`;
      } else if (latestQuant && latestQuant.rank > 15 && (pnl !== null && pnl < -3)) {
        stance = "WARN_EXIT";
        signalStrength = 68;
        summary = `量化排名回落至 #${latestQuant.rank} 且走势偏弱，警惕触发卖出信号`;
        actionSuggestion = `高度警惕，若次日盘面承接乏力、跌破 ¥${stopLossRef} 或板块无资金回流则果断减仓离场。`;
      } else {
        stance = "WATCH";
        signalStrength = 55;
        summary = `持仓逻辑仍在验证中（浮盈 ${fmtSigned(pnl)}），结合板块与联播继续跟踪`;
        actionSuggestion = `维持持有观察 T+1 承接与量化排名变化，严守 ¥${stopLossRef} 止损参考位。`;
      }
      analysisMd = [
        `### 一、原买入逻辑逐条验真`,
        `- **持仓与收益进度**：买入价 ¥${w.entry_price.toFixed(2)}（${w.entry_date ?? "--"}）→ 现价 ¥${w.last_price.toFixed(2)}，累计浮动盈亏 **${fmtSigned(pnl)}**，已连续跟踪 ${Math.max(1, w.tracking_days + 1)} 期。`,
        `- **量化因子演进**：${
          latestQuant
            ? `最新融合排名 **#${latestQuant.rank}**（${rankDeltaText}），综合分 **${latestQuant.score}**，预期收益 **${fmtSigned(latestQuant.expectedReturnPct)}**，下行 Q10 分位 **${fmtSigned(latestQuant.downsideQ10Pct)}**，点时情感分 **${latestQuant.sentimentScore >= 0 ? "+" : ""}${latestQuant.sentimentScore.toFixed(2)}**。`
            : "当前未进入最新量化融合榜单，需重点观察是否存在因子衰减。"
        }`,
        `- **原建仓核心依据**：${w.entry_thesis.slice(0, 260) || "由 AI 强买入信号触发建仓。"}`,
        `### 二、板块资金与热点共振`,
        `- **行业板块**：「${intel.effectiveSector || "未分类"}」${
          indFlow
            ? `当日涨跌 **${fmtSigned(indFlow.changePct)}**，主力净流 **${indFlow.mainNetYi >= 0 ? "+" : ""}${indFlow.mainNetYi}亿**${indFlow.leader ? `（领涨：${indFlow.leader}）` : ""}`
            : "暂无实时行业资金流快照"
        }。${
          conFlow
            ? `概念板块「${conFlow.name}」涨跌 **${fmtSigned(conFlow.changePct)}**、主力净流 **${conFlow.mainNetYi >= 0 ? "+" : ""}${conFlow.mainNetYi}亿**。`
            : ""
        }`,
        `- **政策×资金共振**：${
          reso
            ? `当前处于 **${reso.level}**（共振分 ${reso.score}，近 7 日联播提及 ${reso.xwlb7dCount} 次，趋势 ${reso.xwlbTrend}）。`
            : "暂未触发强共振级别，以个股自身筹码与量化承接为主。"
        }`,
        `### 三、政策催化、电报与风控排雷`,
        `- **新闻联播脉络**：近 10 日关联板块提及 **${intel.xwlbContext.sectorMentions.length} 条**（全市场联播偏离度：${intel.xwlbContext.divergenceDirection} ${intel.xwlbContext.divergenceScore}）${
          intel.xwlbContext.sectorMentions[0]
            ? `；最新一条（${intel.xwlbContext.sectorMentions[0].date} · ${intel.xwlbContext.sectorMentions[0].direction}）：${intel.xwlbContext.sectorMentions[0].excerpt}`
            : "。"
        }`,
        `- **电报与高危风险**：近 72 小时关联财联社电报 **${intel.insightContext.telegraphs.length} 条**，高危负面（RISK_ONLY）事件 **${intel.insightContext.riskOnlyCount} 条**${
          intel.insightContext.riskOnlyTitles.length > 0 ? `（预警：${intel.insightContext.riskOnlyTitles.join("；")}）` : "（暂无高危排雷告警）"
        }。`,
        `### 四、大盘风向与攻防预案`,
        `- **大势与研报对照**：${
          daily
            ? `最新股市日报（${daily.date}）判定风向 **${daily.windDirection}**，风险偏好温度 **${daily.riskAppetiteScore}/100**；`
            : ""
        }近 5 日 AI 研报命中 **${intel.insightContext.reportHits.length} 次**，该股历史决策留档 **${intel.insightContext.pastDecisions.length} 条**。`,
        `- **攻防纪律**：防守参考成本下方保护位 **¥${stopLossRef}**；若后续量化排名跌出前 15 且板块资金持续净流出，或出现 RISK_ONLY 负面公告，即视为原逻辑证伪并果断离场。${
          intel.insightContext.distilledInsights.length > 0
            ? `对照沉淀复盘心得（${intel.insightContext.distilledInsights.slice(0, 2).map((i) => `「${i.title}」`).join("、")}）执行持仓纪律。`
            : ""
        }`,
      ].join("\n");
    } else {
      if (postExitChg !== null && postExitChg <= -3) {
        stance = "POST_SELL_VALIDATED";
        signalStrength = 78;
        summary = `卖出后累计回落 ${postExitChg.toFixed(2)}%，事后验证离场决策有效避险`;
        actionSuggestion = "卖后验证有效，持续追踪观察缩量企稳与板块回流信号，等待潜在二次买点。";
      } else if (postExitChg !== null && postExitChg >= 5) {
        stance = "POST_SELL_MISSED";
        signalStrength = 76;
        summary = `卖出后反涨 +${postExitChg.toFixed(2)}%，存在过早离场/卖飞，需复盘原因`;
        actionSuggestion = "沉淀卖飞教训至复盘规则，切忌情绪化追高，观察板块主升分歧后的低吸机会。";
      } else {
        stance = "POST_SELL_TRACKING";
        signalStrength = 52;
        summary = `卖后表现 ${fmtSigned(postExitChg)}，持续结合板块与新闻联播跟踪验证`;
        actionSuggestion = "继续卖后 30 天追踪，检验原卖出逻辑是否持续兑现。";
      }
      analysisMd = [
        `### 一、卖后走势与决策定性`,
        `- **价差复盘**：原买入 ¥${w.entry_price.toFixed(2)}（${w.entry_date ?? "--"}）→ 卖出 ¥${(w.exit_price ?? 0).toFixed(2)}（${w.exit_date ?? "--"}）→ 现价 ¥${w.last_price.toFixed(2)}，**卖后至今涨跌 ${fmtSigned(postExitChg)}**。`,
        `- **量化后续变化**：${
          latestQuant
            ? `当前最新量化排名 **#${latestQuant.rank}**（${rankDeltaText}，综合分 ${latestQuant.score}，情感分 ${latestQuant.sentimentScore >= 0 ? "+" : ""}${latestQuant.sentimentScore.toFixed(2)}）。`
            : "当前已退出量化核心关注榜单。"
        }`,
        `### 二、原卖出逻辑事后验真`,
        `- **原离场依据**：${w.exit_thesis.slice(0, 260) || "由 AI 强卖出信号触发离场。"}`,
        `- **事后验证结论**：${
          stance === "POST_SELL_VALIDATED"
            ? "卖出后股价明显走弱，证明离场时机把握有效，成功规避后续回撤。"
            : stance === "POST_SELL_MISSED"
              ? "卖出后股价延续上行，需重点复盘当时是否对短期波动过度敏感，或忽略了板块资金与政策的延续性。"
              : "卖出后股价维持区间震荡，离场逻辑仍在观察窗口内，尚未出现显著方向性证伪。"
        }`,
        `### 三、卖后板块资金与政策演变`,
        `- **板块表现**：「${intel.effectiveSector || "未分类"}」${
          indFlow
            ? `涨跌 **${fmtSigned(indFlow.changePct)}**，主力净流 **${indFlow.mainNetYi >= 0 ? "+" : ""}${indFlow.mainNetYi}亿**${indFlow.leader ? `（领涨：${indFlow.leader}）` : ""}`
            : "暂无实时板块资金快照"
        }；近 10 日新闻联播关联 **${intel.xwlbContext.sectorMentions.length} 条**，近 5 日研报提及 **${intel.insightContext.reportHits.length} 次**。`,
        `### 四、经验沉淀与二次机会观察`,
        `- **复盘要点**：大盘最新风险温度 **${daily?.riskAppetiteScore ?? "--"}/100**（${daily?.windDirection ?? "结构轮动"}），近 72 小时关联电报 ${intel.insightContext.telegraphs.length} 条。只有当量化排名重新回升至前列、板块主力再度共振净流入且高危风险清零时，才考虑重新纳入二次买点观察池。`,
      ].join("\n");
    }

    // 调用 AI 生成深度多维跟踪分析
    if (config.modelCallsEnabled) {
      try {
        const isHolding = w.status === "HOLDING";
        const res = await runStockChatJson({
          capability: "stockReview",
          purpose: "stock_longterm_tracking",
          subject: `track:${w.instrument}:${trackDate}`,
          promptVersion: TRACKING_ANALYSIS_PROMPT_VERSION,
          system:
            "你是严谨、深入的 A 股长期跟踪研究总监与投资复盘教练。你的核心职责是对已经买入或已经卖出的股票进行长期、连续、证据驱动的深度跟踪复盘，必须逐项引用并综合【量化多日因子轨迹、原买/卖逻辑、所属行业与概念板块资金流、新闻联播政策动向、股市日报投资洞察与研报命中、财联社电报、历史决策与已沉淀的长期复盘心得库】，严禁泛泛而谈或空话套话。只输出合法 JSON。",
          user: `请对以下处于「${isHolding ? "持有中 · 长期跟踪" : "已卖出 · 卖后追踪复盘"}」阶段的股票进行今日（${trackDate}）深度多维跟踪复盘，严格输出 JSON：
{
  "stance": "${isHolding ? "STRONG_HOLD | WATCH | WARN_EXIT | STRONG_SELL" : "POST_SELL_VALIDATED | POST_SELL_MISSED | POST_SELL_TRACKING"}",
  "signal_strength": 0到100之间的整数（持有期：越大代表当前立场信号越强烈；若判定 STRONG_SELL 需 >= 75）,
  "summary": "45字内一句话核心跟踪结论（有数据、有判断）",
  "analysis_md": "深度结构化 Markdown 跟踪复盘（450-800字），必须使用 ### 标题分节并引用具体数据与原话：${
    isHolding
      ? "### 一、原买入逻辑逐条验真（对照建仓逻辑、当前盈亏与量化多日排名/预期收益/下行分位/情感分变化，明确哪些已兑现、哪些未兑现或松动）；### 二、量价趋势与资金博弈（结合现价相对成本、行业/概念板块涨跌、主力净流入、领涨股与共振级别分析承接与筹码）；### 三、政策催化与消息面复盘（结合新闻联播近10日提及与偏离度、近72h电报及高危风控事件评估催化持续性）；### 四、大盘风向与历史复盘对照（结合股市日报温度风向、AI研报命中、近期复盘教训与本股历史决策反思）；### 五、推演剧本与攻防预案（给出明确持仓/加减仓条件、止盈止损关键价位及必须离场的证伪条件）"
      : "### 一、卖后走势与决策定性（对照卖价与现价差、量化排名后续演变，客观定性避险成功/合理止盈/遗憾卖飞）；### 二、原卖出逻辑事后验真（逐条检验当时离场依据是否兑现，区分逻辑正确但节奏偏早还是误判）；### 三、卖后板块资金与政策演变（复盘卖后板块主力流向、热点轮动、新闻联播与电报后续催化）；### 四、经验沉淀与二次机会观察（提炼可固化的买卖纪律改进点，并给出该股二次买点或重新纳入观察的前提条件）"
  }",
  "action_suggestion": "50-100字具体可执行的下一步操作预案（写清持有/观望/减仓/离场或二次关注的具体价位、排名或量能触发条件）"
}

评判纪律：
- 必须引用输入 JSON 中的真实数字（价格、涨跌幅、量化排名与多日变化、板块资金流、市场温度、联播/研报/电报内容），没有数据的维度要如实说明“暂无新增信号”，严禁编造数据。
- ${
            isHolding
              ? "持有中股票不要因为单日小幅波动就轻易给 STRONG_SELL；只有当核心逻辑被新闻联播/板块退潮/高危负面证伪、趋势破位止损、或盈亏比彻底恶化时才给 STRONG_SELL（signal_strength >= 75）。"
              : "已卖出股票必须客观评估卖出后走势与板块/联播后续演变：若卖后大跌或基本面恶化给 POST_SELL_VALIDATED；若卖后因联播/板块主升大涨给 POST_SELL_MISSED 并指出当时卖错的根因；震荡给 POST_SELL_TRACKING。"
          }

【标的档案】
${JSON.stringify(
  {
    instrument: w.instrument,
    stockName: w.stock_name,
    sectorName: intel.effectiveSector,
    phase: w.status,
    entryDate: w.entry_date,
    entryPrice: w.entry_price,
    entryThesis: w.entry_thesis,
    exitDate: w.exit_date,
    exitPrice: w.exit_price,
    exitThesis: w.exit_thesis,
    lastPrice: w.last_price,
    sinceEntryPct: w.since_entry_pct,
    sinceExitPct: w.since_exit_pct,
    trackingDays: w.tracking_days,
  },
)}

【全维度情报（量化 / 投资板块 / 新闻联播 / 投资洞察与历史复盘 / 电报）】
${JSON.stringify(intel)}`,
          schema: trackingNoteSchema(isHolding, stance),
          maxTokens: 2600,
          temperature: 0.2,
          attemptTag: opts.attemptTag,
        });

        stance = res.data.stance;
        signalStrength = Math.round(res.data.signal_strength);
        summary = res.data.summary.trim().slice(0, 220);
        analysisMd = res.data.analysis_md.trim();
        actionSuggestion = res.data.action_suggestion.trim().slice(0, 240);
        modelUsed = res.model;
      } catch (err) {
        console.warn(`[stock/tracking] LLM tracking fallback for ${w.instrument}:`, err instanceof Error ? err.message : String(err));
      }
    }

    const saved = await sql.begin(async (tx) => {
      const [current] = await tx`
        SELECT 1 FROM stock_tracking_watches WHERE id = ${w.id} AND status = ${w.status}
          AND entry_date IS NOT DISTINCT FROM ${w.entry_date}::date
          AND exit_date IS NOT DISTINCT FROM ${w.exit_date}::date
          AND (last_tracked_date IS NULL OR last_tracked_date <= ${trackDate}::date)
        FOR UPDATE
      `;
      if (!current) return false;
      await tx`
        INSERT INTO stock_tracking_notes (
          watch_id, instrument, track_date, phase, stance, signal_strength,
          price_snapshot, pnl_since_entry_pct, change_since_exit_pct,
          quant_rank, quant_score, sentiment_score,
          sector_context_json, xwlb_context_json, insight_context_json,
          analysis_md, action_suggestion, model_used, updated_at
        )
        VALUES (
          ${w.id}, ${w.instrument}, ${trackDate}::date, ${w.status}, ${stance}, ${signalStrength},
          ${w.last_price}, ${w.since_entry_pct}, ${w.since_exit_pct},
          ${latestQuant?.rank ?? null}, ${latestQuant ? latestQuant.score / 100 : null}, ${latestQuant?.sentimentScore ?? null},
          ${tx.json(intel.sectorContext as never)}, ${tx.json(intel.xwlbContext as never)}, ${tx.json(intel.insightContext as never)},
          ${analysisMd}, ${actionSuggestion}, ${modelUsed}, now()
        )
        ON CONFLICT (instrument, track_date) DO UPDATE SET
          phase = EXCLUDED.phase,
          stance = EXCLUDED.stance,
          signal_strength = EXCLUDED.signal_strength,
          price_snapshot = EXCLUDED.price_snapshot,
          pnl_since_entry_pct = EXCLUDED.pnl_since_entry_pct,
          change_since_exit_pct = EXCLUDED.change_since_exit_pct,
          quant_rank = EXCLUDED.quant_rank,
          quant_score = EXCLUDED.quant_score,
          sentiment_score = EXCLUDED.sentiment_score,
          sector_context_json = EXCLUDED.sector_context_json,
          xwlb_context_json = EXCLUDED.xwlb_context_json,
          insight_context_json = EXCLUDED.insight_context_json,
          analysis_md = EXCLUDED.analysis_md,
          action_suggestion = EXCLUDED.action_suggestion,
          model_used = EXCLUDED.model_used,
          updated_at = now()
      `;

      const [{ cnt }] = await tx<{ cnt: string }[]>`
        SELECT count(*)::text AS cnt FROM stock_tracking_notes WHERE watch_id = ${w.id}
          AND phase = ${w.status}
          AND track_date >= ${w.status === "HOLDING" ? w.entry_date : w.exit_date}::date
      `;

      await tx`
        UPDATE stock_tracking_watches
        SET sector_name = COALESCE(NULLIF(${intel.effectiveSector}, ''), sector_name),
            latest_stance = ${stance},
            latest_signal_score = ${signalStrength},
            latest_summary = ${summary},
            last_tracked_date = ${trackDate}::date,
            tracking_days = ${Number(cnt || 1)},
            updated_at = now()
        WHERE id = ${w.id}
      `;
      return true;
    });
    if (saved) updated++;
  }

  return { updated, ...syncRes };
}

/** 获取全部长期跟踪档案（含每只股票最近 20 条多维跟踪日志），供前端开放验证台与复盘页展示。 */
export async function getTrackingDashboardData(): Promise<{
  holding: TrackingWatchView[];
  postSell: TrackingWatchView[];
  stats: {
    holdingCount: number;
    postSellCount: number;
    strongSellAlerts: number;
    validatedExits: number;
    missedExits: number;
  };
}> {
  const watches = await sql<{
    id: string;
    instrument: string;
    code: string;
    stock_name: string;
    sector_name: string;
    status: TrackingWatchStatus;
    entry_date: string | null;
    entry_price: number;
    entry_signal_score: number | null;
    entry_thesis: string;
    exit_date: string | null;
    exit_price: number | null;
    exit_signal_score: number | null;
    exit_thesis: string;
    last_price: number;
    since_entry_pct: number | null;
    since_exit_pct: number | null;
    latest_stance: TrackingStance;
    latest_signal_score: number | null;
    latest_summary: string;
    last_tracked_date: string | null;
    tracking_days: number;
    track_until_date: string | null;
    updated_at: Date;
  }[]>`
    SELECT id, instrument, code, stock_name, sector_name, status,
           to_char(entry_date, 'YYYY-MM-DD') AS entry_date, entry_price, entry_signal_score, entry_thesis,
           to_char(exit_date, 'YYYY-MM-DD') AS exit_date, exit_price, exit_signal_score, exit_thesis,
           last_price, since_entry_pct, since_exit_pct,
           latest_stance, latest_signal_score, latest_summary,
           to_char(last_tracked_date, 'YYYY-MM-DD') AS last_tracked_date,
           tracking_days, to_char(track_until_date, 'YYYY-MM-DD') AS track_until_date,
           updated_at
    FROM stock_tracking_watches
    WHERE status IN ('HOLDING', 'POST_SELL')
    ORDER BY CASE WHEN status = 'HOLDING' THEN 0 ELSE 1 END, updated_at DESC
    LIMIT 24
  `;

  const watchIds = watches.map((w) => Number(w.id));
  const watchInstruments = watches.map((w) => w.instrument);
  const [notes, filledOrders] = await Promise.all([
    watchIds.length
      ? sql<{
          id: string;
          watch_id: string;
          instrument: string;
          track_date: string;
          phase: "HOLDING" | "POST_SELL";
          stance: TrackingStance;
          signal_strength: number;
          price_snapshot: number;
          pnl_since_entry_pct: number | null;
          change_since_exit_pct: number | null;
          quant_rank: number | null;
          quant_score: number | null;
          sentiment_score: number | null;
          sector_context_json: Record<string, unknown>;
          xwlb_context_json: Record<string, unknown>;
          insight_context_json: Record<string, unknown>;
          analysis_md: string;
          action_suggestion: string;
          model_used: string;
          updated_at: Date;
        }[]>`
          SELECT id, watch_id, instrument, to_char(track_date, 'YYYY-MM-DD') AS track_date,
                 phase, stance, signal_strength, price_snapshot,
                 pnl_since_entry_pct, change_since_exit_pct,
                 quant_rank, quant_score, sentiment_score,
                 sector_context_json, xwlb_context_json, insight_context_json,
                 analysis_md, action_suggestion, model_used, updated_at
          FROM stock_tracking_notes
          WHERE watch_id = ANY(${watchIds})
          ORDER BY track_date DESC, id DESC
          LIMIT 240
        `
      : Promise.resolve([]),
    watchInstruments.length
      ? sql<{ instrument: string; side: string; business_date: string; filled_at: Date }[]>`
          SELECT DISTINCT ON (instrument, side, business_date)
                 instrument, side, to_char(business_date, 'YYYY-MM-DD') AS business_date,
                 COALESCE(updated_at, created_at) AS filled_at
          FROM stock_order_attempts
          WHERE execution_mode = 'paper'
            AND status = 'FILLED'
            AND side IN ('BUY', 'SELL')
            AND instrument = ANY(${watchInstruments})
          ORDER BY instrument, side, business_date, COALESCE(updated_at, created_at) DESC
        `
      : Promise.resolve([]),
  ]);

  const fillTimeByKey = new Map<string, string>();
  for (const fo of filledOrders) {
    fillTimeByKey.set(`${fo.instrument}:${fo.side}:${fo.business_date}`, fo.filled_at.toISOString());
  }

  const notesByWatch = new Map<number, TrackingNoteView[]>();
  for (const n of notes) {
    const wid = Number(n.watch_id);
    const list = notesByWatch.get(wid) ?? [];
    if (list.length < 20) {
      list.push({
        id: Number(n.id),
        instrument: n.instrument,
        trackDate: n.track_date,
        phase: n.phase,
        stance: n.stance,
        signalStrength: n.signal_strength,
        priceSnapshot: n.price_snapshot,
        pnlSinceEntryPct: n.pnl_since_entry_pct,
        changeSinceExitPct: n.change_since_exit_pct,
        quantRank: n.quant_rank,
        quantScore: n.quant_score,
        sentimentScore: n.sentiment_score,
        sectorContext: n.sector_context_json ?? {},
        xwlbContext: n.xwlb_context_json ?? {},
        insightContext: n.insight_context_json ?? {},
        analysisMd: n.analysis_md,
        actionSuggestion: n.action_suggestion,
        modelUsed: n.model_used,
        updatedAt: n.updated_at.toISOString(),
      });
      notesByWatch.set(wid, list);
    }
  }

  const mapped: TrackingWatchView[] = watches.map((w) => ({
    id: Number(w.id),
    instrument: w.instrument,
    code: w.code || w.instrument.slice(2),
    stockName: w.stock_name,
    sectorName: w.sector_name,
    status: w.status,
    entryDate: w.entry_date,
    entryTime: fillTimeByKey.get(`${w.instrument}:BUY:${w.entry_date}`) ?? null,
    entryPrice: w.entry_price,
    entrySignalScore: w.entry_signal_score,
    entryThesis: w.entry_thesis,
    exitDate: w.exit_date,
    exitTime: w.exit_date ? fillTimeByKey.get(`${w.instrument}:SELL:${w.exit_date}`) ?? null : null,
    exitPrice: w.exit_price,
    exitSignalScore: w.exit_signal_score,
    exitThesis: w.exit_thesis,
    lastPrice: w.last_price,
    sinceEntryPct: w.since_entry_pct,
    sinceExitPct: w.since_exit_pct,
    latestStance: w.latest_stance,
    latestSignalScore: w.latest_signal_score,
    latestSummary: w.latest_summary,
    lastTrackedDate: w.last_tracked_date,
    trackingDays: w.tracking_days,
    trackUntilDate: w.track_until_date,
    updatedAt: w.updated_at.toISOString(),
    notes: (notesByWatch.get(Number(w.id)) ?? []).filter((note) =>
      note.phase === w.status && note.trackDate >= ((w.status === "HOLDING" ? w.entry_date : w.exit_date) ?? ""),
    ),
  }));

  const holding = mapped.filter((w) => w.status === "HOLDING");
  const postSell = mapped.filter((w) => w.status === "POST_SELL");

  return {
    holding,
    postSell,
    stats: {
      holdingCount: holding.length,
      postSellCount: postSell.length,
      strongSellAlerts: holding.filter((w) => w.latestStance === "STRONG_SELL").length,
      validatedExits: postSell.filter((w) => w.latestStance === "POST_SELL_VALIDATED").length,
      missedExits: postSell.filter((w) => w.latestStance === "POST_SELL_MISSED").length,
    },
  };
}
