import timers from "node:timers/promises";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { enqueueOn, getBoss, shutdownSignal } from "@aihot/backend/jobs/queue";
import { failureKind } from "@aihot/backend/providers/receipts";
import { fetchClsList, type ClsRawItem } from "./cls-fetcher.ts";
import { runStockChatJson, runStockStreamChat } from "./llm.ts";
import {
  buildTelegraphAnalyzePrompt,
  buildTelegraphStreamPrompt,
  TELEGRAPH_ANALYZE_PROMPT_VERSION,
  TelegraphAnalyzeSchema,
} from "./prompts.ts";
import { stockTelegraphQueue } from "./queues.ts";
import type { TelegraphLevel, TelegraphRow } from "./types.ts";

let consecutivePollFailures = 0;
let lastPollSuccessAt: number | null = null;
let lastPollError: string | null = null;
let lastBackoffUntil = 0;

export interface ClsSyncHealth {
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastError: string | null;
  degraded: boolean;
}

let healthCache: { at: number; value: ClsSyncHealth } | null = null;

/**
 * 跨进程一致的电报同步健康度（优先读取 job_runs 表中 cron.stock.cls-poll 最近运行结果，带 5s 缓存，
 * 使独立的 api 与 worker 进程看到完全一致的同步状态）。
 */
export async function getClsSyncHealth(): Promise<ClsSyncHealth> {
  if (healthCache && Date.now() - healthCache.at < 5_000) {
    return healthCache.value;
  }
  try {
    const rows = await sql<{ status: string; finished_at: Date | null; error: string | null }[]>`
      SELECT status, finished_at, error
      FROM job_runs
      WHERE job = 'stock.cls-poll' AND status IN ('ok', 'failed')
      ORDER BY id DESC
      LIMIT 6
    `;
    if (rows.length > 0) {
      let failures = 0;
      for (const r of rows) {
        if (r.status === "failed") failures++;
        else break;
      }
      const latestOk = rows.find((r) => r.status === "ok" && r.finished_at);
      const latestFail = rows[0]?.status === "failed" ? rows[0] : null;
      const value: ClsSyncHealth = {
        consecutiveFailures: failures,
        lastSuccessAt: latestOk?.finished_at ? latestOk.finished_at.toISOString() : null,
        lastError: latestFail?.error ?? null,
        degraded: failures >= 3,
      };
      healthCache = { at: Date.now(), value };
      return value;
    }
  } catch {
    // 单测或迁移前降级回进程内状态
  }

  return {
    consecutiveFailures: consecutivePollFailures,
    lastSuccessAt: lastPollSuccessAt ? new Date(lastPollSuccessAt).toISOString() : null,
    lastError: lastPollError,
    degraded: consecutivePollFailures >= 3,
  };
}

function mapRow(r: {
  id: string | number;
  ctime: string | number;
  level: string;
  title: string | null;
  content: string;
  ai_status: string;
  ai_summary: string | null;
  ai_analysis: string | null;
  ai_error: string | null;
  ai_updated_at: Date | null;
}): TelegraphRow {
  return {
    id: Number(r.id),
    ctime: Number(r.ctime),
    level: (r.level === "A" || r.level === "B" ? r.level : "C") as TelegraphLevel,
    title: r.title,
    content: r.content,
    aiStatus: r.ai_status,
    aiSummary: r.ai_summary,
    aiAnalysis: r.ai_analysis,
    aiError: r.ai_error,
    aiUpdatedAt: r.ai_updated_at ? r.ai_updated_at.toISOString() : null,
  };
}

const LEVEL_RANK: Record<TelegraphLevel, number> = { A: 3, B: 2, C: 1 };

/** 合并全量流与加红流中的同 ID 电报：同批次冲突时优先保留更高等级与更完整文本。 */
export function mergeClsBatch(batches: ClsRawItem[][]): ClsRawItem[] {
  const byId = new Map<number, ClsRawItem>();
  for (const list of batches) {
    for (const item of list) {
      const prev = byId.get(item.id);
      if (!prev) {
        byId.set(item.id, item);
        continue;
      }
      const nextLevel = LEVEL_RANK[item.level] >= LEVEL_RANK[prev.level] ? item.level : prev.level;
      byId.set(item.id, {
        ...prev,
        ...item,
        level: nextLevel,
        title: item.title ?? prev.title,
        content: item.content.length >= prev.content.length ? item.content : prev.content,
      });
    }
  }
  return [...byId.values()];
}

/** 批量幂等写入/更新电报：支持财联社后置标红（C -> B/A、B -> A）同步，并为新升为 A/B 级的条目补排 AI 预解读。 */
export async function saveTelegraphs(
  items: ClsRawItem[],
  opts: { autoQueueAB?: boolean } = {},
): Promise<{ inserted: number; updated: number; queued: number }> {
  const autoQueue = opts.autoQueueAB !== false;
  let inserted = 0;
  let updated = 0;
  let queued = 0;

  // ON CONFLICT cannot update an id twice in one statement. Keep successive edits in order.
  for (let start = 0; start < items.length;) {
    const ids = new Set<number>();
    let end = start;
    while (end < items.length && !ids.has(items[end].id)) ids.add(items[end++].id);
    const batch = items.slice(start, end).map(({ id, ctime, level, title, content }) => ({ id, ctime, level, title, content }));
    start = end;

    await sql.begin(async tx => {
      const changed = await tx<{ id: number; was_inserted: boolean; should_queue: boolean }[]>`
        WITH incoming AS (
          SELECT i.*, CASE WHEN ${autoQueue} AND i.level IN ('A','B') THEN 'pending' ELSE 'none' END AS initial
          FROM jsonb_to_recordset(${tx.json(batch)}::jsonb)
            AS i(id bigint, ctime bigint, level text, title text, content text)
        ), changes AS (
          SELECT i.*, p.ai_status AS previous
          FROM incoming i LEFT JOIN stock_telegraphs p USING (id)
          WHERE p.id IS NULL OR p.level IS DISTINCT FROM i.level
            OR (i.title IS NOT NULL AND p.title IS DISTINCT FROM i.title)
            OR p.content IS DISTINCT FROM i.content
            OR (p.ai_status = 'none' AND i.initial = 'pending')
        ), saved AS (
          INSERT INTO stock_telegraphs AS t (id, ctime, level, title, content, ai_status)
          SELECT id, ctime, level, title, content, initial FROM changes ORDER BY id
          ON CONFLICT (id) DO UPDATE SET
            level = EXCLUDED.level,
            title = COALESCE(EXCLUDED.title, t.title),
            content = EXCLUDED.content,
            ai_status = CASE WHEN t.ai_status = 'none' THEN EXCLUDED.ai_status ELSE t.ai_status END
          -- Another poll can commit the same edit after the initial filter, while we wait for its lock.
          WHERE t.level IS DISTINCT FROM EXCLUDED.level
             OR t.title IS DISTINCT FROM COALESCE(EXCLUDED.title, t.title)
             OR t.content IS DISTINCT FROM EXCLUDED.content
             OR (t.ai_status = 'none' AND EXCLUDED.ai_status = 'pending')
          RETURNING id, ai_status
        )
        SELECT s.id, c.previous IS NULL AS was_inserted,
          s.ai_status = 'pending' AND COALESCE(c.previous, 'none') = 'none' AS should_queue
        FROM saved s JOIN changes c USING (id)
      `;
      inserted += changed.filter(r => r.was_inserted).length;
      updated += changed.filter(r => !r.was_inserted).length;
      if (!config.modelCallsEnabled) return;
      const pending = new Set(changed.filter(r => r.should_queue).map(r => r.id));
      for (const id of ids) {
        if (!pending.has(id)) continue;
        await enqueueOn(stockTelegraphQueue, { telegraphId: id }, { singletonKey: `tele:${id}` }, tx);
        queued++;
      }
    });
  }
  return { inserted, updated, queued };
}

/** 单次增量抓取（保留最近窗口内修订与后置标红，includeRed=true 时并拉取加红流以捕获晚于全量窗口的 A/B 升级）。 */
export async function pollClsOnce(
  opts: { includeRed?: boolean } = {},
): Promise<{ fetched: number; inserted: number; updated: number; queued: number; complete: boolean; backedOff?: boolean }> {
  if (Date.now() < lastBackoffUntil) {
    return { fetched: 0, inserted: 0, updated: 0, queued: 0, complete: false, backedOff: true };
  }

  const [latest] = await sql<{ max_ctime: string | null }[]>`SELECT max(ctime) AS max_ctime FROM stock_telegraphs`;
  const maxCtime = latest?.max_ctime ? Number(latest.max_ctime) : null;
  const nowSec = Math.floor(Date.now() / 1000);

  try {
    const batchSize = !maxCtime || nowSec - maxCtime > 900 ? 30 : 20;
    const rawMain = await fetchClsList(batchSize, undefined, "");
    const rawRed = opts.includeRed ? await fetchClsList(20, undefined, "red").catch(() => null) : [];

    // 保留最近 2 小时内的全部电报（含刚被财联社编辑从 C 升级为 B/A 的条目），不再按 maxCtime 截断旧条更新。
    const floor = !maxCtime ? 0 : nowSec - 7200;
    const mainFiltered = floor > 0 ? rawMain.filter((i) => i.ctime >= floor) : rawMain;
    // 加红流窗口更宽（24 小时），确保跨数小时后置升级为 A/B 级加红的电报也能同步升级入库。
    const redFloor = !maxCtime ? 0 : nowSec - 86400;
    const redFiltered = (rawRed ?? []).filter(i => i.ctime >= redFloor);
    const items = mergeClsBatch([mainFiltered, redFiltered]);

    const { inserted, updated, queued } = await saveTelegraphs(items, { autoQueueAB: true });
    consecutivePollFailures = 0;
    lastPollSuccessAt = Date.now();
    lastPollError = null;
    lastBackoffUntil = 0;
    healthCache = null;
    return { fetched: items.length, inserted, updated, queued, complete: rawMain.length > 0 && rawRed !== null };
  } catch (error) {
    consecutivePollFailures++;
    lastPollError = error instanceof Error ? error.message : String(error);
    const delaySec = consecutivePollFailures >= 5 ? 300 : consecutivePollFailures >= 3 ? 60 : 30;
    lastBackoffUntil = Date.now() + delaySec * 1000;
    healthCache = null;
    throw error;
  }
}

/** 每分钟 cron 内部运行 3 次间隔 15s 的轮询（首轮同步回扫加红流，总时长 ~31s，留足 15s 调度拾取余量防止队列积压）。 */
export async function pollClsMinuteWindow() {
  const started = new Date();
  let rounds = 0;
  let succeeded = 0;
  let complete = 0;
  let inserted = 0;
  let updated = 0;
  let queued = 0;
  let lastErr: unknown = null;
  for (let i = 0; i < 3; i++) {
    if (shutdownSignal.signal.aborted) break;
    try {
      const r = await pollClsOnce({ includeRed: i === 0 });
      if (r.backedOff) {
        lastErr = new Error(lastPollError ?? `CLS poll backing off until ${new Date(lastBackoffUntil).toISOString()}`);
        break;
      }
      rounds++;
      succeeded++;
      if (r.complete) complete++;
      inserted += r.inserted;
      updated += r.updated;
      queued += r.queued;
    } catch (error) {
      rounds++;
      lastErr = error;
      break;
    }
    if (i < 2) {
      await timers.setTimeout(15_000, undefined, { signal: shutdownSignal.signal }).catch(() => {});
    }
  }
  if (succeeded === 0 && lastErr) throw lastErr;
  // This singleton reads the live feed, never a historical minute. Only a full window covers
  // earlier empty ticks. Preserve retries, future ticks and everything arriving during the run.
  const result = { rounds, inserted, updated, queued };
  if (complete === 3 && !shutdownSignal.signal.aborted) {
    const boss = await getBoss();
    const queue = "cron.stock.cls-poll";
    const pending = await boss.findJobs(queue, { queued: true });
    const covered = pending.filter(j => j.state === "created" && !j.blocked && j.singletonKey === null
      && j.createdOn < started && j.startAfter < started && JSON.stringify(j.data) === "{}").map(j => j.id);
    if (covered.length) {
      await boss.complete(queue, covered, { coveredByPollAt: started.toISOString() }, { includeQueued: true });
      return { ...result, coalesced: covered.length };
    }
  }
  return result;
}

/** 后台队列消费：为 A/B 级电报自动生成 1 行摘要 + 5 段完整解读。 */
export async function analyzeTelegraphBackground(telegraphId: number, attemptTag?: string): Promise<{ status: string }> {
  const claimed = await sql<{ id: string; title: string | null; content: string }[]>`
    UPDATE stock_telegraphs
    SET ai_status = 'running', ai_error = NULL
    WHERE id = ${telegraphId} AND ai_status IN ('none', 'pending', 'failed')
    RETURNING id, title, content
  `;
  if (!claimed.length) return { status: "skipped" };
  const row = claimed[0]!;

  try {
    const prompt = buildTelegraphAnalyzePrompt(row.title, row.content);
    const res = await runStockChatJson({
      capability: "stockTelegraph",
      purpose: "stock_telegraph_analyze",
      subject: `telegraph:${telegraphId}`,
      promptVersion: TELEGRAPH_ANALYZE_PROMPT_VERSION,
      system: prompt.system,
      user: prompt.user,
      schema: TelegraphAnalyzeSchema,
      maxTokens: 2400,
      attemptTag,
    });
    await sql`
      UPDATE stock_telegraphs
      SET ai_status = 'done',
          ai_summary = ${res.data.summary.slice(0, 120)},
          ai_analysis = ${res.data.analysis_md},
          ai_error = NULL,
          ai_updated_at = now()
      WHERE id = ${telegraphId}
    `;
    return { status: "done" };
  } catch (error) {
    const kind = failureKind(error);
    const msg = kind === "budget"
      ? "模型调用触发预算上限，请稍后重试"
      : (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await sql`
      UPDATE stock_telegraphs
      SET ai_status = 'failed', ai_error = ${msg}
      WHERE id = ${telegraphId}
    `;
    throw error;
  }
}

export class TelegraphConflictError extends Error {
  readonly code = "conflict";
}

/** 管理员按需流式解读任意电报（带 DB 并发锁，完成后落库持久化）。 */
export async function streamAnalyzeTelegraph(
  telegraphId: number,
  onDelta: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<{ summary: string; analysis: string }> {
  const claimed = await sql<{ id: string; title: string | null; content: string; ai_status: string }[]>`
    UPDATE stock_telegraphs
    SET ai_status = 'running', ai_error = NULL
    WHERE id = ${telegraphId} AND ai_status <> 'running'
    RETURNING id, title, content, ai_status
  `;
  if (!claimed.length) {
    const [exists] = await sql<{ ai_status: string }[]>`SELECT ai_status FROM stock_telegraphs WHERE id = ${telegraphId}`;
    if (!exists) throw new Error("NOT_FOUND");
    throw new TelegraphConflictError("该电报正在解读中，请稍候");
  }
  const row = claimed[0]!;
  const prompt = buildTelegraphStreamPrompt(row.title, row.content);

  try {
    const { text } = await runStockStreamChat({
      capability: "stockTelegraph",
      purpose: "stock_telegraph_analyze",
      subject: `telegraph:${telegraphId}`,
      promptVersion: `${TELEGRAPH_ANALYZE_PROMPT_VERSION}-stream`,
      system: prompt.system,
      user: prompt.user,
      attemptTag: `admin:${Date.now()}`,
      onDelta,
      signal,
    });

    const firstLine = text.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
    const summary = firstLine.replace(/^结论摘要[:：]\s*/, "").slice(0, 120) || "已完成 AI 深度解读，点击展开查看完整分析。";

    await sql`
      UPDATE stock_telegraphs
      SET ai_status = 'done',
          ai_summary = ${summary},
          ai_analysis = ${text},
          ai_error = NULL,
          ai_updated_at = now()
      WHERE id = ${telegraphId}
    `;
    return { summary, analysis: text };
  } catch (error) {
    const msg = failureKind(error) === "budget"
      ? "模型调用触发今日预算上限，请前往后台调整配额后重试"
      : (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await sql`
      UPDATE stock_telegraphs
      SET ai_status = CASE WHEN ai_analysis IS NOT NULL THEN 'done' ELSE 'failed' END,
          ai_error = ${msg}
      WHERE id = ${telegraphId}
    `;
    throw new Error(msg);
  }
}

export async function listTelegraphs(opts: { limit?: number; cursor?: number; cursorId?: number; level?: TelegraphLevel } = {}): Promise<TelegraphRow[]> {
  const limit = Math.max(1, Math.min(opts.limit !== undefined && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 50, 200));
  const cursor = opts.cursor !== undefined && Number.isFinite(opts.cursor) && Math.trunc(opts.cursor) > 0 && Math.abs(Math.trunc(opts.cursor)) <= Number.MAX_SAFE_INTEGER
    ? Math.trunc(opts.cursor)
    : null;
  const cursorId = opts.cursorId !== undefined && Number.isFinite(opts.cursorId) && Math.trunc(opts.cursorId) > 0 && Math.abs(Math.trunc(opts.cursorId)) <= Number.MAX_SAFE_INTEGER
    ? Math.trunc(opts.cursorId)
    : null;
  const rows = await sql<{
    id: string;
    ctime: string;
    level: string;
    title: string | null;
    content: string;
    ai_status: string;
    ai_summary: string | null;
    ai_analysis: string | null;
    ai_error: string | null;
    ai_updated_at: Date | null;
  }[]>`
    SELECT id, ctime, level, title, content, ai_status, ai_summary, ai_analysis, ai_error, ai_updated_at
    FROM stock_telegraphs
    WHERE (${opts.level ?? null}::text IS NULL OR level = ${opts.level ?? null})
      AND (
        ${cursor}::bigint IS NULL
        OR (${cursorId}::bigint IS NOT NULL AND (ctime < ${cursor} OR (ctime = ${cursor} AND id < ${cursorId})))
        OR (${cursorId}::bigint IS NULL AND ctime < ${cursor})
      )
    ORDER BY ctime DESC, id DESC
    LIMIT ${limit}
  `;
  return rows.map(mapRow);
}

export async function listTelegraphsSince(sinceCtime: number, limit = 50): Promise<TelegraphRow[]> {
  const safeSince = Number.isFinite(sinceCtime) ? Math.trunc(sinceCtime) : 0;
  const safeLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 50, 500));
  const rows = await sql<{
    id: string;
    ctime: string;
    level: string;
    title: string | null;
    content: string;
    ai_status: string;
    ai_summary: string | null;
    ai_analysis: string | null;
    ai_error: string | null;
    ai_updated_at: Date | null;
  }[]>`
    SELECT id, ctime, level, title, content, ai_status, ai_summary, ai_analysis, ai_error, ai_updated_at
    FROM stock_telegraphs
    WHERE ctime > ${safeSince}
    ORDER BY ctime ASC, id ASC
    LIMIT ${safeLimit}
  `;
  return rows.map(mapRow);
}

export async function retainTelegraphs(now: Date): Promise<{ deleted: number }> {
  const cutoff = Math.floor(now.getTime() / 1000) - 90 * 86400;
  const rows = await sql<{ id: string }[]>`
    DELETE FROM stock_telegraphs
    WHERE ctime < ${cutoff}
    RETURNING id
  `;
  return { deleted: rows.length };
}
