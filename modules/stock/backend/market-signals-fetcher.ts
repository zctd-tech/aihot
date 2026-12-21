import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { sql } from "@aihot/backend/db";
import { addDays, beijingDate, beijingTime } from "@aihot/contracts/time";
import { emFetchJson } from "./em-client.ts";
import { isMarketClosed } from "./indices-fetcher.ts";
import { fetchThsConceptLiveFlows } from "./ths-sectors-fetcher.ts";
import { getLatestTradingDate } from "./trading-calendar.ts";
import type { BoardFlowItem, HotThemeItem, LimitUpLeaderItem, MarketSignalsSnapshot } from "./types.ts";

/**
 * A 股盘面情绪与资金信号层（移植自 a-stock-data §3.1 / §3.8 / §8.1-8.3）：
 * - 打板四池与情绪温度计（东财 push2ex，严格走 emFetchJson 串行限流）
 * - 同花顺涨停揭秘 & 热点强势股题材归因（直连 10jqka，不封 IP）
 * - 行业/概念板块主力资金流向（东财 push2，走 emFetchJson 串行限流）
 */

const THS_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ZTB_UT = "7eea3edcaed734bea9cbfc24409ed989";

const LIVE_CACHE_MS = 3 * 60 * 1000;
const CLOSED_CACHE_MS = 15 * 60 * 1000;

let snapshotCache: { at: number; data: MarketSignalsSnapshot } | null = null;
let snapshotInFlight: Promise<MarketSignalsSnapshot> | null = null;
let lastGoodFlows: { industry: BoardFlowItem[]; concept: BoardFlowItem[] } = {
  industry: [],
  concept: [],
};

interface EmPoolRow {
  c?: string;
  n?: string;
  p?: number;
  zdp?: number;
  lbc?: number;
  fbt?: number | string;
  fund?: number;
  zbc?: number;
  hybk?: string;
}

interface EmPoolResp {
  data?: {
    pool?: EmPoolRow[] | null;
    qdate?: number | string;
  } | null;
}

interface ThsLimitUpResp {
  data?: {
    info?: Array<{
      code?: string;
      name?: string;
      latest?: number;
      change_rate?: number;
      reason_type?: string;
      limit_up_type?: string;
      high_days?: string;
      open_num?: number;
      first_limit_up_time?: string | number;
    }>;
  };
}

interface ThsHotResp {
  errocode?: number;
  data?: Array<{
    code?: string;
    name?: string;
    reason?: string;
    zhangfu?: number | string;
    close?: number | string;
  }>;
}

interface EmFlowResp {
  data?: {
    total?: number;
    diff?: Array<{
      f12?: string;
      f14?: string;
      f3?: number | string;
      f62?: number | string;
      f184?: number | string;
      f204?: string;
    }>;
  };
}

function fmtZtTime(t: number | string | undefined): string {
  if (t === undefined || t === null || t === "") return "";
  const s = String(t).padStart(6, "0");
  return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}`;
}

function toNum(v: unknown): number {
  const n = typeof v === "number" ? v : Number.parseFloat(String(v ?? "0"));
  return Number.isFinite(n) ? n : 0;
}

function toYmd(date: string): string {
  return date.replace(/-/g, "");
}

async function fetchEmPool(endpoint: string, sort: string, ymd: string): Promise<EmPoolRow[] | null> {
  const url =
    `https://push2ex.eastmoney.com/${endpoint}?ut=${ZTB_UT}&dpt=wz.ztzt` +
    `&Pageindex=0&pagesize=10000&sort=${encodeURIComponent(sort)}&date=${ymd}`;
  try {
    const json = await emFetchJson<EmPoolResp>(url, {
      cacheKey: `em:${endpoint}:${ymd}`,
      ttlMs: LIVE_CACHE_MS,
      referer: "https://quote.eastmoney.com/",
      timeoutMs: 10_000,
    });
    return Array.isArray(json.data?.pool) ? json.data!.pool! : null;
  } catch {
    return null;
  }
}

async function fetchThsLimitUp(ymd: string): Promise<ThsLimitUpResp["data"]> {
  const url =
    "https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool" +
    `?page=1&limit=200&field=199112,10,9001,330323,330324,330325,9002,330329,133971,133970,1968584,3475914,9003,9004` +
    `&filter=HS,GEM2STAR&order_field=330324&order_type=0&date=${ymd}`;
  try {
    const res = await directFetch(url, {
      headers: { "User-Agent": THS_UA, Referer: "https://data.10jqka.com.cn/" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return undefined;
    const json = (await res.json()) as ThsLimitUpResp;
    return json.data;
  } catch {
    return undefined;
  }
}

async function fetchThsHot(date: string): Promise<NonNullable<ThsHotResp["data"]>> {
  const url = `http://zx.10jqka.com.cn/event/api/getharden/date/${date}/orderby/date/orderway/desc/charset/GBK/`;
  try {
    const res = await directFetch(url, {
      headers: { "User-Agent": THS_UA },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as ThsHotResp;
    return Array.isArray(json.data) ? json.data : [];
  } catch {
    return [];
  }
}

interface SinaBoardFlowRow {
  category?: string;
  name?: string;
  avg_changeratio?: string | number;
  netamount?: string | number;
  ratioamount?: string | number;
  ts_name?: string;
}

/** 解析新浪财经板块资金流 JSON（MoneyFlow.ssl_bkzj_bk，零封 IP 独立源）。 */
export function parseSinaBoardFlowJson(raw: unknown): BoardFlowItem[] {
  if (!Array.isArray(raw)) return [];
  const out: BoardFlowItem[] = [];
  for (const [idx, item] of (raw as SinaBoardFlowRow[]).entries()) {
    const name = String(item?.name ?? "").trim();
    if (!name) continue;
    out.push({
      rank: idx + 1,
      code: String(item?.category ?? `sina-${idx + 1}`),
      name,
      changePct: Number((toNum(item?.avg_changeratio) * 100).toFixed(2)),
      mainNetYi: Number((toNum(item?.netamount) / 1e8).toFixed(2)),
      mainPct: Number((toNum(item?.ratioamount) * 100).toFixed(2)),
      leader: String(item?.ts_name ?? "").trim(),
    });
  }
  return out;
}

async function fetchSinaBoardFlow(boardType: "industry" | "concept"): Promise<BoardFlowItem[]> {
  const fenlei = boardType === "industry" ? 0 : 1;
  const num = boardType === "industry" ? 60 : 180;
  const url =
    "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_bkzj_bk" +
    `?page=1&num=${num}&sort=netamount&asc=0&fenlei=${fenlei}`;
  try {
    const res = await directFetch(url, {
      headers: {
        "User-Agent": THS_UA,
        Referer: "https://finance.sina.com.cn/",
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as unknown;
    return parseSinaBoardFlowJson(json);
  } catch {
    return [];
  }
}

async function fetchEmBoardFlow(boardType: "industry" | "concept"): Promise<BoardFlowItem[]> {
  const fs = boardType === "industry" ? "m:90+t:2" : "m:90+t:3";
  const url =
    "https://push2.eastmoney.com/api/qt/clist/get" +
    `?pz=200&po=1&np=1&fltt=2&invt=2&fid=f62&fs=${encodeURIComponent(fs)}&fields=f12,f14,f3,f62,f184,f204&pn=1`;
  try {
    const json = await emFetchJson<EmFlowResp>(url, {
      cacheKey: `em:board_flow:${boardType}`,
      ttlMs: LIVE_CACHE_MS,
      referer: "https://quote.eastmoney.com/",
      timeoutMs: 4_500,
    });
    const diff = Array.isArray(json.data?.diff) ? json.data!.diff! : [];
    return diff.map((it, idx) => ({
      rank: idx + 1,
      code: String(it.f12 ?? ""),
      name: String(it.f14 ?? "").trim(),
      changePct: Number(toNum(it.f3).toFixed(2)),
      mainNetYi: Number((toNum(it.f62) / 1e8).toFixed(2)),
      mainPct: Number(toNum(it.f184).toFixed(2)),
      leader: String(it.f204 ?? "").trim(),
    }));
  } catch {
    return [];
  }
}

/**
 * 获取行业/概念板块资金流：
 * - 概念板块优先融合同花顺原生 #gnSection 实时资金流（885xxx 同源词表，无 401、不封 IP），辅以东财/新浪；
 * - 行业板块优先走东财 push2（未冷却时），断连时自动无缝切换至新浪财经官方资金流接口；
 * - 保留最近一次有效非空快照兜底。
 */
async function fetchBoardFlow(boardType: "industry" | "concept"): Promise<BoardFlowItem[]> {
  if (boardType === "concept") {
    const [thsItems, sinaItems] = await Promise.all([
      fetchThsConceptLiveFlows(),
      fetchSinaBoardFlow("concept"),
    ]);
    if (thsItems.length > 0) {
      // 将新浪概念中领涨股信息补充进来，并把同花顺未覆盖的概念追加到尾部供索引匹配
      const sinaLeaderByName = new Map(sinaItems.map((s) => [s.name, s.leader]));
      const seen = new Set<string>();
      const merged: BoardFlowItem[] = [];
      for (const it of thsItems) {
        seen.add(it.name);
        merged.push({ ...it, leader: it.leader || sinaLeaderByName.get(it.name) || "" });
      }
      for (const s of sinaItems) {
        if (!seen.has(s.name)) merged.push(s);
      }
      lastGoodFlows.concept = merged;
      return merged;
    }
    if (sinaItems.length > 0) {
      lastGoodFlows.concept = sinaItems;
      return sinaItems;
    }
  }

  const emItems = await fetchEmBoardFlow(boardType);
  if (emItems.length > 0) {
    lastGoodFlows[boardType] = emItems;
    return emItems;
  }
  const sinaItems = await fetchSinaBoardFlow(boardType);
  if (sinaItems.length > 0) {
    lastGoodFlows[boardType] = sinaItems;
    return sinaItems;
  }
  return lastGoodFlows[boardType];
}

/** 从同花顺涨停/强势股 reason 字段聚合「当日领涨题材 Top8」（纯函数，便于单测）。 */
export function aggregateHotThemes(
  entries: Array<{ name: string; code: string; reason: string }>,
  limit = 8,
): HotThemeItem[] {
  const buckets = new Map<string, { count: number; samples: string[] }>();
  for (const row of entries) {
    const raw = (row.reason ?? "").trim();
    if (!raw) continue;
    const parts = raw
      .split(/[+＋、,，/｜|]/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2 && s.length <= 16);
    const seenInRow = new Set<string>();
    for (const theme of parts) {
      if (seenInRow.has(theme)) continue;
      seenInRow.add(theme);
      const bucket = buckets.get(theme) ?? { count: 0, samples: [] };
      bucket.count += 1;
      if (bucket.samples.length < 3 && row.name && !bucket.samples.includes(row.name)) {
        bucket.samples.push(row.name);
      }
      buckets.set(theme, bucket);
    }
  }
  return [...buckets.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, limit)
    .map(([theme, info]) => ({ theme, count: info.count, samples: info.samples }));
}

async function resolveSignalDate(): Promise<string> {
  const now = new Date();
  const today = beijingDate(now);
  const hm = beijingTime(now);
  // 交易日 09:30 开盘前，盘面涨停池尚无当日数据，自动回溯到上一个交易日
  if (hm < "09:32") {
    return getLatestTradingDate(addDays(today, -1));
  }
  return getLatestTradingDate(today);
}

async function buildMarketSignals(): Promise<MarketSignalsSnapshot> {
  const signalDate = await resolveSignalDate();
  const ymd = toYmd(signalDate);
  const [thsLimitUp, thsHot, ztData] = await Promise.all([
    fetchThsLimitUp(ymd),
    fetchThsHot(signalDate),
    fetchEmPool("getTopicZTPool", "fbt:asc", ymd),
  ]);
  const zbData = await fetchEmPool("getTopicZBPool", "fbt:asc", ymd);
  const dtData = await fetchEmPool("getTopicDTPool", "fund:asc", ymd);
  const yztPool = await fetchEmPool("getYesterdayZTPool", "zs:desc", ymd) ?? [];
  const ztPool = ztData ?? [];
  const zbPool = zbData ?? [];
  const dtPool = dtData ?? [];
  const industryFlows = await fetchBoardFlow("industry");
  const conceptFlows = await fetchBoardFlow("concept");

  // 统计打板情绪温度计
  const ladderMap = new Map<number, number>();
  let maxHeight = 0;
  for (const s of ztPool) {
    const days = Math.max(1, Math.round(toNum(s.lbc)));
    ladderMap.set(days, (ladderMap.get(days) ?? 0) + 1);
    if (days > maxHeight) maxHeight = days;
  }
  const ladder = [...ladderMap.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([days, count]) => ({ days, count }));

  const ztCount = ztPool.length || (thsLimitUp?.info?.length ?? 0);
  const zbCount = zbPool.length;
  const dtCount = dtPool.length;
  const breakRate = ztCount + zbCount > 0 ? Number(((zbCount / (ztCount + zbCount)) * 100).toFixed(1)) : 0;

  let yztAvgPct: number | null = null;
  let promotionRate: number | null = null;
  if (yztPool.length > 0) {
    const sumPct = yztPool.reduce((acc, row) => acc + toNum(row.zdp), 0);
    yztAvgPct = Number((sumPct / yztPool.length).toFixed(2));
    const promoted = yztPool.filter((row) => toNum(row.zdp) >= 9.5).length;
    promotionRate = Number(((promoted / yztPool.length) * 100).toFixed(1));
  }

  // 合并同花顺涨停原因到连板龙头
  const thsReasonByCode = new Map<string, { reason: string; boardType: string; highDays: string }>();
  for (const row of thsLimitUp?.info ?? []) {
    if (row.code) {
      thsReasonByCode.set(String(row.code), {
        reason: String(row.reason_type ?? "").trim(),
        boardType: String(row.limit_up_type ?? "").trim(),
        highDays: String(row.high_days ?? "").trim(),
      });
    }
  }
  for (const row of thsHot) {
    if (row.code && !thsReasonByCode.has(String(row.code))) {
      thsReasonByCode.set(String(row.code), {
        reason: String(row.reason ?? "").trim(),
        boardType: "",
        highDays: "",
      });
    }
  }

  const leaders: LimitUpLeaderItem[] = [...ztPool]
    .sort((a, b) => toNum(b.lbc) - toNum(a.lbc) || toNum(b.fund) - toNum(a.fund))
    .slice(0, 8)
    .map((p) => {
      const code = String(p.c ?? "");
      const extra = thsReasonByCode.get(code);
      return {
        code,
        name: String(p.n ?? ""),
        price: Number((toNum(p.p) / 1000).toFixed(2)),
        changePct: Number(toNum(p.zdp).toFixed(2)),
        limitDays: Math.max(1, Math.round(toNum(p.lbc))),
        firstSeal: fmtZtTime(p.fbt),
        sealFundYi: Number((toNum(p.fund) / 1e8).toFixed(2)),
        industry: String(p.hybk ?? ""),
        reason: extra?.reason || String(p.hybk ?? ""),
        boardType: extra?.boardType || "",
      };
    });

  // 如果东财涨停池降级为空，用同花顺涨停池兜底龙头列表
  if (leaders.length === 0 && thsLimitUp?.info?.length) {
    for (const it of thsLimitUp.info.slice(0, 8)) {
      leaders.push({
        code: String(it.code ?? ""),
        name: String(it.name ?? ""),
        price: Number(toNum(it.latest).toFixed(2)),
        changePct: Number(toNum(it.change_rate).toFixed(2)),
        limitDays: 1,
        firstSeal: "",
        sealFundYi: 0,
        industry: "",
        reason: String(it.reason_type ?? ""),
        boardType: String(it.limit_up_type ?? ""),
      });
    }
  }

  const themeSource: Array<{ name: string; code: string; reason: string }> = [
    ...(thsLimitUp?.info ?? []).map((it) => ({
      name: String(it.name ?? ""),
      code: String(it.code ?? ""),
      reason: String(it.reason_type ?? ""),
    })),
    ...thsHot.map((it) => ({
      name: String(it.name ?? ""),
      code: String(it.code ?? ""),
      reason: String(it.reason ?? ""),
    })),
  ];
  // 构建当日板块名称 → 资金流快速查找表，以及当日强势/涨停个股代码 → 原因查找表
  const boardFlowIndex: Record<string, { changePct: number; mainNetYi: number; leader: string }> = {};
  for (const item of [...industryFlows, ...conceptFlows]) {
    if (item.name && !boardFlowIndex[item.name]) {
      boardFlowIndex[item.name] = {
        changePct: item.changePct,
        mainNetYi: item.mainNetYi,
        leader: item.leader,
      };
    }
  }

  const hotStockReasonByCode: Record<string, string> = {};
  for (const row of ztPool) {
    const code = String(row.c ?? "");
    if (!code) continue;
    const extra = thsReasonByCode.get(code)?.reason || String(row.hybk ?? "");
    const days = Math.max(1, Math.round(toNum(row.lbc)));
    hotStockReasonByCode[code] = `${days > 1 ? `${days}连板` : "涨停"}${extra ? ` · ${extra}` : ""}`;
  }
  for (const row of thsLimitUp?.info ?? []) {
    const code = String(row.code ?? "");
    if (code && !hotStockReasonByCode[code]) {
      hotStockReasonByCode[code] = `涨停${row.reason_type ? ` · ${row.reason_type}` : ""}`;
    }
  }
  for (const row of thsHot) {
    const code = String(row.code ?? "");
    if (code && !hotStockReasonByCode[code]) {
      hotStockReasonByCode[code] = `盘面强势${row.reason ? ` · ${row.reason}` : ""}`;
    }
  }

  return {
    date: signalDate,
    updatedAt: new Date().toISOString(),
    degraded: (ztData === null && !thsLimitUp?.info?.length) || zbData === null || dtData === null,
    sentiment: {
      ztCount,
      zbCount,
      dtCount,
      breakRate,
      maxHeight,
      yztAvgPct,
      promotionRate,
      ladder,
    },
    hotThemes: aggregateHotThemes(themeSource, 16),
    leaders: leaders.slice(0, 10),
    industryFlows: industryFlows.slice(0, 30),
    conceptFlows: conceptFlows.slice(0, 30),
    boardFlowIndex,
    hotStockReasonByCode,
  };
}

function startRefresh(): Promise<MarketSignalsSnapshot> {
  const run = buildMarketSignals()
    .then((data) => {
      if (!data.degraded) {
        snapshotCache = { at: Date.now(), data };
        return data;
      }
      return snapshotCache?.data ?? data;
    })
    .finally(() => {
      if (snapshotInFlight === run) snapshotInFlight = null;
    });
  snapshotInFlight = run;
  return run;
}

function triggerRefresh(forceFresh = false): Promise<MarketSignalsSnapshot> {
  if (snapshotInFlight) {
    if (!forceFresh) return snapshotInFlight;
    // Wait for the in-flight SWR fetch to settle, then execute a fresh fetch so cross-window snapshots are never stale.
    return snapshotInFlight.catch(() => undefined).then(() => startRefresh());
  }
  return startRefresh();
}

/** 进程启动时后台预热盘面信号快照，消除首个访客的冷启动等待。 */
export function warmMarketSignals(): Promise<void> {
  return triggerRefresh().then(
    () => undefined,
    () => undefined,
  );
}

/**
 * 获取盘面情绪、热点题材归因与主力资金流向快照：
 * 采用 Stale-While-Revalidate 策略——只要内存已有快照立即 <1ms 返回，过期时在后台异步刷新，
 * 彻底消除每 3 分钟缓存过期时串行限流造成的 6~7s 首屏阻塞。
 */
export async function fetchMarketSignals(opts: { forceFresh?: boolean } = {}): Promise<MarketSignalsSnapshot> {
  const ttl = isMarketClosed() ? CLOSED_CACHE_MS : LIVE_CACHE_MS;
  if (!opts.forceFresh && snapshotCache) {
    if (Date.now() - snapshotCache.at >= ttl) {
      void triggerRefresh(false).catch(() => {});
    }
    return snapshotCache.data;
  }
  return triggerRefresh(Boolean(opts.forceFresh));
}


/** Reports freeze a date- and window-specific observation so historical reruns reuse it. */
export async function getReportMarketSignals(date: string, scope: "pre" | "mid" | "post" | "evening" | "daily") {
  const [archived] = await sql<{ snapshot_json: MarketSignalsSnapshot }[]>`
    SELECT snapshot_json FROM stock_market_signal_snapshots
    WHERE signal_date = ${date}::date AND scope = ${scope}
  `;
  if (archived) return archived.snapshot_json;
  if (date !== beijingDate(Date.now())) return null;
  const snapshot = await fetchMarketSignals({ forceFresh: true }).catch(() => null);
  if (!snapshot || snapshot.date !== date || snapshot.degraded) return null;
  await sql`
    INSERT INTO stock_market_signal_snapshots (signal_date, scope, snapshot_json, captured_at)
    VALUES (${date}::date, ${scope}, ${sql.json(snapshot as never)}, ${snapshot.updatedAt}::timestamptz)
    ON CONFLICT (signal_date, scope) DO NOTHING
  `;
  const [saved] = await sql<{ snapshot_json: MarketSignalsSnapshot }[]>`
    SELECT snapshot_json FROM stock_market_signal_snapshots
    WHERE signal_date = ${date}::date AND scope = ${scope}
  `;
  return saved?.snapshot_json ?? snapshot;
}
