/**
 * 东财（eastmoney.com）统一防封限流客户端，严格遵循 a-stock-data 防封铁律：
 * 1. 全局串行队列，绝不并发；
 * 2. 两次真实请求最小间隔 1100ms + 100~450ms 随机抖动；
 * 3. 按子域独立熔断（push2 与 push2ex 风控面独立）：遇 HTTP 403 或连接被服务端静默重置
 *    （other side closed / Empty reply）立即对该子域进入冷却保护，不重试、不阻塞其他子域与备用源；
 * 4. 内置 TTL 缓存与并发请求合并（in-flight coalescing）。
 */

import { directFetch } from "@aihot/backend/lib/direct-fetch";

const EM_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const EM_MIN_INTERVAL_MS = 1_100;
const EM_COOLDOWN_MS = 8 * 60 * 1000;
const EM_TIMEOUT_COOLDOWN_MS = 60 * 1000;
const EM_TIMEOUT_STREAK_LIMIT = 3;
const EM_MAX_CACHE_ENTRIES = 500;

interface CacheEntry {
  expiresAt: number;
  value: unknown;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<unknown>>();
const hostCooldownUntil = new Map<string, number>();
const hostTimeoutStreak = new Map<string, number>();

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: string }).name;
  const msg = error instanceof Error ? error.message : String(error);
  return name === "TimeoutError" || name === "AbortError" || /aborted|timed?\s*out/i.test(msg);
}

function setCacheEntry(key: string, value: unknown, ttlMs: number): void {
  if (ttlMs <= 0) return;
  const now = Date.now();
  cache.delete(key);
  if (cache.size >= EM_MAX_CACHE_ENTRIES) {
    for (const [k, v] of cache) {
      if (v.expiresAt <= now) cache.delete(k);
    }
    while (cache.size >= EM_MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(key, { expiresAt: now + ttlMs, value });
}

let queueTail: Promise<void> = Promise.resolve();
let lastCallAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "eastmoney.com";
  }
}

export function isEmHostInCooldown(host: string): boolean {
  return Date.now() < (hostCooldownUntil.get(host) ?? 0);
}

export function isEmInCooldown(): boolean {
  for (const until of hostCooldownUntil.values()) {
    if (Date.now() < until) return true;
  }
  return false;
}

function enqueueSerial<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const run = queueTail.then(async () => {
    const until = hostCooldownUntil.get(host) ?? 0;
    if (Date.now() < until) {
      throw new Error(`Eastmoney ${host} cooldown active until ${new Date(until).toISOString()}`);
    }
    const elapsed = Date.now() - lastCallAt;
    if (lastCallAt > 0 && elapsed < EM_MIN_INTERVAL_MS) {
      const jitter = 100 + Math.floor(Math.random() * 350);
      await sleep(EM_MIN_INTERVAL_MS - elapsed + jitter);
    }
    try {
      return await fn();
    } finally {
      lastCallAt = Date.now();
    }
  });
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

interface EmOptions {
  cacheKey?: string;
  ttlMs?: number;
  referer?: string;
  timeoutMs?: number;
}

export function emFetchJson<T>(url: string, opts: EmOptions = {}): Promise<T> {
  return emRequest(url, opts, async res => await res.json() as T);
}

export function emFetchText(url: string, opts: EmOptions = {}) {
  return emRequest(url, { ...opts, cacheKey: "text:" + (opts.cacheKey ?? url) }, res => res.text());
}

async function emRequest<T>(url: string, opts: EmOptions, decode: (response: Response) => Promise<T>): Promise<T> {
  const key = opts.cacheKey ?? url;
  const ttlMs = opts.ttlMs ?? 60_000;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value as T;
  }

  const host = hostOf(url);
  if (isEmHostInCooldown(host)) {
    throw new Error(`Eastmoney ${host} in cooldown`);
  }

  const existing = inFlight.get(key);
  if (existing) return existing as Promise<T>;

  const task = enqueueSerial(host, async () => {
    let res: Response;
    try {
      res = await directFetch(url, {
        headers: {
          "User-Agent": EM_UA,
          Referer: opts.referer ?? "https://quote.eastmoney.com/",
          Accept: "application/json, text/plain, */*",
        },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000),
      });
    } catch (error) {
      if (isTimeoutError(error)) {
        const streak = (hostTimeoutStreak.get(host) ?? 0) + 1;
        hostTimeoutStreak.set(host, streak);
        if (streak >= EM_TIMEOUT_STREAK_LIMIT) {
          hostCooldownUntil.set(host, Date.now() + EM_TIMEOUT_COOLDOWN_MS);
          hostTimeoutStreak.set(host, 0);
        }
      } else {
        // 东财 WAF 常见表现：直接静默断开 TCP（other side closed / ECONNRESET），进入子域冷却
        hostCooldownUntil.set(host, Date.now() + EM_COOLDOWN_MS);
        hostTimeoutStreak.set(host, 0);
      }
      throw error;
    }

    hostTimeoutStreak.set(host, 0);

    if (res.status === 403) {
      hostCooldownUntil.set(host, Date.now() + EM_COOLDOWN_MS);
      throw new Error(`Eastmoney ${host} HTTP 403 (cooldown activated)`);
    }
    if (!res.ok) {
      throw new Error(`Eastmoney ${host} HTTP ${res.status}`);
    }

    const data = await decode(res);
    setCacheEntry(key, data, ttlMs);
    return data;
  }).finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, task);
  return task;
}
