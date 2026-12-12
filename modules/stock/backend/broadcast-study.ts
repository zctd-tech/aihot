import { z } from "zod";
import { addDays, beijingDate } from "@aihot/contracts/time";
import { pilots, type Comparison, type Measure, type Study } from "../broadcast.ts";
import { band } from "../valuation.ts";
import { firstEntryAfter, linkEditions, weightsAt, type Edition, type Market, type Weights } from "./broadcast-model.ts";

export const ledgerSchema = z.array(z.object({
  code: z.string(), themed: z.boolean(), date: z.iso.date(), available: z.iso.datetime(), recorded: z.iso.datetime(),
  rank: z.number().min(0).max(100), valuationDate: z.iso.date(),
  weightDate: z.iso.date().nullable(), reported: z.array(z.number()), confirmed: z.array(z.number()),
  heat: z.boolean(), evidence: z.boolean(), weight: z.number().nullable(), replay: z.boolean(),
}));
type Observation = z.infer<typeof ledgerSchema>[number];

// Freeze the first usable observation. Late analyses and manual imports are never treated as timely.
export function freeze(previous: Observation[], editions: Edition[], market: Market, weights: Weights, now: string) {
  const result = [...previous];
  const recorded = new Set(previous.map((o) => o.code + o.date + o.themed));
  for (const code of pilots) for (const themed of [false, true]) {
    const eligible = editions.filter((e) => !e.late);
    const hits = linkEditions(eligible, code, themed);
    const ranks = market.ranks[code] ?? {};
    const days = Object.keys(ranks).sort();
    for (const e of eligible) {
      if (recorded.has(code + e.date + themed)) continue;
      // Use only a prior trading day's PB. No current dashboard readings or screenshot inputs.
      const valuationDate = days.findLast((d) => d < e.date);
      if (!valuationDate || valuationDate < addDays(e.date, -12)) continue;
      const replay = beijingDate(now) !== e.date;
      const stories = hits.filter((h) => h.date === e.date);
      const evidence = stories.filter((h) => h.newEvidence);
      const w = weightsAt(weights, code, e.date);
      const distinct = new Map(evidence.flatMap((h) => h.mentions.map((m) => [m.code, m.weight] as const)));
      // No retrospective weight attribution in a historical simulation.
      const weight = !replay && w && w.recorded <= e.date
        ? [...distinct.values()].reduce((sum, n) => sum + n, 0) : null;
      result.push({
        code, themed, date: e.date, available: replay || e.available > now ? e.available : now, recorded: now,
        rank: ranks[valuationDate], valuationDate, heat: stories.length > 0, evidence: evidence.length > 0,
        weightDate: weight !== null ? w!.date : null,
        reported: stories.map((s) => s.seq), confirmed: evidence.map((s) => s.seq), weight, replay,
      });
    }
  }
  return result;
}

type Outcome = { rank: number; valuationDate: string; report: string; entry: string; exit: string; excess: number; drawdown: number; band: number };
function median(values: number[]) {
  const ordered = [...values].sort((a, b) => a - b);
  return (ordered[Math.floor(ordered.length / 2)] + ordered[Math.ceil(ordered.length / 2) - 1]) / 2;
}
function measure(group: Outcome[]): Measure | null {
  return group.length ? {
    n: group.length, excess: median(group.map((r) => r.excess)),
    win: group.filter((r) => r.excess > 0).length * 100 / group.length,
    drawdown: median(group.map((r) => r.drawdown)),
  } : null;
}

// A Friday and the following weekend can only produce one opening position per index.
export function evaluate(ledger: Observation[], bars: Market["bars"], horizon: number, mode: string): Comparison {
  const base = bars["000985"] ?? [];
  const days = base.map((b) => b.date);
  const sessions = new Map<string, { position: number; o: Observation }>();
  let pending = 0;
  const isEvent = (o: Observation) =>
    mode === "weight" ? (o.weight ?? 0) > 0 : mode === "evidence" ? o.evidence : o.heat;
  for (const o of ledger) {
    if (mode === "weight" && o.weight === null) continue;
    // A missing opening price at the start of the retained history cannot be traded retroactively.
    if (days.length && o.date < days[0] && addDays(o.date, 12) < days[0]) continue;
    const entry = firstEntryAfter(o.date, o.available, days);
    if (!entry) { pending++; continue; }
    const key = o.code + entry;
    const current = sessions.get(key);
    if (!current || (!isEvent(current.o) && (isEvent(o) || (!current.o.heat && o.heat)))) {
      sessions.set(key, { position: days.indexOf(entry), o });
    }
  }
  const candidates: { outcome: Outcome; group: string; event: boolean }[] = [];
  const indexBars = new Map(pilots.map((c) => [c, new Map((bars[c] ?? []).map((b) => [b.date, b]))]));
  for (const { position: i, o } of sessions.values()) {
    const event = isEvent(o);
    if (!event && o.heat) continue;
    const end = i + horizon - 1;
    if (end >= base.length) { pending++; continue; }
    const window = days.slice(i, end + 1).map((d) => indexBars.get(o.code)?.get(d));
    if (window.some((v) => !v)) { pending++; continue; }
    const initial = window[0]!.open;
    let high = initial, drawdown = 0;
    for (const row of window) {
      high = Math.max(high, row!.close);
      drawdown = Math.min(drawdown, (row!.close / high - 1) * 100);
    }
    const excess = (window.at(-1)!.close / initial - base[end].close / base[i].open) * 100;
    candidates.push({
      group: o.code + "/" + band(o.rank) + "/" + String(o.replay), event,
      outcome: { rank: o.rank, valuationDate: o.valuationDate, report: o.date, entry: days[i], exit: days[end], band: band(o.rank), drawdown, excess },
    });
  }
  const events: Outcome[] = [], controls: Outcome[] = [];
  const used = new Set<Outcome>();
  const signals = candidates.filter((c) => c.event);
  for (const signal of signals) {
    const target = signal.outcome;
    const control = candidates.filter((c) => c.group === signal.group && !c.event && !used.has(c.outcome))
      .sort((a, b) => Math.abs(Date.parse(a.outcome.entry) - Date.parse(target.entry)) -
        Math.abs(Date.parse(b.outcome.entry) - Date.parse(target.entry)))[0];
    if (!control) continue;
    used.add(control.outcome);
    events.push(target);
    controls.push(control.outcome);
  }
  return {
    horizon, event: measure(events), control: measure(controls), pending, unpaired: signals.length - events.length,
    examples: signals.slice(-4).reverse().map((s) => s.outcome),
  };
}

export function study(ledger: Observation[], market: Market, editions: Edition[], code: string, themed = false): Study {
  const selected = ledger.filter((o) => o.code === code && o.themed === themed && editions.some((e) => e.date === o.date && !e.late))
    .sort((a, b) => a.date.localeCompare(b.date));
  const online = selected.filter((o) => !o.replay);
  const late = editions.filter((e) => e.late).length;
  const tests: Study["tests"] = {};
  for (const mode of ["heat", "evidence", "weight"]) {
    for (const [label, sample] of [["live", online], ["replay", selected.filter((o) => o.replay)]] as const) {
      tests[label + mode] = [5, 20, 60].map((n) => evaluate(sample, market.bars, n, mode));
    }
  }
  return {
    asOf: market.bars["000985"]?.at(-1)?.date ?? null, online: online.length, replay: selected.length - online.length,
    late, missing: editions.length - selected.length - late, tests,
  };
}
