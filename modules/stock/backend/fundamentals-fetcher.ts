import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { marketFromCode } from "./code-validator.ts";
import { toTencentPrefixedCode } from "./tencent-quote-fetcher.ts";
import type {
  CyqSnapshot,
  EpsForecastRow,
  FinancialReportSummary,
  StockFundamentalSnapshot,
} from "./types.ts";

/**
 * 个股基本面与筹码分布按需服务（移植自 a-stock-data §2.2 / §4.6 / §6.4）：
 * - §6.4 新浪财报三表（利润表 / 资产负债表 / 现金流量表，零封 IP）
 * - §2.2 同花顺机构一致预期 EPS（直连 basic.10jqka.com.cn/new/{code}/worth.html，计算前向 PE 与 PEG）
 * - §4.6 个股筹码分布 CYQ 本地推演（基于腾讯前复权日 K + 换手率，输出获利比例/平均成本/90%集中度/筹码峰）
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const SINA_FIN_URL = "https://quotes.sina.cn/cn/api/openapi.php/CompanyFinanceService.getFinanceReport2022";
const FUNDAMENTAL_CACHE_MS = 6 * 60 * 60 * 1000;
const MAX_BATCH = 12;

const fundamentalCache = new Map<string, { at: number; data: StockFundamentalSnapshot }>();
const fundamentalInFlight = new Map<string, Promise<StockFundamentalSnapshot>>();

function parseNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/,/g, "").replace(/%/g, "").trim();
  if (!s || s === "-" || s === "--") return null;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

function normSixDigit(raw: string): string | null {
  return marketFromCode(raw)?.code ?? null;
}

function sinaPaperCode(code: string): string {
  const pref = toTencentPrefixedCode(code);
  return pref ?? `sz${code}`;
}

interface SinaReportResp {
  result?: {
    data?: {
      report_list?: Record<
        string,
        {
          data?: Array<{
            item_title?: string;
            item_value?: string | number | null;
            item_tongbi?: string | number | null;
          }> | null;
        }
      > | null;
    } | null;
  } | null;
}

async function fetchSinaReport(
  code: string,
  source: "lrb" | "fzb" | "llb",
): Promise<Array<{ period: string; items: Map<string, { value: number | null; yoy: number | null }> }>> {
  const qs = new URLSearchParams({
    paperCode: sinaPaperCode(code),
    source,
    type: "0",
    page: "1",
    num: "4",
  });
  try {
    const res = await directFetch(`${SINA_FIN_URL}?${qs.toString()}`, {
      headers: { "User-Agent": UA, Referer: "https://finance.sina.com.cn/" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as SinaReportResp;
    const list = json?.result?.data?.report_list;
    if (!list || typeof list !== "object") return [];
    const periods = Object.keys(list).sort((a, b) => b.localeCompare(a)).slice(0, 4);
    return periods.map((p) => {
      const formatted = /^\d{8}$/.test(p) ? `${p.slice(0, 4)}-${p.slice(4, 6)}-${p.slice(6, 8)}` : p;
      const items = new Map<string, { value: number | null; yoy: number | null }>();
      for (const it of list[p]?.data ?? []) {
        const title = String(it.item_title ?? "").trim();
        if (!title) continue;
        items.set(title, {
          value: parseNum(it.item_value),
          yoy: parseNum(it.item_tongbi),
        });
      }
      return { period: formatted, items };
    });
  } catch {
    return [];
  }
}

function pickFirstItem(
  items: Map<string, { value: number | null; yoy: number | null }>,
  candidates: string[],
): { value: number | null; yoy: number | null } {
  for (const key of candidates) {
    const found = items.get(key);
    if (found && found.value !== null) return found;
  }
  return { value: null, yoy: null };
}

/** 获取新浪财报三表摘要（营收/归母净利与同比、资产负债率、经营现金流）。 */
export async function fetchSinaFinancialSummary(code: string): Promise<FinancialReportSummary | null> {
  const [lrb, fzb, llb] = await Promise.all([
    fetchSinaReport(code, "lrb"),
    fetchSinaReport(code, "fzb"),
    fetchSinaReport(code, "llb"),
  ]);
  const latestLrb = lrb[0];
  const latestFzb = fzb[0];
  const latestLlb = llb[0];
  if (!latestLrb && !latestFzb && !latestLlb) return null;

  const rev = latestLrb
    ? pickFirstItem(latestLrb.items, ["营业总收入", "营业收入", "一、营业总收入", "一、营业收入"])
    : { value: null, yoy: null };
  const profit = latestLrb
    ? pickFirstItem(latestLrb.items, ["归属于母公司所有者的净利润", "归属于母公司股东的净利润", "净利润"])
    : { value: null, yoy: null };
  const totalAssets = latestFzb ? pickFirstItem(latestFzb.items, ["资产总计", "资产合计"]) : { value: null, yoy: null };
  const totalLiab = latestFzb ? pickFirstItem(latestFzb.items, ["负债合计", "负债总计"]) : { value: null, yoy: null };
  const ocf = latestLlb
    ? pickFirstItem(latestLlb.items, ["经营活动产生的现金流量净额", "经营活动现金流量净额"])
    : { value: null, yoy: null };

  const debtRatioPct =
    totalAssets.value && totalAssets.value > 0 && totalLiab.value !== null
      ? Number(((totalLiab.value / totalAssets.value) * 100).toFixed(1))
      : null;

  return {
    reportPeriod: latestLrb?.period ?? latestFzb?.period ?? latestLlb?.period ?? "",
    revenueYi: rev.value !== null ? Number((rev.value / 1e8).toFixed(2)) : null,
    // 新浪 item_tongbi 为小数比率（如 0.01818 = +1.82%）
    revenueYoyPct: rev.yoy !== null ? Number((rev.yoy * 100).toFixed(2)) : null,
    netProfitYi: profit.value !== null ? Number((profit.value / 1e8).toFixed(2)) : null,
    netProfitYoyPct: profit.yoy !== null ? Number((profit.yoy * 100).toFixed(2)) : null,
    debtRatioPct,
    operatingCashflowYi: ocf.value !== null ? Number((ocf.value / 1e8).toFixed(2)) : null,
  };
}

/** 解析同花顺 worth.html 中的机构一致预期 EPS 表格（纯函数，便于单测）。 */
export function parseThsEpsHtml(html: string): EpsForecastRow[] {
  const tableMatches = [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)];
  for (const tm of tableMatches) {
    const tableHtml = tm[1]!;
    if (!tableHtml.includes("均值") || !tableHtml.includes("预测机构数")) continue;
    const trMatches = [...tableHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
    const rows: EpsForecastRow[] = [];
    for (const tr of trMatches.slice(1)) {
      const cells = [...tr[1]!.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) =>
        c[1]!.replace(/<[^>]+>|\s+/g, "").trim(),
      );
      if (cells.length < 5) continue;
      const yearMatch = cells[0]?.match(/(20\d{2})/);
      if (!yearMatch) continue;
      const orgCount = parseNum(cells[1]);
      const minEps = parseNum(cells[2]);
      const meanEps = parseNum(cells[3]);
      const maxEps = parseNum(cells[4]);
      if (meanEps === null) continue;
      rows.push({
        year: yearMatch[1]!,
        orgCount: orgCount !== null ? Math.round(orgCount) : 0,
        minEps,
        meanEps: Number(meanEps.toFixed(3)),
        maxEps,
      });
    }
    if (rows.length > 0) return rows;
  }
  return [];
}

/** 获取同花顺机构一致预期 EPS（§2.2，零封 IP）。 */
export async function fetchThsEpsForecast(code: string): Promise<EpsForecastRow[]> {
  const url = `https://basic.10jqka.com.cn/new/${code}/worth.html`;
  try {
    const res = await directFetch(url, {
      headers: { "User-Agent": UA, Referer: "https://basic.10jqka.com.cn/" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const buf = await res.arrayBuffer();
    const html = new TextDecoder("gbk").decode(buf);
    return parseThsEpsHtml(html);
  } catch {
    return [];
  }
}

export interface CyqDailyBar {
  date: string;
  high: number;
  low: number;
  close: number;
  turnoverPct: number;
}

/**
 * 筹码分布 CYQ 本地推演（严格移植自 a-stock-data §4.6）：
 * - 按时间升序递推，首日播种为全流通筹码（避免全零起步偏差）；
 * - 每日成交按三角分布落在 [low, high]、峰值在 (H+L+C)/3；
 * - 历史筹码按换手率 t=clip(turnoverPct/100*decay, 0, 1) 衰减。
 */
export function computeChipDistribution(
  bars: CyqDailyBar[],
  opts: { gridSize?: number; decay?: number } = {},
): CyqSnapshot | null {
  const gridSize = opts.gridSize ?? 200;
  const decay = opts.decay ?? 1.0;
  const valid = bars
    .filter((b) => b.high > 0 && b.low > 0 && b.close > 0 && b.high >= b.low && Number.isFinite(b.turnoverPct))
    .sort((a, b) => a.date.localeCompare(b.date));
  if (valid.length < 5) return null;

  let lo = Infinity;
  let hi = -Infinity;
  for (const b of valid) {
    if (b.low < lo) lo = b.low;
    if (b.high > hi) hi = b.high;
  }
  const pad = (hi - lo) * 0.02 || Math.max(lo * 0.02, 0.01);
  const gMin = lo - pad;
  const gMax = hi + pad;
  const step = (gMax - gMin) / (gridSize - 1);
  const grid = new Float64Array(gridSize);
  for (let i = 0; i < gridSize; i++) grid[i] = gMin + i * step;

  let chips: Float64Array | null = null;
  const w = new Float64Array(gridSize);

  for (const bar of valid) {
    w.fill(0);
    const avg = Math.min(Math.max((bar.high + bar.low + bar.close) / 3, bar.low), bar.high);
    if (bar.high - bar.low < 1e-9) {
      const idx = Math.min(gridSize - 1, Math.max(0, Math.round((bar.low - gMin) / step)));
      w[idx] = 1.0;
    } else {
      let sumW = 0;
      for (let i = 0; i < gridSize; i++) {
        const p = grid[i]!;
        if (p < bar.low || p > bar.high) continue;
        let val = 0;
        if (p <= avg) {
          val = avg - bar.low > 1e-9 ? (p - bar.low) / (avg - bar.low) : 1.0;
        } else {
          val = bar.high - avg > 1e-9 ? (bar.high - p) / (bar.high - avg) : 1.0;
        }
        w[i] = val;
        sumW += val;
      }
      if (sumW > 0) {
        for (let i = 0; i < gridSize; i++) w[i] = w[i]! / sumW;
      } else {
        const idx = Math.min(gridSize - 1, Math.max(0, Math.round((avg - gMin) / step)));
        w[idx] = 1.0;
      }
    }

    if (!chips) {
      chips = new Float64Array(w);
      continue;
    }
    const t = Math.min(1.0, Math.max(0.0, (bar.turnoverPct / 100) * decay));
    const keep = 1.0 - t;
    for (let i = 0; i < gridSize; i++) {
      chips[i] = chips[i]! * keep + w[i]! * t;
    }
  }

  if (!chips) return null;
  let total = 0;
  for (let i = 0; i < gridSize; i++) total += chips[i]!;
  if (total <= 0) return null;
  for (let i = 0; i < gridSize; i++) chips[i] = chips[i]! / total;

  const latest = valid[valid.length - 1]!;
  const price = latest.close;
  let profitRatio = 0;
  let avgCost = 0;
  let peakIdx = 0;
  let peakVal = -1;
  const cum = new Float64Array(gridSize);
  for (let i = 0; i < gridSize; i++) {
    const c = chips[i]!;
    const p = grid[i]!;
    cum[i] = (i > 0 ? cum[i - 1]! : 0) + c;
    if (p <= price) profitRatio += c;
    avgCost += p * c;
    if (c > peakVal) {
      peakVal = c;
      peakIdx = i;
    }
  }

  const priceAt = (q: number): number => {
    for (let i = 0; i < gridSize; i++) {
      if (cum[i]! >= q) {
        if (i === 0) return grid[0]!;
        const prevC = cum[i - 1]!;
        const span = cum[i]! - prevC;
        const frac = span > 1e-12 ? (q - prevC) / span : 0;
        return grid[i - 1]! + frac * (grid[i]! - grid[i - 1]!);
      }
    }
    return grid[gridSize - 1]!;
  };

  const p05 = priceAt(0.05);
  const p95 = priceAt(0.95);
  const conc90 = p95 + p05 > 0 ? (p95 - p05) / (p95 + p05) : 0;

  return {
    asOfDate: latest.date,
    price: Number(price.toFixed(2)),
    profitRatioPct: Number((profitRatio * 100).toFixed(1)),
    avgCost: Number(avgCost.toFixed(2)),
    cost90Low: Number(p05.toFixed(2)),
    cost90High: Number(p95.toFixed(2)),
    concentration90Pct: Number((conc90 * 100).toFixed(1)),
    peakPrice: Number(grid[peakIdx]!.toFixed(2)),
  };
}

/** 拉取腾讯前复权日 K 并推演个股近 120 日筹码分布 CYQ（零额外三方源）。 */
async function fetchQuickCyq(code: string, latestTurnoverPct?: number): Promise<CyqSnapshot | null> {
  const tc = toTencentPrefixedCode(code);
  if (!tc || tc.startsWith("bj")) return null;
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${tc},day,,,120,qfq`;
  try {
    const res = await directFetch(url, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(7_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: Record<string, { qfqday?: unknown[]; day?: unknown[] }> };
    const node = json?.data?.[tc];
    const rows = (node?.qfqday ?? node?.day ?? []) as unknown[];
    if (!Array.isArray(rows) || rows.length < 15) return null;

    // 估算历史换手率：利用当日换手率与成交量比值反推历史每日换手率（当无 baostock 时的高精度近似）
    const parsed: Array<{ date: string; high: number; low: number; close: number; vol: number }> = [];
    for (const r of rows) {
      if (!Array.isArray(r) || r.length < 6) continue;
      const close = parseNum(r[2]);
      const high = parseNum(r[3]);
      const low = parseNum(r[4]);
      const vol = parseNum(r[5]);
      if (close && high && low && vol !== null) {
        parsed.push({ date: String(r[0]).slice(0, 10), high, low, close, vol });
      }
    }
    if (parsed.length < 15) return null;
    const lastVol = parsed[parsed.length - 1]!.vol;
    const avgVol = parsed.reduce((s, x) => s + x.vol, 0) / parsed.length;
    const baseTurn = latestTurnoverPct && latestTurnoverPct > 0 ? latestTurnoverPct : 2.0;
    const refVol = latestTurnoverPct && latestTurnoverPct > 0 && lastVol > 0 ? lastVol : avgVol;

    const bars: CyqDailyBar[] = parsed.map((p) => ({
      date: p.date,
      high: p.high,
      low: p.low,
      close: p.close,
      turnoverPct: refVol > 0 ? Math.min(35, Math.max(0.05, (p.vol / refVol) * baseTurn)) : baseTurn,
    }));
    return computeChipDistribution(bars);
  } catch {
    return null;
  }
}

/** 计算个股完整基本面 + 一致预期估值 + CYQ 筹码快照（带 6 小时内存缓存与并发合并）。 */
export async function fetchStockFundamental(
  rawCode: string,
  opts: { price?: number; turnoverPct?: number; includeCyq?: boolean } = {},
): Promise<StockFundamentalSnapshot | null> {
  const code = normSixDigit(rawCode);
  if (!code) return null;

  const wantCyq = opts.includeCyq !== false;
  const cacheKey = `${code}:${wantCyq ? "cyq" : "base"}`;
  const now = Date.now();
  const cached = fundamentalCache.get(cacheKey) ?? (!wantCyq ? fundamentalCache.get(`${code}:cyq`) : undefined);
  if (cached && now - cached.at < FUNDAMENTAL_CACHE_MS) {
    return cached.data;
  }
  const existing = fundamentalInFlight.get(cacheKey) ?? (!wantCyq ? fundamentalInFlight.get(`${code}:cyq`) : undefined);
  if (existing) return existing;

  const task = (async (): Promise<StockFundamentalSnapshot> => {
    const [financials, epsForecast, cyq] = await Promise.all([
      fetchSinaFinancialSummary(code),
      fetchThsEpsForecast(code),
      wantCyq ? fetchQuickCyq(code, opts.turnoverPct) : Promise.resolve(null),
    ]);

    const currentYear = String(new Date().getFullYear());
    const nextYear = String(new Date().getFullYear() + 1);
    const curRow = epsForecast.find((r) => r.year === currentYear) ?? epsForecast[0] ?? null;
    const nxtRow = epsForecast.find((r) => r.year === nextYear) ?? epsForecast[1] ?? null;

    const price = opts.price ?? cyq?.price ?? null;
    const forwardPe =
      price && price > 0 && curRow && curRow.meanEps > 0
        ? Number((price / curRow.meanEps).toFixed(1))
        : null;
    const epsGrowthPct =
      curRow && nxtRow && curRow.meanEps > 0
        ? Number((((nxtRow.meanEps - curRow.meanEps) / curRow.meanEps) * 100).toFixed(1))
        : null;
    const peg =
      forwardPe !== null && epsGrowthPct !== null && epsGrowthPct > 0
        ? Number((forwardPe / epsGrowthPct).toFixed(2))
        : null;

    const snap: StockFundamentalSnapshot = {
      code,
      updatedAt: new Date().toISOString(),
      financials,
      epsForecast: epsForecast.slice(0, 3),
      forwardPe,
      epsGrowthPct,
      peg,
      cyq,
    };
    const allFailed = !financials && epsForecast.length === 0 && !cyq;
    if (!allFailed) {
      fundamentalCache.set(cacheKey, { at: Date.now(), data: snap });
    }
    return snap;
  })().finally(() => {
    fundamentalInFlight.delete(cacheKey);
  });

  fundamentalInFlight.set(cacheKey, task);
  return task;
}

/** 批量拉取最多 12 只标的的基本面摘要（受控并发 4，不触东财、不封 IP）。 */
export async function fetchStockFundamentalsBatch(
  codes: string[],
  quoteHints?: Record<string, { price?: number; turnoverPct?: number }>,
): Promise<Record<string, StockFundamentalSnapshot>> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of codes) {
    const code = normSixDigit(raw);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    unique.push(code);
    if (unique.length >= MAX_BATCH) break;
  }

  const out: Record<string, StockFundamentalSnapshot> = {};
  const chunkSize = 4;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const batch = unique.slice(i, i + chunkSize);
    const results = await Promise.all(
      batch.map((code) =>
        fetchStockFundamental(code, {
          price: quoteHints?.[code]?.price,
          turnoverPct: quoteHints?.[code]?.turnoverPct,
          includeCyq: true,
        }).catch(() => null),
      ),
    );
    for (const r of results) {
      if (r) out[r.code] = r;
    }
  }
  return out;
}
