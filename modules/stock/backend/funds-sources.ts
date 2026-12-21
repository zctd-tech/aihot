import { setTimeout as wait } from "node:timers/promises";
import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { load } from "cheerio";
import { z } from "zod";
import { addDays } from "@aihot/contracts/time";
import { emFetchJson } from "./em-client.ts";
import { isConfirmedTradingDay } from "./trading-calendar.ts";
import {
  basket, basisRate, distributionOf, shareChanges, volumeRatio, type Derivative, type Point, type StockRow,
} from "./funds-model.ts";

const RETRYABLE_STATUS = new Set([429, 500, 501, 502, 503, 504]);

async function get(url: string, ref?: string, retries = 2) {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await wait(attempt * 600);
    try {
      const response = await directFetch(url, {
        headers: { Referer: ref ?? new URL(url).origin + "/", "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/136.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(12000),
      });
      if (response.ok) return response;
      lastError = Error(new URL(url).host + " HTTP " + response.status);
      if (!RETRYABLE_STATUS.has(response.status)) throw lastError;
    } catch (error) {
      if (error === lastError) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

function numeric(x: unknown) {
  if ((typeof x !== "string" && typeof x !== "number") || String(x).trim() === "" || !Number.isFinite(Number(x))) {
    throw Error("缺少有效数值");
  }
  return Number(x);
}

async function tencentIndexDays(code: string, n: number, through: string) {
  const url = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=" + code + ",day,,," + n + ",qfq";
  const raw = (await (await get(url)).json() as { data: Record<string, { day: string[][] }> }).data[code].day;
  const rows = raw.filter(r => r[0] <= through).map(r => ({
    date: z.iso.date().parse(r[0]), close: numeric(r[2]), volume: numeric(r[5]),
  }));
  if (rows.length < 6 || rows.some((r, i) => r.close <= 0 || (i > 0 && r.date <= rows[i-1].date))) throw Error("指数日线不完整");
  return rows;
}

async function sinaIndexDays(code: string, n: number, through: string) {
  const url = "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol="
    + code + "&scale=240&ma=no&datalen=" + Math.max(n, 10);
  const raw = await (await get(url, sina)).json() as Array<{ day: string; close: string; volume: string }>;
  const rows = raw.filter(r => r.day <= through).map(r => ({
    date: z.iso.date().parse(r.day), close: numeric(r.close), volume: numeric(r.volume),
  }));
  if (rows.length < 6 || rows.some((r, i) => r.close <= 0 || (i > 0 && r.date <= rows[i-1].date))) throw Error("指数日线不完整");
  return rows;
}

export async function indexDays(code: string, n: number, through: string) {
  try {
    return await tencentIndexDays(code, n, through);
  } catch (err) {
    if (/^(sh|sz)\d{6}$/.test(code)) {
      return await sinaIndexDays(code, n, through);
    }
    throw err;
  }
}

export async function indexVolume(days: Point[]) {
  const date = days.at(-1)!.date;
  let sh: Array<{ date: string; close: number; volume: number }>;
  let sz: Array<{ date: string; close: number; volume: number }>;
  try {
    sh = await tencentIndexDays("sh000001", 10, date);
    sz = await tencentIndexDays("sz399001", 10, date);
  } catch {
    // Keep both exchanges on the same source so volume units (shares vs lots) match.
    sh = await sinaIndexDays("sh000001", 10, date);
    sz = await sinaIndexDays("sz399001", 10, date);
  }
  const volumes = days.slice(-6).map(d => [sh, sz].reduce((sum, arr) => sum + (arr.find(b => b.date === d.date)?.volume ?? NaN), 0));
  const ratio = volumeRatio(volumes);
  if (!ratio) throw Error("成交量日期不齐");
  return { date, ratio };
}

export async function hangSeng(today: string) {
  const days = await indexDays("hkHSI", 9, today);
  const {date, close} = days.at(-1)!;
  return { date, close, pct: (close / days.at(-2)!.close - 1) * 100, five: (close / days.at(-6)!.close - 1) * 100 };
}

const sina = "https://finance.sina.com.cn/";
async function quotes() {
  const res = await get("https://hq.sinajs.cn/list=sh000300,fx_susdcnh", sina);
  const text = new TextDecoder("gb18030").decode(await res.arrayBuffer());
  const fields = (name: string) => text.split("hq_str_" + name + '="')[1]?.split('"')[0].split(",") ?? [];
  return { index: fields("sh000300"), fx: fields("fx_susdcnh") };
}
export async function currency(today: string) {
  const { fx } = await quotes();
  if (!fx[17] || fx[17] > today) throw Error("汇率无日期");
  return { date: fx[17], last: numeric(fx[8]) };
}

// The paginated list has only a clock. Require a dated closing quote at both ends.
export async function marketClose(session: Point) {
  const check = async () => {
    const { index } = await quotes();
    if (index[30] !== session.date || index[31] < "15:00" || Math.abs(numeric(index[3]) - session.close) > 0.01) {
      throw Error("沪深300收盘日或点位不一致");
    }
  };
  await check();
  const url = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNode";
  const count = Number(await (await get(url + "StockCount?node=hs_a", sina)).json());
  if (!Number.isInteger(count) || count < 4000 || count > 10000) throw Error("全 A 股样本规模异常");
  const rows: StockRow[] = [];
  for (let page = 1; page <= Math.ceil(count / 100); page++) {
    await wait(440);
    const res = await get(url + "Data?page=" + page + "&num=100&sort=symbol&asc=1&node=hs_a", sina);
    const batch = await res.json() as StockRow[];
    if (batch.length !== Math.min(100, count - rows.length)) throw Error("全市场分页不全 " + page);
    rows.push(...batch);
  }
  await check();
  return distributionOf(rows, count, session.date);
}

export async function repurchase(today: string) {
  const res = await get("https://www.chinamoney.com.cn/r/cms/www/chinamoney/data/currency/prr-md.json");
  const raw = await res.json() as { data: { showDateCN: string }; records: { productCode: string; date: string; weightedRate: string }[] };
  const date = raw.data.showDateCN.slice(0, 10);
  if (date > today) throw Error("回购利率日期异常");
  const rate = (code: string) => numeric(raw.records.find(r => r.productCode === code && r.date === date.slice(2))?.weightedRate);
  return { date, dr001: rate("DR001"), dr007: rate("DR007") };
}

const policy = "https://www.pbc.gov.cn/zhengcehuobisi/125207/125213/125431/125475/";
export function parseOperation(html: string) {
  const $ = load(html);
  const text = $("body").text();
  const date = text.match(/20\d\d-\d\d-\d\d\s+\d\d:\d\d/)?.[0].slice(0, 10);
  let overnight: number | null = null, week: number | null = null;
  $("tr").each((_, tr) => {
    const cells = $(tr).children("td").map((__, td) => $(td).text().replace(/\s/g, "")).get();
    if (!/^\d+(\.\d+)?[%％]$/.test(cells[1] ?? "")) return;
    if (cells[0] === "隔夜" || cells[0] === "1天") overnight = Number(cells[1].slice(0, -1));
    if (cells[0] === "7天") week = Number(cells[1].slice(0, -1));
  });
  if (!date || (overnight === null && week === null)) throw Error("未找到同期限逆回购操作");
  return { date, overnight: overnight as number | null, week: week as number | null };
}

export async function latestOperation(today: string) {
  const $ = load(await (await get(policy + "index.html")).text());
  const paths = $("a[href]").filter((_, el) => $(el).text().includes("公开市场业务交易公告"))
    .map((_, el) => new URL($(el).attr("href")!, policy).href).get();
  const url = paths.find(href => href.startsWith(policy) && /\/\d{12,}\/index.html$/.test(href));
  if (!url) throw Error("无公开市场业务公告");
  const op = parseOperation(await (await get(url)).text());
  if (op.date > today) throw Error("公告日期异常");
  return { ...op, url };
}

export async function certificate(date: string) {
  const url = "https://www.amac.org.cn/portal/dataIndex/chinabond/findChinaBondYieldCurvesByTypeAndType?codes=CB001801&date=" + date + "&coordinateType=1&curveType=1";
  const res = await get(url, "https://www.amac.org.cn/sjtj/fwjgxxjcp/zzjrgzzx/");
  type Quote = { curveEncoding: string; date: string; toClaimPeriod: string; yieldRate: string };
  const raw = await res.json() as { data: { data: { chinaBoundVOS: Record<string, Quote[]> } } };
  const row = Object.values(raw.data.data.chinaBoundVOS).flat().find(r =>
    r.curveEncoding === "CB001801" && r.date === date && Number(r.toClaimPeriod) === 1);
  return { date, value: numeric(row?.yieldRate) };
}

async function em<T>(report: string, cols: string, sort: string, filter = "") {
  const params = new URLSearchParams({ reportName: report, columns: cols, pageSize: "500", pageNumber: "1",
    sortColumns: sort, sortTypes: "-1", source: "WEB", client: "WEB" });
  if (filter) params.set("filter", filter);
  const data = await emFetchJson<{ result: { data: T[]; pages: number } }>(
    "https://datacenter-web.eastmoney.com/api/data/v1/get?" + params, { referer: "https://data.eastmoney.com/" });
  if (data.result?.pages !== 1 || !data.result.data.length) throw Error("未获取完整的 " + report);
  return data.result.data;
}

export async function annualGdp(today: string) {
  type Row = { REPORT_DATE: string; DOMESTICL_PRODUCT_BASE: number };
  const rows = await em<Row>("RPT_ECONOMY_GDP", "REPORT_DATE,DOMESTICL_PRODUCT_BASE", "REPORT_DATE");
  const last = rows.find(r => r.REPORT_DATE.slice(5, 7) === "12" && r.REPORT_DATE.slice(0, 10) < today);
  if (!last) throw Error("未取得上年 GDP");
  return { year: Number(last.REPORT_DATE.slice(0, 4)), value: numeric(last.DOMESTICL_PRODUCT_BASE) };
}

// Compare completed regular reports only. Exclude interim investor lists and partial quarters.
export function reportedQuarters(today: string) {
  const year = Number(today.slice(0, 4)), month = Number(today.slice(5, 7));
  if (month < 5) return [year - 1 + "-09-30", year - 1 + "-06-30"];
  if (month < 9) return [year + "-03-31", year - 1 + "-12-31"];
  if (month < 11) return [year + "-06-30", year + "-03-31"];
  return [year + "-09-30", year + "-06-30"];
}

export async function positions(today: string) {
  const names = ["中央汇金投资有限责任公司", "中央汇金资产管理有限责任公司", "中国证券金融股份有限公司"];
  const [date, prevDate] = reportedQuarters(today);
  type Row = { HOLDER_NAME: string; END_DATE: string; SECURITY_CODE: string; HOLDER_MARKET_CAP: number; NOTICE_DATE: string; HOLD_NUM: number };
  const known: Row[] = [];
  for (const day of [date, prevDate]) {
    const filter = '(HOLDER_NAME in ("' + names.join('","') + '"))(END_DATE=' + "'" + day + "')";
    const raw = await em<Row>("RPT_F10_EH_FREEHOLDERS", "END_DATE,HOLDER_NAME,HOLD_NUM,HOLDER_MARKET_CAP,SECURITY_CODE,NOTICE_DATE", "END_DATE", filter);
    known.push(...raw.filter(r => r.END_DATE.startsWith(day) && r.NOTICE_DATE && r.NOTICE_DATE.slice(0, 10) <= today && /^(0|3|6|9)\d{5}$/.test(r.SECURITY_CODE)));
  }
  const current = known.filter(r => r.END_DATE.startsWith(date));
  const rows = names.map(name => {
    const now = current.filter(r => r.HOLDER_NAME === name);
    const old = new Map(known.filter(r => r.HOLDER_NAME === name && r.END_DATE.startsWith(prevDate)).map(r => [r.SECURITY_CODE, r.HOLD_NUM]));
    if (!now.length || !old.size) throw Error("流通股东样本不足");
    const common = now.filter(r => old.has(r.SECURITY_CODE));
    return { name, stocks: now.length, value: now.reduce((s, r) => s + numeric(r.HOLDER_MARKET_CAP), 0) / 1e8,
      common: common.length, added: common.filter(r => r.HOLD_NUM > old.get(r.SECURITY_CODE)!).length,
      reduced: common.filter(r => r.HOLD_NUM < old.get(r.SECURITY_CODE)!).length };
  });
  return { date, prevDate, rows, disclosed: current.map(r => r.NOTICE_DATE.slice(0, 10)).sort().at(-1)! };
}

async function shares(date: string) {
  const url = "https://query.sse.com.cn/commonQuery.do?isPagination=false&sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE=" + date;
  const res = await get(url, "https://www.sse.com.cn/");
  type Row = { STAT_DATE: string; SEC_CODE: string; SEC_NAME: string; TOT_VOL: string };
  const data = (await res.json() as { result: Row[] }).result;
  return new Map(data.filter(r => r.STAT_DATE === date && basket.includes(r.SEC_CODE))
    .map(r => [r.SEC_CODE, { name: r.SEC_NAME, value: numeric(r.TOT_VOL) }]));
}
export async function etfFlow(date: string, prevDate: string) {
  const prev = await shares(prevDate);
  await wait(450);
  const current = await shares(date);
  return { date, prevDate, ...shareChanges(basket.map(code => ({
    code, name: current.get(code)?.name ?? "", shares: current.get(code)?.value ?? 0, prev: prev.get(code)?.value ?? 0,
  }))) };
}

export function parseCffex(xml: string, date: string) {
  const $ = load(xml, { xmlMode: true });
  const contracts: { symbol: string; close: number }[] = [];
  let calls = 0, puts = 0;
  $("dailydata").each((_, row) => {
    const field = (k: string) => $(row).children(k).text().trim();
    if (field("tradingday") !== date.replaceAll("-", "")) return;
    const symbol = field("instrumentid");
    if (/^IF\d{4}$/.test(symbol)) contracts.push({ symbol, close: numeric(field("closeprice")) });
    if (/^IO\d{4}-[PC]-\d+$/.test(symbol)) {
      if (symbol[7] === "C") calls += numeric(field("volume"));
      else puts += numeric(field("volume"));
    }
  });
  if (!contracts.length || !(puts + calls)) throw Error("无当日 IF / IO");
  return { contracts: contracts.sort((a, b) => a.symbol.localeCompare(b.symbol)), puts, calls };
}

// Third Friday, postponed on exchange holidays. Never annualize from a zero-day contract.
export async function derivative({date, close: spot}: Point): Promise<Derivative> {
  const url = "http://www.cffex.com.cn/sj/hqsj/rtj/" + date.slice(0, 7).replace("-", "") + "/" + date.slice(8) + "/index.xml";
  const { contracts, puts, calls } = parseCffex(await (await get(url)).text(), date);
  for (const { symbol, close } of contracts) {
    const mid = "20" + symbol.slice(2, 4) + "-" + symbol.slice(4) + "-15";
    const third = addDays(mid, (5 - new Date(mid).getUTCDay() + 7) % 7);
    for (let i = 0; i < 15; i++) {
      const expiry = addDays(third, i);
      let open = await isConfirmedTradingDay(expiry);
      if (open === null) {
        // SZSE may not publish next year's holiday calendar until late December; for future
        // contract expiries, fall back to weekday check (3rd Fridays never hit 01-01/05-01/10-01).
        if (expiry <= date) throw Error("无法验证交割日");
        const day = new Date(expiry + "T00:00:00Z").getUTCDay();
        open = day !== 0 && day !== 6 && !expiry.endsWith("-01-01");
        console.warn("[stock/funds] szse calendar missing for future expiry, using weekday fallback:", expiry);
      }
      if (!open) continue;
      const rate = basisRate(spot, close, date, expiry);
      if (rate) return { date, calls, puts, pcr: calls ? puts / calls : null, symbol, spot, close, expiry, ...rate };
      break;
    }
  }
  throw Error("未获得有效合约");
}
