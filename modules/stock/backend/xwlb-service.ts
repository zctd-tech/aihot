import { publishBroadcast } from "./broadcast-service.ts";
import { isConfirmedTradingDay } from "./trading-calendar.ts";
import { acquireStockTaskLock } from "./stock-task-lock.ts";
import { audit } from "@aihot/backend/audit";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { enqueueOn } from "@aihot/backend/jobs/queue";
import { sha256 } from "@aihot/backend/lib/ids";
import { beijingDate, beijingTime, isValidDate } from "@aihot/contracts/time";
import { sanitizeStocks } from "./code-validator.ts";
import { runStockChatJson } from "./llm.ts";
import { buildXwlbParsePrompt, XWLB_PARSE_PROMPT_VERSION, XwlbParseSchema } from "./prompts.ts";
import { stockReportQueue, stockXwlbQueue } from "./queues.ts";
import { ensureStandardSectors } from "./sectors-seed.ts";
import { getSectorRanking } from "./sector-service.ts";
import type { StockPick } from "./types.ts";
import { fetchCctvXwlbDay, splitManualXwlbText, type XwlbSegment } from "./xwlb-fetcher.ts";


export class XwlbConflictError extends Error {
  readonly code = "conflict";
}

function hashSegments(segments: XwlbSegment[]): string {
  return sha256(segments.map((s) => `${s.seq}|${s.title}|${s.body}`).join("\n---\n"));
}

function joinRawText(segments: XwlbSegment[]): string {
  return segments.map((s) => `${s.seq}. ${s.title}\n${s.body}`).join("\n\n");
}

/** 写入逐条《新闻联播》正文（原子替换指定日期的条目列表）。 */
async function replaceXwlbItems(reportDate: string, segments: XwlbSegment[]): Promise<Array<{ id: number; seq: number; title: string; body: string }>> {
  return sql.begin(async (tx) => {
    await tx`DELETE FROM stock_sector_mentions WHERE report_date = ${reportDate}::date`;
    await tx`DELETE FROM stock_xwlb_items WHERE report_date = ${reportDate}::date`;
    const inserted: Array<{ id: number; seq: number; title: string; body: string }> = [];
    for (const seg of segments) {
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO stock_xwlb_items (report_date, seq, title, source_url, body)
        VALUES (${reportDate}::date, ${seg.seq}, ${seg.title}, ${seg.sourceUrl}, ${seg.body})
        RETURNING id
      `;
      inserted.push({ id: Number(row!.id), seq: seg.seq, title: seg.title, body: seg.body });
    }
    return inserted;
  });
}

/** 防半成品判定函数（纯逻辑，便于单元测试）。 */
export function shouldTriggerXwlbAnalysis(opts: {
  segmentCount: number;
  stableHits: number;
  nowHm: string;
}): boolean {
  if (opts.segmentCount >= 6 && opts.stableHits >= 2) return true;
  if (opts.nowHm >= "21:30" && opts.segmentCount >= 4) return true;
  return false;
}

function acquireXwlbLock(date: string) {
  return acquireStockTaskLock(`xwlb:${date}`, () =>
    new XwlbConflictError(`${date} 新闻联播正在处理，请稍后重试`),
  );
}

/** 每晚 19:45–22:45 定时探测央视官网当日《新闻联播》，满足稳定条件后自动入队分析。 */
export async function probeXwlbDay(dateStr = beijingDate(Date.now()), opts: { forceAnalyze?: boolean } = {}): Promise<{
  date: string;
  action: "skipped" | "waiting" | "queued" | "failed";
  segmentCount: number;
}> {
  if (!isValidDate(dateStr)) throw new Error(`Invalid date: ${dateStr}`);

  let release: () => Promise<void>;
  try {
    release = await acquireXwlbLock(dateStr);
  } catch (error) {
    if (error instanceof XwlbConflictError) return { date: dateStr, action: "skipped", segmentCount: 0 };
    throw error;
  }
  try {
    return await probeXwlbDayWithLock(dateStr, opts);
  } finally {
    await release();
  }
}

async function probeXwlbDayWithLock(dateStr: string, opts: { forceAnalyze?: boolean }): ReturnType<typeof probeXwlbDay> {
  const [existing] = await sql<{ status: string; content_hash: string; stable_hits: number; source_mode: string }[]>`
    SELECT status, content_hash, stable_hits, source_mode
    FROM stock_xwlb_days
    WHERE report_date = ${dateStr}::date
  `;
  if (existing?.status === "analyzing") {
    await sql`UPDATE stock_xwlb_days SET status = CASE WHEN analyzed_at IS NOT NULL THEN 'done' ELSE 'failed' END,
      error_message = '上一次分析中断', updated_at = now() WHERE report_date = ${dateStr}::date`;
    if (config.modelCallsEnabled) {
      await enqueueOn(stockXwlbQueue, { reportDate: dateStr }, { singletonKey: `xwlb:${dateStr}` });
      return { date: dateStr, action: "queued", segmentCount: 0 };
    }
  }
  if (!opts.forceAnalyze && existing && (existing.status === "done" || existing.source_mode === "manual")) {
    return { date: dateStr, action: "skipped", segmentCount: 0 };
  }

  const nowHm = beijingTime(Date.now());
  let segments: XwlbSegment[];
  try {
    segments = await fetchCctvXwlbDay(dateStr);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (nowHm >= "22:30") {
      await sql`
        INSERT INTO stock_xwlb_days (report_date, source_mode, status, error_message, updated_at)
        VALUES (${dateStr}::date, 'auto', 'failed', ${`央视官网抓取失败：${msg.slice(0, 300)}`}, now())
        ON CONFLICT (report_date) DO UPDATE SET status = 'failed', error_message = EXCLUDED.error_message, updated_at = now()
      `;
      return { date: dateStr, action: "failed", segmentCount: 0 };
    }
    throw error;
  }

  if (!segments.length) {
    if (nowHm >= "22:30" && !opts.forceAnalyze) {
      await sql`
        INSERT INTO stock_xwlb_days (report_date, source_mode, status, error_message, updated_at)
        VALUES (${dateStr}::date, 'auto', 'failed', '22:30 前未抓取到有效新闻联播稿件，可由管理员手动补录', now())
        ON CONFLICT (report_date) DO UPDATE SET status = 'failed', error_message = EXCLUDED.error_message, updated_at = now()
      `;
      return { date: dateStr, action: "failed", segmentCount: 0 };
    }
    return { date: dateStr, action: "waiting", segmentCount: 0 };
  }

  const hash = hashSegments(segments);
  const stableHits = existing && existing.content_hash === hash ? existing.stable_hits + 1 : 1;
  const rawText = joinRawText(segments);

  await sql`
    INSERT INTO stock_xwlb_days (report_date, source_mode, status, segment_count, content_hash, stable_hits, raw_text, error_message, updated_at)
    VALUES (${dateStr}::date, 'auto', 'fetching', ${segments.length}, ${hash}, ${stableHits}, ${rawText}, NULL, now())
    ON CONFLICT (report_date) DO UPDATE SET
      source_mode = 'auto',
      status = CASE WHEN stock_xwlb_days.status = 'done' AND NOT ${opts.forceAnalyze === true} THEN 'done' ELSE 'fetching' END,
      segment_count = EXCLUDED.segment_count,
      content_hash = EXCLUDED.content_hash,
      stable_hits = EXCLUDED.stable_hits,
      raw_text = EXCLUDED.raw_text,
      error_message = NULL,
      updated_at = now()
  `;
  await replaceXwlbItems(dateStr, segments);

  const ready = opts.forceAnalyze || shouldTriggerXwlbAnalysis({ segmentCount: segments.length, stableHits, nowHm });
  if (!ready) {
    return { date: dateStr, action: "waiting", segmentCount: segments.length };
  }

  if (config.modelCallsEnabled) {
    await enqueueOn(stockXwlbQueue, { reportDate: dateStr }, { singletonKey: `xwlb:${dateStr}` });
    return { date: dateStr, action: "queued", segmentCount: segments.length };
  }
  return { date: dateStr, action: "waiting", segmentCount: segments.length };
}

/** 逐条解析指定日期的《新闻联播》：映射 50 个一级标准板块 + 保存原文摘录证据 + 生成政策洞察并联动触发晚间融合报告。 */
export async function analyzeXwlbDay(
  reportDate: string,
  opts: { attemptTag?: string; triggerEveningReport?: boolean } = {},
): Promise<{ status: string; mentionsCount: number; stocksCount: number }> {
  if (!isValidDate(reportDate)) throw new Error(`Invalid reportDate: ${reportDate}`);
  const release = await acquireXwlbLock(reportDate);
  try {
    return await analyzeXwlbDayWithLock(reportDate, opts);
  } finally {
    await release();
  }
}

async function analyzeXwlbDayWithLock(
  reportDate: string,
  opts: { attemptTag?: string; triggerEveningReport?: boolean },
): ReturnType<typeof analyzeXwlbDay> {

  try {
    await ensureStandardSectors();
    const items = await sql<{ id: string; seq: number; title: string; body: string }[]>`
      SELECT id, seq, title, body
      FROM stock_xwlb_items
      WHERE report_date = ${reportDate}::date
      ORDER BY seq ASC
    `;
    if (!items.length) throw new Error(`No XWLB items found for ${reportDate}`);

    await sql`UPDATE stock_xwlb_days SET status = 'analyzing', error_message = NULL, updated_at = now() WHERE report_date = ${reportDate}::date`;

    const sectorRows = await sql<{ slug: string; name: string; category_group: string }[]>`
      SELECT slug, name, category_group
      FROM stock_sectors
      WHERE enabled = true
      ORDER BY sort_order ASC
    `;
    const nameToSlug = new Map(sectorRows.map((s) => [s.name, s.slug]));
    const validNames = new Set(sectorRows.map((s) => s.name));
    const seqToItemId = new Map(items.map((i) => [i.seq, Number(i.id)]));

    const prompt = buildXwlbParsePrompt(
      reportDate,
      items.map((i) => ({ seq: i.seq, title: i.title, body: i.body })),
      sectorRows.map((s) => ({ name: s.name, categoryGroup: s.category_group })),
    );

    const res = await runStockChatJson({
      capability: "stockXwlb",
      purpose: "stock_xwlb_parse",
      subject: `xwlb:${reportDate}`,
      promptVersion: XWLB_PARSE_PROMPT_VERSION,
      system: prompt.system,
      user: prompt.user,
      schema: XwlbParseSchema,
      maxTokens: 5000,
      temperature: 0.1,
      attemptTag: opts.attemptTag,
    });

    // 严格校验板块名，按 (xwlb_item_id, sector_slug) 去重，保证单条新闻对同一板块最多计 1 次
    const dedup = new Set<string>();
    const mentionsToInsert: Array<{
      xwlbItemId: number;
      sectorSlug: string;
      subConcepts: string[];
      direction: string;
      excerpt: string;
    }> = [];

    for (const item of res.data.items) {
      const itemId = seqToItemId.get(item.seq);
      if (!itemId) continue;
      for (const m of item.mentions) {
        const slug = nameToSlug.get(m.sector.trim());
        if (!slug) continue;
        const key = `${itemId}:${slug}`;
        if (dedup.has(key)) continue;
        dedup.add(key);
        mentionsToInsert.push({
          xwlbItemId: itemId,
          sectorSlug: slug,
          subConcepts: m.sub_concepts.map((s) => s.trim()).filter(Boolean).slice(0, 3),
          direction: m.direction,
          excerpt: m.excerpt.trim().slice(0, 80),
        });
      }
    }

    const stocks = sanitizeStocks(res.data.stocks, {
      defaultSignal: "新闻联播政策",
      validSectorNames: validNames,
    });

    await sql.begin(async (tx) => {
      await tx`DELETE FROM stock_sector_mentions WHERE report_date = ${reportDate}::date`;
      for (const m of mentionsToInsert) {
        await tx`
          INSERT INTO stock_sector_mentions (report_date, xwlb_item_id, sector_slug, sub_concepts, direction, excerpt)
          VALUES (${reportDate}::date, ${m.xwlbItemId}, ${m.sectorSlug}, ${tx.json(m.subConcepts as never)}, ${m.direction}, ${m.excerpt})
        `;
      }
      await tx`
        UPDATE stock_xwlb_days
        SET status = 'done',
            summary = ${res.data.summary.slice(0, 120)},
            market_mood = ${res.data.market_mood},
            insight_md = ${res.data.insight_md},
            stocks_json = ${tx.json(stocks as never)},
            error_message = NULL,
            analyzed_at = now(),
            updated_at = now()
        WHERE report_date = ${reportDate}::date
      `;
    });

    if (opts.triggerEveningReport !== false && config.modelCallsEnabled && await isConfirmedTradingDay(reportDate)) {
      await enqueueOn(stockReportQueue, { reportDate, slot: "evening", attemptTag: opts.attemptTag }, { singletonKey: `report:${reportDate}:evening` }).catch(() => {});
    }

    await publishBroadcast().catch((error) => console.warn("[stock/broadcast] refresh failed", error));
    return { status: "done", mentionsCount: mentionsToInsert.length, stocksCount: stocks.length };
  } catch (error) {
    const msg = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await sql`
      UPDATE stock_xwlb_days
      SET status = CASE WHEN analyzed_at IS NOT NULL THEN 'done' ELSE 'failed' END,
          error_message = ${msg},
          updated_at = now()
      WHERE report_date = ${reportDate}::date
    `;
    throw error;
  }
}

/** 管理员手动补录或覆盖《新闻联播》全文并触发重新分析。 */
export async function upsertManualXwlb(
  actor: string,
  input: { date: string; content: string; overwrite?: boolean },
  requestId?: string,
) {
  if (!isValidDate(input.date)) throw new Error("日期格式无效，应为 YYYY-MM-DD");
  const trimmed = input.content.trim();
  if (trimmed.length < 20) throw new Error("请输入完整的新闻联播正文（至少 20 字）");

  const release = await acquireXwlbLock(input.date);
  try {
    const [existing] = await sql<{ status: string; segment_count: number }[]>`
      SELECT status, segment_count FROM stock_xwlb_days WHERE report_date = ${input.date}::date
    `;
    if (existing && !input.overwrite) {
      throw new XwlbConflictError(`${input.date} 已有新闻联播记录，覆盖将清空旧分析并重新统计板块提及次数，请确认覆盖`);
    }

    const segments = splitManualXwlbText(trimmed);
    const hash = hashSegments(segments);

    await sql`
      INSERT INTO stock_xwlb_days (report_date, source_mode, status, segment_count, content_hash, stable_hits, raw_text, summary, market_mood, insight_md, stocks_json, error_message, updated_at)
      VALUES (${input.date}::date, 'manual', 'analyzing', ${segments.length}, ${hash}, 2, ${trimmed}, '', '', '', '[]'::jsonb, NULL, now())
      ON CONFLICT (report_date) DO UPDATE SET
        source_mode = 'manual',
        status = 'analyzing',
        analyzed_at = NULL,
        segment_count = EXCLUDED.segment_count,
        content_hash = EXCLUDED.content_hash,
        stable_hits = 2,
        raw_text = EXCLUDED.raw_text,
        summary = '',
        market_mood = '',
        insight_md = '',
        stocks_json = '[]'::jsonb,
        error_message = NULL,
        updated_at = now()
    `;
    await replaceXwlbItems(input.date, segments);
    await audit(actor, "stock.xwlb.manual_upsert", `stock_xwlb:${input.date}`, null, existing ?? null, { segmentCount: segments.length }, { requestId });

    const analyzed = await analyzeXwlbDayWithLock(input.date, { attemptTag: `manual:${Date.now()}`, triggerEveningReport: true });
    return { date: input.date, segmentCount: segments.length, ...analyzed };
  } finally {
    await release();
  }
}

export async function listXwlbDays(limit = 30, page = 1) {
  const safeLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 30, 100));
  const safePage = Math.max(1, Math.min(Number.isFinite(page) ? Math.trunc(page) : 1, 100_000));
  const offset = (safePage - 1) * safeLimit;
  const [cnt] = await sql<{ total: string }[]>`SELECT count(*)::text AS total FROM stock_xwlb_days`;
  const rows = await sql<{
    report_date: string;
    source_mode: string;
    status: string;
    segment_count: number;
    summary: string;
    market_mood: string;
    analyzed_at: Date | null;
    error_message: string | null;
  }[]>`
    SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, source_mode, status, segment_count, summary, market_mood, analyzed_at, error_message
    FROM stock_xwlb_days
    ORDER BY report_date DESC
    LIMIT ${safeLimit} OFFSET ${offset}
  `;
  return {
    total: Number(cnt?.total ?? 0),
    page: safePage,
    limit: safeLimit,
    items: rows.map((r) => ({
      date: r.report_date,
      sourceMode: r.source_mode,
      status: r.status,
      segmentCount: r.segment_count,
      summary: r.summary,
      marketMood: r.market_mood,
      analyzedAt: r.analyzed_at ? r.analyzed_at.toISOString() : null,
      errorMessage: r.error_message,
    })),
  };
}

export async function getXwlbDayDetail(dateOrLatest: string) {
  let targetDate = dateOrLatest;
  if (dateOrLatest === "latest") {
    const [row] = await sql<{ d: string }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS d FROM stock_xwlb_days ORDER BY report_date DESC LIMIT 1
    `;
    if (!row) return null;
    targetDate = row.d;
  }
  if (!isValidDate(targetDate)) return null;

  const [day] = await sql<{
    report_date: string;
    source_mode: string;
    status: string;
    segment_count: number;
    raw_text: string;
    summary: string;
    market_mood: string;
    insight_md: string;
    stocks_json: StockPick[];
    error_message: string | null;
    analyzed_at: Date | null;
    updated_at: Date;
  }[]>`
    SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, source_mode, status, segment_count, raw_text,
           summary, market_mood, insight_md, stocks_json, error_message, analyzed_at, updated_at
    FROM stock_xwlb_days
    WHERE report_date = ${targetDate}::date
  `;
  if (!day) return null;

  const items = await sql<{ id: string; seq: number; title: string; source_url: string | null; body: string }[]>`
    SELECT id, seq, title, source_url, body
    FROM stock_xwlb_items
    WHERE report_date = ${targetDate}::date
    ORDER BY seq ASC
  `;

  const mentions = await sql<{
    xwlb_item_id: string;
    sector_slug: string;
    sector_name: string;
    sub_concepts: string[];
    direction: string;
    excerpt: string;
  }[]>`
    SELECT m.xwlb_item_id, m.sector_slug, s.name AS sector_name, m.sub_concepts, m.direction, m.excerpt
    FROM stock_sector_mentions m
    JOIN stock_sectors s ON s.slug = m.sector_slug
    WHERE m.report_date = ${targetDate}::date
    ORDER BY m.id ASC
  `;

  const byItem = new Map<number, Array<(typeof mentions)[number]>>();
  for (const m of mentions) {
    const id = Number(m.xwlb_item_id);
    const list = byItem.get(id) ?? [];
    list.push(m);
    byItem.set(id, list);
  }

  return {
    date: day.report_date,
    sourceMode: day.source_mode,
    status: day.status,
    segmentCount: day.segment_count,
    rawText: day.raw_text,
    summary: day.summary,
    marketMood: day.market_mood,
    insightMd: day.insight_md,
    stocks: Array.isArray(day.stocks_json) ? day.stocks_json : [],
    errorMessage: day.error_message,
    analyzedAt: day.analyzed_at ? day.analyzed_at.toISOString() : null,
    updatedAt: day.updated_at.toISOString(),
    segments: items.map((it) => ({
      id: Number(it.id),
      seq: it.seq,
      title: it.title,
      sourceUrl: it.source_url,
      body: it.body,
      mentions: (byItem.get(Number(it.id)) ?? []).map((m) => ({
        sectorSlug: m.sector_slug,
        sectorName: m.sector_name,
        subConcepts: Array.isArray(m.sub_concepts) ? m.sub_concepts : [],
        direction: m.direction,
        excerpt: m.excerpt,
      })),
    })),
  };
}

/** 供本机微信晚报推送脚本消费的最新已完成《新闻联播》摘要（只读公开）。 */
export async function getLatestCompletedXwlbPublic() {
  const [day] = await sql<{
    report_date: string;
    status: string;
    source_mode: string;
    summary: string;
    market_mood: string;
    insight_md: string;
    stocks_json: StockPick[];
    analyzed_at: Date | null;
  }[]>`
    SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, status, source_mode, summary, market_mood, insight_md, stocks_json, analyzed_at
    FROM stock_xwlb_days
    WHERE status = 'done'
    ORDER BY report_date DESC
    LIMIT 1
  `;
  if (!day) return null;

  const [rank7d, rank1d] = await Promise.all([getSectorRanking("7d"), getSectorRanking("1d")]);
  const todayMap = new Map(rank1d.items.map((x) => [x.slug, x.count]));

  // 若当日晚间融合报告已出，优先取融合报告里的 Top5 标的；否则回退到新闻联播自身精选标的
  const [eveningReport] = await sql<{ stocks_json: StockPick[]; summary: string }[]>`
    SELECT stocks_json, summary
    FROM stock_reports
    WHERE report_date = ${day.report_date}::date AND slot = 'evening'
    LIMIT 1
  `;
  const stocks = (eveningReport && Array.isArray(eveningReport.stocks_json) && eveningReport.stocks_json.length > 0)
    ? eveningReport.stocks_json
    : (Array.isArray(day.stocks_json) ? day.stocks_json : []);

  return {
    reportDate: day.report_date,
    status: day.status,
    sourceMode: day.source_mode,
    summary: eveningReport?.summary || day.summary,
    xwlbSummary: day.summary,
    marketMood: day.market_mood,
    analyzedAt: day.analyzed_at ? day.analyzed_at.toISOString() : null,
    topSectors7d: rank7d.items.slice(0, 5).map((s) => ({
      slug: s.slug,
      name: s.name,
      count7d: s.count,
      todayCount: todayMap.get(s.slug) ?? 0,
      trend: s.trend,
    })),
    topStocks: stocks.slice(0, 5),
    detailPath: `/stock/xwlb?date=${day.report_date}`,
  };
}
