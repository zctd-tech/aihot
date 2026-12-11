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

export type WindDirection = "进攻偏多" | "结构轮动" | "震荡整理" | "防御偏空" | "冰点博弈";
export type DivergenceDirection = "正向共振" | "正向超预期" | "结构分化" | "反向背离" | "负向共振";
export type SectorDivergenceStatus = "正向共振" | "正向超预期" | "结构分化" | "反向背离" | "资金观望";
export type PredictionStatus = "已兑现" | "部分兑现" | "证伪" | "延续观察";
export type ThemeStage = "新启动" | "加速" | "分歧" | "延续" | "退潮";

export interface DailyHighlightItem {
  title: string;
  tag: string;
  summary: string;
  anchor?: string;
}

export interface DailyPrevCheck {
  date: string;
  prediction: string;
  actual: string;
  status: PredictionStatus;
  comment: string;
}

export interface DailyThemeTrajectory {
  theme: string;
  sectorSlug?: string | null;
  stage: ThemeStage;
  streakDays: number;
  linkedDates: string[];
  evolution: string;
}

export interface DailyIntradayPoint {
  slot: ReportSlot;
  mood: string;
  summary: string;
}

export interface DailySectorDivergenceRow {
  sector: string;
  sectorSlug: string | null;
  xwlbSignal: string;
  marketAction: string;
  changePct: number | null;
  mainNetYi: number | null;
  status: SectorDivergenceStatus;
  reason: string;
}

export interface DailyHorizonStrategy {
  window: string;
  stance: string;
  summary: string;
  drivers: string[];
  focusSectors: string[];
  tactics: string;
  invalidation: string;
}

export interface DailyKeyEvent {
  time: string;
  level: string;
  title: string;
  impact: string;
  sectors: string[];
  followUpDate?: string | null;
}

export interface DailyQuantBaseline {
  baseRiskScore: number;
  baseWindDirection: WindDirection;
  xwlbPolicyScore: number;
  marketActionScore: number;
  baseDivergenceScore: number;
  baseDivergenceDirection: DivergenceDirection;
}

export interface DailyMarketSnapshot {
  indices: IndexQuote[];
  sentiment: MarketSignalsSnapshot["sentiment"] | null;
  topIndustryFlows: BoardFlowItem[];
  topConceptFlows: BoardFlowItem[];
  hotThemes: HotThemeItem[];
  resonances: PolicyCapitalResonance[];
  macro?: MacroRadarSnapshot | null;
  riskSummary?: {
    monitorCount: number;
    anomalyCount: number;
    crossAlertNames: string[];
    lhbTopBuy: Array<{ code: string; name: string; netBuyWan: number }>;
  } | null;
  quantBaseline: DailyQuantBaseline;
  readingMinutes: number;
  telegraphCount: number;
  xwlbSegmentCount: number;
}

// ── Batch 1: 短线异动与排雷风控雷达（a-stock-data §3.6/§3.9/§8.4/§8.5/§14.3/§14.5） ──

export interface StockMonitorItem {
  code: string;
  name: string;
  market: string;
  startDate: string;
  endDate: string;
  link: string | null;
}

export interface PriceAnomalyItem {
  code: string;
  name: string;
  market: string;
  changePct: number;
  deviationPct: number;
  days: number;
  ruleCode: number;
  rule: string;
  isToday: boolean;
}

export interface DragonTigerItem {
  code: string;
  name: string;
  date: string;
  reason: string;
  close: number;
  changePct: number;
  netBuyWan: number;
  buyWan: number;
  sellWan: number;
  turnoverPct: number;
}

export interface LockupExpiryItem {
  code: string;
  name: string;
  freeDate: string;
  shareType: string;
  sharesWan: number;
  ableSharesWan: number;
  ratioPct: number;
  marketCapYi: number;
}

export interface HolderTradeItem {
  code: string;
  name: string;
  holder: string;
  direction: "增持" | "减持";
  changeSharesWan: number;
  changePctTotal: number;
  noticeDate: string;
}

export interface EquityPledgeItem {
  code: string;
  name: string;
  date: string;
  industry: string;
  pledgeRatioPct: number;
  pledgedMktcapYi: number;
}

export interface StockRiskBadge {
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

export interface RiskRadarSnapshot {
  date: string;
  updatedAt: string;
  degraded: boolean;
  monitorPool: StockMonitorItem[];
  anomalyDate: string;
  anomalyPool: PriceAnomalyItem[];
  crossAlerts: PriceAnomalyItem[];
  dragonTigerDate: string;
  dragonTigerTopBuy: DragonTigerItem[];
  dragonTigerTopSell: DragonTigerItem[];
  upcomingLockups: LockupExpiryItem[];
  recentReductions: HolderTradeItem[];
  recentIncreases: HolderTradeItem[];
  pledgeStatDate: string;
  highPledges: EquityPledgeItem[];
  riskByCode: Record<string, StockRiskBadge>;
}

// ── Batch 2: 早盘与复盘宏观视角（a-stock-data §11.3/§11.5/§11.6/§12.3/§13.5） ──

export interface A50FuturesQuote {
  symbol: string;
  name: string;
  last: number;
  preSettle: number;
  open: number;
  high: number;
  low: number;
  changeAmt: number;
  changePct: number;
  datetime: string;
}

export interface ChinaBondYieldSnapshot {
  date: string;
  y1: number | null;
  y5: number | null;
  y10: number | null;
  y30: number | null;
  y10ChangeBp: number | null;
}

export interface LprSnapshot {
  date: string;
  lpr1y: number;
  lpr5y: number | null;
}

export interface CsiIndexValuationItem {
  code: string;
  name: string;
  date: string;
  peTotal: number | null;
  peCalc: number | null;
  dividendYieldPct: number | null;
}

export interface MacroCalendarEvent {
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
}

export interface MacroRadarSnapshot {
  date: string;
  updatedAt: string;
  a50: A50FuturesQuote | null;
  yieldCurve: ChinaBondYieldSnapshot | null;
  lpr: LprSnapshot | null;
  csiValuations: CsiIndexValuationItem[];
  equityRiskPremiumPct: number | null;
  macroCalendar: MacroCalendarEvent[];
}

// ── Batch 3: 个股基本面与筹码分布（a-stock-data §2.2/§4.6/§6.4） ──

export interface FinancialReportSummary {
  reportPeriod: string;
  revenueYi: number | null;
  revenueYoyPct: number | null;
  netProfitYi: number | null;
  netProfitYoyPct: number | null;
  debtRatioPct: number | null;
  operatingCashflowYi: number | null;
}

export interface EpsForecastRow {
  year: string;
  orgCount: number;
  minEps: number | null;
  meanEps: number;
  maxEps: number | null;
}

export interface CyqSnapshot {
  asOfDate: string;
  price: number;
  profitRatioPct: number;
  avgCost: number;
  cost90Low: number;
  cost90High: number;
  concentration90Pct: number;
  peakPrice: number;
}

export interface StockFundamentalSnapshot {
  code: string;
  updatedAt: string;
  financials: FinancialReportSummary | null;
  epsForecast: EpsForecastRow[];
  forwardPe: number | null;
  epsGrowthPct: number | null;
  peg: number | null;
  cyq: CyqSnapshot | null;
}

// ── 开放验证舆情雷达：「风浪越大，鱼越贵」（a-stock-data Layer 10） ─────────

export type FishTier = "深海大鱼" | "浪尖肥鱼" | "暗流潜鱼";

export interface SentimentWaveStock {
  code: string;
  name: string;
  waveScore: number;
  fishTier: FishTier;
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

export interface InteractionQaItem {
  id: string;
  platform: "深市互动易" | "上证e互动";
  code: string;
  name: string;
  question: string;
  answer: string;
  time: string;
  inHotList: boolean;
}

export interface SentimentWaveSnapshot {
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
  stocks: SentimentWaveStock[];
  interactions: InteractionQaItem[];
}

export interface DailyStyleVerdict {
  headline: string;
  taboo: string;
}

export interface DailyShortTermMicro {
  ladderSummary: string;
  mainVsBranch: string;
  highTargets: Array<{
    name: string;
    code?: string | null;
    status: string;
    note: string;
  }>;
}

export interface DailyEditionContent {
  title: string;
  subtitle: string;
  leadParagraph: string;
  styleVerdict?: DailyStyleVerdict | null;
  highlights: DailyHighlightItem[];
  crossDay: {
    summary: string;
    prevDate: string | null;
    prevChecks: DailyPrevCheck[];
    themeTrajectories: DailyThemeTrajectory[];
  };
  marketWind: {
    direction: WindDirection;
    riskAppetiteScore: number;
    capitalStyle: string;
    summary: string;
    intradayEvolution: DailyIntradayPoint[];
    analysis: string;
    capitalDrivers: string[];
    riskAlerts: string[];
    shortTermMicro?: DailyShortTermMicro | null;
  };
  xwlbDivergence: {
    direction: DivergenceDirection;
    score: number;
    xwlbMood: string;
    marketMood: string;
    summary: string;
    attribution: string;
    expectationGap: string;
    sectorMatrix: DailySectorDivergenceRow[];
  };
  horizons: {
    shortTerm: DailyHorizonStrategy;
    mediumTerm: DailyHorizonStrategy;
    longTerm: DailyHorizonStrategy;
  };
  keyEvents: DailyKeyEvent[];
}

export interface DailyEditionNavItem {
  date: string;
  issueNumber: number;
  title: string;
  windDirection: WindDirection;
  riskAppetiteScore: number;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
}

export interface StockDailyEditionDetail {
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
  marketSnapshot: DailyMarketSnapshot;
  content: DailyEditionContent;
  generatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export type StockReviewKind = "daily" | "weekly" | "monthly";
export type StockPeriodKind = "weekly" | "monthly";

export interface PeriodEditionNavItem {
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

export interface PeriodCoveredDailySummary {
  date: string;
  issueNumber: number;
  title: string;
  windDirection: WindDirection;
  riskAppetiteScore: number;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
}

export interface PeriodMarketSnapshot {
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

export interface StockPeriodEditionDetail {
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
  marketSnapshot: PeriodMarketSnapshot;
  content: DailyEditionContent;
  generatedBy: string;
  createdAt: string;
  updatedAt: string;
}
