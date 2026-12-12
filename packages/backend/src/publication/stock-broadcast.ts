import { BEIJING_TIMEZONE } from "@aihot/contracts/time";
import { sql } from "../db.ts";

// Public projection only. Never expose full programme text, drafts or model logs.
export async function broadcastDates() {
  const rows = await sql<{ day: string }[]>`
    SELECT to_char(report_date, 'YYYY-MM-DD') AS day
    FROM stock_xwlb_days WHERE status = 'done'
    ORDER BY report_date DESC LIMIT 30
  `;
  return rows.map(r => r.day);
}

export interface BroadcastMention {
  seq: number;
  title: string;
  slug: string;
  name: string;
  direction: string;
}

export async function publishedMentions(day: string) {
  return sql<BroadcastMention[]>`
    SELECT DISTINCT i.seq, i.title, s.slug, s.name, m.direction
    FROM stock_xwlb_days d
    JOIN stock_xwlb_items i ON i.report_date = d.report_date
    JOIN stock_sector_mentions m ON m.xwlb_item_id = i.id AND m.report_date = d.report_date
    JOIN stock_sectors s ON s.slug = m.sector_slug AND s.enabled
    WHERE d.report_date = ${day}::date AND d.status = 'done'
    ORDER BY i.seq, s.name
  `;
}

// A completed programme may have been reconstructed days after transmission.
// Keep the episode for coverage, but omit late or manually supplied labels.
export async function publishedStudyEpisodes(start: string, end: string) {
  return sql<{
    date: string; timely: boolean; items: Array<{ name: string; direction: string }>;
  }[]>`
    WITH history AS (
      SELECT d.report_date,
        coalesce(d.source_mode = 'auto'
          AND (d.analyzed_at AT TIME ZONE ${BEIJING_TIMEZONE})::date = d.report_date
          AND (d.analyzed_at AT TIME ZONE ${BEIJING_TIMEZONE})::time >= time '19:00'
          AND bool_and((m.created_at AT TIME ZONE ${BEIJING_TIMEZONE})::date = d.report_date
            AND (m.created_at AT TIME ZONE ${BEIJING_TIMEZONE})::time >= time '19:00'), false) AS timely,
        jsonb_agg(DISTINCT jsonb_build_object('name', s.name, 'direction', m.direction))
          FILTER (WHERE s.name IS NOT NULL AND m.direction IS NOT NULL) AS items
      FROM stock_xwlb_days d
      LEFT JOIN stock_sector_mentions m ON m.report_date = d.report_date
      LEFT JOIN stock_sectors s ON s.slug = m.sector_slug AND s.enabled
      WHERE d.status = 'done' AND d.report_date BETWEEN ${start}::date AND ${end}::date
      GROUP BY d.report_date, d.source_mode, d.analyzed_at
    )
    SELECT to_char(report_date,'YYYY-MM-DD') AS date, timely,
      CASE WHEN timely THEN coalesce(items, '[]'::jsonb) ELSE '[]'::jsonb END AS items
    FROM history ORDER BY report_date
  `;
}

export interface BoardDay {
  day: string;
  boards: Record<string, { changePct: number; mainNetYi: number }>;
}

export async function publishedBoardDays(dates: string[]) {
  if (!dates.length) return [];
  return sql<BoardDay[]>`
    SELECT DISTINCT ON (signal_date) to_char(signal_date, 'YYYY-MM-DD') AS day,
      snapshot_json->'boardFlowIndex' AS boards
    FROM stock_market_signal_snapshots
    WHERE signal_date IN ${sql(dates)} AND scope IN ('post', 'evening', 'daily')
      AND snapshot_json->>'degraded' = 'false'
      AND snapshot_json->>'date' = to_char(signal_date, 'YYYY-MM-DD')
      AND jsonb_typeof(snapshot_json->'boardFlowIndex') = 'object'
      AND (captured_at AT TIME ZONE ${BEIJING_TIMEZONE})::date = signal_date
      AND (captured_at AT TIME ZONE ${BEIJING_TIMEZONE})::time >= time '15:00'
    ORDER BY signal_date, captured_at DESC
  `;
}
