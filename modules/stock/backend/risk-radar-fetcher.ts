import { addDays, beijingDate } from "@aihot/contracts/time";
import { marketFromCode } from "./code-validator.ts";
import { emFetchJson } from "./em-client.ts";
import { getLatestTradingDate } from "./trading-calendar.ts";
import type {
  DragonTigerItem,
  EquityPledgeItem,
  HolderTradeItem,
  LockupExpiryItem,
  PriceAnomalyItem,
  RiskRadarSnapshot,
  StockMonitorItem,
  StockRiskBadge,
} from "./types.ts";

/**
 * A 股短线异动与排雷风控雷达（移植自 a-stock-data §3.6 / §3.9 / §8.4 / §8.5 / §14.3 / §14.5）：
 * - §8.4 东财重点监控池（零鉴权静态 JSON，识别 SH/SZ/BJ 三值）
 * - §8.5 东财日内严重异常波动异动池（带固定 H5 参数，含 12 条规则码）
 * - §3.9 全市场龙虎榜（当日/最近交易日净买入/净卖出排行）
 * - §3.6 未来 30 天全市场大额限售解禁日历（单次全市场查询，严禁逐股轰炸）
 * - §14.3 近 14 天重要股东增减持公告
 * - §14.5 中国结算最新周度高股权质押比例名单
 *
 * 所有东财接口严格走 emFetchJson 串行防封队列，并采用 stale-while-revalidate 缓存，绝不阻塞页面渲染。
 */

const DATACENTER_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get";
const MONITOR_URL = "https://mobappconfig.securities.eastmoney.com/emcfg/stock_monitor.json";
const ANOMALY_LIST_URL = "https://dycalchis.eastmoney.com/price-anomaly/list";

const ANOMALY_HQ_PARAMS = {
  team: "h5",
  product: "EastMoney",
  client: "WAP",
  version: "9001",
  name: "WAP",
  user: "123",
};

const MONITOR_MARKET_MAP: Record<string, string> = {
  "1": "SH",
  "0": "SZ",
  B: "BJ",
};

export const ANOMALY_RULES: Record<number, string> = {
  1: "主板连续10个交易日内4次出现同向异常波动",
  2: "创业板连续10个交易日内3次出现同向异常波动",
  3: "科创板连续10个交易日内3次出现同向异常波动",
  4: "连续10个交易日内收盘价涨跌幅偏离值累计达+100%",
  5: "连续10个交易日内收盘价涨跌幅偏离值累计达-50%",
  6: "连续30个交易日内收盘价涨跌幅偏离值累计达+200%",
  7: "连续30个交易日内收盘价涨跌幅偏离值累计达-70%",
  8: "北交所连续10个交易日内3次出现同向异常波动",
  40: "科创板连续10个交易日内收盘价涨跌幅偏离值累计达+150%",
  50: "科创板连续10个交易日内收盘价涨跌幅偏离值累计达-60%",
  60: "科创板连续30个交易日内收盘价涨跌幅偏离值累计达+300%",
  70: "科创板连续30个交易日内收盘价涨跌幅偏离值累计达-75%",
};

const RADAR_CACHE_MS = 10 * 60 * 1000;

let radarCache: { at: number; data: RiskRadarSnapshot } | null = null;
let radarInFlight: Promise<RiskRadarSnapshot> | null = null;

function toNum(v: unknown, fallback = 0): number {
  if (v === null || v === undefined || v === "") return fallback;
  const n = typeof v === "number" ? v : Number.parseFloat(String(v));
  return Number.isFinite(n) ? n : fallback;
}

function toDay(v: unknown): string {
  const s = String(v ?? "").trim();
  return s.length >= 10 ? s.slice(0, 10) : s;
}

function anomalyMarket(code: string, m: unknown, board: unknown): string {
  if (/^(4|8|92)/.test(code) || Number(board) === 8) return "BJ";
  return Number(m) === 1 ? "SH" : "SZ";
}

interface EmDatacenterResp {
  success?: boolean;
  result?: {
    data?: Array<Record<string, unknown>> | null;
    count?: number;
  } | null;
}

async function queryEmDatacenter(opts: {
  reportName: string;
  filter?: string;
  sortColumns?: string;
  sortTypes?: string;
  pageSize?: number;
  columns?: string;
  cacheKey: string;
  ttlMs: number;
}): Promise<Array<Record<string, unknown>>> {
  const qs = new URLSearchParams({
    reportName: opts.reportName,
    columns: opts.columns ?? "ALL",
    pageNumber: "1",
    pageSize: String(opts.pageSize ?? 200),
    source: "WEB",
    client: "WEB",
  });
  if (opts.filter) qs.set("filter", opts.filter);
  if (opts.sortColumns) qs.set("sortColumns", opts.sortColumns);
  if (opts.sortTypes) qs.set("sortTypes", opts.sortTypes);

  const json = await emFetchJson<EmDatacenterResp>(`${DATACENTER_URL}?${qs.toString()}`, {
    cacheKey: opts.cacheKey,
    ttlMs: opts.ttlMs,
    referer: "https://data.eastmoney.com/",
    timeoutMs: 10_000,
  });
  const rows = json.result?.data;
  return Array.isArray(rows) ? rows : [];
}

/** 解析东财重点监控池 JSON（纯函数，便于单测）。 */
export function parseStockMonitorRows(rows: unknown, today: string): StockMonitorItem[] {
  if (!Array.isArray(rows)) return [];
  const out: StockMonitorItem[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const x = raw as Record<string, unknown>;
    const code = String(x.STKCODE ?? "").trim();
    const name = String(x.STKNAME ?? "").trim();
    const start = toDay(x.VALIDATESTARTDATE);
    const end = toDay(x.VALIDATEENDDATE);
    if (!code || !marketFromCode(code) || !start || !end) continue;
    if (today < start || today > end) continue;
    const rawMkt = String(x.MARKET ?? "").toUpperCase();
    out.push({
      code,
      name,
      market: MONITOR_MARKET_MAP[rawMkt] ?? `?${rawMkt}`,
      startDate: start,
      endDate: end,
      link: String(x.LINK_URL ?? "").trim() || null,
    });
  }
  return out;
}

/** 解析东财日内异动池（严重异常波动）响应（纯函数，便于单测）。 */
export function parsePriceAnomalyPayload(payload: unknown): { date: string; items: PriceAnomalyItem[] } {
  if (!payload || typeof payload !== "object") return { date: "", items: [] };
  const d = payload as { result?: number; msg?: string; date?: string | number; data?: unknown };
  if (d.result !== 0) {
    throw new Error(`Eastmoney price-anomaly rejected: result=${d.result} msg=${String(d.msg ?? "")}`);
  }
  const rawDate = String(d.date ?? "");
  const date = /^\d{8}$/.test(rawDate) ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : rawDate;
  const rows = Array.isArray(d.data) ? d.data : [];
  const items: PriceAnomalyItem[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const x = raw as Record<string, unknown>;
    const code = String(x.c ?? "").trim();
    if (!code || !marketFromCode(code)) continue;
    const e = Number(x.e ?? 0);
    const s = Number(x.s ?? 0);
    const ruleCode = s === 6 && (e === 4 || e === 5 || e === 6 || e === 7) ? e * 10 : e;
    items.push({
      code,
      name: String(x.n ?? "").trim(),
      market: anomalyMarket(code, x.m, s),
      changePct: Number(toNum(x.a).toFixed(2)),
      deviationPct: Number(toNum(x.x).toFixed(2)),
      days: Number(x.d ?? 0),
      ruleCode,
      rule: ANOMALY_RULES[ruleCode] ?? `严重异常波动(规则${ruleCode})`,
      isToday: Number(x.o) !== 2,
    });
  }
  return { date, items };
}

async function fetchStockMonitorPool(today: string): Promise<StockMonitorItem[]> {
  try {
    const raw = await emFetchJson<unknown>(MONITOR_URL, {
      cacheKey: `em:monitor:${today}`,
      ttlMs: 30 * 60 * 1000,
      referer: "https://vipmoney.eastmoney.com/",
      timeoutMs: 10_000,
    });
    return parseStockMonitorRows(raw, today);
  } catch {
    return [];
  }
}

async function fetchPriceAnomalyPool(): Promise<{ date: string; items: PriceAnomalyItem[] }> {
  const qs = new URLSearchParams({
    ...ANOMALY_HQ_PARAMS,
    pageSize: "200",
    pageNo: "1",
  });
  try {
    const payload = await emFetchJson<unknown>(`${ANOMALY_LIST_URL}?${qs.toString()}`, {
      cacheKey: "em:price_anomaly:list",
      ttlMs: 10 * 60 * 1000,
      referer: "https://vipmoney.eastmoney.com/",
      timeoutMs: 10_000,
    });
    return parsePriceAnomalyPayload(payload);
  } catch {
    return { date: "", items: [] };
  }
}

async function fetchDailyDragonTiger(tradeDate: string): Promise<{ date: string; items: DragonTigerItem[] }> {
  try {
    let rows = await queryEmDatacenter({
      reportName: "RPT_DAILYBILLBOARD_DETAILSNEW",
      filter: `(TRADE_DATE>='${tradeDate}')(TRADE_DATE<='${tradeDate}')`,
      sortColumns: "BILLBOARD_NET_AMT",
      sortTypes: "-1",
      pageSize: 300,
      cacheKey: `em:lhb:${tradeDate}`,
      ttlMs: 15 * 60 * 1000,
    });
    // 盘中或盘后未发布当日龙虎榜时，回溯最近一天有数据的交易日
    if (rows.length === 0) {
      const latest = await queryEmDatacenter({
        reportName: "RPT_DAILYBILLBOARD_DETAILSNEW",
        sortColumns: "TRADE_DATE,BILLBOARD_NET_AMT",
        sortTypes: "-1,-1",
        pageSize: 120,
        cacheKey: `em:lhb:latest:${tradeDate}`,
        ttlMs: 15 * 60 * 1000,
      });
      const latestDay = latest[0] ? toDay(latest[0].TRADE_DATE) : "";
      rows = latestDay ? latest.filter((r) => toDay(r.TRADE_DATE) === latestDay) : [];
    }
    if (rows.length === 0) return { date: tradeDate, items: [] };

    const actualDate = toDay(rows[0]!.TRADE_DATE) || tradeDate;
    // 同一标的同日可能因多条原因上榜，按 code 去重保留净买绝对值最大记录
    const byCode = new Map<string, DragonTigerItem>();
    for (const r of rows) {
      const code = String(r.SECURITY_CODE ?? "").trim();
      if (!marketFromCode(code)) continue;
      const netBuyWan = Number((toNum(r.BILLBOARD_NET_AMT) / 10_000).toFixed(1));
      const item: DragonTigerItem = {
        code,
        name: String(r.SECURITY_NAME_ABBR ?? "").trim(),
        date: actualDate,
        reason: String(r.EXPLANATION ?? "").trim(),
        close: Number(toNum(r.CLOSE_PRICE).toFixed(2)),
        changePct: Number(toNum(r.CHANGE_RATE).toFixed(2)),
        netBuyWan,
        buyWan: Number((toNum(r.BILLBOARD_BUY_AMT) / 10_000).toFixed(1)),
        sellWan: Number((toNum(r.BILLBOARD_SELL_AMT) / 10_000).toFixed(1)),
        turnoverPct: Number(toNum(r.TURNOVERRATE).toFixed(2)),
      };
      const existing = byCode.get(code);
      if (!existing || Math.abs(item.netBuyWan) > Math.abs(existing.netBuyWan)) {
        byCode.set(code, item);
      }
    }
    const items = [...byCode.values()].sort((a, b) => b.netBuyWan - a.netBuyWan);
    return { date: actualDate, items };
  } catch {
    return { date: tradeDate, items: [] };
  }
}

/** 解析东财未来限售解禁数据（纯函数，便于单测）：使用 TOTAL_RATIO 占总股本比例与 LIFT_MARKET_CAP（万元→亿元），仅保留纯 A 股。 */
export function parseUpcomingLockupRows(rows: unknown): LockupExpiryItem[] {
  if (!Array.isArray(rows)) return [];
  const out: LockupExpiryItem[] = [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const code = String(r.SECURITY_CODE ?? "").trim();
    if (!marketFromCode(code)) continue;
    const totalRatioRaw = toNum(r.TOTAL_RATIO ?? r.TOTALSHARES_RATIO);
    const ratioPct = Number(Math.min(100, Math.max(0, totalRatioRaw * 100)).toFixed(2));
    out.push({
      code,
      name: String(r.SECURITY_NAME_ABBR ?? "").trim(),
      freeDate: toDay(r.FREE_DATE),
      shareType: String(r.FREE_SHARES_TYPE ?? "").trim(),
      sharesWan: Number(toNum(r.FREE_SHARES).toFixed(2)),
      ableSharesWan: Number(toNum(r.ABLE_FREE_SHARES).toFixed(2)),
      ratioPct,
      marketCapYi: Number((toNum(r.LIFT_MARKET_CAP) / 1e4).toFixed(2)),
    });
  }
  out.sort((a, b) => b.ratioPct - a.ratioPct || a.freeDate.localeCompare(b.freeDate));
  return out;
}

async function fetchUpcomingLockups(today: string, forwardDays = 30): Promise<LockupExpiryItem[]> {
  const endDate = addDays(today, forwardDays);
  try {
    const rows = await queryEmDatacenter({
      reportName: "RPT_LIFT_STAGE",
      filter: `(FREE_DATE>='${today}')(FREE_DATE<='${endDate}')`,
      sortColumns: "TOTAL_RATIO,FREE_DATE",
      sortTypes: "-1,1",
      pageSize: 300,
      cacheKey: `em:lockup:${today}:${forwardDays}`,
      ttlMs: 6 * 60 * 60 * 1000,
    });
    return parseUpcomingLockupRows(rows);
  } catch {
    return [];
  }
}

const PASSIVE_FUND_HOLDER_RE = /交易型开放式指数|ETF|指数证券投资基金/i;

/** 解析东财重要股东增减持公告（纯函数，便于单测）：使用 CHANGE_RATE，剔除被动 ETF 越线噪音并按股东+公告日去重。 */
export function parseHolderTradeRows(rows: unknown): { reductions: HolderTradeItem[]; increases: HolderTradeItem[] } {
  if (!Array.isArray(rows)) return { reductions: [], increases: [] };
  const dedup = new Map<string, HolderTradeItem>();
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const code = String(r.SECURITY_CODE ?? "").trim();
    if (!marketFromCode(code)) continue;
    const direction = String(r.DIRECTION ?? "").trim();
    if (direction !== "减持" && direction !== "增持") continue;
    const holder = String(r.HOLDER_NAME ?? "").trim();
    if (PASSIVE_FUND_HOLDER_RE.test(holder)) continue;
    const noticeDate = toDay(r.NOTICE_DATE);
    const changePctTotal = Number(toNum(r.CHANGE_RATE).toFixed(3));
    const item: HolderTradeItem = {
      code,
      name: String(r.SECURITY_NAME_ABBR ?? "").trim(),
      holder,
      direction,
      changeSharesWan: Number(toNum(r.CHANGE_NUM_SYMBOL).toFixed(2)),
      changePctTotal,
      noticeDate,
    };
    const key = `${code}|${holder}|${noticeDate}|${direction}`;
    const existing = dedup.get(key);
    if (!existing || Math.abs(item.changePctTotal) > Math.abs(existing.changePctTotal)) {
      dedup.set(key, item);
    }
  }
  const reductions: HolderTradeItem[] = [];
  const increases: HolderTradeItem[] = [];
  for (const item of dedup.values()) {
    if (item.direction === "减持") reductions.push(item);
    else increases.push(item);
  }
  reductions.sort((a, b) => Math.abs(b.changePctTotal) - Math.abs(a.changePctTotal));
  increases.sort((a, b) => Math.abs(b.changePctTotal) - Math.abs(a.changePctTotal));
  return { reductions, increases };
}

async function fetchRecentHolderTrades(today: string, lookbackDays = 14): Promise<{ reductions: HolderTradeItem[]; increases: HolderTradeItem[] }> {
  const startDate = addDays(today, -lookbackDays);
  try {
    const rows = await queryEmDatacenter({
      reportName: "RPT_SHARE_HOLDER_INCREASE",
      filter: `(NOTICE_DATE>='${startDate}')(NOTICE_DATE<='${today}')`,
      sortColumns: "NOTICE_DATE,SECURITY_CODE",
      sortTypes: "-1,1",
      pageSize: 300,
      cacheKey: `em:holder_trades:${today}`,
      ttlMs: 2 * 60 * 60 * 1000,
    });
    return parseHolderTradeRows(rows);
  } catch {
    return { reductions: [], increases: [] };
  }
}

async function fetchHighEquityPledges(today: string): Promise<{ date: string; items: EquityPledgeItem[] }> {
  try {
    const latest = await queryEmDatacenter({
      reportName: "RPT_CSDC_LIST",
      sortColumns: "TRADE_DATE",
      sortTypes: "-1",
      pageSize: 1,
      cacheKey: `em:pledge:latest_day:${today}`,
      ttlMs: 12 * 60 * 60 * 1000,
    });
    const statDate = latest[0] ? toDay(latest[0].TRADE_DATE) : "";
    if (!statDate) return { date: "", items: [] };

    const rows = await queryEmDatacenter({
      reportName: "RPT_CSDC_LIST",
      filter: `(TRADE_DATE='${statDate}')(PLEDGE_RATIO>=30)`,
      sortColumns: "PLEDGE_RATIO,SECURITY_CODE",
      sortTypes: "-1,1",
      pageSize: 300,
      cacheKey: `em:pledge:high:${statDate}`,
      ttlMs: 12 * 60 * 60 * 1000,
    });
    const items: EquityPledgeItem[] = [];
    for (const r of rows) {
      const code = String(r.SECURITY_CODE ?? "").trim();
      if (!marketFromCode(code)) continue;
      items.push({
        code,
        name: String(r.SECURITY_NAME_ABBR ?? "").trim(),
        date: statDate,
        industry: String(r.INDUSTRY ?? "").trim(),
        pledgeRatioPct: Number(toNum(r.PLEDGE_RATIO).toFixed(2)),
        pledgedMktcapYi: Number((toNum(r.PLEDGE_MARKET_CAP) / 1e4).toFixed(2)),
      });
    }
    return { date: statDate, items };
  } catch {
    return { date: "", items: [] };
  }
}

/** 按股票代码聚合风控排雷徽标索引（纯函数，供风控引擎、交易计划与 StockCard 零开销 O(1) 查询）。 */
export function buildRiskByCodeIndex(opts: {
  today: string;
  monitorPool: StockMonitorItem[];
  anomalyPool: PriceAnomalyItem[];
  dragonTiger: DragonTigerItem[];
  upcomingLockups: LockupExpiryItem[];
  recentReductions: HolderTradeItem[];
  highPledges: EquityPledgeItem[];
}): Record<string, StockRiskBadge> {
  const index: Record<string, StockRiskBadge> = {};
  const ensure = (code: string, name: string): StockRiskBadge => {
    let entry = index[code];
    if (!entry) {
      entry = {
        code,
        name,
        level: "INFO",
        inMonitorPool: false,
        monitorWindow: null,
        hasPriceAnomaly: false,
        anomalyRule: null,
        lockupRatioPct: null,
        lockupDate: null,
        lockupDaysAway: null,
        reductionPctTotal: null,
        pledgeRatioPct: null,
        lhbNetBuyWan: null,
        tags: [],
      };
      index[code] = entry;
    } else if (!entry.name && name) {
      entry.name = name;
    }
    return entry;
  };

  for (const m of opts.monitorPool) {
    const b = ensure(m.code, m.name);
    b.inMonitorPool = true;
    b.monitorWindow = `${m.startDate}~${m.endDate}`;
    b.tags.push("重点监控");
  }

  for (const a of opts.anomalyPool) {
    const b = ensure(a.code, a.name);
    b.hasPriceAnomaly = true;
    b.anomalyRule = a.rule;
    if (!b.tags.includes("严重异动")) b.tags.push("严重异动");
  }

  const todayMs = Date.parse(`${opts.today}T00:00:00Z`);
  for (const l of opts.upcomingLockups) {
    if (l.ratioPct < 2) continue;
    const b = ensure(l.code, l.name);
    const daysAway = Math.round((Date.parse(`${l.freeDate}T00:00:00Z`) - todayMs) / 86_400_000);
    if (b.lockupRatioPct === null || l.ratioPct > b.lockupRatioPct) {
      b.lockupRatioPct = l.ratioPct;
      b.lockupDate = l.freeDate;
      b.lockupDaysAway = Number.isFinite(daysAway) ? daysAway : null;
    }
    if (l.ratioPct >= 5 && daysAway <= 14 && !b.tags.some((t) => t.startsWith("解禁"))) {
      b.tags.push(`解禁${l.ratioPct.toFixed(1)}%`);
    }
  }

  for (const r of opts.recentReductions) {
    if (Math.abs(r.changePctTotal) < 0.5) continue;
    const b = ensure(r.code, r.name);
    b.reductionPctTotal = Number(((b.reductionPctTotal ?? 0) + Math.abs(r.changePctTotal)).toFixed(2));
    if (b.reductionPctTotal >= 1 && !b.tags.some((t) => t.startsWith("减持"))) {
      b.tags.push(`减持${b.reductionPctTotal.toFixed(1)}%`);
    }
  }

  for (const p of opts.highPledges) {
    if (p.pledgeRatioPct < 35) continue;
    const b = ensure(p.code, p.name);
    b.pledgeRatioPct = p.pledgeRatioPct;
    if (p.pledgeRatioPct >= 45 && !b.tags.some((t) => t.startsWith("质押"))) {
      b.tags.push(`质押${p.pledgeRatioPct.toFixed(0)}%`);
    }
  }

  for (const lhb of opts.dragonTiger) {
    const b = ensure(lhb.code, lhb.name);
    b.lhbNetBuyWan = lhb.netBuyWan;
  }

  for (const b of Object.values(index)) {
    if (b.inMonitorPool && b.hasPriceAnomaly) {
      b.level = "CRITICAL";
    } else if (
      b.inMonitorPool ||
      b.hasPriceAnomaly ||
      (b.lockupRatioPct !== null && b.lockupRatioPct >= 10 && (b.lockupDaysAway ?? 99) <= 7) ||
      (b.pledgeRatioPct !== null && b.pledgeRatioPct >= 50)
    ) {
      b.level = "HIGH";
    } else if (
      (b.lockupRatioPct !== null && b.lockupRatioPct >= 5 && (b.lockupDaysAway ?? 99) <= 14) ||
      (b.reductionPctTotal !== null && b.reductionPctTotal >= 1) ||
      (b.pledgeRatioPct !== null && b.pledgeRatioPct >= 40)
    ) {
      b.level = "WARN";
    } else {
      b.level = "INFO";
    }
  }

  return index;
}

async function buildRiskRadarSnapshot(): Promise<RiskRadarSnapshot> {
  const today = beijingDate(Date.now());
  const latestTradeDay = await getLatestTradingDate(today);

  // 全部通过 emFetchJson 自动串行排队（不同子域独立熔断），按重要度顺次拉取
  const monitorPool = await fetchStockMonitorPool(today);
  const anomaly = await fetchPriceAnomalyPool();
  const lhb = await fetchDailyDragonTiger(latestTradeDay);
  const upcomingLockups = await fetchUpcomingLockups(today, 30);
  const holderTrades = await fetchRecentHolderTrades(today, 14);
  const pledges = await fetchHighEquityPledges(today);

  const monitorCodeSet = new Set(monitorPool.map((m) => m.code));
  const crossAlerts = anomaly.items.filter((a) => monitorCodeSet.has(a.code));

  const riskByCode = buildRiskByCodeIndex({
    today,
    monitorPool,
    anomalyPool: anomaly.items,
    dragonTiger: lhb.items,
    upcomingLockups,
    recentReductions: holderTrades.reductions,
    highPledges: pledges.items,
  });

  const degraded =
    monitorPool.length === 0 &&
    anomaly.items.length === 0 &&
    lhb.items.length === 0 &&
    upcomingLockups.length === 0;

  return {
    date: lhb.date || anomaly.date || latestTradeDay,
    updatedAt: new Date().toISOString(),
    degraded,
    monitorPool: monitorPool.slice(0, 30),
    anomalyDate: anomaly.date || latestTradeDay,
    anomalyPool: anomaly.items.slice(0, 30),
    crossAlerts,
    dragonTigerDate: lhb.date,
    dragonTigerTopBuy: lhb.items.filter((x) => x.netBuyWan > 0).slice(0, 12),
    dragonTigerTopSell: [...lhb.items]
      .filter((x) => x.netBuyWan < 0)
      .sort((a, b) => a.netBuyWan - b.netBuyWan)
      .slice(0, 8),
    upcomingLockups: upcomingLockups.slice(0, 20),
    recentReductions: holderTrades.reductions.slice(0, 15),
    recentIncreases: holderTrades.increases.slice(0, 10),
    pledgeStatDate: pledges.date,
    highPledges: pledges.items.slice(0, 15),
    riskByCode,
  };
}

function emptyRadarSnapshot(): RiskRadarSnapshot {
  return {
    date: beijingDate(Date.now()),
    updatedAt: new Date().toISOString(),
    degraded: true,
    monitorPool: [],
    anomalyDate: "",
    anomalyPool: [],
    crossAlerts: [],
    dragonTigerDate: "",
    dragonTigerTopBuy: [],
    dragonTigerTopSell: [],
    upcomingLockups: [],
    recentReductions: [],
    recentIncreases: [],
    pledgeStatDate: "",
    highPledges: [],
    riskByCode: {},
  };
}

/**
 * 获取短线风控与排雷雷达快照（stale-while-revalidate）：
 * - 默认允许后台异步预热，不阻塞前台热路径；
 * - 研报/日报/交易计划可传 `waitForFresh: true` 等待完整拉取。
 */
export async function fetchRiskRadar(opts: { waitForFresh?: boolean } = {}): Promise<RiskRadarSnapshot> {
  const now = Date.now();
  if (radarCache && now - radarCache.at < RADAR_CACHE_MS) {
    return radarCache.data;
  }

  if (!radarInFlight) {
    radarInFlight = buildRiskRadarSnapshot()
      .then((data) => {
        if (!data.degraded) {
          radarCache = { at: Date.now(), data };
          return data;
        }
        return radarCache ? radarCache.data : data;
      })
      .catch(() => radarCache?.data ?? emptyRadarSnapshot())
      .finally(() => {
        radarInFlight = null;
      });
  }

  if (radarCache && !opts.waitForFresh) {
    return radarCache.data;
  }

  if (!opts.waitForFresh) {
    const raced = await Promise.race([
      radarInFlight,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_200)),
    ]);
    return raced ?? radarCache?.data ?? emptyRadarSnapshot();
  }

  return radarInFlight;
}
