import { addDays, beijingDate, beijingTime } from "@aihot/contracts/time";
import { currentPublication } from "@aihot/backend/publication/current";
import { publishedBoardDays, type BoardDay } from "@aihot/backend/publication/stock-broadcast";
import { publishedMarketEvents, type MarketMention } from "@aihot/backend/publication/stock-events";
import { type EventBoard, type EventDetail, type EventPage, type Headline, type Reaction, windows } from "../events.ts";
import { eventPrices, eventStart, relatedStocks, sameCompany, type EventPrices } from "./event-prices.ts";
import { boardLookup, compareBroadcast, eventDays } from "./funds-page.ts";
import type { Point } from "./funds-model.ts";
import { fundsPublication } from "./funds-service.ts";
import type { Bars, StudyLedger } from "./funds-study.ts";
import { studyPublication } from "./funds-study-service.ts";

export type EventQuery = { date?: string; seq?: number; wire?: number; verified?: boolean; source?: "wire" | "tv" };
type Inputs = {
  today: string; mentions: MarketMention[]; sessions: Point[]; boards: BoardDay[];
  prices: EventPrices | null; study: StudyLedger | null;
};

const eventKey = (m: MarketMention) => m.date + "/" + (m.wire ? "w" + m.wire : m.seq);
const unique = <T>(xs: T[]) => [...new Set(xs)];

// A source-only reading priority. Neither a subsequent article nor a price can increase the score.
function impact(rows: MarketMention[], coverage: number) {
  const text = [rows[0].title, ...rows.map(r => r.excerpt)].join(" ");
  const direct = rows[0].wire != null;
  const linked = rows.some(r => r.stocks.length);
  const fact = text.match(/\d+(?:\.\d+)?(?:万亿|亿|万)?(?:美元|亿元|元|%|％|吨|千瓦|兆瓦|公里|倍|家|项|辆|套|台|股|人|亩|件|个|列)/)?.[0];
  const policy = text.match(/国务院|发改委|证监会|央行|财政部|工信部|监管|政策|条例|规划|补贴|降准|降息|关税|处罚|立案|获批|批准|核准|印发|出台/)?.[0];
  return [
    { label: "公司关联", max: 40, points: direct ? 40 : linked ? 30 : 20,
      reason: direct ? "电报点名并核对代码" : linked ? "当期解读有同板块公司" : "仅有板块标注" },
    { label: "量化信息", max: 20, points: fact ? 20 : 0, reason: fact ? "提及“" + fact + "”" : "未识别数量或幅度" },
    { label: "政策监管", max: 20, points: policy ? 20 : 0, reason: policy ? "提及“" + policy + "”" : "未命中政策词" },
    { label: "报道密度", max: 20, points: Math.min(20, coverage * 5), reason: "近 7 天各板块去重 " + coverage + " 条" },
  ];
}

function reaction(name: string, code: string, bars: Bars, base: Point | undefined, after: Point[]): Reaction {
  const start = base && bars[base.date];
  const changes = windows.map(n => {
    const last = after[n-1];
    if (!base || !start || !last || after.slice(0, n).some(day => !bars[day.date])) return null;
    const change = (bars[last.date].close / start.close - 1) * 100;
    return { change, excess: change - (last.close / base.close - 1) * 100 };
  });
  return { name, code, net: after.length ? bars[after[0].date]?.net ?? null : null, changes };
}

function sectorResult(row: MarketMention, data: Inputs, lookup: ReturnType<typeof boardLookup>, base: Point | undefined, after: Point[]) {
  // Prefer the frozen mapping for this exact episode. Never splice two providers within a window.
  const episode = row.wire ? null : data.study?.episodes.find(d => d.date === row.date && d.timely);
  const ref = episode?.items.find(s => s.name === row.name && s.direction === row.direction)?.board;
  const bars = ref && data.study?.prices[ref.code];
  if (ref && bars && base && after.length && bars[base.date] && bars[after[0].date]) {
    return { board: reaction(ref.name, ref.code, bars, base, after), source: "东财日线" as const };
  }
  const [r] = compareBroadcast([{ ...row, seq: row.seq ?? 0 }], lookup, base, after);
  return {
    board: { name: r.label ?? row.name, net: r.flow, changes: [r.one, r.three, r.five] },
    source: r.label ? "收盘快照" as const : null,
  };
}

// One observation per timely event, averaging the absolute excess of all linked stocks.
// Exclude partially covered samples rather than dropping only the missing names.
function byScore(events: EventDetail[]): EventPage["stats"] {
  const groups = Map.groupBy(events.filter(e => e.timely && e.stocks.length), e => e.score);
  return [...groups].sort(([a], [b]) => b-a).map(([score, items]) => ({
    score, terms: windows.map((_, i) => {
      const samples: number[] = [];
      for (const item of items) {
        const stocks = new Map(item.boards.flatMap(b => b.stocks.map(s => [s.code, s.changes[i]] as const)));
        const all = [...stocks.values()];
        if (all.length && all.every(c => c !== null)) {
          samples.push(all.reduce((sum, c) => sum + Math.abs(c.excess), 0) / all.length);
        }
      }
      return { count: samples.length, mean: samples.length ? samples.reduce((a,b) => a+b,0) / samples.length : null };
    }),
  }));
}

function eventIndex(input: Inputs) {
  const { today, sessions, prices } = input;
  const lookup = boardLookup(input.boards);
  const entries = [...Map.groupBy(input.mentions, eventKey)].map(([id, rows]) => ({
    id, rows: rows.map(r => ({ ...r, stocks: relatedStocks(r) })), date: rows[0].date,
    observed: Math.max(...rows.map(r => r.observed)), timely: rows.every(r => r.timely),
  }));
  const index = Map.groupBy(entries.flatMap(e => unique(e.rows.map(r => r.slug)).map(slug => ({ slug, e }))), x => x.slug);
  const start = eventStart(today);
  const events = entries.filter(e => e.date >= start && e.date <= today).map<EventDetail>(event => {
    const { id, date, rows, timely } = event;
    const { title, seq, wire } = rows[0];
    const { base, after } = eventDays(date, sessions);
    const horizons = windows.map(n => base && after[n-1]
      ? { date: after[n-1].date, index: (after[n-1].close / base.close - 1) * 100 } : null);
    const coverage = new Set<string>();
    const week = addDays(date, -6), previousWeek = addDays(date, -13);
    const boards = rows.map<EventBoard>(row => {
      const peers = (index.get(row.slug) ?? []).map(p => p.e);
      const known = peers.filter(p => p.date >= previousWeek && p.date <= date
        && (p.id === id || (p.timely && p.observed <= (rows[0].published ?? event.observed))));
      const recent = known.filter(p => p.date >= week);
      for (const p of recent) coverage.add(p.id);
      const related = peers.filter(p => p.id !== id && p.date >= start && p.date <= today)
        .sort((a,b) => b.date.localeCompare(a.date) || b.observed - a.observed)
        .map(p => ({ id: p.id, date: p.date, title: p.rows[0].title, wire: p.rows[0].wire }));
      const stocks = row.stocks.map(s => {
        const history = prices?.stocks[s.code];
        const mismatch = history && !sameCompany(s.name, history.name) ? history.name : undefined;
        return { ...reaction(s.name, s.code, mismatch ? {} : history?.bars ?? {}, base, after), mismatch };
      });
      return { name: row.name, slug: row.slug, excerpt: row.excerpt, direction: row.direction, stocks,
        recent: recent.length, previous: known.length - recent.length, related, ...sectorResult(row, input, lookup, base, after) };
    }).sort((a,b) => Number(!!b.stocks.length) - Number(!!a.stocks.length));
    const parts = impact(rows, coverage.size);
    const score = parts.reduce((n, p) => n + p.points, 0);
    return {
      id, date, title, seq, wire, timely, score, parts, boards, horizons, base: base?.date ?? null,
      time: wire ? beijingTime((rows[0].published ?? rows[0].observed) * 1000) : null,
      sectors: boards.map(b => b.name), stocks: unique(boards.flatMap(b => b.stocks.map(s => s.name + " " + s.code))),
      observed: boards.some(b => b.board.net != null && b.board.changes[0] && b.stocks.some(s => s.net != null && s.changes[0])),
    };
  }).sort((a,b) => b.date.localeCompare(a.date) || b.score - a.score || a.id.localeCompare(b.id));
  const items = events.map<Headline>(({ parts, boards, base, horizons, ...headline }) => headline);
  return { through: sessions.at(-1)?.date ?? null, checked: prices?.checked ?? null, items, events, stats: byScore(events) };
}

function selectEvent({ events, ...page }: ReturnType<typeof eventIndex>, query: EventQuery): EventPage {
  const selected = events.find(e => (!query.date || query.date === e.date) && (!query.seq || query.seq === e.seq)
    && (!query.source || (query.source === "wire") === !!e.wire)
    && (!query.wire || query.wire === e.wire) && (!query.verified || e.observed));
  return { through: page.through, checked: page.checked, items: page.items, detail: selected ?? null, stats: page.stats };
}

export function makeEventPage(input: Inputs, query: EventQuery = {}): EventPage {
  return selectEvent(eventIndex(input), query);
}

// All filters select one detail from the same list, coverage windows and full-sample statistics.
const publishedIndex = currentPublication(async (
  today: string, sessions: Point[] | undefined, prices: EventPrices | null, study: StudyLedger | null,
) => {
  const start = eventStart(today);
  const [mentions, boards] = await Promise.all([
    publishedMarketEvents(addDays(start, -13), today),
    publishedBoardDays((sessions ?? []).filter(s => s.date > start).map(s => s.date)),
  ]);
  return eventIndex({ today, mentions, sessions: sessions ?? [], boards, prices, study });
});

export async function eventPage(query: EventQuery) {
  const [funds, prices, study] = await Promise.all([fundsPublication.view(), eventPrices.view(), studyPublication.view()]);
  return selectEvent(await publishedIndex(beijingDate(Date.now()), funds?.sessions, prices, study), query);
}
