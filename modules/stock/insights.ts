export type InsightPick = {
  code: string;
  name: string;
  sector: string;
  rank: number;
  status: "优先研究" | "待验证";
  board?: { mainNetYi: number; changePct: number };
  hot?: string;
  indices?: Array<{ code: string; name: string; date: string; metric: string; rank: number }>;
  confirmation?: { name: string; date: string; netYi: number; relative: number; confirmed: boolean };
  headlineRisk?: boolean;
  headline?: { id: number; title: string; time: number };
  policy: { date: string; seq: number; excerpt: string };
};

export type InsightSelection = {
  cutoff: string;
  replayed: boolean;
  radar: "缺失" | "部分" | "已核对";
  rankDate: string | null;
  items: InsightPick[];
};
