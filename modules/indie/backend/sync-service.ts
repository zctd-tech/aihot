import { sql } from "@aihot/backend/db";
import { beijingDate, beijingMidnight } from "@aihot/contracts/time";
import {
  fetchMindmeshHotTopics,
  fetchMindmeshItemsWithFallback,
  fetchMindmeshReportDetail,
  fetchMindmeshReportIndex,
} from "./mindmesh-fetcher.ts";
import {
  INDIE_CATEGORIES,
  indieCategoryLabel,
  isKnownIndieCategory,
  normalizeIndieCategory,
  type IndieFeedMode,
  type IndieHotItemView,
  type IndieHotRawItem,
  type IndieItemView,
  type IndieRawItem,
  type IndieReportKind,
  type IndieReportPayload,
  type IndieReportRecord,
  type IndieReportView,
  type IndieSyncHealth,
} from "./types.ts";

interface DbIndieItemRow {
  id: string;
  title: string;
  original_title: string | null;
  summary: string;
  reason: string | null;
  category: string;
  score: number | null;
  selected: boolean;
  source_name: string;
  original_url: string;
  remote_item_url: string;
  published_at: Date | string;
  discovered_at: Date | string;
  synced_at: Date | string;
}

interface DbIndieReportRow {
  kind: string;
  period_key: string;
  generated_at: Date | string;
  lead_title: string;
  lead_paragraph: string;
  overview: string | null;
  remote_url: string;
  payload: IndieReportPayload | string;
  synced_at: Date | string;
}

interface DbHotSnapshotRow {
  id: number;
  items: IndieHotRawItem[] | string;
  synced_at: Date | string;
}

const HEALTH_KEY = "indie.sync.health";
let consecutiveFailures = 0;
let lastSuccessAt: string | null = null;
let lastError: string | null = null;
let feedSyncInFlight: Promise<{ upsertedItems: number; hotCount: number }> | null = null;
let reportSyncInFlight: Promise<{ syncedReports: number }> | null = null;

function asIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function parseJsonCol<T>(raw: T | string, fallback: T): T {
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return (raw ?? fallback) as T;
}

async function persistHealth(): Promise<void> {
  const payload = { consecutiveFailures, lastSuccessAt, lastError };
  await sql`
    INSERT INTO settings (key, value, updated_by)
    VALUES (${HEALTH_KEY}, ${sql.json(payload as never)}, 'indie.sync')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = 'indie.sync'
  `.catch(() => {});
}

async function recordSuccess(atIso = new Date().toISOString()): Promise<void> {
  consecutiveFailures = 0;
  lastSuccessAt = atIso;
  lastError = null;
  await persistHealth();
}

async function recordFailure(error: unknown): Promise<void> {
  consecutiveFailures += 1;
  lastError = error instanceof Error ? error.message : String(error);
  await persistHealth();
}

export async function getIndieSyncHealth(): Promise<IndieSyncHealth> {
  try {
    const [row] = await sql<{ value: { consecutiveFailures?: number; lastSuccessAt?: string | null; lastError?: string | null } }[]>`
      SELECT value FROM settings WHERE key = ${HEALTH_KEY}
    `;
    if (row?.value) {
      consecutiveFailures = Number(row.value.consecutiveFailures ?? 0);
      lastSuccessAt = row.value.lastSuccessAt ?? null;
      lastError = row.value.lastError ?? null;
    }
  } catch {
    // 兼容未建表或单测场景
  }
  if (!lastSuccessAt) {
    const [latest] = await sql<{ latest: Date | null }[]>`SELECT max(synced_at) AS latest FROM indie_items`;
    if (latest?.latest) lastSuccessAt = latest.latest.toISOString();
  }
  return {
    consecutiveFailures,
    lastSuccessAt,
    lastError,
    degraded: consecutiveFailures >= 5,
  };
}

function toItemView(row: DbIndieItemRow): IndieItemView {
  const category = normalizeIndieCategory(row.category);
  return {
    id: row.id,
    title: row.title,
    originalTitle: row.original_title,
    summary: row.summary,
    reason: row.reason,
    category,
    categoryLabel: indieCategoryLabel(category),
    score: row.score === null ? null : Number(row.score),
    selected: Boolean(row.selected),
    sourceName: row.source_name,
    originalUrl: row.original_url,
    remoteItemUrl: row.remote_item_url,
    publishedAt: asIso(row.published_at),
    discoveredAt: asIso(row.discovered_at),
    syncedAt: asIso(row.synced_at),
  };
}

function toReportView(row: DbIndieReportRow): IndieReportView {
  const payload = parseJsonCol<IndieReportPayload>(row.payload, { sections: [], highlights: [], flashes: [] });
  return {
    kind: row.kind as IndieReportKind,
    periodKey: row.period_key,
    generatedAt: asIso(row.generated_at),
    leadTitle: row.lead_title,
    leadParagraph: row.lead_paragraph,
    overview: row.overview,
    remoteUrl: row.remote_url,
    payload: {
      periodStart: payload.periodStart ?? null,
      periodEnd: payload.periodEnd ?? null,
      windowStart: payload.windowStart ?? null,
      windowEnd: payload.windowEnd ?? null,
      sections: Array.isArray(payload.sections) ? payload.sections : [],
      highlights: Array.isArray(payload.highlights) ? payload.highlights : [],
      flashes: Array.isArray(payload.flashes) ? payload.flashes : [],
    },
    syncedAt: asIso(row.synced_at),
  };
}

export async function upsertIndieItems(items: readonly IndieRawItem[]): Promise<number> {
  if (items.length === 0) return 0;
  // 按 id 合并同一批里的 selected 与 all 数据，保留更完整的评分、推荐理由与精选标记
  const merged = new Map<string, IndieRawItem>();
  for (const item of items) {
    const prev = merged.get(item.id);
    if (!prev) {
      merged.set(item.id, item);
      continue;
    }
    merged.set(item.id, {
      ...prev,
      title: item.title || prev.title,
      originalTitle: item.originalTitle ?? prev.originalTitle,
      summary: item.summary || prev.summary,
      reason: item.reason ?? prev.reason,
      category: item.category || prev.category,
      score: item.score ?? prev.score,
      selected: prev.selected || item.selected,
      sourceName: item.sourceName || prev.sourceName,
      originalUrl: item.originalUrl || prev.originalUrl,
      remoteItemUrl: item.remoteItemUrl || prev.remoteItemUrl,
      publishedAt: item.publishedAt ?? prev.publishedAt,
      discoveredAt: item.discoveredAt ?? prev.discoveredAt,
    });
  }

  let count = 0;
  for (const item of merged.values()) {
    const publishedAt = item.publishedAt;
    const discoveredAt = item.discoveredAt;
    await sql`
      INSERT INTO indie_items (
        id, title, original_title, summary, reason, category, score, selected,
        source_name, original_url, remote_item_url, published_at, discovered_at, synced_at
      ) VALUES (
        ${item.id},
        ${item.title},
        ${item.originalTitle},
        ${item.summary},
        ${item.reason},
        ${normalizeIndieCategory(item.category)},
        ${item.score},
        ${item.selected},
        ${item.sourceName},
        ${item.originalUrl},
        ${item.remoteItemUrl},
        COALESCE(${publishedAt}::timestamptz, now()),
        COALESCE(${discoveredAt}::timestamptz, now()),
        now()
      )
      ON CONFLICT (id) DO UPDATE SET
        title = EXCLUDED.title,
        original_title = COALESCE(EXCLUDED.original_title, indie_items.original_title),
        summary = CASE WHEN EXCLUDED.summary <> '' THEN EXCLUDED.summary ELSE indie_items.summary END,
        reason = COALESCE(EXCLUDED.reason, indie_items.reason),
        category = EXCLUDED.category,
        score = COALESCE(EXCLUDED.score, indie_items.score),
        selected = indie_items.selected OR EXCLUDED.selected,
        source_name = CASE WHEN EXCLUDED.source_name <> '' THEN EXCLUDED.source_name ELSE indie_items.source_name END,
        original_url = EXCLUDED.original_url,
        remote_item_url = EXCLUDED.remote_item_url,
        published_at = COALESCE(${publishedAt}::timestamptz, indie_items.published_at),
        discovered_at = CASE
          WHEN ${discoveredAt}::timestamptz IS NULL THEN indie_items.discovered_at
          ELSE LEAST(indie_items.discovered_at, ${discoveredAt}::timestamptz)
        END,
        synced_at = now()
    `;
    count += 1;
  }
  return count;
}

export async function saveIndieHotSnapshot(items: readonly IndieHotRawItem[]): Promise<void> {
  await sql`
    INSERT INTO indie_hot_snapshots (id, items, synced_at)
    VALUES (1, ${sql.json(items as unknown as never)}, now())
    ON CONFLICT (id) DO UPDATE SET
      items = EXCLUDED.items,
      synced_at = now()
  `;
}

export async function upsertIndieReport(report: IndieReportRecord): Promise<void> {
  await sql`
    INSERT INTO indie_reports (
      kind, period_key, generated_at, lead_title, lead_paragraph, overview, remote_url, payload, synced_at
    ) VALUES (
      ${report.kind},
      ${report.periodKey},
      ${report.generatedAt},
      ${report.leadTitle},
      ${report.leadParagraph},
      ${report.overview},
      ${report.remoteUrl},
      ${sql.json(report.payload as unknown as never)},
      now()
    )
    ON CONFLICT (kind, period_key) DO UPDATE SET
      generated_at = EXCLUDED.generated_at,
      lead_title = EXCLUDED.lead_title,
      lead_paragraph = EXCLUDED.lead_paragraph,
      overview = EXCLUDED.overview,
      remote_url = EXCLUDED.remote_url,
      payload = EXCLUDED.payload,
      synced_at = now()
  `;
}

export async function syncIndieFeeds(): Promise<{ upsertedItems: number; hotCount: number }> {
  if (feedSyncInFlight) return feedSyncInFlight;
  feedSyncInFlight = (async () => {
    try {
      const [cntRow] = await sql<{ cnt: string }[]>`SELECT count(*)::text AS cnt FROM indie_items`;
      const isInitial = Number(cntRow?.cnt ?? "0") === 0;
      const [selectedSettled, allSettled, hotSettled] = await Promise.allSettled([
        fetchMindmeshItemsWithFallback("selected", isInitial ? 3 : 1),
        fetchMindmeshItemsWithFallback("all", 1),
        fetchMindmeshHotTopics(),
      ]);
      const combined: IndieRawItem[] = [];
      let succeededFeeds = 0;
      const feedErrors: string[] = [];
      if (selectedSettled.status === "fulfilled") {
        combined.push(...selectedSettled.value.items);
        succeededFeeds += 1;
      } else {
        feedErrors.push(`selected: ${String(selectedSettled.reason)}`);
      }
      if (allSettled.status === "fulfilled") {
        combined.push(...allSettled.value.items);
        succeededFeeds += 1;
      } else {
        feedErrors.push(`all: ${String(allSettled.reason)}`);
      }
      if (succeededFeeds === 0) {
        throw new Error(`MindMesh feeds sync failed: ${feedErrors.join("; ")}`);
      }
      const upsertedItems = await upsertIndieItems(combined);
      let hotCount = 0;
      if (hotSettled.status === "fulfilled") {
        await saveIndieHotSnapshot(hotSettled.value);
        hotCount = hotSettled.value.length;
      }
      await recordSuccess();
      return { upsertedItems, hotCount };
    } catch (error) {
      await recordFailure(error);
      throw error;
    } finally {
      feedSyncInFlight = null;
    }
  })();
  return feedSyncInFlight;
}

export async function syncIndieReports(maxBackfillDailies = 5): Promise<{ syncedReports: number }> {
  if (reportSyncInFlight) return reportSyncInFlight;
  reportSyncInFlight = (async () => {
    try {
      let syncedReports = 0;
      const existingDailies = new Set(
        (await sql<{ period_key: string }[]>`SELECT period_key FROM indie_reports WHERE kind = 'daily'`).map((r) => r.period_key),
      );

      const [latestDaily, latestWeekly, latestMonthly, dailyIndex] = await Promise.all([
        fetchMindmeshReportDetail("daily", "latest").catch(() => null),
        fetchMindmeshReportDetail("weekly", "latest").catch(() => null),
        fetchMindmeshReportDetail("monthly", "latest").catch(() => null),
        fetchMindmeshReportIndex("daily", 12).catch(() => [] as Array<{ key: string; generatedAt: string }>),
      ]);

      for (const rep of [latestDaily, latestWeekly, latestMonthly]) {
        if (rep) {
          await upsertIndieReport(rep);
          if (rep.kind === "daily") existingDailies.add(rep.periodKey);
          syncedReports += 1;
        }
      }

      const missingKeys = dailyIndex
        .map((d) => d.key)
        .filter((k) => !existingDailies.has(k))
        .slice(0, Math.max(0, maxBackfillDailies));

      for (const key of missingKeys) {
        const rep = await fetchMindmeshReportDetail("daily", key).catch(() => null);
        if (rep) {
          await upsertIndieReport(rep);
          syncedReports += 1;
        }
      }

      if (syncedReports === 0) {
        throw new Error("MindMesh reports sync failed: all report sources returned empty");
      }
      await recordSuccess();
      return { syncedReports };
    } catch (error) {
      await recordFailure(error);
      throw error;
    } finally {
      reportSyncInFlight = null;
    }
  })();
  return reportSyncInFlight;
}

export function warmIndieOnBoot(): void {
  void (async () => {
    try {
      const [cntRow] = await sql<{ cnt: string }[]>`SELECT count(*)::text AS cnt FROM indie_items`;
      if (Number(cntRow?.cnt ?? "0") === 0) {
        await syncIndieFeeds();
        await syncIndieReports(7);
      }
    } catch {
      // 后台定时任务会继续重试，不阻塞进程启动
    }
  })();
}

export async function listIndieItems(opts: {
  mode?: IndieFeedMode;
  category?: string | null;
  q?: string | null;
  minScore?: number | null;
  page?: number;
  limit?: number;
  nowMs?: number;
} = {}): Promise<{
  mode: IndieFeedMode;
  category: string | null;
  q: string | null;
  minScore: number | null;
  page: number;
  pageCount: number;
  total: number;
  todayCount: number;
  highScoreCount: number;
  categoryCounts: Record<string, number>;
  items: IndieItemView[];
  sync: IndieSyncHealth;
}> {
  const mode: IndieFeedMode = opts.mode === "all" ? "all" : "selected";
  const category = opts.category && isKnownIndieCategory(opts.category)
    ? normalizeIndieCategory(opts.category)
    : null;
  const q = opts.q?.trim() ? opts.q.trim().slice(0, 80) : null;
  const minScore = opts.minScore !== null && opts.minScore !== undefined && Number.isFinite(opts.minScore) && opts.minScore > 0
    ? Number(opts.minScore)
    : null;
  const limit = Math.max(1, Math.min(opts.limit !== undefined && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 40, 100));
  const page = Math.max(1, Math.min(opts.page !== undefined && Number.isFinite(opts.page) ? Math.trunc(opts.page) : 1, 100_000));
  const offset = (page - 1) * limit;

  const modeCond = mode === "selected" ? sql`selected = true` : sql`true`;
  const catCond = category ? sql`AND category = ${category}` : sql``;
  const scoreCond = minScore !== null ? sql`AND score IS NOT NULL AND score >= ${minScore}` : sql``;
  const likePattern = q ? `%${q.replace(/[%_\\]/g, "\\$&")}%` : null;
  const qCond = likePattern
    ? sql`AND (
        title ILIKE ${likePattern}
        OR COALESCE(original_title, '') ILIKE ${likePattern}
        OR summary ILIKE ${likePattern}
        OR COALESCE(reason, '') ILIKE ${likePattern}
        OR source_name ILIKE ${likePattern}
      )`
    : sql``;

  const todayStart = beijingMidnight(beijingDate(opts.nowMs ?? Date.now())).toISOString();

  const [rows, [totalRow], catRows, [statsRow], sync] = await Promise.all([
    sql<DbIndieItemRow[]>`
      SELECT
        id, title, original_title, summary, reason, category, score, selected,
        source_name, original_url, remote_item_url, published_at, discovered_at, synced_at
      FROM indie_items
      WHERE ${modeCond} ${catCond} ${scoreCond} ${qCond}
      ORDER BY published_at DESC, id DESC
      LIMIT ${limit} OFFSET ${offset}
    `,
    sql<{ cnt: string }[]>`
      SELECT count(*)::text AS cnt
      FROM indie_items
      WHERE ${modeCond} ${catCond} ${scoreCond} ${qCond}
    `,
    sql<{ category: string; cnt: string }[]>`
      SELECT category, count(*)::text AS cnt
      FROM indie_items
      WHERE ${modeCond} ${scoreCond} ${qCond}
      GROUP BY category
    `,
    sql<{ today_cnt: string; high_cnt: string }[]>`
      SELECT
        count(*) FILTER (WHERE published_at >= ${todayStart})::text AS today_cnt,
        count(*) FILTER (WHERE score IS NOT NULL AND score >= 80)::text AS high_cnt
      FROM indie_items
      WHERE ${modeCond}
    `,
    getIndieSyncHealth(),
  ]);

  const total = Number(totalRow?.cnt ?? "0");
  const pageCount = Math.max(1, Math.ceil(total / limit));
  const categoryCounts: Record<string, number> = Object.fromEntries(INDIE_CATEGORIES.map((c) => [c.key, 0]));
  for (const r of catRows) {
    const key = normalizeIndieCategory(r.category);
    categoryCounts[key] = (categoryCounts[key] ?? 0) + Number(r.cnt);
  }

  return {
    mode,
    category,
    q,
    minScore,
    page,
    pageCount,
    total,
    todayCount: Number(statsRow?.today_cnt ?? "0"),
    highScoreCount: Number(statsRow?.high_cnt ?? "0"),
    categoryCounts,
    items: rows.map(toItemView),
    sync,
  };
}

export async function getIndieHotTopics(): Promise<{
  items: IndieHotItemView[];
  syncedAt: string | null;
  sync: IndieSyncHealth;
}> {
  const [[snap], sync] = await Promise.all([
    sql<DbHotSnapshotRow[]>`SELECT id, items, synced_at FROM indie_hot_snapshots WHERE id = 1`,
    getIndieSyncHealth(),
  ]);
  if (!snap) return { items: [], syncedAt: null, sync };

  const rawItems = parseJsonCol<IndieHotRawItem[]>(snap.items, []);
  if (rawItems.length === 0) return { items: [], syncedAt: asIso(snap.synced_at), sync };

  const ids = rawItems.map((i) => i.id).filter(Boolean);
  const details = ids.length > 0
    ? await sql<Pick<DbIndieItemRow, "id" | "summary" | "reason" | "score" | "category">[]>`
        SELECT id, summary, reason, score, category
        FROM indie_items
        WHERE id IN ${sql(ids)}
      `
    : [];
  const detailMap = new Map(details.map((d) => [d.id, d]));

  const enriched: IndieHotItemView[] = rawItems.map((item, idx) => {
    const d = detailMap.get(item.id);
    const cat = d?.category ? normalizeIndieCategory(d.category) : null;
    return {
      ...item,
      rank: item.rank || idx + 1,
      summary: d?.summary || null,
      reason: d?.reason ?? null,
      score: d?.score !== null && d?.score !== undefined ? Number(d.score) : null,
      category: cat,
      categoryLabel: cat ? indieCategoryLabel(cat) : null,
    };
  });

  return {
    items: enriched,
    syncedAt: asIso(snap.synced_at),
    sync,
  };
}

export async function getIndieReportView(
  kind: IndieReportKind = "daily",
  periodKey?: string | null,
): Promise<{
  kind: IndieReportKind;
  report: IndieReportView | null;
  availableKeys: string[];
  sync: IndieSyncHealth;
}> {
  const [keyRows, sync] = await Promise.all([
    sql<{ period_key: string }[]>`
      SELECT period_key
      FROM indie_reports
      WHERE kind = ${kind}
      ORDER BY period_key DESC
      LIMIT 36
    `,
    getIndieSyncHealth(),
  ]);
  const availableKeys = keyRows.map((r) => r.period_key);
  const targetKey = periodKey && availableKeys.includes(periodKey)
    ? periodKey
    : periodKey?.trim() || availableKeys[0] || null;

  if (!targetKey) {
    return { kind, report: null, availableKeys, sync };
  }

  const [row] = await sql<DbIndieReportRow[]>`
    SELECT kind, period_key, generated_at, lead_title, lead_paragraph, overview, remote_url, payload, synced_at
    FROM indie_reports
    WHERE kind = ${kind} AND period_key = ${targetKey}
    LIMIT 1
  `;

  return {
    kind,
    report: row ? toReportView(row) : null,
    availableKeys,
    sync,
  };
}

export async function listPublicSelectedIndieItems(opts: {
  windowDays?: number;
  minScore?: number | null;
  limit?: number;
  nowMs?: number;
} = {}): Promise<IndieItemView[]> {
  const days = Math.max(1, Math.min(opts.windowDays !== undefined && Number.isFinite(opts.windowDays) ? Math.trunc(opts.windowDays) : 7, 30));
  const limit = Math.max(1, Math.min(opts.limit !== undefined && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 100, 200));
  const sinceIso = new Date((opts.nowMs ?? Date.now()) - days * 86_400_000).toISOString();
  const minScoreCond = opts.minScore !== null && opts.minScore !== undefined && Number.isFinite(opts.minScore)
    ? sql`AND score IS NOT NULL AND score >= ${opts.minScore}`
    : sql``;

  const rows = await sql<DbIndieItemRow[]>`
    SELECT
      id, title, original_title, summary, reason, category, score, selected,
      source_name, original_url, remote_item_url, published_at, discovered_at, synced_at
    FROM indie_items
    WHERE selected = true
      AND published_at >= ${sinceIso}
      ${minScoreCond}
    ORDER BY discovered_at DESC, published_at DESC, id DESC
    LIMIT ${limit}
  `;
  return rows.map(toItemView);
}

export async function retainIndieItems(now: Date): Promise<Record<string, unknown>> {
  const cutoff = new Date(now.getTime() - 90 * 86_400_000).toISOString();
  const res = await sql`
    DELETE FROM indie_items
    WHERE selected = false AND published_at < ${cutoff}
  `;
  return { deletedUnselectedIndieItems: res.count };
}
