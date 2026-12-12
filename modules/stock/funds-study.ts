export const horizons = [1, 3, 5] as const;
export type Horizon = (typeof horizons)[number];
export type Performance = { date: string; board: number; index: number; excess: number };
export type StudyEvent = {
  dates: string[];
  code: string;
  name: string;
  labels: string[];
  direction: "利好" | "承压";
  base: string;
  environment: { date: string; spread: number; median: number; aligned: boolean } | null;
  confirmation: string | null;
  flow: number | null;
  relative: number | null;
  confirmed: boolean | null;
  entry: string | null;
  outcomes: Record<Horizon, Performance | "pending" | "missing">;
};
export type Study = {
  checked: string;
  through: string;
  dates: string[];
  excluded: string[];
  unmatched: string[];
  unmappedCount: number;
  ambiguous: number;
  merged: number;
  missed: number;
  events: StudyEvent[];
};

export function median(sorted: number[]) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid-1] + sorted[mid]) / 2;
}

function stats(observations: number[]) {
  const n = observations.length;
  const wins = observations.filter(x => x > 0).length;
  return { n, wins, rate: n ? wins * 100 / n : null,
    mean: n ? observations.reduce((a,b) => a+b,0) / n : null,
    median: n ? median([...observations].sort((a,b) => a-b)) : null };
}

// All filters share a complete-case universe and the very same entry and exit prices.
export function evaluate(events: StudyEvent[], horizon: Horizon) {
  const complete = events.flatMap(event => {
    const observation = event.outcomes[horizon];
    return typeof observation === "object" ? [{ event, excess: observation.excess }] : [];
  });
  const aligned = complete.filter(r => r.event.environment?.aligned);
  const confirmed = aligned.filter(r => r.event.confirmed);
  const unconfirmed = aligned.filter(r => !r.event.confirmed);
  const groups = [complete, aligned, confirmed, unconfirmed].map(rows => ({
    ...stats(rows.map(r => r.excess)), days: new Set(rows.map(r => r.event.confirmation)).size,
  }));
  // Strip out calendar effects. Only compare like directions within a date,
  // then give the matched dates equal weight irrespective of the number of sectors.
  const daily = [...Map.groupBy(aligned, r => r.event.confirmation!).entries()].map(([date, rows]) => {
    const detail = [...Map.groupBy(rows, r => r.event.direction).entries()].map(([direction,set]) => {
      const yes = stats(set.filter(x => x.event.confirmed).map(x => x.excess));
      const no = stats(set.filter(x => !x.event.confirmed).map(x => x.excess));
      const diff = yes.mean != null && no.mean != null ? yes.mean - no.mean : null;
      return { direction, yes, no, diff };
    });
    const diff = stats(detail.flatMap(d => d.diff == null ? [] : [d.diff])).mean;
    return { date, detail, diff };
  });
  const pairs = daily.flatMap(d => d.diff == null ? [] : [{ date: d.date, diff: d.diff }]);
  const total = pairs.reduce((sum,p) => sum + p.diff, 0);
  const excludingOne = pairs.length > 1 ? pairs.map(p => (total - p.diff) / (pairs.length - 1)) : [];
  const pending = events.filter(e => e.outcomes[horizon] === "pending").length;
  return { groups, daily, pairs, excludingOne, paired: stats(pairs.map(r => r.diff)), pending,
    missing: events.length - complete.length - pending };
}
