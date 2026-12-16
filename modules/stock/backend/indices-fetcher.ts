import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { isTradingDay, isTradingDayCached } from "./trading-calendar.ts";
import type { IndexQuote } from "./types.ts";

const SYMBOLS = [
  { key: "sh000001", name: "上证指数", short: "上证" },
  { key: "sz399001", name: "深证成指", short: "深证" },
  { key: "sz399006", name: "创业板指", short: "创业" },
  { key: "sh000300", name: "沪深300", short: "300" },
] as const;

let cache: { at: number; data: IndexQuote[] } | null = null;
const CACHE_MS = 15_000;

function isWithinTradingHours(now: Date): boolean {
  const hm = beijingTime(now);
  const inMorning = hm >= "09:15" && hm <= "11:32";
  const inAfternoon = hm >= "13:00" && hm <= "15:05";
  return inMorning || inAfternoon;
}

export function isMarketClosed(now = new Date()): boolean {
  const date = beijingDate(now);
  if (!isTradingDayCached(date)) return true;
  return !isWithinTradingHours(now);
}

export async function isMarketClosedAsync(now = new Date()): Promise<boolean> {
  const date = beijingDate(now);
  if (!(await isTradingDay(date))) return true;
  return !isWithinTradingHours(now);
}

export async function fetchIndices(): Promise<IndexQuote[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  const closed = await isMarketClosedAsync();
  const symbolStr = SYMBOLS.map((s) => s.key).join(",");
  try {
    const res = await directFetch(`https://hq.sinajs.cn/list=${symbolStr}`, {
      headers: {
        Referer: "https://finance.sina.com.cn",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`Sina HQ HTTP ${res.status}`);
    const raw = await res.text();
    const lines = raw.trim().split("\n");
    const result: IndexQuote[] = SYMBOLS.map((symbol, idx) => {
      const match = (lines[idx] ?? "").match(/"([^"]*)"/);
      if (!match) return { ...symbol, value: "--", change: 0, changeAmt: 0, closed };
      const fields = match[1]!.split(",");
      const current = Number.parseFloat(fields[3] ?? "0") || 0;
      const prevClose = Number.parseFloat(fields[2] ?? "0") || 0;
      const change = prevClose > 0 ? Number((((current - prevClose) / prevClose) * 100).toFixed(2)) : 0;
      const changeAmt = Number((current - prevClose).toFixed(2));
      return {
        key: symbol.key,
        name: symbol.name,
        short: symbol.short,
        value: current > 0 ? current.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "--",
        change,
        changeAmt,
        closed,
      };
    });
    cache = { at: Date.now(), data: result };
    return result;
  } catch {
    if (cache) return cache.data.map((item) => ({ ...item, closed }));
    return SYMBOLS.map((symbol) => ({ ...symbol, value: "--", change: 0, changeAmt: 0, closed }));
  }
}
