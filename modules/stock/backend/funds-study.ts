import { z } from "zod";
import { median, type Horizon, type Study, type StudyEvent } from "../funds-study.ts";
import { normalizeBoardCore } from "./resonance-matcher.ts";

const date = z.iso.date();
const n = z.number();
const bk = z.string().regex(/^BK\d{4,6}$/);
const context = z.object({ date, spread: n, median: n });
const board = z.object({ code: bk, name: z.string().min(1) });
const episode = z.object({
  date, timely: z.boolean(),
  items: z.array(z.object({ name: z.string(), direction: z.string(), board: board.optional() })),
});
const bar = z.object({ close: n.positive(), net: n.nullable() });
const session = z.object({ date, close: n.positive(), context: context.nullable() });
export const studySchema = z.object({
  checked: z.iso.datetime(), episodes: z.array(episode), sessions: z.array(session).min(1),
  prices: z.record(bk, z.record(date, bar)), missed: z.int().nonnegative(),
});
export type StudyLedger = z.infer<typeof studySchema>;
export type Board = z.infer<typeof board>;
export type Bars = Record<string, z.infer<typeof bar>>;
type Episode = z.infer<typeof episode>;
type Session = z.infer<typeof session>;

export function resolveStudyBoard(name: string, boards: Board[]) {
  const key = (raw: string) => normalizeBoardCore(raw.replace(/Ⅱ$/, ""));
  const exact = boards.filter(b => b.name === name);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const core = key(name);
  const matches = boards.filter(b => core.length >= 2 && key(b.name) === core);
  return matches.length === 1 ? matches[0] : undefined;
}

// Freeze both the interpretation and the sector mapping on the first successful run.
export function freezeEpisodes(fresh: Episode[], previous: Episode[], boards: Board[]): Episode[] {
  const prior = new Map(previous.filter(e => e.timely).map(e => [e.date, e]));
  return fresh.map(e => prior.get(e.date) ?? {
    ...e, items: e.timely ? e.items.map(item => ({ ...item, board: resolveStudyBoard(item.name, boards) })) : [],
  });
}

// A one-session reporting lag avoids assuming the bond yield was public at airtime.
// Missing yields invalidate the lookback. Do not shorten it or look forward for a replacement.
export function studySessions(index: Array<{date: string; close: number; pe: number}>, yields: Map<string, number>) {
  const spreads = index.map(d => {
    const rate = yields.get(d.date);
    return rate != null && d.pe > 0 ? 100 / d.pe - rate : null;
  });
  return index.map(({date, close}, i): Session => {
    const spread = spreads[i-1];
    if (i < 251 || spread == null) return { date, close, context: null };
    const prior = spreads.slice(i-251, i-1).filter(v => v != null);
    return { date, close, context: prior.length === 250
      ? { date: index[i-1].date, spread, median: median(prior.sort((a,b) => a-b)) } : null };
  });
}

function observations(episodes: Episode[], sessions: Session[]) {
  const unmatched = new Set<string>();
  let unmappedCount = 0, ambiguous = 0, merged = 0;
  const mentions = episodes.flatMap(episode => {
    if (!episode.timely) return [];
    const base = sessions.findLastIndex(s => s.date <= episode.date);
    if (base < 0) throw Error("联播日期缺少基准日");
    return episode.items.flatMap(item => {
      if (!item.board) {
        unmatched.add(item.name);
        unmappedCount++;
        return [];
      }
      return [{ base, date: episode.date, board: item.board, label: item.name,
        sign: item.direction === "利好" ? 1 : ["利空", "承压"].includes(item.direction) ? -1 : 0 }];
    });
  });
  const grouped = Map.groupBy(mentions, m => m.base + "/" + m.board.code);
  const signals = [...grouped.values()].flatMap(rows => {
    const { board, sign, base } = rows[0];
    if (!sign || rows.some(m => m.sign !== sign)) {
      ambiguous++;
      return [];
    }
    merged += rows.length - 1;
    return [{ ...board, base, sign, labels: [...new Set(rows.map(m => m.label))],
      dates: [...new Set(rows.map(m => m.date))].sort() }];
  });
  return { signals, ambiguous, merged, unmatched: [...unmatched].sort(), unmappedCount };
}

// The feed must supply the full fixed window, including the last pre-event close.
export function requiredPrices(episodes: Episode[], sessions: Session[]) {
  const needed = new Map<string, { name: string; days: Set<string> }>();
  for (const {code, name, base} of observations(episodes, sessions).signals) {
    if (!sessions[base+1]) continue;
    const item = needed.get(code) ?? { name, days: new Set<string>() };
    for (const s of sessions.slice(base, base+8)) item.days.add(s.date);
    needed.set(code, item);
  }
  return needed;
}

export function studyReport(ledger: StudyLedger): Study {
  const { episodes, sessions, prices, checked, missed } = ledger;
  const { signals, ...coverage } = observations(episodes, sessions);
  const events = signals.map(({code, name, dates, labels, sign, base: i}): StudyEvent => {
    const [base, first, entry] = sessions.slice(i, i+3);
    const bars = prices[code] ?? {};
    const ctx = base.context;
    const environment = ctx && { ...ctx, aligned: (ctx.spread - ctx.median) * sign >= 0 };
    const flow = first ? bars[first.date]?.net ?? null : null;
    const relative = first && bars[first.date] && bars[base.date]
      ? 100 * (bars[first.date].close / bars[base.date].close - first.close / base.close) : null;
    const confirmed = flow != null && relative != null ? flow * sign > 0 && relative * sign > 0 : null;
    function outcome(h: Horizon): StudyEvent["outcomes"][Horizon] {
      const end = sessions[i+2+h];
      if (!environment) return "missing";
      if (!first) return "pending";
      if (confirmed == null || sessions.slice(i, i+3+h).some(d => !bars[d.date])) return "missing";
      if (!end) return "pending";
      const board = (bars[end.date].close / bars[entry.date].close - 1) * 100;
      const index = (end.close / entry.close - 1) * 100;
      return { date: end.date, board, index, excess: sign * (board - index) };
    }
    return { dates, labels, code, name, direction: sign > 0 ? "利好" : "承压",
      base: base.date, environment, confirmation: first?.date ?? null, flow, relative, confirmed,
      entry: entry?.date ?? null, outcomes: { 1: outcome(1), 3: outcome(3), 5: outcome(5) } };
  });
  return { checked, through: sessions.at(-1)!.date, dates: episodes.filter(e => e.timely).map(e => e.date),
    excluded: episodes.filter(e => !e.timely).map(e => e.date), ...coverage, missed,
    events: events.sort((a,b) => b.base.localeCompare(a.base) || a.code.localeCompare(b.code)) };
}
