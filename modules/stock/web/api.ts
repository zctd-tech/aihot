export type MarketName = "主板" | "创业板" | "科创板" | "北交所";
export type HorizonName = "短线" | "中线";
export type StrengthName = "强" | "中" | "弱";
export type SignalSource = "双信号共振" | "新闻联播政策" | "财联社催化";
export type ReportSlot = "pre" | "mid" | "post" | "evening";
export type TelegraphLevel = "A" | "B" | "C";
export type SectorWindow = "7d" | "30d" | "1d";

export interface StockPickView {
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

export interface IndexQuoteView {
  key: string;
  name: string;
  short: string;
  value: string;
  change: number;
  changeAmt: number;
  closed: boolean;
}

export interface StockQuoteView {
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

export type ResonanceLevel = "三振强共振" | "政策×资金" | "政策×涨停";

export interface BoardFlowView {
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

export interface SectorLiveSignalView {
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

export interface PolicyCapitalResonanceView {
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

export interface MarketSignalsResponse {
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
  hotThemes: Array<{
    theme: string;
    count: number;
    samples: string[];
    xwlbSlug?: string | null;
    xwlbSectorName?: string | null;
    xwlb7dCount?: number;
  }>;
  leaders: Array<{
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
  }>;
  industryFlows: BoardFlowView[];
  conceptFlows: BoardFlowView[];
  boardFlowIndex: Record<string, { changePct: number; mainNetYi: number; leader: string }>;
  hotStockReasonByCode?: Record<string, string>;
  resonances?: PolicyCapitalResonanceView[];
  sectorSignalsBySlug?: Record<string, SectorLiveSignalView>;
  sectorSlugByName?: Record<string, string>;
}

export interface SectorRankView {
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

export interface ReportView {
  id: number;
  date: string;
  slot: ReportSlot;
  summary: string;
  marketMood: string;
  stocks: StockPickView[];
  constraints: { markets?: string[]; horizons?: string[]; strengths?: string[] };
  generatedBy: string;
  updatedAt: string;
}

export interface OverviewResponse {
  date: string;
  availableDates: string[];
  availableSlots: ReportSlot[];
  report: ReportView | null;
  topSectors: {
    "7d": SectorRankView[];
    "30d": SectorRankView[];
    "1d": SectorRankView[];
    endDate: string;
  };
}

export interface TelegraphView {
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

export interface SyncHealthView {
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastError: string | null;
  degraded: boolean;
}

export interface TelegraphsResponse {
  items: TelegraphView[];
  sync: SyncHealthView;
}

export interface SectorsRankingResponse {
  window: SectorWindow;
  startDate: string;
  endDate: string;
  items: SectorRankView[];
}

export interface SectorDetailResponse {
  sector: { slug: string; name: string; categoryGroup: string; scopeHint: string };
  window: SectorWindow;
  startDate: string;
  endDate: string;
  mentionCount: number;
  subConcepts: string[];
  evidences: Array<{
    id: number;
    date: string;
    title: string;
    sourceUrl: string | null;
    direction: string;
    excerpt: string;
    subConcepts: string[];
  }>;
  relatedTelegraphs: Array<{
    id: number;
    ctime: number;
    level: string;
    title: string | null;
    content: string;
    aiSummary: string | null;
  }>;
  relatedStocks: Array<StockPickView & { reportDate: string }>;
  liveSignal?: SectorLiveSignalView | null;
}

export interface XwlbListResponse {
  total: number;
  page: number;
  limit: number;
  items: Array<{
    date: string;
    sourceMode: string;
    status: string;
    segmentCount: number;
    summary: string;
    marketMood: string;
    analyzedAt: string | null;
    errorMessage: string | null;
  }>;
}

export interface XwlbDetailResponse {
  date: string;
  sourceMode: string;
  status: string;
  segmentCount: number;
  rawText: string;
  summary: string;
  marketMood: string;
  insightMd: string;
  stocks: StockPickView[];
  errorMessage: string | null;
  analyzedAt: string | null;
  updatedAt: string;
  segments: Array<{
    id: number;
    seq: number;
    title: string;
    sourceUrl: string | null;
    body: string;
    mentions: Array<{
      sectorSlug: string;
      sectorName: string;
      subConcepts: string[];
      direction: string;
      excerpt: string;
    }>;
  }>;
}

export interface AdminSession {
  isAdmin: boolean;
  name?: string;
  csrf?: string;
}

export type WindDirection = "进攻偏多" | "结构轮动" | "震荡整理" | "防御偏空" | "冰点博弈";
export type DivergenceDirection = "正向共振" | "正向超预期" | "结构分化" | "反向背离" | "负向共振";
export type SectorDivergenceStatus = "正向共振" | "正向超预期" | "结构分化" | "反向背离" | "资金观望";
export type PredictionStatus = "已兑现" | "部分兑现" | "证伪" | "延续观察";
export type ThemeStage = "新启动" | "加速" | "分歧" | "延续" | "退潮";

export interface DailyEditionNavView {
  date: string;
  issueNumber: number;
  title: string;
  windDirection: WindDirection;
  riskAppetiteScore: number;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
}

export interface DailySectorDivergenceRowView {
  sector: string;
  sectorSlug: string | null;
  xwlbSignal: string;
  marketAction: string;
  changePct: number | null;
  mainNetYi: number | null;
  status: SectorDivergenceStatus;
  reason: string;
}

export interface DailyHorizonStrategyView {
  window: string;
  stance: string;
  summary: string;
  drivers: string[];
  focusSectors: string[];
  tactics: string;
  invalidation: string;
}

export interface DailyEditionContentView {
  title: string;
  subtitle: string;
  leadParagraph: string;
  highlights: Array<{ title: string; tag: string; summary: string; anchor?: string }>;
  crossDay: {
    summary: string;
    prevDate: string | null;
    prevChecks: Array<{
      date: string;
      prediction: string;
      actual: string;
      status: PredictionStatus;
      comment: string;
    }>;
    themeTrajectories: Array<{
      theme: string;
      sectorSlug?: string | null;
      stage: ThemeStage;
      streakDays: number;
      linkedDates: string[];
      evolution: string;
    }>;
  };
  marketWind: {
    direction: WindDirection;
    riskAppetiteScore: number;
    capitalStyle: string;
    summary: string;
    intradayEvolution: Array<{ slot: ReportSlot; mood: string; summary: string }>;
    analysis: string;
    capitalDrivers: string[];
    riskAlerts: string[];
  };
  xwlbDivergence: {
    direction: DivergenceDirection;
    score: number;
    xwlbMood: string;
    marketMood: string;
    summary: string;
    attribution: string;
    expectationGap: string;
    sectorMatrix: DailySectorDivergenceRowView[];
  };
  horizons: {
    shortTerm: DailyHorizonStrategyView;
    mediumTerm: DailyHorizonStrategyView;
    longTerm: DailyHorizonStrategyView;
  };
  keyEvents: Array<{
    time: string;
    level: string;
    title: string;
    impact: string;
    sectors: string[];
    followUpDate?: string | null;
  }>;
}

export interface DailyMarketSnapshotView {
  indices: IndexQuoteView[];
  sentiment: MarketSignalsResponse["sentiment"] | null;
  topIndustryFlows: BoardFlowView[];
  topConceptFlows: BoardFlowView[];
  hotThemes: MarketSignalsResponse["hotThemes"];
  resonances: PolicyCapitalResonanceView[];
  quantBaseline: {
    baseRiskScore: number;
    baseWindDirection: WindDirection;
    xwlbPolicyScore: number;
    marketActionScore: number;
    baseDivergenceScore: number;
    baseDivergenceDirection: DivergenceDirection;
  };
  readingMinutes: number;
  telegraphCount: number;
  xwlbSegmentCount: number;
}

export interface StockDailyEditionView {
  id: number;
  issueNumber: number;
  date: string;
  title: string;
  leadParagraph: string;
  windDirection: WindDirection;
  riskAppetiteScore: number;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
  prevDate: string | null;
  nextDate: string | null;
  marketSnapshot: DailyMarketSnapshotView;
  content: DailyEditionContentView;
  generatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DailyEditionPageResponse {
  today: string;
  edition: StockDailyEditionView | null;
  index: DailyEditionNavView[];
  trend: DailyEditionNavView[];
  relatedStocks: StockPickView[];
}

export type StockReviewKind = "daily" | "weekly" | "monthly";
export type StockPeriodKind = "weekly" | "monthly";

export interface PeriodEditionNavView {
  key: string;
  kind: StockPeriodKind;
  issueNumber: number;
  periodStart: string;
  periodEnd: string;
  title: string;
  windDirection: WindDirection;
  riskAppetiteScore: number;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
  coveredDays: number;
}

export interface PeriodCoveredDailyView {
  date: string;
  issueNumber: number;
  title: string;
  windDirection: WindDirection;
  riskAppetiteScore: number;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
}

export interface PeriodMarketSnapshotView {
  periodStart: string;
  periodEnd: string;
  coveredDays: number;
  avgRiskAppetiteScore: number;
  avgDivergenceScore: number;
  avgZtCount: number | null;
  avgDtCount: number | null;
  topSectors: Array<{ name: string; slug: string | null; count: number }>;
  readingMinutes: number;
}

export interface StockPeriodEditionView {
  id: number;
  kind: StockPeriodKind;
  key: string;
  issueNumber: number;
  periodStart: string;
  periodEnd: string;
  title: string;
  leadParagraph: string;
  windDirection: WindDirection;
  riskAppetiteScore: number;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
  coveredDays: number;
  prevKey: string | null;
  nextKey: string | null;
  marketSnapshot: PeriodMarketSnapshotView;
  content: DailyEditionContentView;
  generatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface PeriodTrendPointView {
  key: string;
  label: string;
  to: string;
  issueNumber: number;
  windDirection: WindDirection;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
}

export interface PeriodEditionPageResponse {
  kind: StockPeriodKind;
  today: string;
  currentPeriodKey: string;
  edition: StockPeriodEditionView | null;
  index: PeriodEditionNavView[];
  trend: PeriodTrendPointView[];
  coveredDailies: PeriodCoveredDailyView[];
  relatedStocks: StockPickView[];
}

export const SLOT_LABELS: Record<ReportSlot, string> = {
  pre: "盘前 08:30",
  mid: "午间 12:00",
  post: "盘后 15:30",
  evening: "晚间综合",
};

export async function fetchAdminSession(): Promise<AdminSession> {
  try {
    const res = await fetch("/api/stock/admin/session", { credentials: "same-origin" });
    if (!res.ok) return { isAdmin: false };
    return (await res.json()) as AdminSession;
  } catch {
    return { isAdmin: false };
  }
}

export async function fetchIndicesClient(): Promise<IndexQuoteView[]> {
  try {
    const res = await fetch("/api/stock/indices");
    if (!res.ok) return [];
    const json = (await res.json()) as { items?: IndexQuoteView[] };
    return json.items ?? [];
  } catch {
    return [];
  }
}

export async function fetchStockQuotesClient(codes: string[]): Promise<Record<string, StockQuoteView>> {
  const uniq = [...new Set(codes.map((c) => c.trim()).filter(Boolean))].slice(0, 50);
  if (uniq.length === 0) return {};
  try {
    const res = await fetch(`/api/stock/quotes?codes=${encodeURIComponent(uniq.join(","))}`);
    if (!res.ok) return {};
    const json = (await res.json()) as { quotes?: Record<string, StockQuoteView> };
    return json.quotes ?? {};
  } catch {
    return {};
  }
}

export async function regenerateReportClient(
  csrf: string,
  body: { date: string; slot: ReportSlot; markets?: string[]; horizons?: string[]; strengths?: string[] },
): Promise<ReportView> {
  const res = await fetch("/api/stock/admin/reports/regenerate", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { report?: ReportView; message?: string };
  if (!res.ok || !json.report) throw new Error(json.message ?? `生成失败 (HTTP ${res.status})`);
  return json.report;
}

export async function regenerateDailyEditionClient(
  csrf: string,
  body: { date?: string },
): Promise<StockDailyEditionView> {
  const res = await fetch("/api/stock/admin/daily/regenerate", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { edition?: StockDailyEditionView; message?: string };
  if (!res.ok || !json.edition) throw new Error(json.message ?? `股市复盘日报生成失败 (HTTP ${res.status})`);
  return json.edition;
}

export async function regeneratePeriodEditionClient(
  csrf: string,
  kind: StockPeriodKind,
  body: { key?: string },
): Promise<StockPeriodEditionView> {
  const res = await fetch(`/api/stock/admin/${kind}/regenerate`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as { edition?: StockPeriodEditionView; message?: string };
  if (!res.ok || !json.edition) {
    throw new Error(json.message ?? `股市复盘${kind === "weekly" ? "周报" : "月报"}生成失败 (HTTP ${res.status})`);
  }
  return json.edition;
}

export async function submitManualXwlbClient(
  csrf: string,
  body: { date: string; content: string; overwrite?: boolean },
): Promise<{ date: string; segmentCount: number; mentionsCount: number; stocksCount: number }> {
  const res = await fetch("/api/stock/admin/xwlb", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as {
    date?: string;
    segmentCount?: number;
    mentionsCount?: number;
    stocksCount?: number;
    error?: string;
    message?: string;
  };
  if (res.status === 409) {
    const err = new Error(json.message ?? "该日期已有记录") as Error & { status?: number };
    err.status = 409;
    throw err;
  }
  if (!res.ok) throw new Error(json.message ?? `保存失败 (HTTP ${res.status})`);
  return {
    date: json.date ?? body.date,
    segmentCount: json.segmentCount ?? 0,
    mentionsCount: json.mentionsCount ?? 0,
    stocksCount: json.stocksCount ?? 0,
  };
}

export async function streamAnalyzeTelegraphClient(
  csrf: string,
  telegraphId: number,
  callbacks: {
    onProgress?: (msg: string) => void;
    onChunk?: (delta: string) => void;
    onDone?: (res: { summary: string; analysis: string }) => void;
    onError?: (msg: string) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`/api/stock/admin/telegraphs/${telegraphId}/analyze`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "x-csrf-token": csrf },
    signal,
  });
  if (!res.ok) {
    const json = (await res.json().catch(() => ({}))) as { message?: string };
    callbacks.onError?.(json.message ?? `请求失败 (HTTP ${res.status})`);
    return;
  }
  const reader = res.body?.getReader();
  if (!reader) {
    callbacks.onError?.("流式响应不可用");
    return;
  }
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      try {
        const evt = JSON.parse(trimmed.slice(5).trim()) as {
          type?: string;
          message?: string;
          delta?: string;
          summary?: string;
          analysis?: string;
        };
        if (evt.type === "progress" && evt.message) callbacks.onProgress?.(evt.message);
        else if (evt.type === "chunk" && evt.delta) callbacks.onChunk?.(evt.delta);
        else if (evt.type === "done") callbacks.onDone?.({ summary: evt.summary ?? "", analysis: evt.analysis ?? "" });
        else if (evt.type === "error") callbacks.onError?.(evt.message ?? "解读失败");
      } catch {
        // 忽略分片中的半截事件
      }
    }
  }
}

// ── 量化融合、策略回测、Agent 交易计划与审计台类型与接口 ────────────────────

export interface QuantModelVersionView {
  id: number;
  modelId: string;
  algorithm: string;
  featureSet: string;
  roleMode: string;
  ensembleWeight: number;
  contractHash: string;
  metrics: Record<string, unknown>;
  updatedAt: string;
}

export interface QuantRankingRowView {
  rank: number;
  instrument: string;
  code: string;
  stockName: string;
  sectorName: string;
  score: number;
  expectedReturn: number;
  upProb: number;
  downsideQuantile: number;
  sentimentScore: number;
  meta: Record<string, unknown>;
}

export interface BacktestRunView {
  backtestId: string;
  sourceKind: string;
  modelId: string;
  strategyName: string;
  initialCash: number;
  testStart: string | null;
  testEnd: string | null;
  closedTrades: number;
  grossProfit: number;
  grossReturn: number;
  netProfit: number;
  netReturn: number;
  maxDrawdown: number;
  winRate: number;
  rankIc: number;
  avgHoldingDays: number;
  summary: Record<string, unknown>;
  equityCurve: Array<{ date: string; equity: number; realizedGrossEquity: number; realizedNetEquity: number; positions: number }>;
  createdAt: string;
}

export interface QuantDashboardResponse {
  predictionDate: string | null;
  executionDate: string | null;
  models: QuantModelVersionView[];
  rankings: QuantRankingRowView[];
  backtests: BacktestRunView[];
  sentiment: {
    models: Array<{
      modelId: string;
      roleMode: string;
      totalScored: number;
      avgScore: number;
      avgConf: number;
      abstainedCount: number;
    }>;
    riskOnlyAlerts: Array<{
      id: number;
      sourceType: string;
      publishedAt: string;
      title: string;
      instruments: string[];
    }>;
  };
  evaluations: Array<{
    business_key: string;
    model_id: string;
    business_date: string;
    observations: number;
    window_observations: number;
    positive_period_ratio: number | null;
    total_gross_return: number | null;
    total_net_return: number | null;
    max_drawdown: number | null;
    avg_rank_ic: number | null;
    decision: string;
    reason: string;
    retrain_status: string;
  }>;
  recentTasks: Array<{
    businessKey: string;
    taskType: string;
    businessDate: string;
    status: string;
    startedAt: string;
    finishedAt: string | null;
    quality: Record<string, unknown>;
    errorMessage: string | null;
  }>;
}

export interface TradePlanItemView {
  instrument: string;
  code: string;
  stockName: string;
  sectorName: string;
  action: "BUY" | "SELL" | "HOLD";
  executionWindow: "MORNING_SELL" | "AFTERNOON_BUY";
  targetWeightPct: number;
  priceBand: string;
  rank: number | null;
  quantScore: number | null;
  downsideQ10: number | null;
  sentimentScore: number | null;
  signalScore?: number | null;
  signalLevel?: "STRONG_BUY" | "STRONG_SELL" | "HOLD_TRACK" | "FILTERED";
  signalReasons?: string[];
  rationale: string;
  invalidationRule: string;
  riskBlocked?: boolean;
}

export interface TrackingNoteView {
  id: number;
  instrument: string;
  trackDate: string;
  phase: "HOLDING" | "POST_SELL";
  stance:
    | "STRONG_HOLD"
    | "WATCH"
    | "WARN_EXIT"
    | "STRONG_SELL"
    | "POST_SELL_VALIDATED"
    | "POST_SELL_MISSED"
    | "POST_SELL_TRACKING";
  signalStrength: number;
  priceSnapshot: number;
  pnlSinceEntryPct: number | null;
  changeSinceExitPct: number | null;
  quantRank: number | null;
  quantScore: number | null;
  sentimentScore: number | null;
  sectorContext: Record<string, unknown>;
  xwlbContext: Record<string, unknown>;
  insightContext: Record<string, unknown>;
  analysisMd: string;
  actionSuggestion: string;
  modelUsed: string;
  updatedAt: string;
}

export interface TrackingWatchView {
  id: number;
  instrument: string;
  code: string;
  stockName: string;
  sectorName: string;
  status: "HOLDING" | "POST_SELL" | "ARCHIVED";
  entryDate: string | null;
  entryTime?: string | null;
  entryPrice: number;
  entrySignalScore: number | null;
  entryThesis: string;
  exitDate: string | null;
  exitTime?: string | null;
  exitPrice: number | null;
  exitSignalScore: number | null;
  exitThesis: string;
  lastPrice: number;
  sinceEntryPct: number | null;
  sinceExitPct: number | null;
  latestStance: TrackingNoteView["stance"];
  latestSignalScore: number | null;
  latestSummary: string;
  lastTrackedDate: string | null;
  trackingDays: number;
  trackUntilDate: string | null;
  updatedAt: string;
  notes: TrackingNoteView[];
}

export interface TradePlanView {
  planId: string;
  businessDate: string;
  executionMode: string;
  status: string;
  evidenceHash: string;
  summary: string;
  marketRegime: string;
  maxExposurePct: number;
  items: TradePlanItemView[];
  riskAudit: Record<string, unknown>;
  generatedBy: string;
  reviewedBy: string | null;
  reviewNote: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export interface TradingConsoleResponse {
  systemExecutionMode: string;
  signalThresholds?: {
    buy: number;
    sell: number;
  };
  distilledInsights?: DistilledInsightView[];
  tracking?: {
    holding: TrackingWatchView[];
    postSell: TrackingWatchView[];
    stats: {
      holdingCount: number;
      postSellCount: number;
      strongSellAlerts: number;
      validatedExits: number;
      missedExits: number;
    };
  };
  account: {
    accountKey: string;
    executionMode: string;
    initialCash: number;
    availableCash: number;
    marketValue: number;
    totalEquity: number;
    killSwitchActive: boolean;
    killSwitchReason: string | null;
    config: Record<string, unknown>;
    updatedAt: string;
  };
  realizedSummary: {
    closedTrades: number;
    winRate: number;
    grossProfit: number;
    netProfit: number;
    totalFees: number;
  };
  positions: Array<{
    instrument: string;
    code: string;
    stockName: string;
    quantity: number;
    availableQuantity: number;
    avgCost: number;
    lastPrice: number;
    marketValue: number;
    unrealizedPct: number;
    buyDate: string;
    buyTime?: string | null;
    planId: string | null;
    rankGraceUsed: boolean;
  }>;
  plans: TradePlanView[];
  riskEvents: Array<{
    id: number;
    businessDate: string;
    planId: string | null;
    layer: string;
    ruleCode: string;
    severity: string;
    action: string;
    instrument: string | null;
    message: string;
    createdAt: string;
  }>;
  orderAttempts: Array<{
    clientOrderId: string;
    planId: string | null;
    executionMode: string;
    businessDate: string;
    instrument: string;
    code: string;
    stockName: string;
    side: string;
    quantity: number;
    filledQuantity: number;
    price: number;
    averageFillPrice: number;
    urgencyStage: string;
    priceLevel: string;
    status: string;
    brokerOrderId: string | null;
    feeTotal: number;
    errorMessage: string | null;
    createdAt: string;
  }>;
  realizedTrades: Array<{
    trade_key: string;
    instrument: string;
    stock_name: string;
    buy_date: string;
    sell_date: string;
    buy_time?: string | null;
    sell_time?: string | null;
    quantity: number;
    buy_price: number;
    sell_price: number;
    buy_fee: number;
    sell_fee: number;
    cost_basis: number;
    sell_amount: number;
    gross_profit: number;
    net_profit: number;
    gross_return: number;
    net_return: number;
    holding_days: number;
  }>;
}

export async function runQuantPipelineClient(
  csrf: string,
  body: { mode: "collect" | "sentiment" | "train-rank" | "daily-pipeline" | "settle-review"; forceTrain?: boolean },
): Promise<Record<string, unknown>> {
  const res = await fetch("/api/stock/admin/quant/run", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `运行失败 (HTTP ${res.status})`);
  return json;
}

export async function generateTradePlanClient(csrf: string, date?: string): Promise<Record<string, unknown>> {
  const res = await fetch("/api/stock/admin/plans/generate", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify(date ? { date } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `计划生成失败 (HTTP ${res.status})`);
  return json;
}

export async function reviewTradePlanClient(
  csrf: string,
  planId: string,
  decision: "APPROVED" | "REJECTED",
  note?: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/stock/admin/plans/${encodeURIComponent(planId)}/review`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify({ decision, note }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `复核失败 (HTTP ${res.status})`);
  return json;
}

export async function executeTradePlanClient(
  csrf: string,
  planId: string,
  side: "BUY" | "SELL",
): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/stock/admin/plans/${encodeURIComponent(planId)}/execute`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify({ side }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `执行失败 (HTTP ${res.status})`);
  return json;
}

export async function toggleKillSwitchClient(
  csrf: string,
  active: boolean,
  reason?: string,
): Promise<{ killSwitchActive: boolean }> {
  const res = await fetch("/api/stock/admin/trading/kill-switch", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-csrf-token": csrf },
    body: JSON.stringify({ active, reason }),
  });
  const json = (await res.json().catch(() => ({}))) as { killSwitchActive?: boolean; message?: string };
  if (!res.ok) throw new Error(json.message ?? `操作失败 (HTTP ${res.status})`);
  return { killSwitchActive: Boolean(json.killSwitchActive) };
}

// ── 开放式模拟验证 & 投资复盘学习档案类型与客户端接口（无需登录） ──────────

export interface InvestmentLessonView {
  tag: string;
  title: string;
  detail: string;
  ruleUpdate: string;
}

export type InsightAppliesToView = "BUY" | "SELL" | "HOLD" | "RISK" | "ALL";

export interface DistilledInsightView {
  id: number;
  insightKey: string;
  category: string;
  title: string;
  summary: string;
  actionRule: string;
  appliesTo: InsightAppliesToView;
  status: "ACTIVE" | "ARCHIVED";
  confidence: number;
  reinforceCount: number;
  appliedCount: number;
  firstReviewDate: string;
  lastReviewDate: string;
  lastAppliedDate: string | null;
  sourceDates: string[];
  updatedAt: string;
}

export interface AppliedReviewInsightView {
  insightKey: string;
  category: string;
  appliesTo: InsightAppliesToView;
  title: string;
  actionRule: string;
  reinforceCount?: number;
}

export interface JevDecisionView {
  modelUsed?: string;
  protocol?: string;
  pass?: boolean;
  riskVeto?: boolean;
  yesProb?: number;
  noProb?: number;
  verdict?: "是" | "否";
  // Legacy fields kept optional for older archived logs
  actionChoice?: string;
  convictionScore?: number;
  confidence?: number;
  probabilities?: { buy?: number; hold?: number; sell?: number; skip?: number };
  rationale?: string;
}

export interface DecisionLogView {
  id: number;
  decisionKey: string;
  businessDate: string;
  decisionType: string;
  planId: string | null;
  clientOrderId: string | null;
  instrument: string | null;
  code: string;
  stockName: string;
  sectorName: string;
  action: string;
  modelUsed: string;
  jevDecision: JevDecisionView;
  quantRank: number | null;
  quantScore: number | null;
  sentimentScore: number | null;
  riskTemp: number | null;
  evidence: Record<string, unknown>;
  reasoningMd: string;
  riskVerdict: string;
  executionResult: Record<string, unknown>;
  outcomeStatus: string;
  realizedReturn: number | null;
  postReflection: string | null;
  createdAt: string;
}

export interface InvestmentReviewView {
  id: number;
  reviewDate: string;
  modelUsed: string;
  headline: string;
  dataSummary: Record<string, unknown>;
  dailyReviewMd: string;
  insightsMd: string;
  lessons: InvestmentLessonView[];
  nextDayFocus: string[];
  decisionCount: number;
  updatedAt: string;
}

export interface InvestmentJournalResponse {
  today: string;
  archive: Array<{
    reviewDate: string;
    headline: string;
    modelUsed: string;
    decisionCount: number;
  }>;
  review: InvestmentReviewView | null;
  decisionStats: {
    total: number;
    wins: number;
    losses: number;
    blocked: number;
    buyCount: number;
    sellCount: number;
  };
  distilledInsights: DistilledInsightView[];
  decisions: DecisionLogView[];
}

export async function openGeneratePlanClient(date?: string): Promise<Record<string, unknown>> {
  const res = await fetch("/api/stock/open/plan", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(date ? { date } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `计划生成失败 (HTTP ${res.status})`);
  return json;
}

export async function openExecutePlanClient(
  planId: string | undefined,
  side: "BUY" | "SELL",
): Promise<Record<string, unknown>> {
  const res = await fetch("/api/stock/open/execute", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ planId, side }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `模拟执行失败 (HTTP ${res.status})`);
  return json;
}

export async function openGenerateReviewClient(date?: string): Promise<Record<string, unknown>> {
  const res = await fetch("/api/stock/open/review", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(date ? { date } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `复盘生成失败 (HTTP ${res.status})`);
  return json;
}

export async function openRunQuantClient(
  body: { mode: "sentiment" | "train-rank" | "daily-pipeline"; forceTrain?: boolean },
): Promise<Record<string, unknown>> {
  const res = await fetch("/api/stock/open/quant", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `流水线运行失败 (HTTP ${res.status})`);
  return json;
}

export async function fetchDecisionLogsClient(params: {
  q?: string;
  action?: string;
  outcome?: string;
  date?: string;
  limit?: number;
}): Promise<DecisionLogView[]> {
  const sp = new URLSearchParams();
  if (params.q) sp.set("q", params.q);
  if (params.action) sp.set("action", params.action);
  if (params.outcome) sp.set("outcome", params.outcome);
  if (params.date) sp.set("date", params.date);
  if (params.limit) sp.set("limit", String(params.limit));
  const res = await fetch(`/api/stock/decisions?${sp.toString()}`);
  const json = (await res.json().catch(() => ({ items: [] }))) as { items?: DecisionLogView[] };
  return Array.isArray(json.items) ? json.items : [];
}

// ── Batch 1-3: 宏观前瞻 / 短线排雷雷达 / 个股基本面与筹码 CYQ ──────────────

export interface StockRiskBadgeView {
  code: string;
  name: string;
  level: "CRITICAL" | "HIGH" | "WARN" | "INFO";
  inMonitorPool: boolean;
  monitorWindow: string | null;
  hasPriceAnomaly: boolean;
  anomalyRule: string | null;
  lockupRatioPct: number | null;
  lockupDate: string | null;
  lockupDaysAway: number | null;
  reductionPctTotal: number | null;
  pledgeRatioPct: number | null;
  lhbNetBuyWan: number | null;
  tags: string[];
}

export interface RiskRadarResponse {
  date: string;
  updatedAt: string;
  degraded: boolean;
  monitorPool: Array<{
    code: string;
    name: string;
    market: string;
    startDate: string;
    endDate: string;
    link: string | null;
  }>;
  anomalyDate: string;
  anomalyPool: Array<{
    code: string;
    name: string;
    market: string;
    changePct: number;
    deviationPct: number;
    days: number;
    ruleCode: number;
    rule: string;
    isToday: boolean;
  }>;
  crossAlerts: Array<{
    code: string;
    name: string;
    market: string;
    changePct: number;
    deviationPct: number;
    rule: string;
  }>;
  dragonTigerDate: string;
  dragonTigerTopBuy: Array<{
    code: string;
    name: string;
    reason: string;
    close: number;
    changePct: number;
    netBuyWan: number;
    turnoverPct: number;
  }>;
  dragonTigerTopSell: Array<{
    code: string;
    name: string;
    reason: string;
    close: number;
    changePct: number;
    netBuyWan: number;
    turnoverPct: number;
  }>;
  upcomingLockups: Array<{
    code: string;
    name: string;
    freeDate: string;
    shareType: string;
    ratioPct: number;
    marketCapYi: number;
  }>;
  recentReductions: Array<{
    code: string;
    name: string;
    holder: string;
    changePctTotal: number;
    noticeDate: string;
  }>;
  recentIncreases: Array<{
    code: string;
    name: string;
    holder: string;
    changePctTotal: number;
    noticeDate: string;
  }>;
  pledgeStatDate: string;
  highPledges: Array<{
    code: string;
    name: string;
    industry: string;
    pledgeRatioPct: number;
    pledgedMktcapYi: number;
  }>;
  riskByCode: Record<string, StockRiskBadgeView>;
}

export interface MacroRadarResponse {
  date: string;
  updatedAt: string;
  a50: {
    symbol: string;
    name: string;
    last: number;
    preSettle: number;
    changeAmt: number;
    changePct: number;
    datetime: string;
  } | null;
  yieldCurve: {
    date: string;
    y1: number | null;
    y5: number | null;
    y10: number | null;
    y30: number | null;
    y10ChangeBp: number | null;
  } | null;
  lpr: {
    date: string;
    lpr1y: number;
    lpr5y: number | null;
  } | null;
  csiValuations: Array<{
    code: string;
    name: string;
    date: string;
    peTotal: number | null;
    peCalc: number | null;
    dividendYieldPct: number | null;
  }>;
  equityRiskPremiumPct: number | null;
  macroCalendar: Array<{
    id: string;
    time: string;
    country: string;
    title: string;
    kind: "data" | "event";
    importance: number;
    actual: string | null;
    forecast: string | null;
    previous: string | null;
    unit: string | null;
  }>;
}

export interface StockFundamentalView {
  code: string;
  updatedAt: string;
  financials: {
    reportPeriod: string;
    revenueYi: number | null;
    revenueYoyPct: number | null;
    netProfitYi: number | null;
    netProfitYoyPct: number | null;
    debtRatioPct: number | null;
    operatingCashflowYi: number | null;
  } | null;
  epsForecast: Array<{
    year: string;
    orgCount: number;
    minEps: number | null;
    meanEps: number;
    maxEps: number | null;
  }>;
  forwardPe: number | null;
  epsGrowthPct: number | null;
  peg: number | null;
  cyq: {
    asOfDate: string;
    price: number;
    profitRatioPct: number;
    avgCost: number;
    cost90Low: number;
    cost90High: number;
    concentration90Pct: number;
    peakPrice: number;
  } | null;
}

export async function fetchMacroRadarClient(): Promise<MacroRadarResponse | null> {
  try {
    const res = await fetch("/api/stock/macro");
    if (!res.ok) return null;
    return (await res.json()) as MacroRadarResponse;
  } catch {
    return null;
  }
}

export async function fetchRiskRadarClient(): Promise<RiskRadarResponse | null> {
  try {
    const res = await fetch("/api/stock/risk-radar");
    if (!res.ok) return null;
    return (await res.json()) as RiskRadarResponse;
  } catch {
    return null;
  }
}

export async function fetchStockFundamentalsClient(
  codes: string[],
): Promise<Record<string, StockFundamentalView>> {
  const uniq = Array.from(new Set(codes.map((c) => c.trim()).filter(Boolean))).slice(0, 12);
  if (uniq.length === 0) return {};
  try {
    const res = await fetch(`/api/stock/fundamentals?codes=${encodeURIComponent(uniq.join(","))}`);
    if (!res.ok) return {};
    const json = (await res.json()) as { fundamentals?: Record<string, StockFundamentalView> };
    return json.fundamentals ?? {};
  } catch {
    return {};
  }
}

export type FishTierView = "深海大鱼" | "浪尖肥鱼" | "暗流潜鱼";

export interface SentimentWaveStockView {
  code: string;
  name: string;
  waveScore: number;
  fishTier: FishTierView;
  dualListResonance: boolean;
  thsRank: number | null;
  thsHeat: number | null;
  thsRankChg: number | null;
  thsTag: string | null;
  emRank: number | null;
  emRankChg: number | null;
  concepts: string[];
  price: number | null;
  changePct: number | null;
  turnoverPct: number | null;
  amplitudePct: number | null;
  mcapYi: number | null;
  telegraphHits24h: number;
  lhbNetBuyWan: number | null;
  quantRank: number | null;
  hasInteractionReply: boolean;
  reefWarnings: string[];
  valueReason: string;
}

export interface InteractionQaView {
  id: string;
  platform: "深市互动易" | "上证e互动";
  code: string;
  name: string;
  question: string;
  answer: string;
  time: string;
  inHotList: boolean;
}

export interface SentimentWaveResponse {
  updatedAt: string;
  degraded: boolean;
  summary: {
    totalTracked: number;
    dualResonanceCount: number;
    deepSeaCount: number;
    maxWaveScore: number;
    lhbOverlapCount: number;
    interactionCount: number;
    hottestConcepts: Array<{ name: string; count: number }>;
  };
  stocks: SentimentWaveStockView[];
  interactions: InteractionQaView[];
}

export async function fetchSentimentWaveClient(): Promise<SentimentWaveResponse | null> {
  try {
    const res = await fetch("/api/stock/sentiment-wave");
    if (!res.ok) return null;
    return (await res.json()) as SentimentWaveResponse;
  } catch {
    return null;
  }
}
