import { snapshotSchema, type PaperFunds, type PaperReview } from "../paper-funds.ts";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import type { Horizon, Study, StudyEvent } from "../funds-study.ts";
import type { Funds } from "./funds-model.ts";
import { fundsPublication } from "./funds-service.ts";
import { publishedStudy } from "./funds-study-service.ts";
import { normalizeBoardCore } from "./resonance-matcher.ts";

type Board = PaperFunds["boards"][number];
type Candidate = { instrument: string; sectorName: string };
type Sources = { study: Study | null; funds: Funds | null };

// These are file reads only. A missing or unreadable research feed must not stop the paper engine.
export async function readPaperSources(): Promise<Sources> {
  const [study, funds] = await Promise.all([
    publishedStudy().catch(() => null), fundsPublication.read().catch(() => null),
  ]);
  return { study, funds };
}

export function boardFor(sector: string, rows: StudyEvent[]) {
  const key = (s: string) => normalizeBoardCore(s.replace(/Ⅱ$/, ""));
  const names = (row: StudyEvent) => [row.name, ...row.labels];
  if (!sector.trim()) return;
  const exact = rows.filter(row => names(row).includes(sector.trim()));
  if (exact.length) return exact.length === 1 ? exact[0].code : undefined;
  const core = key(sector);
  if (core.length < 2) return;
  const matches = rows.filter(row => names(row).some(n => key(n) === core));
  return matches.length === 1 ? matches[0].code : undefined;
}

function context(funds: Funds | null, date: string) {
  if (!funds || funds.sessions.at(-1)?.date !== date) return null;
  const env = funds.contexts.find(d => d.date === date);
  const distribution = funds.history.find(d => d.date === date);
  return {
    checked: funds.checked, peRank: env?.peRank ?? null, dr007: env?.dr007 ?? null, etfRate: env?.etfRate ?? null,
    breadth: distribution?.breadth ?? null, turnoverGap: distribution?.gap ?? null,
    pcr: funds.derivatives.find(d => d.date === date)?.pcr ?? null,
  };
}

// Whitelist the contemporaneous observations. No returns, hit rates or later programme labels go into a plan.
export function closeObservation({ study, funds }: Sources, candidates: Candidate[] = []): PaperFunds | null {
  if (!study) return null;
  const date = study.through;
  const rows = study.events.filter(e => e.confirmation === date && e.base < date
    && e.dates.length > 0 && e.dates.every(d => d < date) && (!e.environment || e.environment.date < e.base));
  const byInstrument = new Map(candidates.map(c => [c.instrument, boardFor(c.sectorName, rows)]));
  const env = rows.find(r => r.environment)?.environment;
  return {
    version: 1, date, checked: study.checked, market: context(funds, date),
    environment: env ? { date: env.date, spread: env.spread, median: env.median } : null,
    boards: rows.map(r => ({
      code: r.code, name: r.name, dates: r.dates, direction: r.direction,
      netYi: r.flow, relative: r.relative, aligned: r.environment?.aligned ?? null,
      confirmed: r.confirmed, instruments: [...byInstrument].filter(([,code]) => r.code === code).map(([i]) => i).sort(),
    })),
  };
}

export function freezeForPlan(sources: Sources, date: string, predictionDate: string, candidates: Candidate[], now: number) {
  const available = (checked: string) => Date.parse(checked) <= now && beijingDate(checked) === date && beijingTime(checked) >= "15:00";
  const { study, funds } = sources;
  if (date !== predictionDate || !study || study.through !== date || !available(study.checked)) return null;
  return closeObservation({ study, funds: funds && available(funds.checked) ? funds : null }, candidates);
}

export function observationFor(snapshot: PaperFunds | null, instrument: string) {
  const row = snapshot?.boards.find(b => b.instruments.includes(instrument));
  if (!row) return null;
  const { instruments: _others, ...board } = row;
  return board;
}

export function observationNote(board: Omit<Board, "instruments">) {
  const state = board.aligned == null || board.confirmed == null ? "证据不全"
    : !board.aligned ? "环境不符" : board.confirmed ? "三项符合" : "资金未确认";
  return "模拟观察 · " + board.name + " / " + board.direction + " / " + state + "（不加分）";
}

// Compute later outcomes on read. The frozen snapshot is never updated from current prices.
export function paperReview(raw: unknown, date: string, study: Study | null): PaperReview | null {
  const parsed = snapshotSchema.safeParse(raw);
  if (!parsed.success || parsed.data.date !== date) return null;
  const snapshot = parsed.data;
  const followUp: PaperReview["followUp"] = {};
  for (const b of snapshot.boards) {
    const row = study?.events.find(r => r.code === b.code && r.confirmation === date && r.direction === b.direction
      && r.dates.join() === b.dates.join());
    if (!row) continue;
    const excess = (h: Horizon) => {
      const value = row.outcomes[h];
      return typeof value === "object" ? value.excess : value;
    };
    followUp[b.code] = { entry: row.entry, excess: { 1: excess(1), 3: excess(3), 5: excess(5) } };
  }
  return { snapshot, followUp };
}
