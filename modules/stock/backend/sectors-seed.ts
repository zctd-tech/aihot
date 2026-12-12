import { readFileSync } from "node:fs";
import { sql, type Db } from "@aihot/backend/db";
import { fetchThsSectorsLive, type ThsSectorRaw } from "./ths-sectors-fetcher.ts";

const SNAPSHOT_URL = new URL("./ths-sectors-snapshot.json", import.meta.url);
const THS_SNAPSHOT: readonly ThsSectorRaw[] = JSON.parse(readFileSync(SNAPSHOT_URL, "utf8")) as ThsSectorRaw[];

export const STANDARD_SECTORS = THS_SNAPSHOT;

let seeded: Promise<void> | undefined;

async function writeSectors(db: Db, sectors: readonly ThsSectorRaw[], seed: boolean) {
  // Snapshot and live sync use the same column mapping and preserve the provider's order.
  const rows = new Map(sectors.map((s, i) => [s.slug, {
    slug: s.slug, name: s.name, category_group: s.categoryGroup, scope_hint: s.code, sort_order: i + 1,
  }]));
  await db`
    WITH incoming AS (
      SELECT * FROM jsonb_to_recordset(${db.json([...rows.values()])}::jsonb)
        AS data(slug text, name text, category_group text, scope_hint text, sort_order integer)
    ), synced AS (
      INSERT INTO stock_sectors (slug, name, category_group, scope_hint, enabled, sort_order, updated_at)
      SELECT slug, name, category_group, scope_hint, true, sort_order, now() FROM incoming
      ON CONFLICT (slug) DO UPDATE SET
        name = EXCLUDED.name, category_group = EXCLUDED.category_group, scope_hint = EXCLUDED.scope_hint,
        enabled = true, sort_order = EXCLUDED.sort_order, updated_at = now()
    )
    UPDATE stock_sectors s SET enabled = false, updated_at = now()
    WHERE ${seed} AND s.slug NOT LIKE 'ths-%' AND NOT EXISTS (SELECT 1 FROM incoming i WHERE i.slug = s.slug)
  `;
}

/** 写入同花顺官方全量行业 + 概念板块（离线快照保证冷启动与测试零外网依赖）。 */
export function ensureStandardSectors(db: Db = sql): Promise<void> {
  // A caller's transaction may roll back. Only share the committed pool write.
  if (db !== sql) return writeSectors(db, THS_SNAPSHOT, true);
  return seeded ??= writeSectors(db, THS_SNAPSHOT, true).catch(error => {
    seeded = undefined;
    throw error;
  });
}

/** 每日定时从同花顺官网增量同步新增行业与概念板块（失败不影响已有词表）。 */
export async function syncThsSectorsFromLive(db: Db = sql): Promise<{ fetched: number; synced: number }> {
  await ensureStandardSectors(db);
  const live = await fetchThsSectorsLive();
  if (live.length < 100) throw new Error(`THS sectors count unexpectedly small: ${live.length}`);
  await writeSectors(db, live, false);
  return { fetched: live.length, synced: live.length };
}

export function resetSectorSeedCache(): void {
  seeded = undefined;
}
