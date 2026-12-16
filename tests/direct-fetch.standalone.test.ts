import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { createNonBlockingLookup, directFetch } from "../packages/backend/src/lib/direct-fetch.ts";
import { fetchTencentQuotes } from "../modules/stock/backend/tencent-quote-fetcher.ts";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function lookupAsync(
  lookup: ReturnType<typeof createNonBlockingLookup>,
  hostname: string,
  opts: { family?: number; all?: boolean } = {},
): Promise<{ address: unknown; family?: number }> {
  return new Promise((resolve, reject) => {
    lookup(hostname, opts, (err, address, family) => {
      if (err) reject(err);
      else resolve({ address, family });
    });
  });
}

test("createNonBlockingLookup prefers resolve4 with caching and coalescing", async () => {
  let resolveCalls = 0;
  let fallbackCalls = 0;
  const lookup = createNonBlockingLookup({
    resolve4: async () => {
      resolveCalls += 1;
      return ["198.18.1.200"];
    },
    fallbackLookup: async () => {
      fallbackCalls += 1;
      return [{ address: "127.0.0.1", family: 4 }];
    },
    cacheTtlMs: 10_000,
  });

  const [a, b] = await Promise.all([
    lookupAsync(lookup, "qt.gtimg.cn"),
    lookupAsync(lookup, "qt.gtimg.cn", { all: true }),
  ]);

  assert.equal(resolveCalls, 1);
  assert.equal(fallbackCalls, 0);
  assert.deepEqual(a, { address: "198.18.1.200", family: 4 });
  assert.deepEqual(b.address, [{ address: "198.18.1.200", family: 4 }]);

  const c = await lookupAsync(lookup, "qt.gtimg.cn");
  assert.equal(resolveCalls, 1);
  assert.deepEqual(c, { address: "198.18.1.200", family: 4 });
});

test("createNonBlockingLookup falls back when resolve4 fails and bypasses IP/localhost", async () => {
  let resolveCalls = 0;
  let fallbackCalls = 0;
  const lookup = createNonBlockingLookup({
    resolve4: async () => {
      resolveCalls += 1;
      throw new Error("ENOTFOUND");
    },
    fallbackLookup: async () => {
      fallbackCalls += 1;
      return [{ address: "192.168.1.10", family: 4 }];
    },
  });

  assert.deepEqual(await lookupAsync(lookup, "127.0.0.1"), { address: "127.0.0.1", family: 4 });
  assert.deepEqual(await lookupAsync(lookup, "localhost"), { address: "127.0.0.1", family: 4 });
  assert.equal(resolveCalls, 0);
  assert.equal(fallbackCalls, 0);

  const localRes = await lookupAsync(lookup, "nas.local");
  assert.equal(resolveCalls, 1);
  assert.equal(fallbackCalls, 1);
  assert.deepEqual(localRes, { address: "192.168.1.10", family: 4 });
});

test("directFetch succeeds end-to-end with matching undici agent and dispatcher", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await directFetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetchTencentQuotes cools down after upstream failure without hammering", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("simulated network timeout");
  }) as typeof fetch;

  const first = await fetchTencentQuotes(["600519"]);
  const second = await fetchTencentQuotes(["600519"]);
  assert.deepEqual(first, {});
  assert.deepEqual(second, {});
  assert.equal(calls, 1);
});
