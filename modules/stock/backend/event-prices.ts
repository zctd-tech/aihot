import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import { addDays, beijingDate } from "@aihot/contracts/time";
import { publishedMarketEvents, type MarketMention } from "@aihot/backend/publication/stock-events";
import { moduleSnapshot } from "@aihot/backend/publication/module-snapshot";
import { isLegacyBseCode, marketFromCode } from "./code-validator.ts";
import { emFetchJson, isEmHostInCooldown } from "./em-client.ts";
import { decodeHistory } from "./funds-study-service.ts";
import type { Bars } from "./funds-study.ts";
import type { Point } from "./funds-model.ts";

export const eventStart = (today: string) => addDays(today, -29);
const schema = z.object({
  checked: z.iso.datetime(), through: z.iso.date(),
  stocks: z.record(z.string().regex(/^\d{6}$/), z.object({
    name: z.string().min(1),
    bars: z.record(z.iso.date(), z.object({ close: z.number().positive(), net: z.number().nullable() })),
  })),
});
export type EventPrices = z.infer<typeof schema>;
export const eventPrices = moduleSnapshot<EventPrices>("stock-event-prices", raw => schema.parse(raw));

export function relatedStocks(mention: MarketMention) {
  const seen = new Set<string>();
  return mention.stocks.filter(s => {
    if (seen.has(s.code) || !marketFromCode(s.code) || isLegacyBseCode(s.code)) return false;
    seen.add(s.code);
    return true;
  });
}

export function sameCompany(label: string, name: string) {
  const short = name.replace(/\s/g, "");
  return short.length >= 2 && label.replace(/\s/g, "").includes(short);
}

export function requiredEventPrices(rows: MarketMention[], sessions: Point[]) {
  const need = new Map<string, { days: Set<string>; first: Set<string> }>();
  for (const r of rows.toSorted((a,b) => b.date.localeCompare(a.date))) {
    const i = sessions.findLastIndex(s => s.date <= r.date);
    if (i < 0 || !sessions[i+1]) continue;
    for (const { code } of relatedStocks(r)) {
      const window = need.get(code) ?? { days: new Set<string>(), first: new Set<string>() };
      for (const s of sessions.slice(i, i+6)) window.days.add(s.date);
      window.first.add(sessions[i+1].date);
      need.set(code, window);
    }
  }
  return need;
}

const feed = "push2his.eastmoney.com";
async function dailyFlow(code: string, through: string) {
  const url = "https://" + feed + "/api/qt/stock/fflow/daykline/get?lmt=80&klt=101&secid="
    + (code.startsWith("6") ? "1." : "0.") + code + "&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f62,f65";
  const raw = await emFetchJson(url, { referer: "https://data.eastmoney.com/" });
  const { name } = z.object({ data: z.object({ name: z.string().trim().min(1) }) }).parse(raw).data;
  return { name, bars: decodeHistory(raw, { code, name }, through) };
}

// If the money flow provider is unavailable, keep prices comparable without inventing a net amount.
async function dailyClose(code: string, through: string) {
  const symbol = (code.startsWith("6") ? "sh" : code.startsWith("9") ? "bj" : "sz") + code;
  const url = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=" + symbol + ",day,,,65,";
  const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
  if (!res.ok) throw Error("行情 HTTP " + res.status);
  const raw = (await res.json() as {data: Record<string, unknown>}).data[symbol];
  return decodeCloses(raw, symbol, through);
}

export function decodeCloses(raw: unknown, symbol: string, through: string) {
  const code = symbol.slice(2);
  // Ex-dividend rows may carry an extra corporate-action object after volume.
  const candle = z.tuple([z.iso.date(), z.string(), z.string(), z.string(), z.string(), z.string()]).rest(z.unknown());
  const { day, qt } = z.object({
    day: z.array(candle).min(1), qt: z.record(z.string(), z.array(z.unknown())),
  }).parse(raw);
  if (qt[symbol]?.[2] !== code) throw Error("股票代码不符");
  const name = z.string().trim().min(1).parse(qt[symbol][1]);
  const bars: Bars = {};
  for (const [date, , close, , , volume] of day) {
    if (date > through || !(+volume > 0) || !(+close > 0) || !Number.isFinite(+close)) continue;
    if (bars[date]) throw Error("个股日线格式异常");
    bars[date] = { close: +close, net: null };
  }
  return { name, bars };
}

export async function refreshEventPrices(sessions: Point[]) {
  const today = beijingDate(Date.now()), through = sessions.at(-1)!.date;
  const [old, rows] = await Promise.all([eventPrices.read(), publishedMarketEvents(eventStart(today), today)]);
  if (old && old.through > through) throw Error("个股观察交易日倒退");
  const stocks: EventPrices["stocks"] = {};
  const needed = requiredEventPrices(rows, sessions);
  let missed = 0;
  for (const [code, { days, first }] of needed) {
    const prior = old?.stocks[code];
    const bars: Bars = {};
    for (const day of days) if (prior?.bars[day]) bars[day] = prior.bars[day];
    let name = prior?.name;
    const incomplete = () => [...days].some(d => !bars[d]) || [...first].some(d => bars[d]?.net == null);
    if (incomplete()) {
      let fresh = isEmHostInCooldown(feed) ? null : await dailyFlow(code, through).catch(() => null);
      if (!fresh && [...days].some(d => !bars[d])) {
        await wait(500);
        fresh = await dailyClose(code, through).catch(() => null);
      }
      if (fresh && (!name || name === fresh.name)) {
        name = fresh.name;
        for (const d of days) {
          const next = fresh.bars[d];
          if (next && (!bars[d] || (bars[d].net == null && bars[d].close === next.close))) bars[d] = next;
        }
      }
    }
    if (name) stocks[code] = { name, bars };
    if (incomplete()) missed++;
  }
  await eventPrices.publish({ stocks, through, checked: new Date().toISOString() });
  return { through, codes: needed.size, missed };
}
