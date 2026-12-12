export type Metric = "PE" | "PB" | "DY" | "PS";
export type Source = "bfw" | "pingan" | "csi" | "proxy" | "none";
export type Counts = { below: number; equal: number; count: number };
export type Reference = {
  code: string;
  name: string;
  metric: Metric;
  source: Source;
  key: string;
  on: string;
  off: string;
  proxyFund?: boolean;
  reference: number;
  rank: number;
  dyRank?: number;
  lx?: { day: number; prev: number; url: string };
  csi?: Counts & { value: number; start: string };
};
export type Reading = {
  date: string;
  value: number;
  rank: number;
  start?: string;
  count?: number;
};
export type Snapshot = {
  checked: string;
  yields?: { date: string; cn: number; us: number };
  readings: Record<string, Reading>;
  missed: string[];
};
export type ValuationPage = {
  universe: Reference[];
  snapshot: Snapshot | null;
  today: string;
};

export const benchmark = "2026-11-11";
export const bands = ["低估", "合理偏低", "合理偏高", "高估"] as const;
export const metrics = { PE: "市盈率", PB: "市净率", DY: "股息率", PS: "市销率" };

export function band(rank: number) {
  return rank <= 20 ? 0 : rank < 50 ? 1 : rank < 80 ? 2 : 3;
}

// Tie midpoints keep a flat series neutral. DY is inverted only at this boundary.
export function valuationRank({ below, equal, count }: Counts, metric: Metric) {
  const position = (below + equal / 2) / count;
  return (metric === "DY" ? 1 - position : position) * 100;
}

export function toCents(n: number) {
  return Math.round(n * 100 + 1e-8);
}

export function nextLevel(anchor: number, step = 1) {
  return anchor * (0.96 ** step);
}

export function csiLink(code: string, asOf: string) {
  const end = asOf.replaceAll("-", "");
  const start = String(Number(end.slice(0, 4)) - 10) + (end.endsWith("0229") ? "0228" : end.slice(4));
  return `https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode=${code}&startDate=${start}&endDate=${end}`;
}
