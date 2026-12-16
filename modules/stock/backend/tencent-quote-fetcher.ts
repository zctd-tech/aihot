import { directFetch } from "@aihot/backend/lib/direct-fetch";
import type { StockQuote } from "./types.ts";

/**
 * 腾讯财经实时行情（移植自 a-stock-data §1.1，不封 IP）。
 * 字段索引严格按 2026-07-26 实测校准：
 *   43=振幅%(非PB), 44=流通市值(亿), 45=总市值(亿), 46=PB, 39=PE(TTM), 52=PE(静)
 * 并内置北交所 920xxx 前缀路由与 isStale 僵尸报价检测。
 */

const SH_INDEX_SET = new Set(["000300", "000905", "000016", "000688", "000852", "000010"]);
const QUOTE_CACHE_MS = 15_000;
const FAILURE_COOLDOWN_MS = 30_000;
const MAX_BATCH = 50;

const quoteCache = new Map<string, { at: number; quote: StockQuote }>();
let failureCooldownUntil = 0;

export function toTencentPrefixedCode(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (/^(sh|sz|bj)\d{6}$/.test(trimmed)) return trimmed;
  const digits = trimmed.replace(/\D/g, "");
  if (!/^\d{6}$/.test(digits)) return null;
  if (digits.startsWith("92")) return `bj${digits}`;
  if (SH_INDEX_SET.has(digits) || digits.startsWith("5") || digits.startsWith("6") || digits.startsWith("9")) {
    return `sh${digits}`;
  }
  if (digits.startsWith("4") || digits.startsWith("8")) return `bj${digits}`;
  return `sz${digits}`;
}

function toNum(v: string | undefined): number {
  if (!v) return 0;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

/** 解析腾讯 GBK 文本响应为标准化行情字典（纯函数，便于单测）。 */
export function parseTencentQuoteText(rawText: string): Record<string, StockQuote> {
  const out: Record<string, StockQuote> = {};
  for (const line of rawText.trim().split(";")) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes("=") || !trimmed.includes('"')) continue;
    const lhs = trimmed.split("=")[0] ?? "";
    const key = lhs.split("_").pop()?.trim().toLowerCase() ?? "";
    const quoted = trimmed.split('"')[1] ?? "";
    const vals = quoted.split("~");
    if (vals.length < 53 || key.length < 8) continue;

    const code = key.slice(2);
    const price = toNum(vals[3]);
    const lastClose = toNum(vals[4]);
    const amountWan = toNum(vals[37]);
    const isStale = amountWan === 0 && price === lastClose && price > 0;
    const prefix2 = code.slice(0, 2);
    let staleReason: string | null = null;
    if (isStale && (prefix2 === "43" || prefix2 === "83" || prefix2 === "87")) {
      staleReason = "北交所老号段（多数已迁至 920xxx）";
    } else if (isStale) {
      staleReason = "成交量为 0（停牌/未开盘/僵尸码）";
    }

    out[code] = {
      code,
      name: (vals[1] ?? "").trim(),
      price,
      lastClose,
      open: toNum(vals[5]),
      changeAmt: toNum(vals[31]),
      changePct: toNum(vals[32]),
      high: toNum(vals[33]),
      low: toNum(vals[34]),
      amountWan,
      turnoverPct: toNum(vals[38]),
      peTtm: toNum(vals[39]),
      amplitudePct: toNum(vals[43]),
      floatMcapYi: toNum(vals[44]),
      mcapYi: toNum(vals[45]),
      pb: toNum(vals[46]),
      limitUp: toNum(vals[47]),
      limitDown: toNum(vals[48]),
      volRatio: toNum(vals[49]),
      peStatic: toNum(vals[52]),
      isStale,
      staleReason,
    };
  }
  return out;
}

/** 批量拉取个股实时行情（自动去重、15s 缓存，上限 50 只）。 */
export async function fetchTencentQuotes(codes: string[]): Promise<Record<string, StockQuote>> {
  const uniqueDigits: string[] = [];
  const seen = new Set<string>();
  for (const raw of codes) {
    const digits = raw.replace(/\D/g, "");
    if (!/^\d{6}$/.test(digits) || seen.has(digits)) continue;
    seen.add(digits);
    uniqueDigits.push(digits);
    if (uniqueDigits.length >= MAX_BATCH) break;
  }
  if (uniqueDigits.length === 0) return {};

  const now = Date.now();
  const result: Record<string, StockQuote> = {};
  const missingPrefixed: string[] = [];
  const staleFallbacks = new Map<string, StockQuote>();

  for (const code of uniqueDigits) {
    const cached = quoteCache.get(code);
    if (cached && now - cached.at < QUOTE_CACHE_MS) {
      result[code] = cached.quote;
    } else {
      if (cached) staleFallbacks.set(code, cached.quote);
      const prefixed = toTencentPrefixedCode(code);
      if (prefixed) missingPrefixed.push(prefixed);
    }
  }

  if (missingPrefixed.length === 0) return result;
  if (now < failureCooldownUntil) {
    for (const [code, quote] of staleFallbacks) result[code] = quote;
    return result;
  }

  try {
    const url = `https://qt.gtimg.cn/q=${missingPrefixed.join(",")}`;
    const res = await directFetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36" },
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) {
      failureCooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
      for (const [code, quote] of staleFallbacks) result[code] = quote;
      return result;
    }
    const buf = await res.arrayBuffer();
    const text = new TextDecoder("gbk").decode(buf);
    const parsed = parseTencentQuoteText(text);
    const fetchedAt = Date.now();
    failureCooldownUntil = 0;
    for (const [code, quote] of Object.entries(parsed)) {
      quoteCache.set(code, { at: fetchedAt, quote });
      result[code] = quote;
    }
  } catch {
    // 行情降级：进入短时冷却并返回已有缓存，不阻断页面渲染
    failureCooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
    for (const [code, quote] of staleFallbacks) result[code] = quote;
  }

  return result;
}
