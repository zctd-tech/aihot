import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { addDays, beijingDate, beijingWeekday } from "@aihot/contracts/time";

/**
 * 深交所官方整月交易日历（移植自 a-stock-data §12.4）。
 * 准确区分中国法定节假日与调休休市，按月内存缓存 24h；接口异常时安全降级为工作日判定。
 */

interface MonthCalendarCache {
  fetchedAt: number;
  openDays: Set<string>;
  allDays: Set<string>;
}

const MONTH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const monthCache = new Map<string, MonthCalendarCache>();
const monthInFlight = new Map<string, Promise<MonthCalendarCache | null>>();

function isWeekdayFallback(date: string): boolean {
  const wd = beijingWeekday(date);
  return wd !== "星期六" && wd !== "星期日";
}

function monthKeyOf(date: string): { key: string; year: number; month: number } {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  return { key: `${year}-${String(month).padStart(2, "0")}`, year, month };
}

async function loadMonthCalendar(year: number, month: number): Promise<MonthCalendarCache | null> {
  const key = `${year}-${String(month).padStart(2, "0")}`;
  const cached = monthCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < MONTH_CACHE_TTL_MS) {
    return cached;
  }

  const pending = monthInFlight.get(key);
  if (pending) return pending;

  const task = (async (): Promise<MonthCalendarCache | null> => {
    try {
      const url = `https://www.szse.cn/api/report/exchange/onepersistenthour/monthList?month=${year}-${month}`;
      const res = await directFetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
          Referer: "https://www.szse.cn/",
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return cached ?? null;
      const json = (await res.json()) as { data?: Array<{ jyrq?: string; jybz?: string | number }> };
      const rows = Array.isArray(json.data) ? json.data : [];
      if (rows.length < 28) return cached ?? null;

      const openDays = new Set<string>();
      const allDays = new Set<string>();
      for (const row of rows) {
        const d = String(row.jyrq ?? "").slice(0, 10);
        const flag = String(row.jybz ?? "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !d.startsWith(`${key}-`) || (flag !== "0" && flag !== "1")) continue;
        allDays.add(d);
        if (flag === "1") openDays.add(d);
      }
      if (allDays.size < 28) return cached ?? null;

      const entry: MonthCalendarCache = { fetchedAt: Date.now(), openDays, allDays };
      monthCache.set(key, entry);
      return entry;
    } catch {
      return cached ?? null;
    } finally {
      monthInFlight.delete(key);
    }
  })();

  monthInFlight.set(key, task);
  return task;
}

/** 同步读取已缓存的官方交易日结果；未命中缓存时回退为周末判定。 */
export function isTradingDayCached(date: string): boolean {
  const { key } = monthKeyOf(date);
  const cached = monthCache.get(key);
  if (cached && cached.allDays.has(date)) {
    return cached.openDays.has(date);
  }
  return isWeekdayFallback(date);
}

/** 交易执行只使用已确认的交易日，日历源不可用时不下单。 */
export async function isConfirmedTradingDay(date: string): Promise<boolean | null> {
  const { year, month } = monthKeyOf(date);
  const cal = await loadMonthCalendar(year, month);
  return cal?.allDays.has(date) ? cal.openDays.has(date) : null;
}

async function adjacentTradingDate(date: string, direction: -1 | 1): Promise<string | null> {
  for (let offset = 1; offset <= 15; offset++) {
    const candidate = addDays(date, direction * offset);
    const open = await isConfirmedTradingDay(candidate);
    if (open === null) return null;
    if (open) return candidate;
  }
  return null;
}

export function getPreviousConfirmedTradingDate(date: string) {
  return adjacentTradingDate(date, -1);
}

export function getNextConfirmedTradingDate(date: string) {
  return adjacentTradingDate(date, 1);
}

/** 异步判断指定 YYYY-MM-DD 是否为官方 A 股交易日（带法定节假日识别）。 */
export async function isTradingDay(date: string = beijingDate(Date.now())): Promise<boolean> {
  return (await isConfirmedTradingDay(date)) ?? isWeekdayFallback(date);
}

/** 获取不超过指定日期的最近一个 A 股交易日（最多回溯 15 天，适配国庆/春节长假）。 */
export async function getLatestTradingDate(fromDate: string = beijingDate(Date.now())): Promise<string> {
  let cursor = fromDate;
  for (let i = 0; i < 15; i++) {
    if (await isTradingDay(cursor)) return cursor;
    cursor = addDays(cursor, -1);
  }
  return fromDate;
}
