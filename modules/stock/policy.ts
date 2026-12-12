import type { Metric } from "./valuation.ts";

export type Milestone = {
  date: string; seq: number; order?: number; title: string; url: string | null; seconds: number | null; detail: string;
  stage: string; source: string; cue?: string; term?: string; late: boolean;
};
export type PolicyPage = {
  date: string; dates: string[]; from: string; previousFrom: string; previousEnd: string;
  previousEpisodes: number; recentEpisodes: number; late: boolean; priorComplete: boolean; boardDates: string[];
  current: {
    seq: number; order?: number; title: string; seconds?: number | null; url: string | null; stage: string;
    sectors: string[]; newNames: string[]; quote?: string; codes: string[];
  }[];
  rows: {
    code: string; name: string; recent: number; previous: number; days: number; daily: (number | null)[];
    evidence: number; risks: number; priorRisks: number;
    quote: { date: string; rank: number; metric: Metric; tier: number; weekly: boolean } | null;
  }[];
  flows: {
    sector: string; names: string[]; traded: string | null; direction: string; state: string; net: number | null;
    excess: number | null; stories: {date: string; seq: number; title: string; late: boolean}[]; codes: string[];
  }[];
  directory: {
    first: string; last: string; day: string; query: string; offset: number; total: number; hits: number;
    clips: { date: string; seq: number; title: string; url: string; seconds: number | null }[];
  } | null;
  trail: {
    code: string; start: string; terms: string[]; count: number; titles: number; timeline: Milestone[];
    points: {first: string; last: string; count: number; hits: number; seconds: number}[];
    pair: Milestone[]; headlineHits: number; front: number; seconds: number; durations: number;
    weekly: number; weeklyMean: number | null; firstIn90: boolean; priorDays: number; weeks: number;
  };
};
