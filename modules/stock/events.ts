export const windows = [1, 3, 5] as const;
export type Term = typeof windows[number];
export type Change = { change: number; excess: number };
export type Reaction = {
  name: string;
  code?: string;
  net: number | null;
  changes: (Change | null)[];
};
export type Headline = {
  id: string; date: string; seq: number | null; wire: number | null; title: string;
  time: string | null; score: number; timely: boolean;
  sectors: string[]; stocks: string[]; observed: boolean;
};
export type EventBoard = {
  name: string; slug: string; excerpt: string; direction: string;
  recent: number; previous: number;
  related: Pick<Headline, "id" | "date" | "title" | "wire">[];
  board: Reaction; source: "东财日线" | "收盘快照" | null;
  stocks: (Reaction & { mismatch?: string })[];
};
export type EventDetail = Headline & {
  parts: { label: string; points: number; max: number; reason: string }[];
  boards: EventBoard[];
  base: string | null;
  horizons: ({ date: string; index: number } | null)[];
};
export type EventPage = {
  through: string | null; checked: string | null;
  items: Headline[]; detail: EventDetail | null;
  stats: { score: number; terms: { count: number; mean: number | null }[] }[];
};

export function eventUrl(id: string) {
  const [date, key] = id.split("/");
  return "/stock/events?date=" + date + "&" + (key.startsWith("w") ? "wire=" + key.slice(1) : "seq=" + key);
}
