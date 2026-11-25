import { readFileSync } from "node:fs";
import { sql, type Db } from "@aihot/backend/db";
import { fetchThsSectorsLive, type ThsSectorRaw } from "./ths-sectors-fetcher.ts";

const SNAPSHOT_URL = new URL("./ths-sectors-snapshot.json", import.meta.url);
const THS_SNAPSHOT: readonly ThsSectorRaw[] = JSON.parse(readFileSync(SNAPSHOT_URL, "utf8")) as ThsSectorRaw[];

export const STANDARD_SECTORS = THS_SNAPSHOT;

let seeded = false;

/** 写入同花顺官方全量行业 + 概念板块（离线快照保证冷启动与测试零外网依赖）。 */
export async function ensureStandardSectors(db: Db = sql): Promise<void> {
  if (seeded) return;
  const activeSlugs = THS_SNAPSHOT.map((s) => s.slug);
  for (const [idx, s] of THS_SNAPSHOT.entries()) {
    await db`
      INSERT INTO stock_sectors (slug, name, category_group, scope_hint, enabled, sort_order, updated_at)
      VALUES (${s.slug}, ${s.name}, ${s.categoryGroup}, ${s.code}, true, ${idx + 1}, now())
      ON CONFLICT (slug) DO UPDATE SET
        name = EXCLUDED.name,
        category_group = EXCLUDED.category_group,
        scope_hint = EXCLUDED.scope_hint,
        enabled = true,
        sort_order = EXCLUDED.sort_order,
        updated_at = now()
    `;
  }
  await db`
    UPDATE stock_sectors
    SET enabled = false, updated_at = now()
    WHERE NOT (slug = ANY(${activeSlugs})) AND slug NOT LIKE 'ths-%'
  `;
  seeded = true;
}

/** 每日定时从同花顺官网增量同步新增行业与概念板块（失败不影响已有词表）。 */
export async function syncThsSectorsFromLive(db: Db = sql): Promise<{ fetched: number; synced: number }> {
  await ensureStandardSectors(db);
  const live = await fetchThsSectorsLive();
  if (live.length < 100) throw new Error(`THS sectors count unexpectedly small: ${live.length}`);
  let synced = 0;
  for (const [idx, s] of live.entries()) {
    await db`
      INSERT INTO stock_sectors (slug, name, category_group, scope_hint, enabled, sort_order, updated_at)
      VALUES (${s.slug}, ${s.name}, ${s.categoryGroup}, ${s.code}, true, ${idx + 1}, now())
      ON CONFLICT (slug) DO UPDATE SET
        name = EXCLUDED.name,
        category_group = EXCLUDED.category_group,
        scope_hint = EXCLUDED.scope_hint,
        enabled = true,
        sort_order = EXCLUDED.sort_order,
        updated_at = now()
    `;
    synced++;
  }
  return { fetched: live.length, synced };
}

export function resetSectorSeedCache(): void {
  seeded = false;
}
