import { setTimeout as pause } from "node:timers/promises";
import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { load } from "cheerio";
import { z } from "zod";
import { addDays, beijingDate } from "@aihot/contracts/time";
import { moduleSnapshot } from "@aihot/backend/publication/module-snapshot";
import { benchmark, csiLink, valuationRank, type Metric, type Reading, type Reference, type Snapshot } from "../valuation.ts";
import { emFetchJson } from "./em-client.ts";
import data from "./valuation-universe.json" with { type: "json" };

export const universe = data as Reference[];
const schema = z.object({
  checked: z.iso.datetime(),
  yields: z.object({ date: z.iso.date(), cn: z.number(), us: z.number() }).optional(),
  readings: z.record(z.string(), z.object({
    date: z.iso.date(), value: z.number().positive(), rank: z.number().min(0).max(100),
    count: z.number().int().positive().optional(), start: z.iso.date().optional(),
  })),
  missed: z.array(z.string()),
});
const publication = moduleSnapshot<Snapshot>("stock-valuation", (raw) => schema.parse(raw));

export async function valuationPage() {
  return { today: beijingDate(Date.now()), universe, snapshot: await publication.view() };
}

type Point = { date: string; value: number };
const validDay = z.iso.date();
function iso(date: string) {
  return date.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
}

export function summarize(points: Point[], metric: Metric, asOf: string) {
  const days = new Map<string, number>();
  for (const { date, value } of points) {
    if (date > asOf || !validDay.safeParse(date).success) continue;
    days.set(date, value);
  }
  const dates = [...days.keys()].sort();
  const date = dates.at(-1);
  if (!date) return null;
  const value = days.get(date)!;
  const valid = (v: number) => Number.isFinite(v) && v > 0;
  // A missing/nonpositive last value cannot silently become yesterday's signal.
  if (!valid(value)) return null;
  const cutoff = String(Number(date.slice(0, 4)) - 10) + date.slice(4);
  const history = dates.filter((d) => d > cutoff && valid(days.get(d)!));
  if (history.length < 52) return null;
  const count = history.length;
  const below = history.filter((d) => days.get(d)! < value).length;
  const equal = history.filter((d) => days.get(d) === value).length;
  return { date, start: history[0], count, value, below, equal, rank: valuationRank({ count, below, equal }, metric) };
}

function reading(points: Point[], metric: Metric, asOf: string): Reading | null {
  const row = summarize(points, metric, asOf);
  if (!row) return null;
  const { date, start, count, value, rank } = row;
  return { date, start, count, value, rank };
}

async function get(url: string, body?: URLSearchParams) {
  const res = await directFetch(url, { method: body ? "POST" : "GET", body, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(new URL(url).hostname + " HTTP " + res.status);
  return res;
}

export async function csiHistory(code: string, asOf = benchmark) {
  // Read a small buffer for non-trading days; rank from the last observation.
  const url = new URL(csiLink(code, asOf));
  const from = iso(url.searchParams.get("startDate")!);
  url.searchParams.set("startDate", addDays(from, -15).replaceAll("-", ""));
  const res = await get(url.href);
  const payload = await res.json() as { data: { tradeDate: string; indexCode: string; peg: number }[] };
  return payload.data.filter((d) => d.indexCode === code).map((d) => ({ date: iso(d.tradeDate), value: d.peg }));
}

export function weeklySeries(text: string) {
  return text.split("|").map((entry) => {
    const [date, value] = entry.split(",");
    return { date: iso(date), value: Number(value) };
  });
}

// Use the dated series throughout: the vendor's updateDate may be a weekend.
async function weekly(rows: Reference[], today: string, put: Put) {
  for (let i = 0; i < rows.length; i += 10) {
    if (i) await pause(550);
    const batch = rows.slice(i, i + 10);
    const body = new URLSearchParams({
      key: "INDEX_DATA_V2", codes: batch.map((row) => row.key).join(","), fields: "peBar,pbBar,didHis",
    });
    const res = await get("https://m.stock.pingan.com/omm/v2/http/mop/vault/query", body);
    const data = await res.json() as { rows: Record<string, string>[] };
    for (const row of batch) {
      const fields = data.rows.find((v) => v.code === row.key);
      const column = { PE: "peBar", PB: "pbBar", DY: "didHis", PS: "" }[row.metric];
      const raw = fields?.[column];
      if (raw) put(row, reading(weeklySeries(raw), row.metric, today));
    }
  }
}

export function parsePercentiles(html: string, rows: Reference[], put: Put) {
  const $ = load(html);
  const columns = $("table").first().find("tr").first().find("th").map((_, x) => $(x).text().trim()).get();
  for (const row of rows) {
    const tr = $("#idx-" + row.code);
    if (tr.find("a").first().attr("href") !== "/index/" + row.key + "/") continue;
    const cells = tr.find("td");
    const field = (column: string) => {
      const index = columns.indexOf(column);
      return index < 0 ? undefined : cells.eq(index).attr("data-v");
    };
    const date = field("数据日");
    const value = Number(field(row.metric));
    const raw = field(row.metric + " 分位");
    const rank = Number(raw);
    if (date && raw?.trim() && value > 0 && Number.isFinite(value) && rank >= 0 && rank <= 100) {
      put(row, { value, rank, date });
    }
  }
}

// WorldPEratio labels each month by its first day. The last point is an
// estimate as of the date in the text, not a reading on the first of the month.
export function monthlyProxy(html: string, today: string) {
  const stamp = html.match(/calculated on (?:the )?<b>(\d{1,2} [a-z]+ \d{4})<\/b>/i)?.[1];
  if (!stamp) return null;
  const time = Date.parse(stamp + " UTC");
  if (!Number.isFinite(time)) return null;
  const date = new Date(time).toISOString().slice(0, 10);
  const series = html.match(/\bdetailPE_data\s*=\s*\[(.*?)\];/s)?.[1] ?? "";
  const points = Array.from(series.matchAll(/Date\.UTC\((\d+),\s*(\d+),\s*1\),\s*([.\d]+)/g), (m) => ({
    date: m[1] + "-" + String(Number(m[2]) + 1).padStart(2, "0") + "-01", value: Number(m[3]),
  }));
  const last = points.at(-1);
  if (!last || !last.date.startsWith(date.slice(0, 7)) || date > today) return null;
  last.date = date;
  return reading(points, "PE", date);
}

type TreasuryRow = { SOLAR_DATE: string; EMM00166466: number | null; EMG00001310: number | null };

// Keep China and US on a common date even when their market holidays differ.
export function treasuryPair(rows: TreasuryRow[], asOf: string) {
  for (const { SOLAR_DATE, EMM00166466: cn, EMG00001310: us } of rows) {
    const date = SOLAR_DATE?.slice(0, 10);
    if (validDay.safeParse(date).success && date <= asOf && typeof cn === "number" && typeof us === "number") {
      return { date, cn, us };
    }
  }
}

async function latestYields(today: string) {
  const url = "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_TREASURYYIELD" +
    "&columns=SOLAR_DATE,EMM00166466,EMG00001310&pageNumber=1&pageSize=30&sortColumns=SOLAR_DATE&sortTypes=-1&source=WEB&client=WEB";
  const data = await emFetchJson<{ result: { data: TreasuryRow[] } }>(url, { referer: "https://data.eastmoney.com/" });
  return treasuryPair(data.result.data, today);
}

// Public history may reject bursts. Limit requests to one at a time, and
// stop the whole source on refusal. A closing price is final for the weekend.
async function dailyCsi(today: string, previous: Snapshot | null, put: Put) {
  const weekday = new Date(today).getUTCDay();
  const latest = weekday === 0 ? addDays(today, -2) : weekday === 6 ? addDays(today, -1) : today;
  let sent = false;
  for (const row of universe.filter((r) => r.source === "csi")) {
    const prior = previous?.readings[row.code];
    if (prior?.date === latest) {
      put(row, prior);
      continue;
    }
    if (sent) await pause(2500);
    sent = true;
    put(row, reading(await csiHistory(row.code, today), row.metric, today));
  }
}

type Put = (row: Reference, value: Reading | null) => void;
export async function refreshValuations() {
  const today = beijingDate(Date.now());
  const previous = await publication.read();
  const readings: Snapshot["readings"] = { ...previous?.readings };
  const pending = new Set(universe.filter((row) => row.source !== "none").map((row) => row.code));
  const put: Put = ({ code }, value) => {
    if (!value || !validDay.safeParse(value.date).success || value.date > today || value.date < (readings[code]?.date ?? "")) return;
    readings[code] = value;
    pending.delete(code);
  };
  let yields = previous?.yields;
  const jobs = [
    latestYields(today).then((rates) => {
      if (rates && rates.date >= (yields?.date ?? "")) yields = rates;
    }),
    get("https://baifenwei.com/indices/").then(async (res) =>
      parsePercentiles(await res.text(), universe.filter((row) => row.source === "bfw"), put)),
    weekly(universe.filter((row) => row.source === "pingan"), today, put),
    dailyCsi(today, previous, put),
    ...universe.filter((row) => row.source === "proxy").map(async (row, i) => {
      await pause(950 * i);
      const res = await get("https://worldperatio.com/index/" + row.key + "/");
      put(row, monthlyProxy(await res.text(), today));
    }),
  ];
  const results = await Promise.allSettled(jobs);
  for (const result of results) {
    if (result.status === "rejected") console.warn("[stock/valuation]", result.reason?.message);
  }
  const missed = [...pending];
  await publication.publish({ checked: new Date().toISOString(), readings, missed, yields });
  if (missed.length) console.warn("[stock/valuation] unavailable:", missed.join(","));
  return { available: Object.keys(readings).length, missed, yieldDate: yields?.date };
}
