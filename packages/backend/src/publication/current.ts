import { sql } from "../db.ts";

// Only for public projections of ordinary tables. Include clock boundaries and immutable file
// views in the arguments. The full MVCC snapshot changes on commits, even when an older
// transaction finishes out of order. Unrelated writes can cause extra reads, never a stale hit.
export function currentPublication<A extends unknown[], T>(load: (...args: A) => Promise<T>) {
  let latest: { snapshot: string; args: A; result: Promise<T> } | undefined;
  return async (...args: A): Promise<T> => {
    const [{ snapshot }] = await sql<{ snapshot: string }[]>`SELECT pg_current_snapshot()::text AS snapshot`;
    const saved = latest;
    if (saved && saved.snapshot === snapshot && saved.args.length === args.length
      && args.every((value, i) => value === saved.args[i])) return saved.result;
    const result = load(...args).catch(error => {
      if (latest?.result === result) latest = undefined;
      throw error;
    });
    latest = { snapshot, args, result };
    return result;
  };
}
