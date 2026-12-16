// Non-blocking HTTP fetch helper for direct public-network endpoints (market quotes, calendars, news).
// macOS mDNSResponder (getaddrinfo / dns.lookup) can stall for 30 s on a single domain and exhaust
// Node's 4-thread libuv pool across unrelated requests; dns.resolve4 uses c-ares async UDP and never
// touches the libuv threadpool.
import dns from "node:dns";
import net from "node:net";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
import { OUTBOUND_HTTP_OPTIONS } from "./egress-proxy.ts";

const CACHE_TTL_MS = 10_000;
const RESOLVE_TIMEOUT_MS = 2_000;
const MAX_CACHE_SIZE = 256;

const INITIAL_GLOBAL_FETCH = globalThis.fetch;

type LookupAddress = { address: string; family: 4 | 6 };
type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: 4 | 6) => void;
type LookupOptions = { family?: number; all?: boolean };

export interface NonBlockingLookupDeps {
  resolve4?: (hostname: string) => Promise<string[]>;
  fallbackLookup?: (hostname: string) => Promise<LookupAddress[]>;
  cacheTtlMs?: number;
}

/**
 * Builds a `net.connect` / `undici` lookup function that prefers c-ares `dns.resolve4` with a short
 * in-memory cache and in-flight coalescing, falling back to system `dns.lookup` only when needed
 * (e.g. `/etc/hosts` or `.local` mDNS).
 */
export function createNonBlockingLookup(deps: NonBlockingLookupDeps = {}) {
  const resolve4 = deps.resolve4 ?? ((hostname: string) => dns.promises.resolve4(hostname));
  const fallbackLookup = deps.fallbackLookup ?? ((hostname: string) => dns.promises.lookup(hostname, { all: true }) as Promise<LookupAddress[]>);
  const ttlMs = deps.cacheTtlMs ?? CACHE_TTL_MS;

  const cache = new Map<string, { addresses: LookupAddress[]; until: number }>();
  const pending = new Map<string, Promise<LookupAddress[]>>();

  async function resolveHost(hostname: string): Promise<LookupAddress[]> {
    const ipFamily = net.isIP(hostname);
    if (ipFamily === 4 || ipFamily === 6) {
      return [{ address: hostname, family: ipFamily }];
    }
    if (hostname.toLowerCase() === "localhost") {
      return [{ address: "127.0.0.1", family: 4 }];
    }

    const now = Date.now();
    const cached = cache.get(hostname);
    if (cached && cached.until > now) {
      return cached.addresses;
    }

    let work = pending.get(hostname);
    if (!work) {
      work = (async () => {
        let addresses: LookupAddress[] = [];
        try {
          const v4 = await Promise.race([
            resolve4(hostname),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("resolve4 timeout")), RESOLVE_TIMEOUT_MS)),
          ]);
          if (Array.isArray(v4) && v4.length > 0) {
            addresses = v4.map((address) => ({ address, family: 4 as const }));
          }
        } catch {
          // Fall back to system resolver for /etc/hosts, .local mDNS, or IPv6-only hosts.
        }

        if (addresses.length === 0) {
          addresses = await fallbackLookup(hostname);
        }

        if (addresses.length > 0 && ttlMs > 0) {
          cache.delete(hostname);
          if (cache.size >= MAX_CACHE_SIZE) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) cache.delete(oldest);
          }
          cache.set(hostname, { addresses, until: Date.now() + ttlMs });
        }
        return addresses;
      })().finally(() => pending.delete(hostname));
      pending.set(hostname, work);
    }
    return work;
  }

  return function nonBlockingLookup(hostname: string, options: LookupOptions | LookupCallback, callback?: LookupCallback): void {
    const opts: LookupOptions = typeof options === "function" ? {} : (options ?? {});
    const cb: LookupCallback = typeof options === "function" ? options : callback!;

    void resolveHost(hostname).then(
      (list) => {
        const filtered = opts.family === 4 || opts.family === 6
          ? list.filter((item) => item.family === opts.family)
          : list;
        if (filtered.length === 0) {
          const err = Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: "ENOTFOUND" });
          cb(err);
          return;
        }
        if (opts.all) {
          cb(null, filtered);
          return;
        }
        cb(null, filtered[0]!.address, filtered[0]!.family);
      },
      (error: unknown) => {
        cb(error as NodeJS.ErrnoException);
      },
    );
  };
}

let sharedDispatcher: Dispatcher | null = null;

function getDirectDispatcher(): Dispatcher {
  return (sharedDispatcher ??= new Agent({
    ...OUTBOUND_HTTP_OPTIONS,
    connect: { lookup: createNonBlockingLookup() as never },
  }));
}

/**
 * Calls `undici.fetch` with a matching `undici` `Agent` dispatcher (bypassing `mDNSResponder` stalls),
 * while respecting any active `globalThis.fetch` mock/stub installed by tests.
 */
export function directFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  if (globalThis.fetch !== INITIAL_GLOBAL_FETCH) {
    return globalThis.fetch(input, init);
  }
  return undiciFetch(input, { ...(init as object), dispatcher: getDirectDispatcher() }) as unknown as Promise<Response>;
}
