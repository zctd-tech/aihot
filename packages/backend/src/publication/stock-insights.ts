import { BEIJING_TIMEZONE, addDays } from "@aihot/contracts/time";
import { sql } from "../db.ts";

export type RankedStock = {
  date: string; code: string; name: string; sector: string; rank: number;
  headline?: { id: number; title: string; time: number } | null;
  risk?: { isSt?: boolean; isDelisted?: boolean; isStale?: boolean; riskOnlyVeto?: boolean; recentLimitDowns10d?: number };
};

export type PolicySignal = {
  date: string; seq: number; sector: string; direction: string; excerpt: string;
};

type Market = {
  boards: Record<string, { mainNetYi: number; changePct: number }>;
  hot: Record<string, string>;
};

// A retraining run can reuse the same prediction day. Never mix versions or read realized labels.
export async function publishedInsightInputs(date: string, slot: string, startSec: number, cutoff: Date) {
  const [ranks, policies, market] = await Promise.all([
    sql<RankedStock[]>`
      WITH batch AS (
        SELECT prediction_date, model_version_id
        FROM stock_prediction_ranks
        WHERE model_id = 'ENSEMBLE_FUSION' AND prediction_date <= ${date}::date
          AND execution_date >= ${date}::date AND created_at <= ${cutoff}
        ORDER BY prediction_date DESC, created_at DESC, model_version_id DESC LIMIT 1
      )
      SELECT to_char(r.prediction_date, 'YYYY-MM-DD') AS date, right(r.instrument, 6) AS code,
             r.stock_name AS name, r.sector_name AS sector, r.rank,
             news.headline,
             jsonb_build_object('isSt', r.meta_json->'isSt', 'isDelisted', r.meta_json->'isDelisted',
               'isStale', r.meta_json->'isStale', 'riskOnlyVeto',
               (r.meta_json->>'riskOnlyVeto' = 'true' OR EXISTS (
                 SELECT 1 FROM stock_event_facts f
                 WHERE f.event_role = 'RISK_ONLY' AND r.instrument = ANY(f.instruments)
                   AND f.published_at BETWEEN ${cutoff}::timestamptz - interval '72 hours' AND ${cutoff}
                   AND f.observed_at <= ${cutoff} AND f.created_at <= ${cutoff}
               )),
               'recentLimitDowns10d', r.meta_json->'recentLimitDowns10d') AS risk
      FROM stock_prediction_ranks r JOIN batch USING (prediction_date, model_version_id)
      LEFT JOIN LATERAL (
        SELECT jsonb_build_object('id', t.id, 'time', t.ctime, 'title', left(t.title, 100)) AS headline
        FROM stock_telegraphs t
        WHERE t.ctime BETWEEN ${startSec} AND ${Math.floor(cutoff.getTime() / 1000)} AND t.created_at <= ${cutoff}
          AND starts_with(replace(t.title, ' ', ''), replace(r.stock_name, ' ', '') || '：')
          AND position('(' || right(r.instrument, 6) || '.' || left(r.instrument, 2) || ')' IN t.content) > 0
        ORDER BY t.ctime DESC, t.id DESC LIMIT 1
      ) news ON true
      WHERE r.model_id = 'ENSEMBLE_FUSION' AND r.rank BETWEEN 1 AND 20
        AND r.execution_date >= ${date}::date AND r.created_at <= ${cutoff}
        AND r.instrument ~ '^(SH|SZ|BJ)[0-9]{6}$'
      ORDER BY r.rank, r.instrument
    `,
    sql<PolicySignal[]>`
      SELECT to_char(d.report_date, 'YYYY-MM-DD') AS date, i.seq, s.name AS sector, m.direction,
             CASE WHEN position(m.excerpt IN i.body) > 0 THEN left(m.excerpt, 100) ELSE '' END AS excerpt
      FROM stock_xwlb_days d
      JOIN stock_xwlb_items i ON i.report_date = d.report_date
      JOIN stock_sector_mentions m ON m.xwlb_item_id = i.id AND m.report_date = d.report_date
      JOIN stock_sectors s ON s.slug = m.sector_slug AND s.enabled
      WHERE d.report_date BETWEEN ${addDays(date, -6)}::date AND ${date}::date
        AND d.status = 'done' AND d.source_mode = 'auto' AND d.analyzed_at <= ${cutoff}
        AND (d.analyzed_at AT TIME ZONE ${BEIJING_TIMEZONE})::date = d.report_date
        AND (d.analyzed_at AT TIME ZONE ${BEIJING_TIMEZONE})::time >= time '19:00'
        AND m.created_at <= ${cutoff} AND i.created_at <= ${cutoff}
      ORDER BY d.report_date DESC, i.seq, m.id
    `,
    sql<Market[]>`
      SELECT coalesce(snapshot_json->'boardFlowIndex', '{}'::jsonb) AS boards,
             coalesce(snapshot_json->'hotStockReasonByCode', '{}'::jsonb) AS hot
      FROM stock_market_signal_snapshots
      WHERE signal_date = ${date}::date AND scope = ${slot} AND captured_at <= ${cutoff}
        AND (captured_at AT TIME ZONE ${BEIJING_TIMEZONE})::date = signal_date
        AND snapshot_json->>'date' = ${date} AND snapshot_json->>'degraded' = 'false'
    `,
  ]);
  return { ranks, policies, market: market[0] };
}
