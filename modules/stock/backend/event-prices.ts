import { setTimeout as wait } from "node:timers/promises";
import { directFetch } from "@aihot/backend/lib/direct-fetch";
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
async function dailyClose(symbol: string, through: string) {
  const url = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=" + symbol + ",day,,,65,";
  const res = await directFetch(url, { signal: AbortSignal.timeout(7000) });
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

// Sina candles lack a ticker. Accept them only after reconciling the latest row
// with a symbol-specific, dated closing quote (both price and trading volume).
export function reconcileCandles(symbol: string, through: string, quote: string, raw: unknown) {
  const fields = quote.split('hq_str_' + symbol + '="')[1]?.split('"')[0].split(",");
  if (!fields?.[0] || fields[30] !== through || !fields[31] || fields[31] < "15:00") throw Error("缺少同日收盘报价");
  const candles = z.array(z.object({ day: z.iso.date(), close: z.string(), volume: z.string() })).min(1).parse(raw);
  const last = candles.at(-1)!;
  if (last.day !== through || +last.close !== +fields[3] || +last.volume !== +fields[8] || !(+last.volume > 0)) {
    throw Error("收盘价或成交量未对齐");
  }
  const bars: Bars = {};
  for (const { day, close, volume } of candles) {
    if (+volume <= 0 || !Number.isFinite(+volume)) continue;
    if (day > through || !(+close > 0) || !Number.isFinite(+close) || bars[day]) throw Error("个股历史收盘数据异常");
    bars[day] = { close: +close, net: null };
  }
  return { name: fields[0].trim(), bars };
}

async function sinaClose(symbol: string, through: string) {
  const get = async (url: string) => {
    const res = await directFetch(url, { headers: { Referer: "https://finance.sina.com.cn/" }, signal: AbortSignal.timeout(7000) });
    if (!res.ok) throw Error("历史行情 HTTP " + res.status);
    return res;
  };
  const quote = await get("https://hq.sinajs.cn/list=" + symbol);
  const text = new TextDecoder("gb18030").decode(await quote.arrayBuffer());
  const candles = await get("https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol="
    + symbol + "&scale=240&ma=no&datalen=50");
  return reconcileCandles(symbol, through, text, await candles.json());
}

export async function refreshEventPrices(sessions: Point[]) {
  const today = beijingDate(Date.now()), through = sessions.at(-1)!.date;
  const [old, rows] = await Promise.all([eventPrices.read(), publishedMarketEvents(eventStart(today), today)]);
  if (old && old.through > through) throw Error("个股观察交易日倒退");
  const stocks: EventPrices["stocks"] = {};
  const needed = requiredEventPrices(rows, sessions);
  let missed = 0;
  let tencentAvailable = true;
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
        const symbol = (code.startsWith("6") ? "sh" : code.startsWith("9") ? "bj" : "sz") + code;
        if (tencentAvailable) fresh = await dailyClose(symbol, through).catch((err: unknown) => {
          if (err instanceof Error && err.message === "行情 HTTP 501") tencentAvailable = false;
          return null;
        });
        fresh ??= await sinaClose(symbol, through).catch(() => null);
      }
      if (fresh) {
        // Ticker codes are already verified by decodeHistory/decodeCloses/reconcileCandles,
        // so accept stock renames (e.g. ST / *ST transitions) instead of freezing history.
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
