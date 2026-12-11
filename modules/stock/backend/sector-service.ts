import { sql } from "@aihot/backend/db";
import { addDays, beijingDate } from "@aihot/contracts/time";
import { audit } from "@aihot/backend/audit";
import { ensureStandardSectors } from "./sectors-seed.ts";
import type { SectorRankItem, SectorWindow, StockPick } from "./types.ts";

function windowDays(win: SectorWindow): number {
  if (win === "30d") return 30;
  if (win === "1d") return 1;
  return 7;
}

/** 确定当前板块统计窗口的截止日期（取最新 status='done' 的新闻联播日期，无记录则取今日北京时间）。 */
export async function latestCompletedXwlbDate(asOf?: string): Promise<string> {
  const [row] = await sql<{ d: string }[]>`
    SELECT to_char(report_date, 'YYYY-MM-DD') AS d
    FROM stock_xwlb_days
    WHERE status = 'done' AND (${asOf ?? null}::date IS NULL OR report_date <= ${asOf ?? null}::date)
    ORDER BY report_date DESC
    LIMIT 1
  `;
  return row?.d ?? asOf ?? beijingDate(Date.now());
}

/** 查询《新闻联播》板块提及次数排行榜（默认近 7 天，支持近 30 天与单日）。 */
export async function getSectorRanking(win: SectorWindow = "7d", asOf?: string): Promise<{
  window: SectorWindow;
  startDate: string;
  endDate: string;
  items: SectorRankItem[];
}> {
  await ensureStandardSectors();
  const days = windowDays(win);
  const endDate = await latestCompletedXwlbDate(asOf);
  const startDate = addDays(endDate, -(days - 1));
  const prevEnd = addDays(startDate, -1);
  const prevStart = addDays(prevEnd, -(days - 1));

  const rows = await sql<{
    slug: string;
    code: string;
    name: string;
    category_group: string;
    cur_count: string;
    prev_count: string;
    days_covered: string;
    latest_date: string | null;
    bullish_count: string;
    subs: string[] | null;
  }[]>`
    WITH cur AS (
      SELECT
        m.sector_slug,
        count(DISTINCT m.id)::int AS cnt,
        count(DISTINCT m.report_date)::int AS days_cnt,
        to_char(max(m.report_date), 'YYYY-MM-DD') AS latest_d,
        count(DISTINCT m.id) FILTER (WHERE m.direction = '利好')::int AS bullish_cnt,
        array_agg(DISTINCT sub) FILTER (WHERE sub IS NOT NULL AND sub <> '') AS subs
      FROM stock_sector_mentions m
      LEFT JOIN LATERAL jsonb_array_elements_text(m.sub_concepts) AS sub ON true
      WHERE m.report_date BETWEEN ${startDate}::date AND ${endDate}::date
      GROUP BY m.sector_slug
    ),
    prev AS (
      SELECT sector_slug, count(*)::int AS cnt
      FROM stock_sector_mentions
      WHERE report_date BETWEEN ${prevStart}::date AND ${prevEnd}::date
      GROUP BY sector_slug
    )
    SELECT
      s.slug,
      s.scope_hint AS code,
      s.name,
      s.category_group,
      coalesce(cur.cnt, 0) AS cur_count,
      coalesce(prev.cnt, 0) AS prev_count,
      coalesce(cur.days_cnt, 0) AS days_covered,
      cur.latest_d AS latest_date,
      coalesce(cur.bullish_cnt, 0) AS bullish_count,
      cur.subs
    FROM stock_sectors s
    INNER JOIN cur ON cur.sector_slug = s.slug
    LEFT JOIN prev ON prev.sector_slug = s.slug
    WHERE s.enabled = true
    ORDER BY cur.cnt DESC, cur.latest_d DESC NULLS LAST, cur.bullish_cnt DESC, s.sort_order ASC
  `;

  const items: SectorRankItem[] = rows.map((r) => {
    const count = Number(r.cur_count);
    const prevCount = Number(r.prev_count);
    const delta = count - prevCount;
    let trend: string;
    if (win === "1d") {
      trend = prevCount === 0 ? "今日新提" : delta > 0 ? `较昨日+${delta}` : delta < 0 ? `较昨日${delta}` : "较昨日持平";
    } else if (prevCount === 0) {
      trend = "新上榜";
    } else if (delta > 0) {
      trend = `↑+${delta}`;
    } else if (delta < 0) {
      trend = `↓${delta}`;
    } else {
      trend = "持平";
    }
    return {
      slug: r.slug,
      code: r.code || "",
      name: r.name,
      categoryGroup: r.category_group,
      count,
      prevCount,
      delta,
      trend,
      daysCovered: Number(r.days_covered),
      latestDate: r.latest_date,
      bullishCount: Number(r.bullish_count),
      topSubConcepts: (r.subs ?? []).slice(0, 6),
    };
  });

  return { window: win, startDate, endDate, items };
}

/** 单个标准板块下钻：历次《新闻联播》原文摘录、近期关联财联社电报与关联推荐个股。 */
export async function getSectorDetail(slug: string, win: SectorWindow = "7d") {
  await ensureStandardSectors();
  const [sector] = await sql<{ slug: string; name: string; category_group: string; scope_hint: string }[]>`
    SELECT slug, name, category_group, scope_hint
    FROM stock_sectors
    WHERE slug = ${slug}
  `;
  if (!sector) return null;

  const days = windowDays(win);
  const endDate = await latestCompletedXwlbDate();
  const startDate = addDays(endDate, -(days - 1));

  const evidences = await sql<{
    id: number;
    report_date: string;
    item_title: string;
    source_url: string | null;
    direction: string;
    excerpt: string;
    sub_concepts: string[];
  }[]>`
    SELECT
      m.id,
      to_char(m.report_date, 'YYYY-MM-DD') AS report_date,
      i.title AS item_title,
      i.source_url,
      m.direction,
      m.excerpt,
      m.sub_concepts
    FROM stock_sector_mentions m
    JOIN stock_xwlb_items i ON i.id = m.xwlb_item_id
    WHERE m.sector_slug = ${slug}
      AND m.report_date BETWEEN ${startDate}::date AND ${endDate}::date
    ORDER BY m.report_date DESC, i.seq ASC
  `;

  // 汇总窗口内细分概念
  const subSet = new Set<string>();
  for (const ev of evidences) {
    if (Array.isArray(ev.sub_concepts)) {
      for (const s of ev.sub_concepts) if (s) subSet.add(String(s));
    }
  }

  // 关联近期财联社电报（按板块名关键词或细分概念匹配最近 7 天电报）
  const keywords = [
    ...sector.name.split("与").filter((k) => k.length >= 2),
    ...[...subSet].slice(0, 4),
  ].slice(0, 6);

  const relatedTelegraphs = keywords.length
    ? await sql<{ id: number; ctime: number; level: string; title: string | null; content: string; ai_summary: string | null }[]>`
        SELECT id, ctime, level, title, content, ai_summary
        FROM stock_telegraphs
        WHERE ctime >= ${Math.floor(Date.now() / 1000) - 7 * 86400}
          AND (
            coalesce(title, '') || ' ' || content || ' ' || coalesce(ai_summary, '')
          ) ~* ${keywords.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")}
        ORDER BY CASE level WHEN 'A' THEN 0 WHEN 'B' THEN 1 ELSE 2 END, ctime DESC
        LIMIT 8
      `
    : [];

  // 从最近 7 天融合报告与新闻联播中提取归属该板块的推荐个股
  const reportRows = await sql<{ stocks_json: StockPick[]; report_date: string }[]>`
    SELECT stocks_json, to_char(report_date, 'YYYY-MM-DD') AS report_date
    FROM stock_reports
    WHERE report_date >= ${addDays(endDate, -6)}::date
    ORDER BY report_date DESC, updated_at DESC
    LIMIT 12
  `;
  const stockMap = new Map<string, StockPick & { reportDate: string }>();
  for (const row of reportRows) {
    const arr = Array.isArray(row.stocks_json) ? row.stocks_json : [];
    for (const st of arr) {
      if (st && st.sector === sector.name && !stockMap.has(st.code)) {
        stockMap.set(st.code, { ...st, reportDate: row.report_date });
      }
    }
  }

  return {
    sector: {
      slug: sector.slug,
      name: sector.name,
      categoryGroup: sector.category_group,
      scopeHint: sector.scope_hint,
    },
    window: win,
    startDate,
    endDate,
    mentionCount: evidences.length,
    subConcepts: [...subSet].slice(0, 12),
    evidences: evidences.map((e) => ({
      id: Number(e.id),
      date: e.report_date,
      title: e.item_title,
      sourceUrl: e.source_url,
      direction: e.direction,
      excerpt: e.excerpt,
      subConcepts: Array.isArray(e.sub_concepts) ? e.sub_concepts : [],
    })),
    relatedTelegraphs: relatedTelegraphs.map((t) => ({
      id: Number(t.id),
      ctime: Number(t.ctime),
      level: t.level,
      title: t.title,
      content: t.content,
      aiSummary: t.ai_summary,
    })),
    relatedStocks: [...stockMap.values()].slice(0, 8),
  };
}

/** 管理员：获取完整词表。 */
export async function listAllSectors() {
  await ensureStandardSectors();
  const rows = await sql<{
    slug: string;
    name: string;
    category_group: string;
    scope_hint: string;
    enabled: boolean;
    sort_order: number;
    updated_at: Date;
  }[]>`
    SELECT slug, name, category_group, scope_hint, enabled, sort_order, updated_at
    FROM stock_sectors
    ORDER BY sort_order ASC, slug ASC
  `;
  return rows.map((r) => ({
    slug: r.slug,
    name: r.name,
    categoryGroup: r.category_group,
    scopeHint: r.scope_hint,
    enabled: r.enabled,
    sortOrder: r.sort_order,
    updatedAt: r.updated_at.toISOString(),
  }));
}

/** 管理员：新增或更新一级标准板块。 */
export async function upsertSector(
  actor: string,
  input: { slug: string; name: string; categoryGroup: string; scopeHint?: string; enabled?: boolean; sortOrder?: number },
  requestId?: string,
) {
  await ensureStandardSectors();
  const [before] = await sql`SELECT slug, name, category_group, scope_hint, enabled, sort_order FROM stock_sectors WHERE slug = ${input.slug}`;
  const [after] = await sql`
    INSERT INTO stock_sectors (slug, name, category_group, scope_hint, enabled, sort_order, updated_at)
    VALUES (${input.slug}, ${input.name}, ${input.categoryGroup}, ${input.scopeHint ?? ""}, ${input.enabled ?? true}, ${input.sortOrder ?? 99}, now())
    ON CONFLICT (slug) DO UPDATE SET
      name = EXCLUDED.name,
      category_group = EXCLUDED.category_group,
      scope_hint = EXCLUDED.scope_hint,
      enabled = EXCLUDED.enabled,
      sort_order = EXCLUDED.sort_order,
      updated_at = now()
    RETURNING slug, name, category_group, scope_hint, enabled, sort_order, updated_at
  `;
  await audit(actor, "stock.sector.upsert", `stock_sector:${input.slug}`, null, before ?? null, after ?? null, { requestId });
  return after;
}
