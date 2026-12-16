import { execFile } from "node:child_process";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { config } from "@aihot/backend/config";
import { moduleSnapshot } from "@aihot/backend/publication/module-snapshot";
import { addDays, beijingDate, beijingTime, beijingWeekday, isValidDate } from "@aihot/contracts/time";
import { pilots } from "../broadcast.ts";
import { marketSchema, weightsSchema, type Market, type Weights } from "./broadcast-model.ts";
import { valuationRank } from "../valuation.ts";

export const marketStore = moduleSnapshot<Market>("stock-broadcast-market", (v) => marketSchema.parse(v));
export const weightStore = moduleSnapshot<Weights>("stock-broadcast-weights", (v) => weightsSchema.parse(v));
export const emptyMarket = (): Market => ({ bars: {}, ranks: {} });

export function tradingBars(payload: unknown, code: string, today: string) {
  const rows = (payload as { data: { indexCode: string; tradeDate: string; open: number; close: number; tradingVol: number }[] }).data;
  const byDay = new Map<string, Market["bars"][string][number]>();
  for (const row of rows) {
    if (row.indexCode !== code) throw new Error("index code mismatch");
    const date = String(row.tradeDate).replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
    if (isValidDate(date) && date <= today && row.open > 0 && row.close > 0 && row.tradingVol > 0) {
      byDay.set(date, { date, open: row.open, close: row.close });
    }
  }
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function dailyPBRanks(payload: unknown, code: string, end: string) {
  const body = payload as { assetType: string; meta: { dataCode: string }; rows: { date: string; pb: number }[] };
  if (body.assetType !== "index" || body.meta.dataCode.split(".")[0] !== code) throw new Error("wrong PB code");
  const days = new Map<string, number>();
  for (const p of body.rows) {
    if (p.pb > 0 && Number.isFinite(p.pb) && isValidDate(p.date) && p.date <= end) days.set(p.date, p.pb);
  }
  const series = [...days].sort(([a], [b]) => a.localeCompare(b));
  const earliest = addDays(end, -410);
  const ranks: Record<string, number> = {};
  for (const [date, value] of series) {
    if (date < earliest) continue;
    const start = (Number(date.slice(0, 4)) - 10) + date.slice(4);
    let count = 0, below = 0, equal = 0;
    for (const [d, pb] of series) {
      if (d <= start) continue;
      if (d > date) break;
      count++;
      if (pb < value) below++;
      if (pb === value) equal++;
    }
    if (count >= 52) ranks[date] = valuationRank({ count, equal, below }, "PB");
  }
  return ranks;
}

async function get(url: string) {
  const res = await directFetch(url, { signal: AbortSignal.timeout(18000) });
  if (!res.ok) throw new Error(new URL(url).hostname + " HTTP " + res.status);
  return res;
}

async function monthly(code: string, date: string) {
  const executable = path.join(config.dataDir, "stock-weights-venv", "bin", "python3");
  const script = fileURLToPath(new URL("../scripts/broadcast-weights.py", import.meta.url));
  const res = await get("https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/closeweight/" + code + "closeweight.xls");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 2_000_000) throw new Error("unexpected spreadsheet size");
  const parsed = await new Promise<string>((resolve, reject) => {
    const child = execFile(executable, ["-I", script, code], { timeout: 12000 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on("error", reject);
    child.stdin?.end(buf);
  });
  return weightsSchema.parse({ [code]: [{ ...JSON.parse(parsed), recorded: date }] })[code][0];
}

export async function refreshBroadcastMarket() {
  const now = Date.now();
  const today = beijingDate(now);
  const last = beijingTime(now) < "16:00" ? addDays(today, -1) : today;
  const close = beijingWeekday(last) === "星期日" ? addDays(last, -2) : beijingWeekday(last) === "星期六" ? addDays(last, -1) : last;
  const market = await marketStore.read() ?? emptyMarket();
  const weights = await weightStore.read() ?? {};
  const failures: string[] = [];
  const collect = async (source: string, codes: string[], work: (code: string) => Promise<void>) => {
    for (const code of codes) {
      try { await work(code); }
      catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failures.push(source + " " + code);
        console.warn("[stock/broadcast]", source, code, message.slice(0, 150));
        if (/HTTP (403|429)/.test(message)) break;
      }
      await pause(2600);
    }
  };
  const prices = collect("CSI", ["000985", ...pilots], async (code) => {
    const current = market.bars[code] ?? [];
    const lastDay = current.at(-1)?.date;
    if (lastDay && lastDay >= close) return;
    const start = addDays(lastDay ?? close, lastDay ? -8 : -410);
    const url = "https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode=" + code +
      "&startDate=" + start.replaceAll("-", "") + "&endDate=" + close.replaceAll("-", "");
    const incoming = tradingBars(await (await get(url)).json(), code, close);
    if (!incoming.length) throw new Error("no bars");
    market.bars[code] = [...new Map([...current, ...incoming].map((r) => [r.date, r])).values()]
      .filter((r) => r.date >= addDays(close, -420)).sort((a, b) => a.date.localeCompare(b.date));
  });
  const ratios = collect("FundDB", pilots, async (code) => {
    const ranks = market.ranks[code] ?? {};
    if (ranks[close] !== undefined) return;
    const id = code.startsWith("399") ? "sz." + code : code;
    const res = await get("https://www.baijiu-agent.cn/api/valuation/history?code=" + id + "&type=index");
    const values = dailyPBRanks(await res.json(), code, close);
    if (Object.keys(values).length === 0) throw new Error("no daily PB");
    market.ranks[code] = { ...ranks, ...values };
  });
  const files = collect("weights", pilots, async (code) => {
    const series = weights[code] ?? [];
    if (series.at(-1)?.date.slice(0, 7) === addDays(today.slice(0, 8) + "01", -1).slice(0, 7)) return;
    const next = await monthly(code, today);
    if (next.date <= today && (!series.length || next.date > series.at(-1)!.date)) weights[code] = [...series, next].slice(-18);
  });
  await Promise.all([prices, ratios, files]);
  await marketStore.publish(market);
  await weightStore.publish(weights);
  return { failures };
}
