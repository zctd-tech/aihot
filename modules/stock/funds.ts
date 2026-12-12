import type { Funds, Market, Point } from "./backend/funds-model.ts";
import type { Study } from "./funds-study.ts";
import type { Reading, Snapshot } from "./valuation.ts";

export type { Funds };
type WindowResult = { change: number; excess: number } | null;
type SectorObservation = {
  name: string;
  slug: string;
  aliases: string[];
  stories: Array<{ title: string; seq: number }>;
  direction: string;
  label: string | null;
  flow: number | null;
  one: WindowResult;
  three: WindowResult;
  five: WindowResult;
  outcome: string;
};
export type FundsPage = {
  today: string;
  study?: Study | null;
  hs300?: Reading;
  yields?: Snapshot["yields"];
  premium: number | null;
  count: number;
  start?: string;
  rank: number | null;
  dates: string[];
  news: {
    date: string;
    base?: Point;
    after: Point[];
    rows: SectorObservation[];
    context?: Funds["contexts"][number];
    backdrop?: Market;
    response?: Market;
    pcr?: number | null;
  } | null;
  funds: Funds | null;
};
