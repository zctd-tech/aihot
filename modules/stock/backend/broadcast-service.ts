import { z } from "zod";
import { sql } from "@aihot/backend/db";
import { moduleSnapshot } from "@aihot/backend/publication/module-snapshot";
import { addDays, beijingDate, beijingTime } from "@aihot/contracts/time";
import { pilots, type BroadcastSummary, type BroadcastTag } from "../broadcast.ts";
import { buildPulses, editionsSchema, namedMembers, type Edition, type Weights } from "./broadcast-model.ts";
import { emptyMarket, marketStore, weightStore } from "./broadcast-market.ts";
import { freeze, ledgerSchema, study } from "./broadcast-study.ts";

const schema = z.object({ editions: editionsSchema, ledger: ledgerSchema });
const archive = moduleSnapshot<z.infer<typeof schema>>("stock-broadcast", (v) => schema.parse(v));
type Row = {
  date: string; source: string; analyzed: Date; seq: number | null; title: string; body: string; url: string | null;
  sector: string | null; topics: string[]; direction: string; excerpt: string;
};

function group(rows: Row[], weights: Weights) {
  const result: Edition[] = [];
  let day: Edition | undefined;
  let body = "";
  const finish = () => {
    const story = day?.stories.at(-1);
    if (day && story) story.names = namedMembers(weights, day.date, story.title, body, story.tags);
  };
  for (const row of rows) {
    if (row.date !== day?.date) {
      finish();
      day = {
        date: row.date, available: row.analyzed.toISOString(), stories: [],
        late: row.source !== "auto" || beijingDate(row.analyzed) !== row.date || beijingTime(row.analyzed) < "19:00",
      };
      result.push(day);
    }
    if (row.seq === null || !row.sector) continue;
    if (row.seq !== day.stories.at(-1)?.seq) {
      finish();
      body = row.body;
      const url = row.url && /^https:\/\/(?:[a-z0-9-]+\.)*cctv\.com\//i.test(row.url) ? row.url : null;
      day.stories.push({ seq: row.seq, title: row.title, tags: [], url, names: {} });
    }
    const tag: BroadcastTag = {
      sector: row.sector, topics: row.topics, direction: row.direction, excerpt: row.excerpt.slice(0, 180),
      exact: !!row.excerpt.trim() && row.body.includes(row.excerpt),
    };
    day.stories.at(-1)!.tags.push(tag);
  }
  finish();
  return result;
}

// Build from completed editions only. Public requests cannot start analysis or market collection.
export async function publishBroadcast() {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('stock-broadcast-publish'))`;
    const [prior, market, weights] = await Promise.all([archive.read(), marketStore.read(), weightStore.read()]);
    const now = new Date().toISOString();
    const today = beijingDate(now);
    const start = addDays(today, -365);
    const rows = await tx<Row[]>`
      SELECT to_char(d.report_date, 'YYYY-MM-DD') AS date, d.source_mode AS source, d.analyzed_at AS analyzed,
             i.seq, i.title, i.body, i.source_url AS url, s.name AS sector, m.sub_concepts AS topics,
             m.direction, m.excerpt
      FROM stock_xwlb_days d
      LEFT JOIN stock_xwlb_items i ON i.report_date = d.report_date
      LEFT JOIN stock_sector_mentions m ON m.xwlb_item_id = i.id AND m.report_date = d.report_date
      LEFT JOIN stock_sectors s ON s.slug = m.sector_slug
      WHERE d.status = 'done' AND d.analyzed_at IS NOT NULL AND d.analyzed_at <= ${now}::timestamptz
        AND d.report_date BETWEEN ${start}::date AND ${today}::date
      ORDER BY d.report_date, i.seq, m.id
    `;
    const editions = group(rows, weights ?? {});
    const active = new Set(editions.map((e) => e.date));
    const ledger = freeze((prior?.ledger ?? []).filter((r) => active.has(r.date)), editions, market ?? emptyMarket(), weights ?? {}, now);
    await archive.publish({ editions, ledger });
    return { editions: editions.length, observations: ledger.length, latest: editions.at(-1)?.date };
  });
}

export async function broadcastEditions(): Promise<Edition[]> {
  return (await archive.read())?.editions ?? [];
}

export async function broadcastPage(options: { date?: string; summary?: boolean; code?: string; themed?: boolean }) {
  const [snapshot, market, weights] = await Promise.all([archive.read(), marketStore.read(), weightStore.read()]);
  if (!snapshot?.editions.length) return null;
  const page = buildPulses(snapshot.editions, market ?? emptyMarket(), weights ?? {}, options.date, options.themed);
  if (!page) return null;
  if (options.summary) {
    return {
      date: page.date, recentEpisodes: page.recentEpisodes, previousEpisodes: page.previousEpisodes,
      codes: Object.fromEntries(Object.entries(page.codes).map(([k, r]) =>
        [k, { recent: r.recent, previous: r.previous, days: r.days }])),
    } satisfies BroadcastSummary;
  }
  const code = options.code ?? pilots[0];
  if (pilots.includes(code) && page.date === page.dates[0]) {
    page.study = study(snapshot.ledger, market ?? emptyMarket(), snapshot.editions, code, page.themed);
  }
  return page;
}
