import { z } from "zod";

const day = z.iso.date();
const n = z.number();
const pos = n.positive();
const count = z.int().nonnegative();
const distribution = z.object({
  date: day, listed: count, up: count, down: count, flat: count,
  amount: pos, upAmount: n.nonnegative(), downAmount: n.nonnegative(),
  cap: pos, peCount: count, weightedPe: pos, equalPe: pos,
  breadth: n, share: n, gap: n, trin: pos.nullable(),
});
export type Market = z.infer<typeof distribution>;

export interface StockRow {
  symbol: string;
  pricechange: number;
  amount: number;
  mktcap: number;
  per: number;
}

// Counts and turnover include unchanged, actively traded shares. Ratios exclude them.
export function distributionOf(rows: StockRow[], listed: number, date: string): Market {
  if (rows.length !== listed || new Set(rows.map(r => r.symbol)).size !== listed) {
    throw Error("全市场分页缺失或重叠");
  }
  let up = 0, down = 0, flat = 0, amount = 0, upAmount = 0, downAmount = 0;
  let cap = 0, peCount = 0, peSum = 0, pricedCap = 0, earnings = 0;
  for (const row of rows) {
    if (!/^(sh|sz|bj)\d{6}$/.test(row.symbol) || !Number.isFinite(row.amount) || row.amount < 0
        || !Number.isFinite(row.mktcap) || row.mktcap < 0) throw Error("行情口径异常");
    cap += row.mktcap;
    if (Number.isFinite(row.per) && row.per > 0 && row.mktcap > 0) {
      peCount++;
      peSum += row.per;
      pricedCap += row.mktcap;
      earnings += row.mktcap / row.per;
    }
    if (!row.amount) continue;
    if (!Number.isFinite(row.pricechange)) throw Error("缺涨跌额");
    amount += row.amount;
    if (row.pricechange > 0) { up++; upAmount += row.amount; }
    else if (row.pricechange < 0) { down++; downAmount += row.amount; }
    else flat++;
  }
  const breadth = 100 * up / (up + down + flat);
  const share = 100 * upAmount / amount;
  return distribution.parse({
    date, listed, up, down, flat, amount, upAmount, downAmount, cap: cap / 10000, peCount,
    weightedPe: pricedCap / earnings, equalPe: peSum / peCount, breadth, share, gap: share - breadth,
    trin: up && down ? (up / down) / (upAmount / downAmount) : null,
  });
}

export function basisRate(spot: number, future: number, date: string, expiry: string) {
  const days = (Date.parse(expiry) - Date.parse(date)) / 86400000;
  if (!(spot > 0 && future > 0 && days > 0)) return null;
  const basis = future - spot;
  return { basis, days, annual: 100 * basis / spot * 365 / days };
}

// The video did not identify its constituents. Freeze this SSE basket, including its codes.
export const basket = [
  "510050", "510300", "510310", "510330", "510360", "515330", "510500", "512500",
  "512100", "560010", "588000", "588020", "563360", "512050", "563800", "563220",
  "560610", "560530", "560510",
];
export type Etf = { code: string; name: string; shares: number; prev: number };
export function shareChanges(rows: Etf[]) {
  if (rows.length !== basket.length || !basket.every(code => rows.some(r => r.code === code))
    || rows.some(r => !(r.prev > 0 && r.shares > 0))) throw Error("ETF 样本不完整");
  const total = rows.reduce((s, r) => s + r.shares, 0);
  const previous = rows.reduce((s, r) => s + r.prev, 0);
  return { rows, delta: (total - previous) / 10000, rate: (total / previous - 1) * 100 };
}

export function spread(pe: {date: string; weightedPe: number} | undefined, bond: {date: string; cn: number} | undefined) {
  return pe && bond && pe.date === bond.date && pe.weightedPe > 0 ? 100 / pe.weightedPe - bond.cn : null;
}

export function volumeRatio(volumes: number[]) {
  if (volumes.length !== 6 || !volumes.every(v => v > 0 && Number.isFinite(v))) return null;
  return volumes[5] * 5 / volumes.slice(0, 5).reduce((a, b) => a + b);
}

const point = z.object({ date: day, close: pos });
export type Point = z.infer<typeof point>;
const deriv = z.object({
  date: day, calls: count, puts: count, pcr: n.nonnegative().nullable(), symbol: z.string(),
  spot: pos, close: pos, expiry: day, basis: n, days: pos, annual: n,
});
export type Derivative = z.infer<typeof deriv>;
const holding = z.object({ name: z.string(), stocks: count, value: n.nonnegative(), added: count, reduced: count, common: count });
export const contextSchema = z.object({
  date: day, peRank: n.optional(), dr007: n.optional(), etfRate: n.optional(), premium: n.optional(),
});

export const fundsSchema = z.object({
  checked: z.iso.datetime(), missed: z.array(z.string()), sessions: z.array(point).min(2),
  contexts: z.array(contextSchema).default([]), history: z.array(distribution), derivatives: z.array(deriv),
  volume: z.object({ date: day, ratio: pos }).optional(),
  money: z.object({ date: day, dr001: n, dr007: n }).optional(),
  operation: z.object({ date: day, overnight: n.nullable(), week: n.nullable(), url: z.url() }).optional(),
  cd: z.object({ date: day, value: n }).optional(),
  fx: z.object({ date: day, last: pos }).optional(),
  gdp: z.object({ year: z.int(), value: pos }).optional(),
  hsi: z.object({ date: day, close: pos, pct: n, five: n }).optional(),
  holders: z.object({ date: day, prevDate: day, disclosed: day, rows: z.array(holding) }).optional(),
  etf: z.object({ date: day, prevDate: day, delta: n, rate: n,
    rows: z.array(z.object({ code: z.string(), name: z.string(), shares: pos, prev: pos })).length(19),
  }).optional(),
});
export type Funds = z.infer<typeof fundsSchema>;

export function mergeByDay<T extends {date: string}>(old: T[], fresh: T[], limit: number) {
  const rows = new Map([...old, ...fresh].map(r => [r.date, r]));
  return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-limit);
}
