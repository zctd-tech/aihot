import { addDays, beijingMidnight, BEIJING_TIMEZONE } from "@aihot/contracts/time";
import { sql } from "../db.ts";

export type MarketMention = {
  date: string; seq: number | null; wire: number | null; title: string;
  published?: number; observed: number; timely: boolean; slug: string; name: string;
  direction: string; excerpt: string; stocks: { code: string; name: string }[];
};

// Project only published titles, verified excerpts and the names/codes in the same issue.
// No full text, model instructions, forecasts or realized labels enter the event score.
export async function publishedMarketEvents(start: string, end: string): Promise<MarketMention[]> {
  const [episodes, wires] = await Promise.all([
    sql<MarketMention[]>`
      WITH picks AS (
        SELECT d.report_date, p->>'sector' AS sector,
          jsonb_agg(jsonb_build_object('name', left(p->>'name', 32), 'code', p->>'code') ORDER BY ord) AS stocks
        FROM stock_xwlb_days d
        CROSS JOIN LATERAL jsonb_array_elements(d.stocks_json) WITH ORDINALITY AS pick(p, ord)
        WHERE d.report_date BETWEEN ${start}::date AND ${end}::date AND d.status = 'done'
          AND p->>'code' ~ '^[0-9]{6}$' AND length(trim(p->>'name')) > 0
        GROUP BY d.report_date, p->>'sector'
      )
      SELECT to_char(d.report_date, 'YYYY-MM-DD') AS date, i.seq, null::bigint AS wire, i.title,
        extract(epoch FROM greatest(d.analyzed_at, m.created_at, i.created_at))::bigint AS observed,
        coalesce(d.source_mode = 'auto' AND (d.analyzed_at AT TIME ZONE ${BEIJING_TIMEZONE})::date = d.report_date
          AND (d.analyzed_at AT TIME ZONE ${BEIJING_TIMEZONE})::time >= time '19:00'
          AND (m.created_at AT TIME ZONE ${BEIJING_TIMEZONE})::date = d.report_date
          AND (i.created_at AT TIME ZONE ${BEIJING_TIMEZONE})::date = d.report_date, false) AS timely,
        s.slug, s.name, m.direction,
        CASE WHEN position(m.excerpt IN i.body) > 0 THEN left(m.excerpt, 100)
          WHEN position(rtrim(m.excerpt, '，。！？；,. ') IN i.body) > 0
            THEN left(rtrim(m.excerpt, '，。！？；,. '), 100) ELSE '' END AS excerpt,
        coalesce(picks.stocks, '[]'::jsonb) AS stocks
      FROM stock_xwlb_days d
      JOIN stock_xwlb_items i ON i.report_date = d.report_date
      JOIN stock_sector_mentions m ON m.xwlb_item_id = i.id AND m.report_date = d.report_date
      JOIN stock_sectors s ON s.slug = m.sector_slug AND s.enabled
      LEFT JOIN picks ON picks.report_date = d.report_date AND picks.sector = s.name
      WHERE d.report_date BETWEEN ${start}::date AND ${end}::date AND d.status = 'done'
      ORDER BY d.report_date, i.seq, s.name
    `,
    sql<MarketMention[]>`
      WITH notices AS MATERIALIZED (
        SELECT id, ctime, created_at, title, content,
          (regexp_match(content, '[(]([0-9]{6})[.](SH|SZ|BJ)[)]')) AS ticker
        FROM stock_telegraphs
        WHERE ctime >= ${beijingMidnight(start).getTime()/1000}
          AND ctime < ${beijingMidnight(addDays(end, 1)).getTime()/1000} AND title LIKE '%：%'
          AND (content LIKE '%.SH)%' OR content LIKE '%.SZ)%' OR content LIKE '%.BJ)%')
      )
      SELECT to_char(to_timestamp(t.ctime) AT TIME ZONE ${BEIJING_TIMEZONE},'YYYY-MM-DD') AS date,
        null::integer AS seq, t.id AS wire, left(t.title, 150) AS title, t.ctime AS published,
        greatest(t.ctime, extract(epoch FROM t.created_at)::bigint) AS observed,
        (t.created_at AT TIME ZONE ${BEIJING_TIMEZONE})::date =
          (to_timestamp(t.ctime) AT TIME ZONE ${BEIJING_TIMEZONE})::date AS timely,
        s.slug, s.name, '观察' AS direction, '' AS excerpt,
        jsonb_build_array(jsonb_build_object('name', r.stock_name, 'code', t.ticker[1])) AS stocks
      FROM notices t
      JOIN LATERAL (
        SELECT stock_name, sector_name FROM stock_prediction_ranks
        WHERE model_id = 'ENSEMBLE_FUSION' AND instrument = t.ticker[2] || t.ticker[1]
          AND created_at <= to_timestamp(t.ctime)
          AND prediction_date <= (to_timestamp(t.ctime) AT TIME ZONE ${BEIJING_TIMEZONE})::date
        ORDER BY prediction_date DESC, created_at DESC, model_version_id DESC LIMIT 1
      ) r ON true
      JOIN stock_sectors s ON s.name = r.sector_name AND s.enabled
      WHERE t.ticker IS NOT NULL AND starts_with(replace(t.title,' ',''), replace(r.stock_name,' ','') || '：')
        AND position(replace(r.stock_name,' ','') || '(' || t.ticker[1] || '.' || t.ticker[2] || ')' IN replace(t.content,' ','')) > 0
      ORDER BY t.ctime, t.id
    `,
  ]);
  return [...episodes, ...wires];
}
