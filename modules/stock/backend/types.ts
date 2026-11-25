export type MarketName = "主板" | "创业板" | "科创板" | "北交所";
export type HorizonName = "短线" | "中线";
export type StrengthName = "强" | "中" | "弱";
export type SignalSource = "双信号共振" | "新闻联播政策" | "财联社催化";
export type ReportSlot = "pre" | "mid" | "post" | "evening";
export type TelegraphLevel = "A" | "B" | "C";
export type SectorWindow = "7d" | "30d" | "1d";

export interface StockPick {
  name: string;
  code: string;
  market: MarketName;
  sector: string;
  sub_concept: string;
  signal_source: SignalSource;
  gain_range: string;
  logic: string;
  risk: string;
  horizon: HorizonName;
  strength: StrengthName;
  strength_reason: string;
}

export interface ReportConstraints {
  markets?: string[];
  horizons?: string[];
  strengths?: string[];
}

export interface IndexQuote {
  key: string;
  name: string;
  short: string;
  value: string;
  change: number;
  changeAmt: number;
  closed: boolean;
}

export interface SectorSeed {
  slug: string;
  name: string;
  categoryGroup: string;
  scopeHint: string;
}

export interface TelegraphRow {
  id: number;
  ctime: number;
  level: TelegraphLevel;
  title: string | null;
  content: string;
  aiStatus: string;
  aiSummary: string | null;
  aiAnalysis: string | null;
  aiError: string | null;
  aiUpdatedAt: string | null;
}

export interface SectorRankItem {
  slug: string;
  code: string;
  name: string;
  categoryGroup: string;
  count: number;
  prevCount: number;
  delta: number | null;
  trend: string;
  daysCovered: number;
  latestDate: string | null;
  bullishCount: number;
  topSubConcepts: string[];
}

export interface StockQuote {
  code: string;
  name: string;
  price: number;
  lastClose: number;
  open: number;
  changeAmt: number;
  changePct: number;
  high: number;
  low: number;
  amountWan: number;
  turnoverPct: number;
  peTtm: number;
  amplitudePct: number;
  floatMcapYi: number;
  mcapYi: number;
  pb: number;
  limitUp: number;
  limitDown: number;
  volRatio: number;
  peStatic: number;
  isStale: boolean;
  staleReason: string | null;
}

export interface BoardFlowItem {
  rank: number;
  code: string;
  name: string;
  changePct: number;
  mainNetYi: number;
  mainPct: number;
  leader: string;
  xwlbSlug?: string | null;
  xwlbSectorName?: string | null;
  xwlb7dCount?: number;
  xwlbTrend?: string | null;
}

export interface HotThemeItem {
  theme: string;
  count: number;
  samples: string[];
  xwlbSlug?: string | null;
  xwlbSectorName?: string | null;
  xwlb7dCount?: number;
}

export interface LimitUpLeaderItem {
  code: string;
  name: string;
  price: number;
  changePct: number;
  limitDays: number;
  firstSeal: string;
  sealFundYi: number;
  industry: string;
  reason: string;
  boardType: string;
  xwlbSlug?: string | null;
  xwlbSectorName?: string | null;
  xwlb7dCount?: number;
  inFocusReport?: boolean;
}

export type ResonanceLevel = "三振强共振" | "政策×资金" | "政策×涨停";

export interface SectorLiveSignal {
  slug: string;
  sectorName: string;
  matchedBoardName: string | null;
  changePct: number | null;
  mainNetYi: number | null;
  leader: string | null;
  hotStockCount: number;
  hotSamples: string[];
  matchedThemes: string[];
  xwlb7dCount: number;
  xwlb1dCount: number;
  xwlbTrend: string | null;
  resonanceLevel: ResonanceLevel | null;
}

export interface PolicyCapitalResonance {
  slug: string;
  name: string;
  categoryGroup: string;
  level: ResonanceLevel;
  score: number;
  xwlb7dCount: number;
  xwlb1dCount: number;
  xwlbTrend: string;
  changePct: number | null;
  mainNetYi: number | null;
  leader: string | null;
  hotStockCount: number;
  hotSamples: string[];
  matchedThemes: string[];
  focusStocks: Array<{ code: string; name: string }>;
}

export interface MarketSignalsSnapshot {
  date: string;
  updatedAt: string;
  degraded: boolean;
  sentiment: {
    ztCount: number;
    zbCount: number;
    dtCount: number;
    breakRate: number;
    maxHeight: number;
    yztAvgPct: number | null;
    promotionRate: number | null;
    ladder: Array<{ days: number; count: number }>;
  };
  hotThemes: HotThemeItem[];
  leaders: LimitUpLeaderItem[];
  industryFlows: BoardFlowItem[];
  conceptFlows: BoardFlowItem[];
  boardFlowIndex: Record<string, { changePct: number; mainNetYi: number; leader: string }>;
  hotStockReasonByCode: Record<string, string>;
  resonances?: PolicyCapitalResonance[];
  sectorSignalsBySlug?: Record<string, SectorLiveSignal>;
  sectorSlugByName?: Record<string, string>;
}
