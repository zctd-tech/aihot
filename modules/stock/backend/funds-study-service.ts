import { load } from "cheerio";
import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { z } from "zod";
import { addDays, beijingDate } from "@aihot/contracts/time";
import { moduleSnapshot } from "@aihot/backend/publication/module-snapshot";
import { publishedStudyEpisodes } from "@aihot/backend/publication/stock-broadcast";
import { emFetchJson, emFetchText, isEmHostInCooldown } from "./em-client.ts";
import type { Point } from "./funds-model.ts";
import {
  freezeEpisodes, requiredPrices, studyReport, studySchema, studySessions,
  type Bars, type Board, type StudyLedger,
} from "./funds-study.ts";

const directory = "https://data.eastmoney.com/bkzj/";
const feed = "push2his.eastmoney.com";
const referer = "https://data.eastmoney.com/";
export const studyPublication = moduleSnapshot<StudyLedger>("stock-funds-study", raw => studySchema.parse(raw));

export async function publishedStudy() {
  const ledger = await studyPublication.read();
  return ledger && studyReport(ledger);
}

export function boardDirectory(html: string): Board[] {
  const $ = load(html);
  const names = new Map<string,string>();
  for (const a of $('a[href^="/bkzj/BK"]').toArray()) {
    const code = $(a).attr("href")?.match(/^\/bkzj\/(BK\d{4,6})\.html$/)?.[1];
    const name = $(a).text().trim();
    if (!code || !name) continue;
    if (names.has(code) && names.get(code) !== name) throw Error("板块代码冲突");
    names.set(code, name);
  }
  return [...names].map(([code,name]) => ({ code, name }));
}

export function decodeHistory(raw: unknown, board: Board, through: string): Bars {
  const { data } = z.object({ data: z.object({
    code: z.literal(board.code), name: z.literal(board.name), klines: z.array(z.string()).min(1),
  }) }).parse(raw);
  const bars: Bars = {};
  for (const line of data.klines) {
    // f51 date, f52 main net (yuan), f55/f56 large/extra-large net, f62 closing level.
    const fields = line.split(",");
    const [date, main, , , large, extra, level] = fields;
    if (fields.length !== 8 || !z.iso.date().safeParse(date).success || bars[date]) throw Error("板块日线格式异常");
    if (date > through || !(Number(level) > 0) || !Number.isFinite(+level)) continue;
    const reconciled = [main, large, extra].every(v => v.trim() && Number.isFinite(+v))
      && Math.abs(+main - +large - +extra) <= Math.max(10000, Math.abs(+main) * 0.002);
    bars[date] = { close: +level, net: reconciled ? +main / 1e8 : null };
  }
  return bars;
}

async function history(board: Board, through: string) {
  const url = "https://" + feed + "/api/qt/stock/fflow/daykline/get?lmt=80&klt=101&secid=90."
    + board.code + "&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f62,f65";
  return decodeHistory(await emFetchJson(url, { referer }), board, through);
}

export async function studyMarket(calendar: Point[]) {
  const through = calendar.at(-1)!.date;
  const url = "https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode=000300&startDate="
    + addDays(through, -680).replaceAll("-", "") + "&endDate=" + through.replaceAll("-", "");
  const res = await directFetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw Error("中证指数 HTTP " + res.status);
  const rows = z.object({ data: z.array(z.object({
    indexCode: z.literal("000300"), tradeDate: z.string(), close: z.number().positive(), peg: z.number().nullable(),
  })).min(252) }).parse(await res.json()).data;
  const index = rows.map(d => ({
    date: z.iso.date().parse(d.tradeDate.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3")),
    close: d.close, pe: d.peg ?? 0,
  }));
  if (index.some((d,i) => d.date > through || (i && index[i-1].date >= d.date))
    || calendar.some((d,i) => {
      const official = index.at(i-calendar.length)!;
      return official.date !== d.date || Math.abs(official.close - d.close) > 0.02;
    })) throw Error("沪深 300 交易日或点位未对齐");
  const treasury = await emFetchJson<{result: {data: Array<{SOLAR_DATE: string; EMM00166466: number | null}>}}>(
    "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_TREASURYYIELD&columns=SOLAR_DATE,EMM00166466"
    + "&pageNumber=1&pageSize=500&sortColumns=SOLAR_DATE&sortTypes=-1&source=WEB&client=WEB", { referer });
  const yields = new Map<string, number>();
  for (const d of treasury.result.data) {
    if (d.EMM00166466 != null && Number.isFinite(d.EMM00166466)) yields.set(d.SOLAR_DATE.slice(0,10), d.EMM00166466);
  }
  return studySessions(index, yields);
}

export async function refreshStudy(calendar: Point[]) {
  const today = beijingDate(Date.now());
  const through = calendar.at(-1)!.date;
  const cutoff = addDays(today, -179);
  const [old, fresh] = await Promise.all([studyPublication.read(), publishedStudyEpisodes(cutoff, today)]);
  if (!fresh.length) return;
  const last = old?.sessions.at(-1)?.date;
  if (last && last > through) throw Error("回测交易日倒退");
  const known = new Set(old?.episodes.filter(e => e.timely).map(e => e.date));
  const newLabels = fresh.some(e => e.timely && !known.has(e.date));
  const prior = new Map(old?.sessions.map(s => [s.date, s]));
  const index = old && last === through && old.sessions.every(d => d.context) ? old.sessions : await studyMarket(calendar);
  const start = index.findLastIndex(d => d.date <= fresh[0].date);
  if (start < 0) throw Error("历史行情不足");
  const sessions = index.slice(start).map(d => prior.get(d.date)?.context ? prior.get(d.date)! : d);
  if (!sessions.at(-1)?.context) throw Error("未取得完整的 250 日股债利差基准");
  const boards = newLabels ? boardDirectory(await emFetchText(directory, { referer })) : [];
  if (newLabels && boards.length < 100) throw Error("板块目录不完整");
  const episodes = freezeEpisodes(fresh, old?.episodes ?? [], boards);
  const needed = requiredPrices(episodes, sessions);
  const prices: Record<string,Bars> = {};
  let missed = 0;
  // Only refresh active windows. Retain the first valid close and flow for each date.
  for (const [code, { name, days }] of needed) {
    const bars: Bars = {};
    const prev = old?.prices[code] ?? {};
    for (const day of days) if (prev[day]) bars[day] = prev[day];
    prices[code] = bars;
    const absent = [...days].filter(d => bars[d]?.net == null);
    if (!absent.length) continue;
    if (isEmHostInCooldown(feed)) { missed++; continue; }
    try {
      const latest = await history({code, name}, through);
      for (const day of absent) {
        if (latest[day] && (!bars[day] || bars[day].close === latest[day].close)) bars[day] = latest[day];
      }
      if (absent.some(day => bars[day]?.net == null)) missed++;
    } catch {
      missed++;
    }
  }
  await studyPublication.publish({ checked: new Date().toISOString(), episodes, sessions, prices, missed });
  return { through, boards: needed.size, missed };
}
