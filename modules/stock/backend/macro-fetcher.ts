import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { addDays, beijingAt, beijingDate, beijingTime } from "@aihot/contracts/time";
import { emFetchJson } from "./em-client.ts";
import type {
  A50FuturesQuote,
  ChinaBondYieldSnapshot,
  CsiIndexValuationItem,
  LprSnapshot,
  MacroCalendarEvent,
  MacroRadarSnapshot,
} from "./types.ts";

/**
 * A 股早盘前瞻与复盘宏观视角层（移植自 a-stock-data §11.3 / §11.5 / §11.6 / §12.3 / §13.5）：
 * - §13.5 富时中国 A50 期指（新浪 hf_CHA50CFD，零封 IP，盘前/夜盘情绪风向标）
 * - §11.6 华尔街见闻全球宏观日历（重要度 ≥ 3 的中美/全球关键经济数据与议息事件）
 * - §11.3 中债国债收益率曲线（1Y/5Y/10Y/30Y 官方无风险利率锚）
 * - §11.5 东财 LPR 报价利率（1Y/5Y）
 * - §12.3 中证指数官方估值（沪深300 / 中证500 / 中证1000 / 中证A500 的 PE 与股息率，纯 TS 解析 BIFF8 .xls）
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const SINA_A50_URL = "https://hq.sinajs.cn/list=hf_CHA50CFD";
const WSCN_MACRO_URL = "https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas";
const CHINABOND_URL = "https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/historyQuery";
const EM_LPR_URL =
  "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_RATE&columns=TRADE_DATE,LPR1Y,LPR5Y&pageNumber=1&pageSize=10&sortColumns=TRADE_DATE&sortTypes=-1&source=WEB&client=WEB";

const CSI_INDEX_LIST: Array<{ code: string; name: string }> = [
  { code: "000300", name: "沪深300" },
  { code: "000905", name: "中证500" },
  { code: "000852", name: "中证1000" },
  { code: "000510", name: "中证A500" },
];

const A50_CACHE_MS = 20_000;
const CALENDAR_CACHE_MS = 30 * 60 * 1000;
const SLOW_MACRO_CACHE_MS = 6 * 60 * 60 * 1000;

interface SlowMacroCache {
  at: number;
  yieldCurve: ChinaBondYieldSnapshot | null;
  lpr: LprSnapshot | null;
  csiValuations: CsiIndexValuationItem[];
}

let a50Cache: { at: number; data: A50FuturesQuote | null } | null = null;
let calCache: { at: number; data: MacroCalendarEvent[] } | null = null;
let slowCache: SlowMacroCache | null = null;
let slowInFlight: Promise<SlowMacroCache> | null = null;

function toNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/,/g, "").trim();
  if (!s || s === "-" || s === "--") return null;
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

/** 解析新浪富时 A50 期指 `hq_str_hf_CHA50CFD` 文本（纯函数，便于单测）。 */
export function parseSinaA50Text(rawText: string): A50FuturesQuote | null {
  const m = rawText.match(/var\s+hq_str_hf_CHA50CFD="([^"]*)"/);
  if (!m?.[1]) return null;
  const fields = m[1].split(",");
  if (fields.length < 14) return null;
  const last = toNum(fields[0]);
  const preSettle = toNum(fields[7]);
  const open = toNum(fields[8]);
  const high = toNum(fields[4]);
  const low = toNum(fields[5]);
  if (last === null || last <= 0) return null;
  const changeAmt = preSettle && preSettle > 0 ? Number((last - preSettle).toFixed(2)) : 0;
  const changePct = preSettle && preSettle > 0 ? Number((((last - preSettle) / preSettle) * 100).toFixed(2)) : 0;
  return {
    symbol: "CHA50CFD",
    name: (fields[13] ?? "富时中国A50期指").trim() || "富时中国A50期指",
    last: Number(last.toFixed(2)),
    preSettle: preSettle !== null ? Number(preSettle.toFixed(2)) : last,
    open: open !== null ? Number(open.toFixed(2)) : last,
    high: high !== null ? Number(high.toFixed(2)) : last,
    low: low !== null ? Number(low.toFixed(2)) : last,
    changeAmt,
    changePct,
    datetime: `${(fields[12] ?? "").trim()} ${(fields[6] ?? "").trim()}`.trim(),
  };
}

/** 获取实时富时中国 A50 期指（新浪，20s 缓存，不封 IP）。 */
export async function fetchA50Futures(): Promise<A50FuturesQuote | null> {
  if (a50Cache && Date.now() - a50Cache.at < A50_CACHE_MS) {
    return a50Cache.data;
  }
  try {
    const res = await directFetch(SINA_A50_URL, {
      headers: { "User-Agent": UA, Referer: "https://finance.sina.com.cn/" },
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return a50Cache?.data ?? null;
    const buf = await res.arrayBuffer();
    const text = new TextDecoder("gbk").decode(buf);
    const parsed = parseSinaA50Text(text);
    if (parsed) a50Cache = { at: Date.now(), data: parsed };
    return parsed ?? a50Cache?.data ?? null;
  } catch {
    return a50Cache?.data ?? null;
  }
}

/** 解析中债国债收益率 HTML 表格（纯函数，便于单测）。 */
export function parseChinaBondHtml(html: string): ChinaBondYieldSnapshot | null {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, "");
  const tables = cleaned.split("<table");
  if (tables.length < 3) return null;
  const lastTable = tables[tables.length - 1]!;
  const trMatches = [...lastTable.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
  const rows: string[][] = [];
  for (const m of trMatches) {
    const cells = [...m[1]!.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) =>
      c[1]!.replace(/<[^>]+>|\s+/g, "").trim(),
    );
    if (cells.length >= 10) rows.push(cells);
  }
  if (rows.length < 2) return null;
  const dataRows = rows
    .slice(1)
    .filter((r) => r[0]?.includes("国债") && /^\d{4}-\d{2}-\d{2}$/.test(r[1] ?? ""))
    .sort((a, b) => a[1]!.localeCompare(b[1]!));
  if (dataRows.length === 0) return null;

  const latest = dataRows[dataRows.length - 1]!;
  const prev = dataRows.length >= 2 ? dataRows[dataRows.length - 2]! : null;
  const y10 = toNum(latest[8]);
  const prevY10 = prev ? toNum(prev[8]) : null;
  return {
    date: latest[1]!,
    y1: toNum(latest[4]),
    y5: toNum(latest[6]),
    y10,
    y30: toNum(latest[9]),
    y10ChangeBp: y10 !== null && prevY10 !== null ? Number(((y10 - prevY10) * 100).toFixed(2)) : null,
  };
}

async function fetchChinaBondYield(today: string): Promise<ChinaBondYieldSnapshot | null> {
  const startDate = addDays(today, -14);
  const qs = new URLSearchParams({
    startDate,
    endDate: today,
    gjqx: "0",
    qxId: "hzsylqx",
    locale: "cn_ZH",
  });
  try {
    const res = await directFetch(`${CHINABOND_URL}?${qs.toString()}`, {
      headers: { "User-Agent": UA, Referer: "https://yield.chinabond.com.cn/" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    return parseChinaBondHtml(html);
  } catch {
    return null;
  }
}

async function fetchLatestLpr(today: string): Promise<LprSnapshot | null> {
  try {
    const json = await emFetchJson<{
      result?: { data?: Array<{ TRADE_DATE?: string; LPR1Y?: number | string | null; LPR5Y?: number | string | null }> };
    }>(EM_LPR_URL, {
      cacheKey: `em:lpr:${today}`,
      ttlMs: 12 * 60 * 60 * 1000,
      referer: "https://data.eastmoney.com/",
      timeoutMs: 8_000,
    });
    const rows = json.result?.data ?? [];
    for (const r of rows) {
      const lpr1y = toNum(r.LPR1Y);
      if (lpr1y !== null) {
        return {
          date: String(r.TRADE_DATE ?? "").slice(0, 10),
          lpr1y,
          lpr5y: toNum(r.LPR5Y),
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function formatBeijingTimestamp(sec: number): string {
  const ms = sec * 1000;
  return `${beijingDate(ms)} ${beijingTime(ms)}`;
}

/** 解析华尔街见闻宏观日历条目（纯函数，便于单测）：仅保留中国本土重要度 ≥ 3 的事件/数据。 */
export function parseMacroCalendarItems(rawItems: unknown): MacroCalendarEvent[] {
  if (!Array.isArray(rawItems)) return [];
  const items: MacroCalendarEvent[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const it = raw as Record<string, unknown>;
    const imp = Number(it.importance ?? 0);
    if (imp < 3) continue;
    const country = String(it.country ?? "").trim();
    if (country !== "中国") continue;
    const pub = Number(it.public_date ?? 0);
    if (!Number.isFinite(pub) || pub <= 0) continue;
    const strOrNull = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
    items.push({
      id: String(it.id ?? pub),
      time: formatBeijingTimestamp(pub),
      country,
      title: String(it.title ?? "").trim(),
      kind: it.calendar_type === "FE" ? "event" : "data",
      importance: imp,
      actual: strOrNull(it.actual),
      forecast: strOrNull(it.forecast),
      previous: strOrNull(it.previous),
      unit: strOrNull(it.unit),
    });
  }
  items.sort((a, b) => a.time.localeCompare(b.time));
  return items.slice(0, 24);
}

async function fetchMacroCalendar(today: string): Promise<MacroCalendarEvent[]> {
  if (calCache && Date.now() - calCache.at < CALENDAR_CACHE_MS) {
    return calCache.data;
  }
  const startDay = addDays(today, -1);
  const endDay = addDays(today, 3);
  const startTs = Math.floor(beijingAt(startDay, "00:00").getTime() / 1000);
  const endTs = Math.floor((beijingAt(endDay, "23:59").getTime() + 59_000) / 1000);
  try {
    const res = await directFetch(`${WSCN_MACRO_URL}?start=${startTs}&end=${endTs}`, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return calCache?.data ?? [];
    const payload = (await res.json()) as {
      code?: number;
      data?: { items?: Array<Record<string, unknown>> };
    };
    if (payload.code !== 20000 || !Array.isArray(payload.data?.items)) {
      return calCache?.data ?? [];
    }
    const filtered = parseMacroCalendarItems(payload.data.items);
    calCache = { at: Date.now(), data: filtered };
    return filtered;
  } catch {
    return calCache?.data ?? [];
  }
}

function extractOle2WorkbookStream(file: Buffer): Buffer | null {
  if (file.length < 512) return null;
  const isOle2 = file[0] === 0xd0 && file[1] === 0xcf && file[2] === 0x11 && file[3] === 0xe0
    && file[4] === 0xa1 && file[5] === 0xb1 && file[6] === 0x1a && file[7] === 0xe1;
  if (!isOle2) return null;
  const sectorShift = file.readUInt16LE(30);
  if (sectorShift < 9 || sectorShift > 12) return null;
  const sectorSize = 1 << sectorShift;
  const fatCount = file.readUInt32LE(44);
  const firstDirSector = file.readUInt32LE(48);
  const miniCutoff = file.readUInt32LE(56);
  const ENDOFCHAIN = 0xfffffffe;
  const FREESECT = 0xffffffff;
  const sectorOffset = (sec: number) => (sec + 1) * sectorSize;
  const readSector = (sec: number): Buffer | null => {
    const off = sectorOffset(sec);
    return off >= 512 && off + sectorSize <= file.length ? file.subarray(off, off + sectorSize) : null;
  };
  const fat: number[] = [];
  for (let i = 0; i < Math.min(fatCount, 109); i++) {
    const sec = file.readUInt32LE(76 + i * 4);
    if (sec === FREESECT || sec === ENDOFCHAIN) break;
    const chunk = readSector(sec);
    if (!chunk) return null;
    for (let j = 0; j + 4 <= chunk.length; j += 4) fat.push(chunk.readUInt32LE(j));
  }
  const readChain = (startSec: number, maxLen?: number): Buffer | null => {
    const chunks: Buffer[] = [];
    const seen = new Set<number>();
    let sec = startSec;
    let total = 0;
    while (sec !== ENDOFCHAIN && sec !== FREESECT && !seen.has(sec)) {
      seen.add(sec);
      const chunk = readSector(sec);
      if (!chunk) return null;
      chunks.push(chunk);
      total += chunk.length;
      if (maxLen !== undefined && total >= maxLen) break;
      sec = fat[sec] ?? ENDOFCHAIN;
    }
    const merged = Buffer.concat(chunks);
    return maxLen !== undefined ? merged.subarray(0, maxLen) : merged;
  };
  const dirBuf = readChain(firstDirSector);
  if (!dirBuf) return null;
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const nameLen = dirBuf.readUInt16LE(off + 64);
    if (nameLen < 2 || nameLen > 64) continue;
    const name = dirBuf.subarray(off, off + nameLen - 2).toString("utf16le").toLowerCase();
    if (name === "workbook" || name === "book") {
      const startSec = dirBuf.readUInt32LE(off + 116);
      const size = dirBuf.readUInt32LE(off + 120);
      if (size >= miniCutoff) return readChain(startSec, size);
      return null;
    }
  }
  return null;
}

/**
 * 零依赖 BIFF8 .xls 轻量解析器：专用于中证官网 8KB 左右的 `indicator.xls` 估值文件。
 * 优先按 OLE2 FAT 重建 Workbook 流；完整支持 SST（含 CONTINUE 续块与 UTF-16LE/Latin1 编码）、LABELSST、NUMBER、RK、MULRK 记录。
 */
export function parseCsiIndicatorXls(raw: Uint8Array, expectedCode: string, fallbackName: string): CsiIndexValuationItem | null {
  const fileBuf = Buffer.from(raw);
  const buf = extractOle2WorkbookStream(fileBuf) ?? fileBuf;
  // 1. 定位 BIFF8 Workbook BOF（0x0809, len=0x0010, vers=0x0600）
  let pos = -1;
  for (let i = 0; i + 8 <= buf.length; i++) {
    if (buf[i] === 0x09 && buf[i + 1] === 0x08 && buf[i + 2] === 0x10 && buf[i + 3] === 0x00 && buf[i + 4] === 0x00 && buf[i + 5] === 0x06) {
      pos = i;
      break;
    }
  }
  if (pos < 0) return null;

  const decodeRk = (rk: number): number => {
    const isDiv100 = (rk & 0x01) !== 0;
    const isInt = (rk & 0x02) !== 0;
    let val: number;
    if (isInt) {
      val = rk >> 2;
    } else {
      const tmp = Buffer.alloc(8);
      tmp.writeUInt32LE(0, 0);
      tmp.writeUInt32LE((rk & 0xfffffffc) >>> 0, 4);
      val = tmp.readDoubleLE(0);
    }
    return isDiv100 ? val / 100 : val;
  };

  const sst: string[] = [];
  const rows = new Map<number, Map<number, string | number>>();
  const setCell = (r: number, c: number, val: string | number) => {
    let row = rows.get(r);
    if (!row) {
      row = new Map();
      rows.set(r, row);
    }
    row.set(c, val);
  };

  let eofCount = 0;
  while (pos + 4 <= buf.length) {
    const recId = buf.readUInt16LE(pos);
    const recLen = buf.readUInt16LE(pos + 2);
    const dataStart = pos + 4;
    const dataEnd = dataStart + recLen;
    if (dataEnd > buf.length) break;

    if (recId === 0x00fc) {
      // SST record + optional CONTINUE (0x003c) blocks
      const chunks: Buffer[] = [buf.subarray(dataStart, dataEnd)];
      let nextPos = dataEnd;
      while (nextPos + 4 <= buf.length && buf.readUInt16LE(nextPos) === 0x003c) {
        const cLen = buf.readUInt16LE(nextPos + 2);
        chunks.push(buf.subarray(nextPos + 4, nextPos + 4 + cLen));
        nextPos += 4 + cLen;
      }
      const sstBuf = Buffer.concat(chunks);
      if (sstBuf.length >= 8) {
        const uniqueCount = sstBuf.readUInt32LE(4);
        let off = 8;
        for (let i = 0; i < uniqueCount && off + 3 <= sstBuf.length; i++) {
          const charCount = sstBuf.readUInt16LE(off);
          const flags = sstBuf[off + 2]!;
          off += 3;
          const isUtf16 = (flags & 0x01) !== 0;
          const hasExt = (flags & 0x04) !== 0;
          const hasRich = (flags & 0x08) !== 0;
          let richRuns = 0;
          let extLen = 0;
          if (hasRich && off + 2 <= sstBuf.length) {
            richRuns = sstBuf.readUInt16LE(off);
            off += 2;
          }
          if (hasExt && off + 4 <= sstBuf.length) {
            extLen = sstBuf.readUInt32LE(off);
            off += 4;
          }
          const byteLen = isUtf16 ? charCount * 2 : charCount;
          if (off + byteLen > sstBuf.length) break;
          const text = isUtf16
            ? sstBuf.subarray(off, off + byteLen).toString("utf16le")
            : sstBuf.subarray(off, off + byteLen).toString("latin1");
          sst.push(text.trim());
          off += byteLen + richRuns * 4 + extLen;
        }
      }
      pos = nextPos;
      continue;
    }

    if (recId === 0x00fd && recLen >= 10) {
      // LABELSST
      const r = buf.readUInt16LE(dataStart);
      const c = buf.readUInt16LE(dataStart + 2);
      const idx = buf.readUInt32LE(dataStart + 6);
      if (idx < sst.length) setCell(r, c, sst[idx]!);
    } else if (recId === 0x0203 && recLen >= 14) {
      // NUMBER
      const r = buf.readUInt16LE(dataStart);
      const c = buf.readUInt16LE(dataStart + 2);
      setCell(r, c, buf.readDoubleLE(dataStart + 6));
    } else if (recId === 0x027e && recLen >= 10) {
      // RK
      const r = buf.readUInt16LE(dataStart);
      const c = buf.readUInt16LE(dataStart + 2);
      setCell(r, c, decodeRk(buf.readInt32LE(dataStart + 6)));
    } else if (recId === 0x00bd && recLen >= 6) {
      // MULRK
      const r = buf.readUInt16LE(dataStart);
      const firstCol = buf.readUInt16LE(dataStart + 2);
      const lastCol = buf.readUInt16LE(dataEnd - 2);
      for (let c = firstCol; c <= lastCol; c++) {
        const rkOff = dataStart + 4 + (c - firstCol) * 6 + 2;
        if (rkOff + 4 <= dataEnd - 2) {
          setCell(r, c, decodeRk(buf.readInt32LE(rkOff)));
        }
      }
    } else if (recId === 0x000a) {
      eofCount += 1;
      if (eofCount >= 2) break;
    }
    pos = dataEnd;
  }

  // Row 0 是表头，找到日期/PE1/PE2/DP1/DP2 列索引，读取最新一条有效数据
  const header = rows.get(0);
  if (!header) return null;
  let colDate = 0;
  let colCode = 1;
  let colName = 3;
  let colPe1 = 6;
  let colPe2 = 7;
  let colDp1 = 8;
  let colDp2 = 9;
  for (const [c, v] of header.entries()) {
    const h = String(v).replace(/\s+/g, "");
    if (h.includes("日期")) colDate = c;
    else if (h.includes("指数代码")) colCode = c;
    else if (h.includes("指数中文简称")) colName = c;
    else if (h.includes("市盈率1") || h.includes("P/E1")) colPe1 = c;
    else if (h.includes("市盈率2") || h.includes("P/E2")) colPe2 = c;
    else if (h.includes("股息率1") || h.includes("D/P1")) colDp1 = c;
    else if (h.includes("股息率2") || h.includes("D/P2")) colDp2 = c;
  }

  const parsedRows: CsiIndexValuationItem[] = [];
  for (const [rIdx, rMap] of rows.entries()) {
    if (rIdx === 0) continue;
    const rawDate = String(rMap.get(colDate) ?? "").trim();
    const date = /^\d{8}$/.test(rawDate)
      ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
      : rawDate;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const code = String(rMap.get(colCode) ?? expectedCode).trim().padStart(6, "0");
    if (code !== expectedCode) continue;
    const pe1 = toNum(rMap.get(colPe1));
    const pe2 = toNum(rMap.get(colPe2));
    const dp1 = toNum(rMap.get(colDp1));
    const dp2 = toNum(rMap.get(colDp2));
    if (pe1 === null && pe2 === null) continue;
    parsedRows.push({
      code: expectedCode,
      name: String(rMap.get(colName) ?? fallbackName).trim() || fallbackName,
      date,
      peTotal: pe1 !== null ? Number(pe1.toFixed(2)) : null,
      peCalc: pe2 !== null ? Number(pe2.toFixed(2)) : null,
      dividendYieldPct: dp1 !== null ? Number(dp1.toFixed(2)) : dp2 !== null ? Number(dp2.toFixed(2)) : null,
    });
  }

  if (parsedRows.length === 0) return null;
  parsedRows.sort((a, b) => b.date.localeCompare(a.date));
  return parsedRows[0]!;
}

async function fetchCsiIndexValuations(): Promise<CsiIndexValuationItem[]> {
  const results = await Promise.all(
    CSI_INDEX_LIST.map(async (idx) => {
      const url = `https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/indicator/${idx.code}indicator.xls`;
      try {
        const res = await directFetch(url, {
          headers: { "User-Agent": UA, Referer: "https://www.csindex.com.cn/" },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return null;
        const buf = new Uint8Array(await res.arrayBuffer());
        return parseCsiIndicatorXls(buf, idx.code, idx.name);
      } catch {
        return null;
      }
    }),
  );
  return results.filter((x): x is CsiIndexValuationItem => x !== null);
}

async function loadSlowMacro(today: string): Promise<SlowMacroCache> {
  if (slowCache && Date.now() - slowCache.at < SLOW_MACRO_CACHE_MS) {
    return slowCache;
  }
  if (!slowInFlight) {
    slowInFlight = (async () => {
      const [yieldCurve, lpr, csiValuations] = await Promise.all([
        fetchChinaBondYield(today),
        fetchLatestLpr(today),
        fetchCsiIndexValuations(),
      ]);
      const next = {
        at: Date.now(),
        yieldCurve: yieldCurve ?? slowCache?.yieldCurve ?? null,
        lpr: lpr ?? slowCache?.lpr ?? null,
        csiValuations: csiValuations.length > 0 ? csiValuations : (slowCache?.csiValuations ?? []),
      };
      if (next.yieldCurve || next.lpr || next.csiValuations.length > 0) {
        slowCache = next;
      }
      return next;
    })().finally(() => {
      slowInFlight = null;
    });
  }
  return slowInFlight;
}

/**
 * 获取宏观与盘前情绪全景快照（富时 A50 + 华尔街见闻宏观日历 + 中债国债收益率 + LPR + 中证指数估值）。
 */
export async function fetchMacroRadar(opts: { waitForFresh?: boolean } = {}): Promise<MacroRadarSnapshot> {
  const today = beijingDate(Date.now());
  const [a50, calendar, slow] = await Promise.all([
    fetchA50Futures(),
    fetchMacroCalendar(today),
    opts.waitForFresh || slowCache
      ? loadSlowMacro(today)
      : Promise.race([
          loadSlowMacro(today),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_500)),
        ]),
  ]);

  const effectiveSlow = slow ?? slowCache;
  // 股债性价比 ERP（沪深300盈利收益率 100/PE - 10年期国债收益率）
  const hs300 = effectiveSlow?.csiValuations.find((v) => v.code === "000300") ?? null;
  const y10 = effectiveSlow?.yieldCurve?.y10 ?? null;
  const equityRiskPremiumPct =
    hs300?.peTotal && hs300.peTotal > 0 && y10 !== null
      ? Number((100 / hs300.peTotal - y10).toFixed(2))
      : null;

  return {
    date: today,
    updatedAt: new Date().toISOString(),
    a50,
    yieldCurve: effectiveSlow?.yieldCurve ?? null,
    lpr: effectiveSlow?.lpr ?? null,
    csiValuations: effectiveSlow?.csiValuations ?? [],
    equityRiskPremiumPct,
    macroCalendar: calendar,
  };
}
