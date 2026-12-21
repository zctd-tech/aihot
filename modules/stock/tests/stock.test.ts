import { band, nextLevel, toCents, valuationRank, type ValuationPage } from "../valuation.ts";
import { monthlyProxy, parsePercentiles, summarize, treasuryPair, universe, weeklySeries } from "../backend/valuation-service.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import timers from "node:timers/promises";
import { after, before, test } from "node:test";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { installModules } from "@aihot/backend/modules";
import { buildApp } from "../../../apps/api/src/app.ts";
import { isWithinContinuousTradingHours, stockServerModule } from "../server.ts";
import { stub } from "../../../tests/setup.ts";
import { makeClsSign } from "../backend/cls-fetcher.ts";
import { isLegacyBseCode, marketFromCode, sanitizeReportStocks, sanitizeStocks } from "../backend/code-validator.ts";
import { computeDailyQuantBaseline } from "../backend/daily-divergence.ts";
import { aggregateHotThemes, parseSinaBoardFlowJson } from "../backend/market-signals-fetcher.ts";
import { createSectorMatcher, enrichMarketSignalsWithXwlb, matchExternalLabelToSectors } from "../backend/resonance-matcher.ts";
import { ensureStandardSectors, resetSectorSeedCache, STANDARD_SECTORS } from "../backend/sectors-seed.ts";
import { getSectorDetail, getSectorRanking } from "../backend/sector-service.ts";
import { mergeClsBatch, saveTelegraphs, listTelegraphs, pollClsMinuteWindow } from "../backend/telegraph-service.ts";
import { parseTencentQuoteText, toTencentPrefixedCode } from "../backend/tencent-quote-fetcher.ts";
import { computeMacroExposureCap, evaluateTradePlanRisk } from "../backend/risk-engine.ts";
import {
  buildRiskByCodeIndex,
  parseHolderTradeRows,
  parsePriceAnomalyPayload,
  parseStockMonitorRows,
  parseUpcomingLockupRows,
} from "../backend/risk-radar-fetcher.ts";
import { parseChinaBondHtml, parseMacroCalendarItems, parseSinaA50Text } from "../backend/macro-fetcher.ts";
import { computeChipDistribution, parseThsEpsHtml } from "../backend/fundamentals-fetcher.ts";
import { computeWaveFishScore, parseSseFeedHtml, parseSseTimeText } from "../backend/sentiment-wave-fetcher.ts";
import {
  DailyReviewInsightsSchema,
  generateDailyInvestmentReview,
  listDistilledInsights,
  normalizeInsightConfidence,
  queryDecisionLogs,
  recordDecisionLog,
  syncDecisionOutcomesFromLedger,
} from "../backend/investment-journal-service.ts";
import { persistDistilledReviewInsights } from "../backend/review-insights-service.ts";
import { acquireStockTaskLock } from "../backend/stock-task-lock.ts";
import { getTrackingDashboardData, runLongTermTrackingUpdate } from "../backend/position-tracking-service.ts";
import { dueStockMonthly, dueStockWeekly } from "../backend/period-edition-service.ts";
import { evaluateStrongSellSignal, executeScheduledPlanSide, executeTradePlanNow, generateEvidenceFrozenTradePlan, persistHoldExecutionReceipts, reviewTradePlan, TradePlanStateError } from "../backend/trade-plan-service.ts";
import { studyReport } from "../backend/funds-study.ts";
import { selectInsights } from "../backend/insight-selection.ts";
import { generateSlotReport, getOverviewData } from "../backend/report-service.ts";
import { buildSlotReportPrompt, buildTelegraphAnalyzePrompt, buildTelegraphStreamPrompt, DailyEditionSchema } from "../backend/prompts.ts";
import { evaluateCandidatesWithQwenJev, parseNoulBool, resolveSystemOneUrl } from "../backend/qwen-decision-client.ts";
import { splitManualXwlbText } from "../backend/xwlb-fetcher.ts";
import { listXwlbDays, shouldTriggerXwlbAnalysis } from "../backend/xwlb-service.ts";
import { getQuantDashboardData, toggleAccountKillSwitch } from "../backend/quant-console-service.ts";
import { parseMarkdownBlocks, parseTableSeparator, splitTableRow, visibleCellLength } from "../web/components/markdown-parser.ts";

before(async () => {
  const dbPath = new URL(config.databaseUrl).pathname;
  assert.match(dbPath, /_(test|ci)$/, `Refusing to run destructive test setup on non-test DB: ${dbPath}`);
  await sql`TRUNCATE TABLE
    stock_realized_trades,
    stock_order_attempts,
    stock_trading_positions,
    stock_tracking_notes,
    stock_tracking_watches,
    stock_decision_logs,
    stock_trade_plans,
    stock_investment_reviews,
    stock_prediction_ranks,
    stock_model_versions,
    stock_reports
    RESTART IDENTITY CASCADE`;
  installModules([stockServerModule]);
  resetSectorSeedCache();
  await ensureStandardSectors();
});

after(async () => { await stopBoss(); await closeDb(); });

test("Tonghuashun standard sector snapshot contains full industries and concepts", async () => {
  assert.ok(STANDARD_SECTORS.length >= 400, `expected >= 400 sectors, got ${STANDARD_SECTORS.length}`);
  const industries = STANDARD_SECTORS.filter((s) => s.categoryGroup === "同花顺行业");
  const concepts = STANDARD_SECTORS.filter((s) => s.categoryGroup === "同花顺概念");
  assert.ok(industries.length >= 80);
  assert.ok(concepts.length >= 300);
  const smartSpeaker = STANDARD_SECTORS.find((s) => s.name === "智能音箱");
  assert.equal(smartSpeaker?.code, "885771");

  const [row] = await sql<{ cnt: string }[]>`SELECT count(*)::text AS cnt FROM stock_sectors WHERE enabled = true`;
  assert.equal(Number(row!.cnt), STANDARD_SECTORS.length);
});

test("stock code validator enforces 6-digit prefix rules and tags dual-signal resonance", () => {
  assert.deepEqual(marketFromCode("603019"), { code: "603019", market: "主板" });
  assert.deepEqual(marketFromCode("002085"), { code: "002085", market: "主板" });
  assert.deepEqual(marketFromCode("300750"), { code: "300750", market: "创业板" });
  assert.deepEqual(marketFromCode("688981"), { code: "688981", market: "科创板" });
  assert.deepEqual(marketFromCode("920001"), { code: "920001", market: "北交所" });
  assert.equal(marketFromCode("12345"), null);
  assert.equal(marketFromCode("999999"), null);

  const cleaned = sanitizeStocks(
    [
      { name: "中科曙光", code: "603019", market: "科创板", sector: "算力租赁", logic: "测试", risk: "波动", horizon: "中线", strength: "强" },
      { name: "无效标的", code: "ABC", sector: "算力租赁" },
      { name: "中科曙光重复", code: "603019", sector: "算力租赁" },
    ],
    { defaultSignal: "财联社催化", hotSectorNames: new Set(["算力租赁"]) },
  );
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0]!.market, "主板");
  assert.equal(cleaned[0]!.signal_source, "双信号共振");
  assert.equal(isLegacyBseCode("832982"), true);
  assert.equal(isLegacyBseCode("920982"), false);
});

test("a-stock-data quote parser, BSE routing, stale detection and theme aggregation work accurately", () => {
  assert.equal(toTencentPrefixedCode("600519"), "sh600519");
  assert.equal(toTencentPrefixedCode("300750"), "sz300750");
  assert.equal(toTencentPrefixedCode("920982"), "bj920982");
  assert.equal(toTencentPrefixedCode("000300"), "sh000300");
  assert.equal(toTencentPrefixedCode("510300"), "sh510300");

  // 模拟腾讯 53+ 字段串：44=流通市值, 45=总市值, 46=PB, 39=PE_TTM
  const f = Array.from({ length: 55 }, () => "0");
  f[1] = "中船特气";
  f[3] = "24.58";
  f[4] = "23.50";
  f[5] = "23.60";
  f[31] = "1.08";
  f[32] = "4.60";
  f[37] = "12500";
  f[38] = "2.15";
  f[39] = "42.30";
  f[43] = "5.20";
  f[44] = "356.15";
  f[45] = "1300.61";
  f[46] = "4.12";
  f[47] = "28.20";
  f[48] = "18.80";
  f[49] = "1.45";
  f[52] = "44.00";

  const stale = Array.from({ length: 55 }, () => "0");
  stale[1] = "北交老码";
  stale[3] = "112.60";
  stale[4] = "112.60";
  stale[37] = "0";

  const parsed = parseTencentQuoteText(`v_sh688146="${f.join("~")}";\nv_bj832982="${stale.join("~")}";`);
  assert.equal(parsed["688146"]!.floatMcapYi, 356.15);
  assert.equal(parsed["688146"]!.mcapYi, 1300.61);
  assert.equal(parsed["688146"]!.pb, 4.12);
  assert.equal(parsed["688146"]!.peTtm, 42.3);
  assert.equal(parsed["688146"]!.isStale, false);
  assert.equal(parsed["832982"]!.isStale, true);
  assert.match(parsed["832982"]!.staleReason ?? "", /920xxx/);

  const themes = aggregateHotThemes([
    { name: "股票A", code: "600001", reason: "算力租赁+AI政务" },
    { name: "股票B", code: "600002", reason: "算力租赁+国产芯片" },
    { name: "股票C", code: "600003", reason: "AI政务+数据要素" },
  ]);
  assert.equal(themes[0]!.theme, "算力租赁");
  assert.equal(themes[0]!.count, 2);

  // 验证政策 × 资金 × 盘面 × 重点关注标的 跨源关联引擎
  const matcher = createSectorMatcher(STANDARD_SECTORS);
  const travelMatch = matchExternalLabelToSectors("旅游概念", matcher);
  assert.ok(travelMatch.some((s) => s.name === "旅游及酒店"));

  const pharmaSec = STANDARD_SECTORS.find((s) => s.name === "化学制药")!;
  const enriched = enrichMarketSignalsWithXwlb({
    signals: {
      date: "2026-11-25",
      updatedAt: "2026-11-25T10:00:00.000Z",
      degraded: false,
      sentiment: { ztCount: 40, zbCount: 10, dtCount: 2, breakRate: 20, maxHeight: 4, yztAvgPct: 2.1, promotionRate: 25, ladder: [{ days: 4, count: 1 }] },
      hotThemes: [{ theme: "流感", count: 6, samples: ["鲁抗医药"] }],
      leaders: [{ code: "600789", name: "鲁抗医药", price: 11.2, changePct: 10.02, limitDays: 2, firstSeal: "09:35:00", sealFundYi: 1.8, industry: "化学制药", reason: "流感+化学制药", boardType: "换手板" }],
      industryFlows: [{ rank: 1, code: "BK0465", name: "化学制药", changePct: 2.35, mainNetYi: 2.85, mainPct: 6.2, leader: "鲁抗医药" }],
      conceptFlows: [],
      boardFlowIndex: { 化学制药: { changePct: 2.35, mainNetYi: 2.85, leader: "鲁抗医药" } },
      hotStockReasonByCode: { "600789": "2连板 · 流感+化学制药" },
    },
    allSectors: STANDARD_SECTORS,
    rank7d: [{
      slug: pharmaSec.slug,
      code: pharmaSec.code,
      name: pharmaSec.name,
      categoryGroup: pharmaSec.categoryGroup,
      count: 3,
      prevCount: 1,
      delta: 2,
      trend: "↑+2",
      daysCovered: 2,
      latestDate: "2026-11-24",
      bullishCount: 3,
      topSubConcepts: ["创新药"],
    }],
    rank1d: [],
    focusStocks: [{
      name: "鲁抗医药",
      code: "600789",
      market: "主板",
      sector: "化学制药",
      sub_concept: "流感防治",
      signal_source: "双信号共振",
      gain_range: "+5%~+10%",
      logic: "政策与流感催化",
      risk: "追高风险",
      horizon: "短线",
      strength: "强",
      strength_reason: "资金异动",
    }],
  });

  assert.equal(enriched.resonances?.length, 1);
  assert.equal(enriched.resonances![0]!.name, "化学制药");
  assert.equal(enriched.resonances![0]!.level, "三振强共振");
  assert.equal(enriched.resonances![0]!.focusStocks[0]!.name, "鲁抗医药");
  assert.equal(enriched.industryFlows[0]!.xwlb7dCount, 3);
  assert.equal(enriched.leaders[0]!.inFocusReport, true);

  // 回归保护：东财 push2 断连降级到新浪板块资金流时，单位换算（元->亿，小数->百分比）与同花顺板块桥接准确
  const sinaRows = parseSinaBoardFlowJson([
    {
      category: "new_jdly",
      name: "酒店旅游",
      avg_changeratio: "0.01854",
      netamount: "205000000",
      ratioamount: "0.0642",
      ts_name: "中国中免",
    },
  ]);
  assert.equal(sinaRows.length, 1);
  assert.equal(sinaRows[0]!.changePct, 1.85);
  assert.equal(sinaRows[0]!.mainNetYi, 2.05);
  assert.equal(sinaRows[0]!.mainPct, 6.42);
  assert.equal(sinaRows[0]!.leader, "中国中免");
  assert.ok(matchExternalLabelToSectors("酒店旅游", matcher).some((s) => s.name === "旅游及酒店"));
});

test("CLS signature and XWLB anti-partial / manual split rules behave deterministically", () => {
  const sig = makeClsSign({ app: "CailianpressWeb", os: "web", rn: "20" });
  assert.match(sig, /^[0-9a-f]{32}$/);

  assert.equal(shouldTriggerXwlbAnalysis({ segmentCount: 5, stableHits: 2, nowHm: "20:15" }), false);
  assert.equal(shouldTriggerXwlbAnalysis({ segmentCount: 6, stableHits: 1, nowHm: "20:15" }), false);
  assert.equal(shouldTriggerXwlbAnalysis({ segmentCount: 6, stableHits: 2, nowHm: "20:15" }), true);
  assert.equal(shouldTriggerXwlbAnalysis({ segmentCount: 4, stableHits: 1, nowHm: "21:30" }), true);

  const segs = splitManualXwlbText("1. 第一条新闻内容足够长用于切分验证\n2. 第二条新闻内容也足够长用于切分验证");
  assert.equal(segs.length, 2);
});

test("sector ranking aggregates 7d/1d mentions accurately and supports drill-down", async () => {
  await sql`DELETE FROM stock_sector_mentions`;
  await sql`DELETE FROM stock_xwlb_items`;
  await sql`DELETE FROM stock_xwlb_days`;

  const semi = STANDARD_SECTORS.find((s) => s.name === "半导体")!;
  const snow = STANDARD_SECTORS.find((s) => s.name === "冰雪产业")!;

  await sql`
    INSERT INTO stock_xwlb_days (report_date, source_mode, status, segment_count, summary, market_mood, analyzed_at)
    VALUES ('2026-11-23', 'auto', 'done', 2, '昨日测试主线', '偏多', now()),
           ('2026-11-24', 'auto', 'done', 2, '今日测试主线', '偏多', now())
  `;
  const [i1] = await sql<{ id: string }[]>`INSERT INTO stock_xwlb_items (report_date, seq, title, body) VALUES ('2026-11-23', 1, '集成电路攻关', '半导体设备国产化提速') RETURNING id`;
  const [i2] = await sql<{ id: string }[]>`INSERT INTO stock_xwlb_items (report_date, seq, title, body) VALUES ('2026-11-24', 1, '芯片制造突破', '先进制程产线批量交付') RETURNING id`;
  const [i3] = await sql<{ id: string }[]>`INSERT INTO stock_xwlb_items (report_date, seq, title, body) VALUES ('2026-11-24', 2, '冰雪经济升温', '多地推出冰雪文旅消费季') RETURNING id`;

  await sql`
    INSERT INTO stock_sector_mentions (report_date, xwlb_item_id, sector_slug, sub_concepts, direction, excerpt)
    VALUES ('2026-11-23', ${Number(i1!.id)}, ${semi.slug}, '["国产设备", "光刻机", "封装"]'::jsonb, '利好', '半导体设备国产化提速'),
           ('2026-11-24', ${Number(i2!.id)}, ${semi.slug}, '["先进制程", "晶圆"]'::jsonb, '利好', '先进制程产线批量交付'),
           ('2026-11-24', ${Number(i3!.id)}, ${snow.slug}, '["冰雪旅游", "冰雪装备"]'::jsonb, '利好', '多地推出冰雪文旅消费季')
  `;

  const rank7d = await getSectorRanking("7d");
  assert.equal(rank7d.endDate, "2026-11-24");
  assert.equal(rank7d.items[0]!.slug, semi.slug);
  assert.equal(rank7d.items[0]!.count, 2);
  assert.equal(rank7d.items[0]!.daysCovered, 2);
  assert.equal(rank7d.items[1]!.slug, snow.slug);
  assert.equal(rank7d.items[1]!.count, 1);

  const detail = await getSectorDetail(semi.slug, "7d");
  assert.ok(detail);
  assert.equal(detail.mentionCount, 2);
  assert.equal(detail.evidences.length, 2);
});

test("anonymous visitors can read public stock APIs but are blocked with 401 on admin write routes", async () => {
  await saveTelegraphs(
    [{ id: 900001, ctime: 1795400000, level: "A", title: "测试电报", content: "测试电报正文内容" }],
    { autoQueueAB: false },
  );
  const saved = await listTelegraphs({ limit: 5 });
  assert.ok(saved.some((t) => t.id === 900001));

  const app = await buildApp();
  try {
    const pubRes = await app.inject({ method: "GET", url: "/api/stock/sectors?window=7d" });
    assert.equal(pubRes.statusCode, 200);

    const v1Res = await app.inject({ method: "GET", url: "/api/v1/stock/xwlb/latest" });
    assert.equal(v1Res.statusCode, 200);

    const dailyPubRes = await app.inject({ method: "GET", url: "/api/stock/daily" });
    assert.equal(dailyPubRes.statusCode, 200);

    const dailyV1Res = await app.inject({ method: "GET", url: "/api/v1/stock/daily/latest" });
    assert.equal(dailyV1Res.statusCode, 200);

    const weeklyPubRes = await app.inject({ method: "GET", url: "/api/stock/weekly" });
    assert.equal(weeklyPubRes.statusCode, 200);

    const monthlyPubRes = await app.inject({ method: "GET", url: "/api/stock/monthly" });
    assert.equal(monthlyPubRes.statusCode, 200);

    const weeklyV1Res = await app.inject({ method: "GET", url: "/api/v1/stock/weekly/latest" });
    assert.equal(weeklyV1Res.statusCode, 200);

    const monthlyV1Res = await app.inject({ method: "GET", url: "/api/v1/stock/monthly/latest" });
    assert.equal(monthlyV1Res.statusCode, 200);

    const sessionRes = await app.inject({ method: "GET", url: "/api/stock/admin/session" });
    assert.equal(sessionRes.statusCode, 200);
    assert.equal(sessionRes.json().isAdmin, false);

    // 未登录调用管理员写接口和按需解读接口必须返回 401
    for (const req of [
      { method: "POST" as const, url: "/api/stock/admin/telegraphs/900001/analyze" },
      { method: "POST" as const, url: "/api/stock/admin/reports/regenerate", payload: { slot: "evening" } },
      { method: "POST" as const, url: "/api/stock/admin/daily/regenerate", payload: { date: "2026-11-25" } },
      { method: "POST" as const, url: "/api/stock/admin/weekly/regenerate", payload: { key: "2026-W48" } },
      { method: "POST" as const, url: "/api/stock/admin/monthly/regenerate", payload: { key: "2026-11" } },
      { method: "POST" as const, url: "/api/stock/admin/xwlb", payload: { date: "2026-11-24", content: "测试新闻联播正文内容超过二十个字" } },
      { method: "GET" as const, url: "/api/stock/admin/sectors" },
    ]) {
      const r = await app.inject(req);
      assert.equal(r.statusCode, 401, `expected 401 for ${req.method} ${req.url}, got ${r.statusCode}`);
    }
  } finally {
    await app.close();
  }
});

test("daily divergence baseline distinguishes positive resonance from negative divergence", () => {
  const semi = STANDARD_SECTORS.find((s) => s.name === "半导体")!;
  const aero = STANDARD_SECTORS.find((s) => s.name === "商业航天")!;
  const rank1d = [
    {
      slug: semi.slug,
      code: semi.code,
      name: semi.name,
      categoryGroup: semi.categoryGroup,
      count: 2,
      prevCount: 1,
      delta: 1,
      trend: "↑+1",
      daysCovered: 1,
      latestDate: "2026-11-25",
      bullishCount: 2,
      topSubConcepts: ["光刻机"],
    },
    {
      slug: aero.slug,
      code: aero.code,
      name: aero.name,
      categoryGroup: aero.categoryGroup,
      count: 2,
      prevCount: 0,
      delta: 2,
      trend: "新上榜",
      daysCovered: 1,
      latestDate: "2026-11-25",
      bullishCount: 2,
      topSubConcepts: ["卫星互联网"],
    },
  ];

  // 场景一：联播偏多 + 盘面大涨 + 主力净流入 → 正向共振
  const bull = computeDailyQuantBaseline({
    indices: [
      { key: "sh000001", name: "上证指数", short: "上证", value: "3400.00", change: 1.45, changeAmt: 48, closed: true },
      { key: "sz399006", name: "创业板指", short: "创业", value: "2300.00", change: 2.3, changeAmt: 51, closed: true },
    ],
    signals: {
      date: "2026-11-25",
      updatedAt: "2026-11-25T12:00:00Z",
      degraded: false,
      sentiment: { ztCount: 85, zbCount: 12, dtCount: 2, breakRate: 12.4, maxHeight: 6, yztAvgPct: 3.1, promotionRate: 40, ladder: [] },
      hotThemes: [],
      leaders: [],
      industryFlows: [],
      conceptFlows: [],
      boardFlowIndex: {},
      hotStockReasonByCode: {},
      sectorSignalsBySlug: {
        [semi.slug]: { slug: semi.slug, sectorName: semi.name, matchedBoardName: semi.name, changePct: 3.1, mainNetYi: 15.2, leader: "中芯国际", hotStockCount: 5, hotSamples: [], matchedThemes: [], xwlb7dCount: 4, xwlb1dCount: 2, xwlbTrend: "↑", resonanceLevel: "三振强共振" },
        [aero.slug]: { slug: aero.slug, sectorName: aero.name, matchedBoardName: aero.name, changePct: 2.5, mainNetYi: 8.6, leader: "中国卫星", hotStockCount: 3, hotSamples: [], matchedThemes: [], xwlb7dCount: 3, xwlb1dCount: 2, xwlbTrend: "↑", resonanceLevel: "政策×资金" },
      },
    },
    slotMoods: [{ slot: "evening", mood: "偏多" }],
    xwlbMood: "偏多",
    rank1d,
    rank7d: rank1d,
  });
  assert.equal(bull.baseline.baseDivergenceDirection, "正向共振");
  assert.ok(bull.baseline.baseDivergenceScore >= 40, `expected >= 40, got ${bull.baseline.baseDivergenceScore}`);
  assert.equal(bull.sectorBaselineMatrix[0]!.status, "正向共振");

  // 场景二：联播偏多 + 盘面大跌 + 联播板块主力流出 → 反向背离
  const bear = computeDailyQuantBaseline({
    indices: [
      { key: "sh000001", name: "上证指数", short: "上证", value: "3250.00", change: -1.35, changeAmt: -44, closed: true },
      { key: "sz399006", name: "创业板指", short: "创业", value: "2120.00", change: -2.4, changeAmt: -52, closed: true },
    ],
    signals: {
      date: "2026-11-25",
      updatedAt: "2026-11-25T12:00:00Z",
      degraded: false,
      sentiment: { ztCount: 22, zbCount: 24, dtCount: 18, breakRate: 52.1, maxHeight: 2, yztAvgPct: -2.5, promotionRate: 10, ladder: [] },
      hotThemes: [],
      leaders: [],
      industryFlows: [],
      conceptFlows: [],
      boardFlowIndex: {},
      hotStockReasonByCode: {},
      sectorSignalsBySlug: {
        [semi.slug]: { slug: semi.slug, sectorName: semi.name, matchedBoardName: semi.name, changePct: -2.8, mainNetYi: -18.5, leader: "", hotStockCount: 0, hotSamples: [], matchedThemes: [], xwlb7dCount: 4, xwlb1dCount: 2, xwlbTrend: "↑", resonanceLevel: null },
        [aero.slug]: { slug: aero.slug, sectorName: aero.name, matchedBoardName: aero.name, changePct: -1.4, mainNetYi: -6.2, leader: "", hotStockCount: 0, hotSamples: [], matchedThemes: [], xwlb7dCount: 3, xwlb1dCount: 2, xwlbTrend: "↑", resonanceLevel: null },
      },
    },
    slotMoods: [{ slot: "evening", mood: "偏空" }],
    xwlbMood: "偏多",
    rank1d,
    rank7d: rank1d,
  });
  assert.equal(bear.baseline.baseDivergenceDirection, "反向背离");
  assert.ok(bear.baseline.baseDivergenceScore <= -40, `expected <= -40, got ${bear.baseline.baseDivergenceScore}`);
  assert.equal(bear.sectorBaselineMatrix[0]!.status, "反向背离");
});

test("four-layer deterministic risk firewall enforces macro cap, RISK_ONLY veto, concentration and kill-switch", () => {
  // L1 ice-point lock
  const ice = computeMacroExposureCap({ riskAppetiteScore: 18, breakRate: 48, dtCount: 60, killSwitchActive: false });
  assert.equal(ice.maxExposurePct, 20);
  assert.equal(ice.label, "冰点防御");

  // L3 kill-switch lock
  const killed = computeMacroExposureCap({ riskAppetiteScore: 80, breakRate: 10, dtCount: 1, killSwitchActive: true, killSwitchReason: "月度回撤触及 -8%" });
  assert.equal(killed.maxExposurePct, 0);

  // L1-L4 combined audit
  const audit = evaluateTradePlanRisk({
    businessDate: "2026-11-25",
    planId: "plan_test_001",
    macro: { riskAppetiteScore: 65, breakRate: 18, dtCount: 3, killSwitchActive: false },
    allowedPrefixes: ["SH60", "SZ00"],
    singleStockMaxPct: 35,
    sectorMaxPct: 50,
    candidates: [
      { instrument: "SH600519", stockName: "贵州茅台", sectorName: "白酒", action: "BUY", targetWeightPct: 45 },
      { instrument: "SZ000858", stockName: "五粮液", sectorName: "白酒", action: "BUY", targetWeightPct: 30 },
      { instrument: "SH600001", stockName: "暴雷股", sectorName: "软件开发", action: "BUY", targetWeightPct: 25, riskOnlyVeto: true },
      { instrument: "SH600002", stockName: "*ST退市", sectorName: "钢铁", action: "BUY", targetWeightPct: 20, isSt: true },
      { instrument: "SH600003", stockName: "闪崩股", sectorName: "煤炭", action: "BUY", targetWeightPct: 20, recentLimitDowns10d: 3 },
      { instrument: "SZ300750", stockName: "创业板股", sectorName: "电池", action: "BUY", targetWeightPct: 20 },
    ],
  });

  assert.equal(audit.passed, true);
  assert.equal(audit.cappedWeights["SH600519"], 35); // capped by single-stock 35%
  assert.equal(audit.cappedWeights["SZ000858"], 15); // capped by sector 50% - 35% = 15%
  assert.ok(audit.blockedInstruments.includes("SH600001")); // L2 RISK_ONLY veto
  assert.ok(audit.blockedInstruments.includes("SH600002")); // L2 ST block
  assert.ok(audit.blockedInstruments.includes("SH600003")); // L2 recent limit-downs block
  assert.ok(audit.blockedInstruments.includes("SZ300750")); // L4 prefix block
});

test("quant and trading API endpoints enforce public read-only vs admin auth and trade plan state machine", async () => {
  // Seed a model version & ensemble ranking row so deterministic EvidenceBundle generation works offline
  const [mv] = await sql<{ id: string }[]>`
    INSERT INTO stock_model_versions (model_id, artifact_hash, algorithm, feature_set, role_mode, ensemble_weight, contract_hash)
    VALUES ('ENSEMBLE_FUSION', 'test_hash_ensemble_v1', 'ContinuousRankEnsemble', 'LGB+XGB+LSTM', 'ACTIVE', 1.0, 'c_v1')
    ON CONFLICT (artifact_hash) DO UPDATE SET updated_at = now()
    RETURNING id
  `;
  const mvid = Number(mv!.id);
  await sql`
    INSERT INTO stock_prediction_ranks (
      model_version_id, model_id, prediction_date, execution_date, instrument,
      stock_name, rank, score, expected_return, up_prob, downside_quantile, sentiment_score, sector_name, meta_json
    )
    VALUES
      (${mvid}, 'ENSEMBLE_FUSION', '2026-11-25', '2026-11-26', 'SH600519', '贵州茅台', 1, 0.91, 0.018, 0.62, -0.025, 0.35, '白酒', '{"close":1520,"lgbPct":0.95,"xgbPct":0.88,"lstmPct":0.90}'::jsonb),
      (${mvid}, 'ENSEMBLE_FUSION', '2026-11-25', '2026-11-26', 'SZ000333', '美的集团', 2, 0.87, 0.014, 0.59, -0.028, 0.20, '白色家电', '{"close":74.5,"lgbPct":0.89,"xgbPct":0.85,"lstmPct":0.86}'::jsonb)
    ON CONFLICT (model_version_id, prediction_date, instrument) DO UPDATE SET score = EXCLUDED.score
  `;

  // Seed recent report mention so both top-ranked stocks reach strong-signal threshold deterministically offline
  await sql`
    INSERT INTO stock_reports (report_date, slot, summary, market_mood, stocks_json, constraints_json, generated_by)
    VALUES (
      '2026-11-25'::date, 'evening', '测试强信号研报', '偏多',
      '[{"code":"600519","name":"贵州茅台","sector":"白酒"},{"code":"000333","name":"美的集团","sector":"白色家电"}]'::jsonb,
      '{}'::jsonb, 'schedule'
    )
    ON CONFLICT (report_date, slot) DO UPDATE SET stocks_json = EXCLUDED.stocks_json
  `;

  const plan = await generateEvidenceFrozenTradePlan({ businessDate: "2026-11-25", generatedBy: "open-arena" });
  assert.equal(plan.status, "AUTO_APPROVED");
  assert.ok(plan.evidence_hash.length === 16);
  assert.ok(Array.isArray(plan.items_json) && plan.items_json.length >= 2);

  // Every planned investment decision must be permanently archived in stock_decision_logs with binary Qwen Jev judgment
  const logged = await queryDecisionLogs({ date: "2026-11-25" });
  assert.ok(logged.length >= 2, `expected >= 2 logged decisions, got ${logged.length}`);
  const maotaiLog = logged.find((d) => d.instrument === "SH600519" && d.planId === plan.plan_id);
  assert.ok(maotaiLog);
  assert.ok(maotaiLog.jevDecision.verdict === "是" || maotaiLog.jevDecision.verdict === "否");
  assert.equal(typeof maotaiLog.jevDecision.pass, "boolean");
  assert.equal(typeof maotaiLog.jevDecision.riskVeto, "boolean");
  assert.equal("rationale" in maotaiLog.jevDecision, false);

  // Daily investment review summarizes account, quant ranks & decision archive
  const review = await generateDailyInvestmentReview({ reviewDate: "2026-11-25" });
  assert.equal(review.review_date, "2026-11-25");
  assert.ok(String(review.daily_review_md).length > 20);
  assert.equal(review.model_used, "deterministic-review-v1");
  assert.deepEqual(review.lessons_json, []);

  const approved = await reviewTradePlan({ planId: plan.plan_id, decision: "APPROVED", reviewedBy: "admin:test", note: "ok" });
  assert.equal(approved?.status, "APPROVED");
  await assert.rejects(
    () => reviewTradePlan({ planId: plan.plan_id, decision: "REJECTED", reviewedBy: "admin:test" }),
    TradePlanStateError,
  );

  const app = await buildApp();
  const qRes = await app.inject({ method: "GET", url: "/api/stock/quant" });
  assert.equal(qRes.statusCode, 200);
  const qBody = qRes.json() as { rankings: unknown[]; models: unknown[] };
  assert.ok(qBody.rankings.length >= 2);

  const tRes = await app.inject({ method: "GET", url: "/api/stock/trading" });
  assert.equal(tRes.statusCode, 200);
  const tBody = tRes.json() as { plans: Array<{ planId: string }>; systemExecutionMode: string };
  assert.ok(tBody.plans.some((p) => p.planId === plan.plan_id));

  // Open journal & decision archive endpoints work without login
  const jRes = await app.inject({ method: "GET", url: "/api/stock/journal?date=2026-11-25" });
  assert.equal(jRes.statusCode, 200);
  const jBody = jRes.json() as { review: { reviewDate: string } | null; decisions: unknown[]; decisionStats: { total: number } };
  assert.equal(jBody.review?.reviewDate, "2026-11-25");
  assert.ok(jBody.decisions.length >= 2);
  assert.ok(jBody.decisionStats.total >= 2);

  const dRes = await app.inject({ method: "GET", url: "/api/stock/decisions?q=茅台" });
  assert.equal(dRes.statusCode, 200);
  const dBody = dRes.json() as { items: Array<{ instrument: string }> };
  assert.ok(dBody.items.some((i) => i.instrument === "SH600519"));

  // Manual plan/review/execute triggers are admin-only to prevent token abuse; unauthenticated requests MUST return 401
  const openReviewRes = await app.inject({ method: "POST", url: "/api/stock/open/review", payload: { date: "2026-11-25" } });
  assert.equal(openReviewRes.statusCode, 401);
  const openPlanRes = await app.inject({ method: "POST", url: "/api/stock/open/plan", payload: { date: "2026-11-25" } });
  assert.equal(openPlanRes.statusCode, 401);
  const openExecRes = await app.inject({ method: "POST", url: "/api/stock/open/execute", payload: { side: "BUY" } });
  assert.equal(openExecRes.statusCode, 401);

  const openQuantRes = await app.inject({ method: "POST", url: "/api/stock/open/quant", payload: { mode: "sentiment" } });
  assert.equal(openQuantRes.statusCode, 401);

  // Unauthenticated admin write endpoints MUST still return 401
  const unauthQuant = await app.inject({ method: "POST", url: "/api/stock/admin/quant/run", payload: { mode: "sentiment" } });
  assert.equal(unauthQuant.statusCode, 401);
  const unauthPlan = await app.inject({ method: "POST", url: "/api/stock/admin/plans/generate", payload: {} });
  assert.equal(unauthPlan.statusCode, 401);
  await app.close();
});

test("stock review due-period schedule logic matches Saturday 09:00 weekly and 1st 09:30 monthly cadences", () => {
  // Friday 2026-11-27 15:00 Beijing -> last completed week is 2026-W47
  assert.equal(dueStockWeekly(new Date("2026-11-27T15:00:00+08:00")), "2026-W47");
  // Saturday 2026-11-28 08:59 Beijing -> still 2026-W47
  assert.equal(dueStockWeekly(new Date("2026-11-28T08:59:00+08:00")), "2026-W47");
  // Saturday 2026-11-28 09:00 Beijing -> current week 2026-W48 becomes due
  assert.equal(dueStockWeekly(new Date("2026-11-28T09:00:00+08:00")), "2026-W48");
  // Sunday 2026-11-29 12:00 Beijing -> 2026-W48
  assert.equal(dueStockWeekly(new Date("2026-11-29T12:00:00+08:00")), "2026-W48");

  // 1st of month before 09:30 -> two months ago; at/after 09:30 -> previous month
  assert.equal(dueStockMonthly(new Date("2026-12-01T09:00:00+08:00")), "2026-10");
  assert.equal(dueStockMonthly(new Date("2026-12-01T09:30:00+08:00")), "2026-11");
  assert.equal(dueStockMonthly(new Date("2026-12-05T10:00:00+08:00")), "2026-11");
});

test("Batch 1-3 parsers (monitor/anomaly/risk firewall/A50/ChinaBond/THS EPS/CYQ) work accurately", () => {
  // 1. Monitor pool handles SH/SZ/BJ ("B"), active date window, and rejects non-A-share ETFs/B-shares
  const monitor = parseStockMonitorRows(
    [
      { STKCODE: "920575", STKNAME: "*ST康乐", MARKET: "B", VALIDATESTARTDATE: "2026-11-20", VALIDATEENDDATE: "2026-12-04" },
      { STKCODE: "513100", STKNAME: "纳指ETF", MARKET: "1", VALIDATESTARTDATE: "2026-11-20", VALIDATEENDDATE: "2026-12-04" },
      { STKCODE: "200512", STKNAME: "闽灿坤B", MARKET: "0", VALIDATESTARTDATE: "2026-11-20", VALIDATEENDDATE: "2026-12-04" },
      { STKCODE: "600001", STKNAME: "过期监控", MARKET: "1", VALIDATESTARTDATE: "2026-10-01", VALIDATEENDDATE: "2026-10-15" },
    ],
    "2026-11-27",
  );
  assert.equal(monitor.length, 1);
  assert.equal(monitor[0]!.market, "BJ");

  // 1b. Upcoming lockups uses TOTAL_RATIO (not FREE_RATIO) & LIFT_MARKET_CAP (万元→亿元), filtering non-A-shares
  const lockups = parseUpcomingLockupRows([
    { SECURITY_CODE: "688795", SECURITY_NAME_ABBR: "摩尔线程", FREE_DATE: "2026-12-05", FREE_SHARES_TYPE: "首发原股东", FREE_SHARES: 12000, ABLE_FREE_SHARES: 12000, TOTAL_RATIO: 0.5846, FREE_RATIO: 3.32, LIFT_MARKET_CAP: 53450.26 },
    { SECURITY_CODE: "513100", SECURITY_NAME_ABBR: "纳指ETF", FREE_DATE: "2026-12-05", TOTAL_RATIO: 0.25, LIFT_MARKET_CAP: 10000 },
  ]);
  assert.equal(lockups.length, 1);
  assert.equal(lockups[0]!.ratioPct, 58.46);
  assert.equal(lockups[0]!.marketCapYi, 5.35);

  // 1c. Holder trades uses CHANGE_RATE (not AFTER_CHANGE_RATE), filters passive ETFs, and deduplicates
  const holderTrades = parseHolderTradeRows([
    { SECURITY_CODE: "688037", SECURITY_NAME_ABBR: "芯源微", HOLDER_NAME: "某实控人", DIRECTION: "减持", CHANGE_NUM_SYMBOL: -150, CHANGE_RATE: 2.6557, AFTER_CHANGE_RATE: 6.559, NOTICE_DATE: "2026-11-25" },
    { SECURITY_CODE: "688037", SECURITY_NAME_ABBR: "芯源微", HOLDER_NAME: "某实控人", DIRECTION: "减持", CHANGE_NUM_SYMBOL: -100, CHANGE_RATE: 1.1, AFTER_CHANGE_RATE: 7.5, NOTICE_DATE: "2026-11-25" },
    { SECURITY_CODE: "688019", SECURITY_NAME_ABBR: "安集科技", HOLDER_NAME: "华夏上证科创板半导体材料设备主题交易型开放式指数证券投资基金", DIRECTION: "减持", CHANGE_NUM_SYMBOL: -50, CHANGE_RATE: 0.4, AFTER_CHANGE_RATE: 4.906, NOTICE_DATE: "2026-11-25" },
    { SECURITY_CODE: "200512", SECURITY_NAME_ABBR: "闽灿坤B", HOLDER_NAME: "某股东", DIRECTION: "减持", CHANGE_NUM_SYMBOL: -50, CHANGE_RATE: 3.0, NOTICE_DATE: "2026-11-25" },
  ]);
  assert.equal(holderTrades.reductions.length, 1);
  assert.equal(holderTrades.reductions[0]!.code, "688037");
  assert.equal(holderTrades.reductions[0]!.changePctTotal, 2.656);

  // 1d. Macro calendar keeps China-only events with importance >= 3
  const chinaCal = parseMacroCalendarItems([
    { id: "1", public_date: 1795740000, country: "中国", title: "11月官方制造业PMI", importance: 3, actual: "50.3", forecast: "50.1", previous: "50.0", unit: "%" },
    { id: "2", public_date: 1795740100, country: "美国", title: "初请失业金人数", importance: 4, actual: "210", forecast: "215", previous: "212", unit: "万人" },
    { id: "3", public_date: 1795740200, country: "中国", title: "低重要度事件", importance: 2 },
  ]);
  assert.equal(chinaCal.length, 1);
  assert.equal(chinaCal[0]!.country, "中国");
  assert.equal(chinaCal[0]!.title, "11月官方制造业PMI");

  // 2. Price anomaly handles STAR stricter rules (s=6, e=4 -> 40) and BJ routing
  const anomaly = parsePriceAnomalyPayload({
    result: 0,
    date: "20261126",
    data: [
      { c: "688001", n: "华兴源创", m: 1, s: 6, e: 4, a: 12.5, x: 155.2, d: 10, o: 1 },
      { c: "920575", n: "*ST康乐", m: 0, s: 8, e: 8, a: 29.9, x: 95.1, d: 10, o: 1 },
    ],
  });
  assert.equal(anomaly.date, "2026-11-26");
  assert.equal(anomaly.items[0]!.ruleCode, 40);
  assert.equal(anomaly.items[1]!.market, "BJ");
  assert.throws(() => parsePriceAnomalyPayload({ result: 1001, msg: "unknow team" }));

  // 3. Risk badge aggregation & L2 Risk Firewall rules (monitor block, lockup block, pledge block, anomaly cap)
  const riskIdx = buildRiskByCodeIndex({
    today: "2026-11-27",
    monitorPool: monitor,
    anomalyPool: anomaly.items,
    dragonTiger: [{ code: "600519", name: "贵州茅台", date: "2026-11-26", reason: "大额净买", close: 1500, changePct: 3.2, netBuyWan: 25000, buyWan: 35000, sellWan: 10000, turnoverPct: 1.5 }],
    upcomingLockups: [{ code: "600111", name: "大额解禁股", freeDate: "2026-12-01", shareType: "首发原股东", sharesWan: 5000, ableSharesWan: 5000, ratioPct: 18.5, marketCapYi: 45 }],
    recentReductions: [{ code: "600222", name: "减持股", holder: "某股东", direction: "减持", changeSharesWan: -800, changePctTotal: 2.5, noticeDate: "2026-11-25" }],
    highPledges: [{ code: "600333", name: "高质押股", date: "2026-11-20", industry: "综合", pledgeRatioPct: 58.2, pledgedMktcapYi: 12 }],
  });
  assert.equal(riskIdx["920575"]!.level, "CRITICAL");
  assert.equal(riskIdx["600111"]!.level, "HIGH");
  assert.equal(riskIdx["600333"]!.level, "HIGH");
  assert.equal(riskIdx["600519"]!.lhbNetBuyWan, 25000);

  const audit = evaluateTradePlanRisk({
    businessDate: "2026-11-27",
    macro: { riskAppetiteScore: 65, breakRate: 15, dtCount: 3, killSwitchActive: false },
    candidates: [
      { instrument: "SH600010", stockName: "监控股", sectorName: "钢铁", action: "BUY", targetWeightPct: 25, inMonitorPool: true },
      { instrument: "SH600111", stockName: "大额解禁股", sectorName: "小金属", action: "BUY", targetWeightPct: 25, upcomingLockupRatioPct: 18.5, upcomingLockupDays: 4 },
      { instrument: "SH600333", stockName: "高质押股", sectorName: "综合", action: "BUY", targetWeightPct: 25, highPledgeRatioPct: 58.2 },
      { instrument: "SH600222", stockName: "异动减持股", sectorName: "医药", action: "BUY", targetWeightPct: 30, hasPriceAnomaly: true, recentReductionPct: 2.5 },
    ],
  });
  assert.ok(audit.blockedInstruments.includes("SH600010"));
  assert.ok(audit.blockedInstruments.includes("SH600111"));
  assert.ok(audit.blockedInstruments.includes("SH600333"));
  assert.equal(audit.cappedWeights["SH600222"], 15);

  // 4. Macro parsers: Sina A50 & ChinaBond HTML
  const a50 = parseSinaA50Text('var hq_str_hf_CHA50CFD="12600.00,,12598,12601,12650,12480,08:30:00,12500.00,12510,0,0,0,2026-11-27,富时中国A50指数";');
  assert.equal(a50?.last, 12600);
  assert.equal(a50?.changePct, 0.8);

  const bond = parseChinaBondHtml(`
    <table></table><table></table>
    <table>
      <tr><th>曲线名称</th><th>日期</th><th>3月</th><th>6月</th><th>1年</th><th>3年</th><th>5年</th><th>7年</th><th>10年</th><th>30年</th></tr>
      <tr><td>中债国债收益率曲线</td><td>2026-11-25</td><td>1.3</td><td>1.35</td><td>1.40</td><td>1.55</td><td>1.70</td><td>1.85</td><td>2.05</td><td>2.25</td></tr>
      <tr><td>中债国债收益率曲线</td><td>2026-11-26</td><td>1.3</td><td>1.35</td><td>1.42</td><td>1.56</td><td>1.72</td><td>1.87</td><td>2.08</td><td>2.28</td></tr>
    </table>
  `);
  assert.equal(bond?.date, "2026-11-26");
  assert.equal(bond?.y10, 2.08);
  assert.equal(bond?.y10ChangeBp, 3);

  // 5. Fundamentals parsers: THS EPS & TS CYQ invariants
  const eps = parseThsEpsHtml(`
    <table>
      <tr><th>年度</th><th>预测机构数</th><th>最小值</th><th>均值</th><th>最大值</th></tr>
      <tr><td>2026</td><td>44</td><td>64.62</td><td>66.85</td><td>70.79</td></tr>
      <tr><td>2027</td><td>44</td><td>67.23</td><td>70.82</td><td>77.06</td></tr>
    </table>
  `);
  assert.equal(eps.length, 2);
  assert.equal(eps[0]!.meanEps, 66.85);
  assert.equal(eps[1]!.orgCount, 44);

  const cyq = computeChipDistribution(
    Array.from({ length: 30 }, (_, i) => ({
      date: `2026-10-${String(i + 1).padStart(2, "0")}`,
      high: 10.5 + i * 0.1,
      low: 9.8 + i * 0.1,
      close: 10.2 + i * 0.1,
      turnoverPct: 2.5,
    })),
  );
  assert.ok(cyq !== null);
  assert.ok(cyq!.profitRatioPct >= 0 && cyq!.profitRatioPct <= 100);
  assert.ok(cyq!.cost90Low <= cyq!.cost90High);
  assert.ok(cyq!.concentration90Pct >= 0);
});

test("Sentiment Wave ('风浪越大，鱼越贵') scoring and SSE e-interaction parser work accurately", () => {
  const bigFish = computeWaveFishScore({
    thsRank: 2,
    thsRankChg: 25,
    thsTag: "5天4板",
    emRank: 3,
    emRankChg: 18,
    turnoverPct: 16.5,
    amplitudePct: 11.2,
    changePct: 9.98,
    lhbNetBuyWan: 18000,
    telegraphHits24h: 2,
    hasInteractionReply: true,
    quantRank: 5,
  });
  assert.ok(bigFish.waveScore >= 85, `expected >= 85, got ${bigFish.waveScore}`);
  assert.equal(bigFish.fishTier, "深海大鱼");

  const smallFish = computeWaveFishScore({
    thsRank: 45,
    thsRankChg: 0,
    thsTag: null,
    emRank: null,
    emRankChg: null,
    turnoverPct: 1.2,
    amplitudePct: 1.8,
    changePct: 0.5,
    lhbNetBuyWan: null,
    telegraphHits24h: 0,
    hasInteractionReply: false,
    quantRank: null,
  });
  assert.ok(smallFish.waveScore < 40);
  assert.equal(smallFish.fishTier, "暗流潜鱼");

  // Call-auction 09:15-09:30 zero-quote normalization keeps dual-list leaders in 深海大鱼
  const callAuctionLeader = computeWaveFishScore({
    thsRank: 3,
    thsRankChg: 15,
    thsTag: "人气龙头",
    emRank: 1,
    emRankChg: 8,
    turnoverPct: 0,
    amplitudePct: 0,
    changePct: 0,
    lhbNetBuyWan: 9000,
    telegraphHits24h: 1,
    hasInteractionReply: false,
    quantRank: null,
  });
  assert.ok(callAuctionLeader.waveScore >= 76, `expected >= 76 during call auction, got ${callAuctionLeader.waveScore}`);
  assert.equal(callAuctionLeader.fishTier, "深海大鱼");

  // SSE relative & absolute time parsing (fixed Beijing now = 2026-11-27 09:00 UTC+8)
  const fixedNow = Date.parse("2026-11-27T09:00:00+08:00");
  assert.equal(parseSseTimeText("2026年11月25日 17:47", fixedNow), "2026-11-25 17:47");
  assert.equal(parseSseTimeText("昨天 18:22", fixedNow), "2026-11-26 18:22");
  assert.equal(parseSseTimeText("30分钟前", fixedNow), "2026-11-27 08:30");

  const parsedFeed = parseSseFeedHtml(`
    <div class="m_feed_item" id="item-998877">
      <div class="m_feed_detail m_qa_detail">
        <div class="m_feed_txt"><a href="#">:中科曙光(603019)</a>算力订单进展如何？</div>
        <div class="m_feed_from"><span>昨天 14:10</span></div>
      </div>
      <div class="m_feed_detail m_qa">
        <div class="m_feed_txt">您好，目前液冷与算力集群业务稳步推进。</div>
        <div class="m_feed_from"><span>昨天 18:22</span></div>
      </div>
    </div>
  `, fixedNow);
  assert.equal(parsedFeed.length, 1);
  assert.equal(parsedFeed[0]!.code, "603019");
  assert.equal(parsedFeed[0]!.name, "中科曙光");
  assert.equal(parsedFeed[0]!.time, "2026-11-26 18:22");
});

test("long-term tracking update writes detailed multi-section retrospective and quantHistory context", async () => {
  const [mv] = await sql<{ id: string }[]>`
    INSERT INTO stock_model_versions (model_id, artifact_hash, algorithm, feature_set, role_mode, ensemble_weight, contract_hash)
    VALUES ('ENSEMBLE_FUSION', 'test_hash_tracking_v2', 'ContinuousRankEnsemble', 'LGB+XGB+LSTM', 'ACTIVE', 1.0, 'c_v2')
    ON CONFLICT (artifact_hash) DO UPDATE SET updated_at = now()
    RETURNING id
  `;
  const mvid = Number(mv!.id);
  await sql`
    INSERT INTO stock_prediction_ranks (
      model_version_id, model_id, prediction_date, execution_date, instrument,
      stock_name, rank, score, expected_return, up_prob, downside_quantile, sentiment_score, sector_name, meta_json
    )
    VALUES
      (${mvid}, 'ENSEMBLE_FUSION', '2026-11-25', '2026-11-26', 'SH600050', '中国联通', 2, 0.88, 0.011, 0.56, -0.022, 0.12, '通信服务', '{}'::jsonb),
      (${mvid}, 'ENSEMBLE_FUSION', '2026-11-26', '2026-11-27', 'SH600050', '中国联通', 1, 0.90, 0.013, 0.58, -0.021, 0.18, '通信服务', '{}'::jsonb)
    ON CONFLICT (model_version_id, prediction_date, instrument) DO UPDATE SET rank = EXCLUDED.rank, score = EXCLUDED.score
  `;

  await sql`
    INSERT INTO stock_trading_accounts (account_key, execution_mode, initial_cash, available_cash)
    VALUES ('paper:default', 'paper', 100000, 80000)
    ON CONFLICT (account_key) DO NOTHING
  `;
  await sql`
    INSERT INTO stock_trading_positions (account_key, instrument, stock_name, quantity, available_quantity, avg_cost, last_price, buy_date)
    VALUES ('paper:default', 'SH600050', '中国联通', 2000, 2000, 4.47, 4.56, '2026-11-26'::date)
    ON CONFLICT (account_key, instrument) DO UPDATE SET quantity = EXCLUDED.quantity, avg_cost = EXCLUDED.avg_cost, last_price = EXCLUDED.last_price
  `;

  await runLongTermTrackingUpdate({ trackDate: "2026-11-27", attemptTag: "test:tracking" });
  const dash = await getTrackingDashboardData();
  const unicom = dash.holding.find((w) => w.instrument === "SH600050");
  assert.ok(unicom, "expected SH600050 in holding tracking dashboard");
  assert.ok(unicom.notes.length >= 1, "expected at least 1 tracking note");

  const latest = unicom.notes[0]!;
  assert.match(latest.analysisMd, /### 一、原买入逻辑逐条验真/);
  assert.match(latest.analysisMd, /### 二、板块资金与热点共振/);
  assert.match(latest.analysisMd, /### 三、政策催化、电报与风控排雷/);
  assert.match(latest.analysisMd, /### 四、大盘风向与攻防预案/);
  const qh = (latest.insightContext as { quantHistory?: Array<{ rank: number }> }).quantHistory;
  assert.ok(Array.isArray(qh) && qh.length >= 2, "expected quantHistory persisted inside insightContext");
  assert.equal(qh[0]!.rank, 1);
});

test("daily investment review distills & reinforces insights across days and feeds them into open verification", async t => {
  await sql`DELETE FROM stock_review_insights`;
  await sql`DELETE FROM stock_investment_reviews WHERE review_date IN ('2026-11-26', '2026-11-27')`;

  // A deterministic review does not seed investment rules.
  assert.deepEqual(await listDistilledInsights({ status: "ACTIVE" }), []);
  const historical = await generateDailyInvestmentReview({ reviewDate: "2026-11-26" });
  assert.equal(historical.data_summary_json.totalEquity, null);
  assert.equal(historical.data_summary_json.openPositionsCount, null);
  assert.deepEqual(await listDistilledInsights({ status: "ACTIVE" }), []);

  // A failed rerun cannot replace a prior model review.
  await sql`UPDATE stock_investment_reviews
    SET model_used = 'fixture-model', headline = '已归档的有效复盘正文'
    WHERE review_date = '2026-11-26'`;
  const retry = await generateDailyInvestmentReview({ reviewDate: "2026-11-26" });
  assert.equal(retry.headline, "已归档的有效复盘正文");

  const rules = [
    { category: "仓位管理", title: "低温控制仓位", summary: "核对组合风险温度", actionRule: "使用盘面更新仓位上限" },
    { category: "风控纪律", title: "核对风控拦截", summary: "按成交核对决策记录", actionRule: "保留订单与计划关联" },
  ];
  for (const reviewDate of ["2026-11-25", "2026-11-26", "2026-11-26", "2026-11-27"]) {
    await persistDistilledReviewInsights({ reviewDate, insights: rules });
  }
  const day2 = await listDistilledInsights({ status: "ACTIVE", limit: 20 });
  const reinforced = day2.find((i) => i.title === rules[0]!.title);
  assert.equal(reinforced?.reinforceCount, 3);
  assert.deepEqual(reinforced?.sourceDates, ["2026-11-25", "2026-11-26", "2026-11-27"]);

  const [archived] = await persistDistilledReviewInsights({ reviewDate: "2026-11-25", insights: [
    { category: "风控纪律", title: "已停用规则", summary: "历史材料", actionRule: "保留历史材料" },
  ] });
  await sql`UPDATE stock_review_insights SET status = 'ARCHIVED' WHERE insight_key = ${archived!.insightKey}`;
  await persistDistilledReviewInsights({ reviewDate: "2026-11-29", insights: [
    { insightKey: archived!.insightKey, category: "风控纪律", title: "已停用规则", summary: "候选更新", actionRule: "重新启用" },
  ] });
  const stayedArchived = (await listDistilledInsights({ status: "ALL" })).find((i) => i.insightKey === archived!.insightKey);
  assert.equal(stayedArchived?.status, "ARCHIVED");
  assert.equal(stayedArchived?.reinforceCount, 1);

  // A fallback plan can read the library without claiming that a rule was executed.
  const prompts: string[] = [];
  const provider = await stub((_hit, req) => {
    prompts.push(JSON.parse(req.body).messages.find((m: { role: string }) => m.role === "user").content);
    return { choices: [{ message: { content: "invalid reply" } }] };
  });
  const env = {
    STOCK_TRADE_PLAN_MODEL: "default", STOCK_REVIEW_MODEL: "default",
    LLM_BASE_URL: provider.url + "/v1", LLM_API_KEY: "test-key", LLM_MODEL: "test-evidence",
  };
  const original = Object.keys(env).map(key => [key, process.env[key]] as const);
  t.after(async () => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await provider.close();
  });
  Object.assign(process.env, env);
  t.mock.property(config, "modelCallsEnabled", true);
  const plan = await generateEvidenceFrozenTradePlan({ businessDate: "2026-11-27", generatedBy: "open-arena" });
  const [stored] = await sql`SELECT evidence_json FROM stock_trade_plans WHERE plan_id = ${plan.plan_id}`;
  assert.ok(prompts[0], "the plan must reach the model with frozen evidence");
  const sections = prompts[0].split(/\n【[^\n]+】\n/);
  const insights = JSON.parse(sections.at(-4)!);
  const bundle = JSON.parse(sections.at(-1)!);
  assert.ok(insights.some((i: { title: string }) => i.title === rules[0]!.title));
  assert.ok(!("distilledReviewInsights" in bundle));
  assert.deepEqual({ ...bundle, distilledReviewInsights: insights }, stored.evidence_json);
  const audit = plan.risk_audit_json as { appliedReviewInsights?: Array<{ insightKey: string }> };
  assert.deepEqual(audit.appliedReviewInsights, []);
  const afterPlan = await listDistilledInsights({ status: "ACTIVE", limit: 20 });
  assert.ok(afterPlan.every((insight) => insight.appliedCount === 0));

  // Long-term tracking also captures distilledInsights in insightContext
  await runLongTermTrackingUpdate({ trackDate: "2026-11-27", attemptTag: "test:tracking-insights" });
  const dash = await getTrackingDashboardData();
  const held = dash.holding.find((w) => w.instrument === "SH600050");
  const trackInsights = (held?.notes[0]?.insightContext as { distilledInsights?: unknown[] } | undefined)?.distilledInsights;
  assert.ok(Array.isArray(trackInsights) && trackInsights.length >= 1, "expected distilledInsights inside tracking insightContext");
  const tracking = prompts.find(p => p.includes("【标的档案】") && p.includes("SH600050"));
  const intel = JSON.parse(tracking!.split(/\n【[^\n]+】\n/).at(-1)!);
  assert.ok(!("quantHistory" in intel));
  assert.deepEqual(intel.insightContext, held!.notes[0]!.insightContext);

  // Public journal, insights & trading APIs expose distilledInsights
  const app = await buildApp();
  try {
    const [jRes, iRes, tRes, v1Res] = await Promise.all([
      app.inject({ method: "GET", url: "/api/stock/journal?date=2026-11-27" }),
      app.inject({ method: "GET", url: "/api/stock/insights" }),
      app.inject({ method: "GET", url: "/api/stock/trading" }),
      app.inject({ method: "GET", url: "/api/v1/stock/journal/latest" }),
    ]);
    assert.equal(jRes.statusCode, 200);
    assert.ok(Array.isArray(jRes.json().distilledInsights) && jRes.json().distilledInsights.length >= 2);
    assert.equal(iRes.statusCode, 200);
    assert.ok(Array.isArray(iRes.json().items) && iRes.json().items.length >= 2);
    assert.equal(tRes.statusCode, 200);
    assert.ok(Array.isArray(tRes.json().distilledInsights) && tRes.json().distilledInsights.length >= 2);
    assert.equal(v1Res.statusCode, 200);
    assert.ok(Array.isArray(v1Res.json().data?.distilledInsights) && v1Res.json().data.distilledInsights.length >= 2);
  } finally {
    await app.close();
  }
});

test("JEV gate calls Bailian System One decision-model noul endpoint and parses P(yes)", async () => {
  assert.deepEqual(parseNoulBool({ type: "noul", noul: 0.87 }), { answer: true, yesProb: 0.87 });
  assert.deepEqual(parseNoulBool({ type: "noul", noul: 0.12 }), { answer: false, yesProb: 0.12 });
  assert.equal(parseNoulBool({}), null);

  const requests: Array<{ path: string; auth: string | undefined; body: Record<string, unknown> }> = [];
  const stub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push({ path: req.url ?? "", auth: req.headers.authorization, body: parsed });
      const state = parsed.state as { instrument?: string };
      const isRisky = state.instrument === "SZ000001";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "decision-model",
          request_id: "req-decision-test-001",
          answers: {
            pass: { type: "noul", noul: isRisky ? 0.22 : 0.86 },
            risk_veto: { type: "noul", noul: isRisky ? 0.91 : 0.08 },
          },
          usage: { input_tokens: 120 },
          latency_ms: 42.5,
        }),
      );
    });
  });

  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
  const addr = stub.address();
  assert.ok(addr && typeof addr === "object");
  const prevUrl = process.env.DASHSCOPE_SYSTEMONE_URL;
  const prevKey = process.env.DASHSCOPE_API_KEY;
  const prevModel = process.env.STOCK_JEV_GATE_MODEL;
  const prevJevModel = process.env.DASHSCOPE_JEV_MODEL;
  const prevEnabled = config.modelCallsEnabled;

  try {
    process.env.DASHSCOPE_SYSTEMONE_URL = `http://127.0.0.1:${addr.port}/compatible-mode/v1/systemone`;
    process.env.DASHSCOPE_API_KEY = "test-dashscope-key";
    delete process.env.STOCK_JEV_GATE_MODEL;
    delete process.env.DASHSCOPE_JEV_MODEL;
    (config as { modelCallsEnabled: boolean }).modelCallsEnabled = true;

    assert.equal(resolveSystemOneUrl(), `http://127.0.0.1:${addr.port}/compatible-mode/v1/systemone`);

    const result = await evaluateCandidatesWithQwenJev({
      businessDate: "2026-11-27",
      marketContext: { regime: "NEUTRAL", reviewInsights: ["不追高连板股"] },
      attemptTag: `test:decision-model:${randomUUID()}`,
      candidates: [
        {
          instrument: "SH600519",
          stockName: "贵州茅台",
          sectorName: "白酒",
          quantRank: 1,
          quantScore: 0.92,
          expectedReturn: 0.018,
          downsideQ10: -0.02,
          sentimentScore: 0.4,
          riskTemp: 62,
          isHeld: false,
          riskFlags: [],
        },
        {
          instrument: "SZ000001",
          stockName: "平安银行",
          sectorName: "银行",
          quantRank: 8,
          quantScore: 0.45,
          expectedReturn: -0.005,
          downsideQ10: -0.06,
          sentimentScore: -0.2,
          riskTemp: 62,
          isHeld: true,
          riskFlags: ["LIMIT_DOWN_FREQ"],
        },
      ],
    });

    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.path, "/compatible-mode/v1/systemone");
    assert.equal(requests[0]!.auth, "Bearer test-dashscope-key");
    assert.equal(requests[0]!.body.model, "decision-model");
    const questions = requests[0]!.body.questions as Record<string, { type: string }>;
    assert.equal(questions.pass?.type, "noul");
    assert.equal(questions.risk_veto?.type, "noul");

    assert.deepEqual(result.SH600519, {
      modelUsed: "decision-model",
      protocol: "systemone_jev_noul",
      pass: true,
      riskVeto: false,
      yesProb: 0.86,
      noProb: 0.14,
      verdict: "是",
    });
    assert.deepEqual(result.SZ000001, {
      modelUsed: "decision-model",
      protocol: "systemone_jev_noul",
      pass: false,
      riskVeto: true,
      yesProb: 0.22,
      noProb: 0.78,
      verdict: "否",
    });
  } finally {
    (config as { modelCallsEnabled: boolean }).modelCallsEnabled = prevEnabled;
    if (prevUrl === undefined) delete process.env.DASHSCOPE_SYSTEMONE_URL;
    else process.env.DASHSCOPE_SYSTEMONE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.DASHSCOPE_API_KEY;
    else process.env.DASHSCOPE_API_KEY = prevKey;
    if (prevModel === undefined) delete process.env.STOCK_JEV_GATE_MODEL;
    else process.env.STOCK_JEV_GATE_MODEL = prevModel;
    if (prevJevModel === undefined) delete process.env.DASHSCOPE_JEV_MODEL;
    else process.env.DASHSCOPE_JEV_MODEL = prevJevModel;
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }
});

test("CLS telegraph upsert syncs post-publish level upgrades (C -> B -> A) and preserves finished AI analysis", async () => {
  const merged = mergeClsBatch([
    [{ id: 900101, ctime: 1795500000, level: "C", title: null, content: "短正文" }],
    [{ id: 900101, ctime: 1795500000, level: "A", title: "重磅标题", content: "【重磅标题】完整升级正文" }],
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.level, "A");
  assert.equal(merged[0]!.title, "重磅标题");
  assert.equal(merged[0]!.content, "【重磅标题】完整升级正文");

  await sql`DELETE FROM stock_telegraphs WHERE id = 900102`;
  const prevModelCalls = config.modelCallsEnabled;
  (config as { modelCallsEnabled: boolean }).modelCallsEnabled = false;
  try {
    // 1. 首次入库 C 级
    const r1 = await saveTelegraphs(
      [{ id: 900102, ctime: 1795500100, level: "C", title: null, content: "初始 C 级正文" }],
      { autoQueueAB: true },
    );
    assert.equal(r1.inserted, 1);
    assert.equal(r1.updated, 0);

    // 2. 相同内容重复拉取 -> 零写入
    const r2 = await saveTelegraphs(
      [{ id: 900102, ctime: 1795500100, level: "C", title: null, content: "初始 C 级正文" }],
      { autoQueueAB: true },
    );
    assert.equal(r2.inserted, 0);
    assert.equal(r2.updated, 0);

    // 3. 财联社编辑后置升级为 B 级并补充标题 -> level 升级为 B 且 ai_status 自动置为 pending
    const r3 = await saveTelegraphs(
      [{ id: 900102, ctime: 1795500100, level: "B", title: "升级为 B 级", content: "【升级为 B 级】初始 C 级正文" }],
      { autoQueueAB: true },
    );
    assert.equal(r3.inserted, 0);
    assert.equal(r3.updated, 1);
    const [afterB] = await sql<{ level: string; title: string | null; ai_status: string }[]>`
      SELECT level, title, ai_status FROM stock_telegraphs WHERE id = 900102
    `;
    assert.equal(afterB?.level, "B");
    assert.equal(afterB?.title, "升级为 B 级");
    assert.equal(afterB?.ai_status, "pending");

    // 4. 模拟已完成 AI 预解读后再次升级为 A 级 -> 同步 level=A，保留 ai_status='done' 与 ai_summary
    await sql`
      UPDATE stock_telegraphs
      SET ai_status = 'done', ai_summary = '已有 AI 摘要'
      WHERE id = 900102
    `;
    const r4 = await saveTelegraphs(
      [{ id: 900102, ctime: 1795500100, level: "A", title: null, content: "【升级为 B 级】初始 C 级正文" }],
      { autoQueueAB: true },
    );
    assert.equal(r4.inserted, 0);
    assert.equal(r4.updated, 1);
    assert.equal(r4.queued, 0);
    const [afterA] = await sql<{ level: string; title: string | null; ai_status: string; ai_summary: string | null }[]>`
      SELECT level, title, ai_status, ai_summary FROM stock_telegraphs WHERE id = 900102
    `;
    assert.equal(afterA?.level, "A");
    assert.equal(afterA?.title, "升级为 B 级");
    assert.equal(afterA?.ai_status, "done");
    assert.equal(afterA?.ai_summary, "已有 AI 摘要");
  } finally {
    (config as { modelCallsEnabled: boolean }).modelCallsEnabled = prevModelCalls;
    await sql`DELETE FROM stock_telegraphs WHERE id = 900102`;
  }
});

test("mixed telegraph batches preserve edits, original times and one job per newly eligible item", async t => {
  t.mock.property(config, "modelCallsEnabled", true);
  const raw = { id: 900201, ctime: 1795500100, level: "C" as const, title: "初稿", content: "初始内容" };
  const promoted = { ...raw, level: "B" as const, ctime: raw.ctime + 1, title: null, content: "修订" };
  const other = { ...raw, id: 900202, level: "A" as const };
  await saveTelegraphs([other], { autoQueueAB: false });
  const batch = [raw, other, { ...raw, id: 900203 }, promoted, { ...promoted, level: "A" as const }];
  assert.deepEqual(await saveTelegraphs(batch), { inserted: 2, updated: 3, queued: 2 });
  assert.deepEqual(await saveTelegraphs([batch[4], other]), { inserted: 0, updated: 0, queued: 0 });
  const [saved] = await sql`SELECT title,ctime,content,level,ai_status FROM stock_telegraphs WHERE id=900201`;
  assert.deepEqual({ ...saved }, { title: raw.title, ctime: raw.ctime, content: "修订", level: "A", ai_status: "pending" });
  const jobs = await sql`SELECT data FROM pgboss.job WHERE name='stock.telegraph-analyze' ORDER BY data->>'telegraphId'`;
  assert.deepEqual(jobs.map(j => j.data.telegraphId), [900201, 900202]);

  const simultaneous = { ...other, id: 900204 };
  const polls = await Promise.all([saveTelegraphs([simultaneous]), saveTelegraphs([simultaneous])]);
  assert.deepEqual(polls.sort((a,b) => b.inserted - a.inserted), [
    { inserted: 1, updated: 0, queued: 1 },
    { inserted: 0, updated: 0, queued: 0 },
  ]);
});

test("only a complete live poll covers earlier empty ticks without consuming retries or new arrivals", async t => {
  const boss = await getBoss();
  const queue = "cron.stock.cls-poll";
  await boss.createQueue(queue, { policy: "singleton" });
  const old = await boss.send(queue, {});
  const retry = await boss.send(queue, {});
  await sql`UPDATE pgboss.job SET state='retry' WHERE name=${queue} AND id=${retry}`;
  const later = await boss.send(queue, {}, { startAfter: "2099-01-01" });
  const special = await boss.send(queue, { instrument: "fixture" });
  let redFails = true;
  let arrivals = 0;
  t.mock.method(timers, "setTimeout", async () => {});
  t.mock.method(globalThis, "fetch", async (input: string) => {
    if (new URL(input).searchParams.get("category") === "red") {
      if (redFails) return new Response(null, { status: 503 });
      await boss.send(queue, {});
      arrivals++;
    }
    return Response.json({ errno: 0, data: { roll_data: [
      { id: 900206, ctime: Math.floor(Date.now()/1000), level: "C", content: "轮询测试" },
    ] } });
  });
  await pollClsMinuteWindow();
  assert.equal((await boss.findJobs(queue, { id: old! }))[0]?.state, "created");
  redFails = false;
  const result = await pollClsMinuteWindow();
  assert.equal(result.rounds, 3);
  assert.equal(arrivals, 1);
  assert.equal((await boss.findJobs(queue, { id: old! }))[0]?.state, "completed");
  const pending = await boss.findJobs(queue, { queued: true });
  assert.equal(pending.length, 4);
  for (const id of [retry, later, special]) assert.ok(pending.some(j => j.id === id));
});

test("telegraph prompts keep all evidence and only fold complete, identical leading titles", () => {
  const title = "项目进展";
  const content = "【项目进展】一期试产。二期尚未开工。";
  for (const build of [buildTelegraphAnalyzePrompt, buildTelegraphStreamPrompt]) {
    const { user } = build(title, content);
    assert.ok(user.endsWith(content));
    assert.equal(user.split(title).length, 2);
    assert.ok(build("更正公告", content).user.endsWith("标题：更正公告\n内容：" + content));
    assert.ok(build(null, content).user.endsWith(content));
  }
  const long = "标题".repeat(65);
  const { user } = buildSlotReportPrompt({
    date: "2026-12-11", slot: "mid", topSectors: [], xwlbSummary: null,
    telegraphs: [
      { title, content, time: "10:00", level: "A" },
      { title: long, content: "【" + long + "】长文", time: "10:05", level: "B" },
    ],
  });
  assert.ok(user.includes("[10:00][A级] " + content));
  assert.ok(user.includes("[10:05][B级] 【" + long + "】"));
});

test("DailyReviewInsightsSchema normalizes and clamps out-of-range or percentage confidence without rejecting payload", () => {
  assert.equal(normalizeInsightConfidence(0.98), 0.95);
  assert.equal(normalizeInsightConfidence(1.0), 0.95);
  assert.equal(normalizeInsightConfidence(0.2), 0.4);
  assert.equal(normalizeInsightConfidence(0.78), 0.78);
  assert.equal(normalizeInsightConfidence(98), 0.95);
  assert.equal(normalizeInsightConfidence(85), 0.85);
  assert.equal(normalizeInsightConfidence("95%"), 0.95);
  assert.equal(normalizeInsightConfidence("72%"), 0.72);
  assert.equal(normalizeInsightConfidence("N/A"), undefined);
  assert.equal(normalizeInsightConfidence(null), undefined);

  const parsed = DailyReviewInsightsSchema.parse({
    lessons: [],
    distilled_insights: [
      {
        category: "风控纪律",
        title: "冰点期严格控仓",
        summary: "大盘情绪冰点时控制总仓位上限避免回撤扩大。",
        action_rule: "风险温度低于25时总仓位不超过20%",
        applies_to: "RISK",
        confidence: 0.98,
      },
      {
        category: "买点纪律",
        title: "量化排序共振优先",
        summary: "优先选择政策与资金双共振的量化高分标的。",
        action_rule: "无共振信号时放弃追高买入",
        applies_to: "BUY",
        confidence: "92%",
      },
      {
        category: "卖点纪律",
        title: "跌破保护线果断止损",
        summary: "持仓跌破预设止损线且排名滑落时执行纪律离场。",
        action_rule: "触发退仓保护线次日竞价或开盘卖出",
        applies_to: "SELL",
        confidence: 100,
      },
    ],
    next_day_focus: ["观察风险温度变化"],
  });

  assert.equal(parsed.distilled_insights[0]?.confidence, 0.95);
  assert.equal(parsed.distilled_insights[1]?.confidence, 0.92);
  assert.equal(parsed.distilled_insights[2]?.confidence, 0.95);
});

test("stock markdown parser handles GFM tables, nested lists, blockquotes, and code blocks", () => {
  const md = [
    "## 二、持有中与已卖出标的长期跟踪复盘",
    "",
    "### 持有中（3 只，全部贴成本）",
    "",
    "|标的|板块|成本|现价|浮盈|跟踪结论|",
    "|---|---|---:|:---:|---|---|",
    "|宝钢股份|钢铁|6.02|6.10|+1.33%|排名由 #1/#2 回落，**单票 30% 超配待减**|",
    "|中国交建|一带一路|5.92|5.95|+0.51%|板块资金流缺失\\|待观察|",
    "",
    "- **因子一致性检验**：",
    "  - 长安汽车：量化 #9，**一致**",
    "",
    "> 纪律提示：现金垫低于 15% 时冻结新开仓。",
    "",
    "---",
    "",
    "```json",
    "{\"ok\":true}",
    "```",
  ].join("\n");

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0]?.type, "heading");
  assert.equal(blocks[1]?.type, "heading");

  const table = blocks[2];
  assert.equal(table?.type, "table");
  if (table?.type === "table") {
    assert.deepEqual(table.headers, ["标的", "板块", "成本", "现价", "浮盈", "跟踪结论"]);
    assert.deepEqual(table.alignments, ["left", "left", "right", "center", "left", "left"]);
    assert.equal(table.rows.length, 2);
    assert.equal(table.rows[0]?.[0], "宝钢股份");
    assert.equal(table.rows[0]?.[5], "排名由 #1/#2 回落，**单票 30% 超配待减**");
    assert.equal(table.rows[1]?.[5], "板块资金流缺失|待观察");
  }

  assert.equal(blocks[3]?.type, "unordered-item");
  assert.equal(blocks[4]?.type, "unordered-item");
  if (blocks[4]?.type === "unordered-item") {
    assert.equal(blocks[4].indent, 2);
  }
  assert.equal(blocks[5]?.type, "blockquote");
  assert.equal(blocks[6]?.type, "hr");
  assert.equal(blocks[7]?.type, "code");

  // Single pipe line without separator must remain a paragraph
  const nonTable = parseMarkdownBlocks("宝钢股份|钢铁|6.02");
  assert.equal(nonTable[0]?.type, "paragraph");

  assert.deepEqual(splitTableRow("| a | b |"), ["a", "b"]);
  assert.equal(parseTableSeparator("|---|---|---|", 2), null);
  assert.equal(visibleCellLength("**宝钢股份**"), 4);
  assert.equal(visibleCellLength("[详情](https://example.com)"), 2);
});

test("risk firewall hard-blocks new BUYs on low cash cushion, fee throttle, or existing exposure at macro cap", () => {
  const lowCushion = evaluateTradePlanRisk({
    businessDate: "2026-12-04",
    macro: {
      riskAppetiteScore: 60,
      breakRate: 18,
      dtCount: 2,
      killSwitchActive: false,
      currentExposurePct: 40,
      cashCushionPct: 11.6,
      feeToGrossRatio: 0.2,
    },
    candidates: [
      { instrument: "SH600585", stockName: "海螺水泥", sectorName: "水泥", action: "BUY", targetWeightPct: 25 },
      { instrument: "SZ002872", stockName: "天圣制药", sectorName: "医药", action: "SELL", targetWeightPct: 0 },
      { instrument: "SH601800", stockName: "中国交建", sectorName: "基建", action: "HOLD", targetWeightPct: 25 },
    ],
  });
  assert.ok(lowCushion.blockedInstruments.includes("SH600585"));
  assert.ok(!lowCushion.blockedInstruments.includes("SH601800"));
  assert.ok(lowCushion.events.some((e) => e.ruleCode === "CASH_CUSHION_BELOW_FLOOR"));

  const feeThrottled = evaluateTradePlanRisk({
    businessDate: "2026-12-04",
    macro: {
      riskAppetiteScore: 60,
      breakRate: 18,
      dtCount: 2,
      killSwitchActive: false,
      currentExposurePct: 20,
      cashCushionPct: 80,
      feeToGrossRatio: 13.2,
    },
    candidates: [
      { instrument: "SH600585", stockName: "海螺水泥", sectorName: "水泥", action: "BUY", targetWeightPct: 25 },
    ],
  });
  assert.ok(feeThrottled.blockedInstruments.includes("SH600585"));
  assert.ok(feeThrottled.events.some((e) => e.ruleCode === "FEE_TO_GROSS_THROTTLE"));

  const iceCapReached = evaluateTradePlanRisk({
    businessDate: "2026-12-04",
    macro: {
      riskAppetiteScore: 10,
      breakRate: 42.2,
      dtCount: 57,
      killSwitchActive: false,
      currentExposurePct: 58,
      cashCushionPct: 42,
      feeToGrossRatio: 0.3,
    },
    candidates: [
      { instrument: "SH600585", stockName: "海螺水泥", sectorName: "水泥", action: "BUY", targetWeightPct: 20 },
    ],
  });
  assert.ok(iceCapReached.blockedInstruments.includes("SH600585"));
  assert.ok(iceCapReached.events.some((e) => e.ruleCode === "EXISTING_EXPOSURE_AT_CAP"));
});

test("strong sell gate honors verified STRONG_SELL tracking despite top-5 quant rank and DailyEditionSchema accepts micro slice", () => {
  const sellEval = evaluateStrongSellSignal({
    instrument: "SZ002872",
    rank: 5,
    sentimentScore: -0.07,
    pnlPct: -5.8,
    riskFlags: [],
    sectorMainNetYi: -2.5,
    tracking: {
      id: 1,
      instrument: "SZ002872",
      code: "002872",
      stockName: "天圣制药",
      sectorName: "医药生物",
      status: "HOLDING",
      entryDate: "2026-12-02",
      entryTime: null,
      entryPrice: 8.19,
      entrySignalScore: 73,
      entryThesis: "",
      exitDate: null,
      exitTime: null,
      exitPrice: null,
      exitSignalScore: null,
      exitThesis: "",
      lastPrice: 7.71,
      sinceEntryPct: -5.86,
      sinceExitPct: null,
      latestStance: "STRONG_SELL",
      latestSignalScore: 88,
      latestSummary: "逻辑证伪且板块领跌",
      lastTrackedDate: "2026-12-04",
      trackingDays: 3,
      trackUntilDate: null,
      updatedAt: "2026-12-04T12:00:00Z",
      notes: [],
    },
  });
  assert.equal(sellEval.triggered, true);
  assert.equal(sellEval.level, "STRONG_SELL");
  assert.ok(sellEval.signalScore >= 85);

  const parsed = DailyEditionSchema.parse({
    title: "放量四千亿杀估值：白马防御接住指数",
    subtitle: "冰点博弈下抱团消费，题材退潮",
    lead_paragraph: "今日两市放量杀跌，近五千股下跌，白马防御接住指数，短线连板高标明显分歧退潮。",
    style_verdict: {
      headline: "白马防御接盘，高位题材兑现退潮",
      taboo: "炸板率超40%，严禁追高连板与后排跟风",
    },
    market_wind: {
      direction: "冰点博弈",
      risk_appetite_score: 10,
      capital_style: "白马抱团，题材兑现",
      short_term_micro: {
        ladder_summary: "最高3连板，晋级率11.2%，炸板率42.2%，前排一字卡位后排大量炸板。",
        main_vs_branch: "算力老龙受异动压制进入分歧，量子仅为伴生支线且主力净流出。",
        high_targets: [{ name: "格尔软件", code: "603232", status: "5天4板一字", note: "量子前排身位，但后排澄清压制纯度" }],
      },
    },
    xwlb_divergence: { direction: "反向背离", score: -66 },
    horizons: { short_term: {}, medium_term: {}, long_term: {} },
  });
  assert.equal(parsed.style_verdict?.headline, "白马防御接盘，高位题材兑现退潮");
  assert.equal(parsed.market_wind.short_term_micro?.high_targets[0]?.name, "格尔软件");
});


test("scheduled buys use the latest plan across a long exchange closure and never fall through", async (t) => {
  const instant = new Date("2026-10-09T14:05:00+08:00");
  t.mock.timers.enable({ apis: ["Date"], now: instant });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "www.szse.cn") return fetch(input, init);
    const month = url.searchParams.get("month") === "2026-9" ? "09" : "10";
    const length = month === "09" ? 30 : 31;
    return Promise.resolve(Response.json({ data: Array.from({ length }, (_, i) => {
      const day = i + 1;
      return { jyrq: `2026-${month}-${String(day).padStart(2, "0")}`, jybz: month === "09" || day >= 9 ? 1 : 0 };
    }) }));
  });

  await sql`INSERT INTO stock_trade_plans
    (plan_id, business_date, evidence_hash, status, reviewed_by)
    VALUES ('holiday-plan', '2026-09-30', 'e1', 'EXECUTING', 'system:open-paper-auto'),
           ('obsolete-plan', '2026-09-29', 'e2', 'AUTO_APPROVED', 'system:open-paper-auto')`;
  try {
    const release = await acquireStockTaskLock("plan-execution:holiday-plan", () => new Error("unexpected conflict"));
    try {
      await assert.rejects(executeScheduledPlanSide("BUY"), TradePlanStateError);
    } finally {
      await release();
    }

    assert.equal((await executeScheduledPlanSide("BUY") as { reason?: string }).reason, "PLAN_NO_BUY_SIGNALS");
    assert.equal((await executeScheduledPlanSide("BUY") as { reason?: string }).reason, "NO_APPROVED_CURRENT_PLAN");
    const rows = await sql`SELECT plan_id, status FROM stock_trade_plans WHERE plan_id IN ('holiday-plan', 'obsolete-plan') ORDER BY plan_id`;
    assert.deepEqual(rows.map((row) => row.status), ["COMPLETED", "AUTO_APPROVED"]);
    assert.equal((await executeScheduledPlanSide("BUY", "2026-10-08") as { reason?: string }).reason, "TRADING_DAY_NOT_CONFIRMED");
  } finally {
    await sql`DELETE FROM stock_trade_plans WHERE plan_id IN ('holiday-plan', 'obsolete-plan')`;
  }
});

test("intraday scheduler checks continuous trading hours and defers BUY until planned SELL completes", async (t) => {
  assert.equal(isWithinContinuousTradingHours(Date.parse("2026-12-15T09:29:00+08:00")), false);
  assert.equal(isWithinContinuousTradingHours(Date.parse("2026-12-15T09:30:00+08:00")), true);
  assert.equal(isWithinContinuousTradingHours(Date.parse("2026-12-15T11:29:00+08:00")), true);
  assert.equal(isWithinContinuousTradingHours(Date.parse("2026-12-15T11:30:00+08:00")), false);
  assert.equal(isWithinContinuousTradingHours(Date.parse("2026-12-15T12:59:00+08:00")), false);
  assert.equal(isWithinContinuousTradingHours(Date.parse("2026-12-15T13:00:00+08:00")), true);
  assert.equal(isWithinContinuousTradingHours(Date.parse("2026-12-15T14:56:00+08:00")), true);
  assert.equal(isWithinContinuousTradingHours(Date.parse("2026-12-15T14:57:00+08:00")), false);

  const instant = new Date("2026-10-09T10:15:00+08:00");
  t.mock.timers.enable({ apis: ["Date"], now: instant });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "www.szse.cn") return fetch(input, init);
    return Promise.resolve(Response.json({ data: [{ jyrq: "2026-10-09", jybz: 1 }] }));
  });

  const planItems = [
    {
      instrument: "SH600019", code: "600019", stockName: "宝钢股份", sectorName: "钢铁",
      action: "SELL", executionWindow: "INTRADAY_SELL", targetWeightPct: 0,
      priceBand: "盘中动态", rank: 20, quantScore: 0.4, downsideQ10: -0.04, sentimentScore: -0.2,
      rationale: "强卖出", invalidationRule: "卖出", riskBlocked: false,
    },
    {
      instrument: "SH600585", code: "600585", stockName: "海螺水泥", sectorName: "水泥",
      action: "BUY", executionWindow: "INTRADAY_BUY", targetWeightPct: 25,
      priceBand: "盘中动态", rank: 1, quantScore: 0.9, downsideQ10: -0.02, sentimentScore: 0.3,
      rationale: "强买入", invalidationRule: "止损", riskBlocked: false,
    },
  ];

  await sql`INSERT INTO stock_trading_accounts (account_key, execution_mode, initial_cash, available_cash)
    VALUES ('paper:default', 'paper', 100000, 100000)
    ON CONFLICT (account_key) DO NOTHING`;
  await sql`INSERT INTO stock_trading_positions (account_key, instrument, stock_name, quantity, available_quantity, avg_cost, last_price, buy_date)
    VALUES ('paper:default', 'SH600019', '宝钢股份', 1000, 1000, 6.0, 6.1, '2026-09-30')`;
  await sql`INSERT INTO stock_trade_plans
    (plan_id, business_date, target_execution_date, evidence_hash, status, reviewed_by, items_json)
    VALUES ('intraday-defer-plan', '2026-09-30', '2026-10-09', 'e-defer', 'AUTO_APPROVED', 'system:open-paper-auto', ${sql.json(planItems as never)})`;
  try {
    const deferred = await executeScheduledPlanSide("BUY", "2026-10-09", { intraday: true }) as { status?: string; reason?: string };
    assert.equal(deferred.status, "DEFERRED");
    assert.equal(deferred.reason, "WAITING_FOR_SELL_PROCEEDS");
    const [planRow] = await sql<{ status: string }[]>`SELECT status FROM stock_trade_plans WHERE plan_id = 'intraday-defer-plan'`;
    assert.equal(planRow.status, "AUTO_APPROVED");

    // Once BUY side is COMPLETED (or HOLD-only), BUY stops re-running while intraday SELL continues monitoring stop-loss/risk vetoes and preserves COMPLETED.
    await sql`UPDATE stock_trade_plans SET status = 'COMPLETED', items_json = '[]'::jsonb WHERE plan_id = 'intraday-defer-plan'`;
    const completedBuy = await executeScheduledPlanSide("BUY", "2026-10-09", { intraday: true }) as { reason?: string };
    assert.equal(completedBuy.reason, "NO_APPROVED_CURRENT_PLAN");
    const completedSell = await executeScheduledPlanSide("SELL", "2026-10-09", { intraday: true }) as { status?: string; reason?: string };
    assert.notEqual(completedSell.reason, "NO_APPROVED_CURRENT_PLAN");
    const [afterSellRow] = await sql<{ status: string }[]>`SELECT status FROM stock_trade_plans WHERE plan_id = 'intraday-defer-plan'`;
    assert.equal(afterSellRow.status, "COMPLETED");
  } finally {
    await sql`DELETE FROM stock_trade_plans WHERE plan_id = 'intraday-defer-plan'`;
    await sql`DELETE FROM stock_trading_positions WHERE account_key = 'paper:default' AND instrument = 'SH600019'`;
  }
});

test("FIFO attribution requires the order or plan ID and a matching action", async () => {
  const instrument = "SH600123";
  const common = { businessDate: "2026-11-18", instrument, reasoningMd: "测试", modelUsed: "fixture" };
  await recordDecisionLog({ ...common, decisionKey: "ledger-buy", decisionType: "BUY_DECISION", action: "BUY", planId: "ledger-approved" });
  await recordDecisionLog({ ...common, decisionKey: "ledger-hold", decisionType: "HOLD_DECISION", action: "HOLD" });
  await recordDecisionLog({ ...common, decisionKey: "ledger-block", decisionType: "RISK_BLOCKED", action: "BUY", riskVerdict: "BLOCK" });
  await recordDecisionLog({ ...common, decisionKey: "ledger-unrelated", decisionType: "BUY_DECISION", action: "BUY", planId: "ledger-unrelated" });
  await sql`INSERT INTO stock_order_attempts
    (client_order_id, plan_id, business_date, instrument, side, status, quantity, price)
    VALUES ('ledger-buy-order', 'ledger-approved', '2026-11-18', ${instrument}, 'BUY', 'FILLED', 100, 10)`;
  await sql`INSERT INTO stock_realized_trades
    (trade_key, instrument, buy_order_id, sell_order_id, buy_date, sell_date, quantity, buy_price, sell_price,
      cost_basis, sell_amount, gross_profit, net_profit, gross_return, net_return)
    VALUES ('ledger-test', ${instrument}, 'ledger-buy-order', 'ledger-sell-order', '2026-11-18', '2026-11-19',
      100, 10, 11, 1000, 1100, 100, 100, 0.1, 0.1)`;
  try {
    assert.equal(await syncDecisionOutcomesFromLedger(), 1);
    const rows = await sql`SELECT outcome_status FROM stock_decision_logs WHERE instrument = ${instrument} ORDER BY decision_key`;
    assert.deepEqual(rows.map((row) => row.outcome_status), ["PENDING", "WIN", "PENDING", "PENDING"]);
    assert.equal(await syncDecisionOutcomesFromLedger(), 0);
  } finally {
    await sql`DELETE FROM stock_realized_trades WHERE trade_key = 'ledger-test'`;
    await sql`DELETE FROM stock_order_attempts WHERE client_order_id = 'ledger-buy-order'`;
    await sql`DELETE FROM stock_decision_logs WHERE instrument = ${instrument}`;
  }
});

test("quant dashboard and trade plan pin only the latest model_version_id on the same prediction_date", async () => {
  const tag = `mv_${randomUUID()}`;
  const [vOld] = await sql<{ id: string }[]>`
    INSERT INTO stock_model_versions (model_id, artifact_hash, algorithm, feature_set, role_mode, ensemble_weight, contract_hash, created_at)
    VALUES ('ENSEMBLE_FUSION', ${`${tag}_old`}, 'ContinuousRankEnsemble', 'LGB+XGB+LSTM', 'ACTIVE', 1.0, 'c_old', '2099-05-01T10:00:00Z'::timestamptz)
    RETURNING id
  `;
  const [vNew] = await sql<{ id: string }[]>`
    INSERT INTO stock_model_versions (model_id, artifact_hash, algorithm, feature_set, role_mode, ensemble_weight, contract_hash, created_at)
    VALUES ('ENSEMBLE_FUSION', ${`${tag}_new`}, 'ContinuousRankEnsemble', 'LGB+XGB+LSTM', 'ACTIVE', 1.0, 'c_new', '2099-05-01T18:00:00Z'::timestamptz)
    RETURNING id
  `;
  const oldId = Number(vOld!.id);
  const newId = Number(vNew!.id);

  await sql`
    INSERT INTO stock_prediction_ranks (
      model_version_id, model_id, prediction_date, execution_date, instrument,
      stock_name, rank, score, expected_return, up_prob, downside_quantile, sentiment_score, sector_name, meta_json
    )
    VALUES
      (${oldId}, 'ENSEMBLE_FUSION', '2099-05-01', '2099-05-02', 'SH600519', '贵州茅台', 1, 0.99, 0.02, 0.65, -0.02, 0.3, '白酒', '{}'::jsonb),
      (${oldId}, 'ENSEMBLE_FUSION', '2099-05-01', '2099-05-02', 'SZ000333', '美的集团', 20, 0.11, -0.01, 0.41, -0.05, -0.1, '白色家电', '{}'::jsonb),
      (${newId}, 'ENSEMBLE_FUSION', '2099-05-01', '2099-05-02', 'SH600519', '贵州茅台', 20, 0.11, -0.01, 0.41, -0.05, -0.1, '白酒', '{}'::jsonb),
      (${newId}, 'ENSEMBLE_FUSION', '2099-05-01', '2099-05-02', 'SZ000333', '美的集团', 1, 0.99, 0.02, 0.65, -0.02, 0.3, '白色家电', '{}'::jsonb)
  `;

  try {
    const dash = await getQuantDashboardData();
    assert.equal(dash.predictionDate, "2099-05-01");
    assert.equal(dash.rankings.length, 2);
    assert.equal(dash.rankings[0]?.instrument, "SZ000333");
    assert.equal(dash.rankings[0]?.rank, 1);
    assert.equal(dash.rankings[1]?.instrument, "SH600519");
    assert.equal(dash.rankings[1]?.rank, 20);

    const plan = await generateEvidenceFrozenTradePlan({ businessDate: "2099-05-01", generatedBy: "open-arena" });
    const [planRow] = await sql<{ model_version_id: string; evidence_json: { modelVersionId?: number; topCandidates?: Array<{ instrument: string; rank: number }> } }[]>`
      SELECT model_version_id, evidence_json FROM stock_trade_plans WHERE plan_id = ${plan.plan_id}
    `;
    assert.equal(Number(planRow?.model_version_id), newId);
    assert.equal(planRow?.evidence_json?.modelVersionId, newId);
    assert.equal(planRow?.evidence_json?.topCandidates?.length, 2);
    assert.equal(planRow?.evidence_json?.topCandidates?.[0]?.instrument, "SZ000333");
    assert.equal(planRow?.evidence_json?.topCandidates?.[0]?.rank, 1);
    assert.equal(planRow?.evidence_json?.topCandidates?.[1]?.instrument, "SH600519");
    assert.equal(planRow?.evidence_json?.topCandidates?.[1]?.rank, 20);
  } finally {
    await sql`DELETE FROM stock_decision_logs WHERE business_date = '2099-05-01'`;
    await sql`DELETE FROM stock_trade_plans WHERE business_date = '2099-05-01'`;
    await sql`DELETE FROM stock_prediction_ranks WHERE model_version_id IN (${oldId}, ${newId})`;
    await sql`DELETE FROM stock_model_versions WHERE id IN (${oldId}, ${newId})`;
  }
});

test("FIFO attribution supports legacy NULL plan_id orders without touching RISK_BLOCKED or HOLD_DECISION", async () => {
  const instrument = "SH600050";
  const businessDate = "2099-04-01";
  const sellDate = "2099-04-02";
  await recordDecisionLog({
    businessDate,
    instrument,
    stockName: "中国联通",
    decisionKey: "legacy-buy-older",
    decisionType: "BUY_DECISION",
    action: "BUY",
    planId: "legacy-plan-old",
    riskVerdict: "CAP",
    reasoningMd: "旧版计划买入",
    modelUsed: "fixture",
  });
  await recordDecisionLog({
    businessDate,
    instrument,
    stockName: "中国联通",
    decisionKey: "legacy-buy-latest",
    decisionType: "BUY_DECISION",
    action: "BUY",
    planId: "legacy-plan-new",
    riskVerdict: "ALLOW",
    reasoningMd: "同日重生成计划买入",
    modelUsed: "fixture",
  });
  await recordDecisionLog({
    businessDate,
    instrument,
    stockName: "中国联通",
    decisionKey: "legacy-hold",
    decisionType: "HOLD_DECISION",
    action: "HOLD",
    planId: "legacy-plan-new",
    reasoningMd: "持仓保留",
    modelUsed: "fixture",
  });
  await recordDecisionLog({
    businessDate,
    instrument,
    stockName: "中国联通",
    decisionKey: "legacy-block",
    decisionType: "RISK_BLOCKED",
    action: "RISK_BLOCKED",
    planId: "legacy-plan-new",
    riskVerdict: "BLOCK",
    reasoningMd: "风控拦截",
    modelUsed: "fixture",
  });

  await sql`
    INSERT INTO stock_order_attempts (client_order_id, plan_id, business_date, instrument, side, status, quantity, filled_quantity, price)
    VALUES ('legacy-null-plan-buy', NULL, ${businessDate}::date, ${instrument}, 'BUY', 'FILLED', 100, 100, 5.0)
  `;
  await sql`
    INSERT INTO stock_realized_trades (
      trade_key, instrument, buy_order_id, sell_order_id, buy_date, sell_date, quantity, buy_price, sell_price,
      buy_fee, sell_fee, cost_basis, sell_amount, gross_profit, net_profit, gross_return, net_return
    )
    VALUES (
      'legacy-null-plan-trade', ${instrument}, 'legacy-null-plan-buy', 'legacy-null-plan-sell', ${businessDate}::date, ${sellDate}::date,
      100, 5.0, 4.9, 5.0, 5.0, 500.0, 490.0, -10.0, -20.0, -0.02, -0.04
    )
  `;

  try {
    assert.equal(await syncDecisionOutcomesFromLedger(), 1);
    const rows = await sql<{ decision_key: string; outcome_status: string; realized_return: number | null }[]>`
      SELECT decision_key, outcome_status, realized_return
      FROM stock_decision_logs
      WHERE business_date = ${businessDate}::date AND instrument = ${instrument}
      ORDER BY decision_key ASC
    `;
    const byKey = new Map(rows.map((r) => [r.decision_key, r]));
    assert.equal(byKey.get("legacy-buy-latest")?.outcome_status, "LOSS");
    assert.ok(Math.abs(Number(byKey.get("legacy-buy-latest")?.realized_return) - (-20 / 505)) < 1e-6);
    assert.equal(byKey.get("legacy-buy-older")?.outcome_status, "PENDING");
    assert.equal(byKey.get("legacy-hold")?.outcome_status, "PENDING");
    assert.equal(byKey.get("legacy-hold")?.realized_return, null);
    assert.equal(byKey.get("legacy-block")?.outcome_status, "PENDING");
    assert.equal(byKey.get("legacy-block")?.realized_return, null);
  } finally {
    await sql`DELETE FROM stock_realized_trades WHERE trade_key = 'legacy-null-plan-trade'`;
    await sql`DELETE FROM stock_order_attempts WHERE client_order_id = 'legacy-null-plan-buy'`;
    await sql`DELETE FROM stock_decision_logs WHERE business_date = ${businessDate}::date AND instrument = ${instrument}`;
  }
});


test("plan weighs retained positions first and allows a buy funded by a morning sale", () => {
  const buy = { instrument: "SH600002", stockName: "新持仓", sectorName: "银行", action: "BUY" as const, targetWeightPct: 30 };
  const sell = { instrument: "SH600001", stockName: "退出", sectorName: "制造", action: "SELL" as const, targetWeightPct: 0 };
  const hold = { instrument: "SH600003", stockName: "继续持有", sectorName: "银行", action: "HOLD" as const, targetWeightPct: 0 };
  const options = {
    businessDate: "2026-12-07",
    macro: { riskAppetiteScore: 60, breakRate: 10, dtCount: 5, killSwitchActive: false, currentExposurePct: 90, cashCushionPct: 10 },
    positions: [
      { instrument: sell.instrument, sectorName: sell.sectorName, weightPct: 50, projectedSaleFeePct: 0.1 },
      { instrument: hold.instrument, sectorName: hold.sectorName, weightPct: 40, projectedSaleFeePct: 0.1 },
    ],
  };
  for (const candidates of [[buy, hold, sell], [sell, hold, buy]]) {
    const risk = evaluateTradePlanRisk({ ...options, candidates });
    assert.equal(risk.macroMaxExposurePct, 85);
    assert.equal(risk.cappedWeights[hold.instrument], 40);
    assert.equal(risk.cappedWeights[buy.instrument], 9.9);
  }
  assert.ok(evaluateTradePlanRisk({ ...options, candidates: [buy, hold] }).blockedInstruments.includes(buy.instrument));
});

test("journal and trading console share net FIFO outcomes without counting repeated lots as trades", async () => {
  const { getPaperLedgerSummary } = await import("../backend/paper-ledger-summary.ts");
  const day = "2026-11-10";
  await sql`INSERT INTO stock_realized_trades
    (trade_key, instrument, buy_order_id, sell_order_id, buy_date, sell_date, quantity, buy_price, sell_price,
      cost_basis, sell_amount, gross_profit, net_profit, gross_return, net_return)
    VALUES ('split-1', 'SH600004', 'lot-a', 'sell-fifo-fixture', '2026-11-09', ${day}, 100, 10, 10.1,
      1000, 1010, 10, 6, 0.01, 0.006),
    ('split-2', 'SH600004', 'lot-b', 'sell-fifo-fixture', '2026-11-09', ${day}, 100, 10, 10.01,
      1000, 1001, 1, -8, 0.001, -0.008)`;
  try {
    const totals = await getPaperLedgerSummary(day, true);
    assert.equal(totals.closedTrades, 1);
    assert.equal(totals.wins, 0);
    assert.equal(totals.losses, 1);
    assert.equal(totals.netProfit, -2);
  } finally {
    await sql`DELETE FROM stock_realized_trades WHERE sell_order_id = 'sell-fifo-fixture'`;
  }
});

test("archived signals are returned for the original date and slot", async () => {
  const { getReportMarketSignals } = await import("../backend/market-signals-fetcher.ts");
  const date = "2026-11-10";
  const archived = { date, sentiment: { ztCount: 0, dtCount: 51, breakRate: 48 }, degraded: false };
  await sql`INSERT INTO stock_market_signal_snapshots (signal_date, scope, snapshot_json, captured_at)
    VALUES (${date}, 'daily', ${sql.json(archived)}, '2026-11-10T16:00:00+08:00')`;
  try {
    assert.deepEqual(await getReportMarketSignals(date, "daily"), archived);
    assert.equal(await getReportMarketSignals(date, "mid"), null);
  } finally {
    await sql`DELETE FROM stock_market_signal_snapshots WHERE signal_date = ${date}`;
  }
});


test("scheduled investment review waits for this session's edition and quantitative ranks", async () => {
  const { generateScheduledInvestmentReview, getInvestmentReviewSourceVersion } =
    await import("../backend/investment-journal-service.ts");
  const date = "2026-11-12";
  assert.equal(await generateScheduledInvestmentReview(date), null);
  await sql`INSERT INTO stock_daily_editions (report_date, issue_number, title)
    VALUES (${date}, 74001, '本日测试日报')`;
  try {
    assert.equal(await generateScheduledInvestmentReview(date), null);
    const [version] = await sql`INSERT INTO stock_model_versions
      (model_id, algorithm, feature_set, artifact_hash, contract_hash)
      VALUES ('ENSEMBLE_FUSION', 'fixture', 'fixture', 'review-ready-fixture', 'fixture') RETURNING id`;
    try {
      await sql`INSERT INTO stock_prediction_ranks (model_version_id, model_id, prediction_date, execution_date, instrument, rank, score)
        VALUES (${version!.id}, 'ENSEMBLE_FUSION', ${date}, '2026-11-13', 'SH600004', 1, 0.8)`;
      const initial = await getInvestmentReviewSourceVersion(date);
      assert.equal(typeof initial, "string");
      await sql`UPDATE stock_prediction_ranks SET stock_name = '重排后的标的'
        WHERE model_version_id = ${version!.id}`;
      const refreshed = await getInvestmentReviewSourceVersion(date);
      assert.notEqual(refreshed, initial);
      assert.equal(await getInvestmentReviewSourceVersion(date), refreshed);
      await sql`UPDATE stock_daily_editions SET is_trading_day = false WHERE report_date = ${date}`;
      assert.equal(await generateScheduledInvestmentReview(date), null);
    } finally {
      await sql`DELETE FROM stock_model_versions WHERE artifact_hash = 'review-ready-fixture'`;
    }
  } finally {
    await sql`DELETE FROM stock_daily_editions WHERE report_date = ${date}`;
  }
});
test("quant dashboard retains the rolling report audit after newer model backtests", async () => {
  const auditId = "aihot_reports_t1_audit_latest";
  await sql`INSERT INTO stock_backtest_runs (backtest_id, source_kind, model_id, strategy_name, initial_cash, created_at)
    VALUES (${auditId}, 'AIHOT_REPORT', 'AIHOT_LLM_PICKS', 'fixture audit', 1000, '2000-01-01')`;
  try {
    await sql`INSERT INTO stock_backtest_runs (backtest_id, source_kind, model_id, strategy_name, initial_cash, created_at)
      SELECT 'fixture-review-model-run-' || i::text, 'QUANT_MODEL', 'ENSEMBLE_FUSION', 'fixture model', 1000,
             now() + i * interval '1 second'
      FROM generate_series(1, 12) i`;
    const dash = await getQuantDashboardData();
    assert.ok(dash.backtests.some((run) => run.backtestId === auditId));
  } finally {
    await sql`DELETE FROM stock_backtest_runs WHERE backtest_id = ${auditId} OR backtest_id LIKE 'fixture-review-model-run-%'`;
  }
});


test("investment journal uses dated evidence and rejects internal fields in model copy", async (t) => {
  const date = "2026-10-13";
  await sql`INSERT INTO stock_realized_trades
    (trade_key, instrument, stock_name, buy_order_id, sell_order_id, buy_date, sell_date, quantity,
      buy_price, sell_price, buy_fee, sell_fee, cost_basis, sell_amount, gross_profit, net_profit,
      gross_return, net_return)
    VALUES ('review-old-trade', 'SH600050', '中国联通', 'review-buy-old', 'review-sell-old', '2026-10-09',
      '2026-10-12', 100, 5, 5.2, 2, 5, 500, 520, 20, 13, 0.04, 0.026),
    ('review-day-trade', 'SH600004', '白云机场', 'review-buy-day', 'review-sell-day', '2026-10-12',
      ${date}, 100, 10, 10.03, 2, 5, 1000, 1003, 3, -4, 0.003, -0.004)`;
  const [watch] = await sql`INSERT INTO stock_tracking_watches (instrument, stock_name, status)
    VALUES ('SH600004', '白云机场', 'POST_SELL') RETURNING id`;
  await sql`INSERT INTO stock_tracking_notes
    (watch_id, instrument, track_date, phase, change_since_exit_pct, analysis_md, updated_at)
    VALUES (${watch!.id}, 'SH600004', ${date}, 'POST_SELL', 0, '复盘日存档依据', '2026-10-13 21:00:00+08'),
    (${watch!.id}, 'SH600004', '2026-10-14', 'POST_SELL', 4, '未来跟踪，不能进入复盘', '2026-10-14 21:00:00+08')`;

  const body = {
    headline: "白云机场扣费后由盈转亏",
    daily_review_md: "## 今天发生了什么\n白云机场卖出结算后净亏 4 元。\n## 最值得复盘的决定\n核对该笔卖单的实际费用。",
    insights_md: "价差较薄时逐笔对照成交回执和结算单，验证扣除买卖费用后是否仍有收益。",
  };
  const prompts: string[] = [];
  let nextResponse: unknown = { ...body, daily_review_md: "历史字段 totalEquity 为 null，不能这样发布。" };
  const provider = await stub((_hit, req) => {
    prompts.push(JSON.parse(req.body).messages.find((m: { role: string }) => m.role === "user").content);
    const response = prompts.at(-1)?.includes("【上一步已生成")
      ? {
        lessons: [{ tag: "执行", title: "保留一次观察", detail: "结算账本显示扣费后由盈转亏。" }],
        distilled_insights: [{
          category: "执行", title: "核对结算差额", summary: "逐笔核查买卖费用和净盈亏。",
          action_rule: "对照回执和账单逐笔核对费用。",
        }],
        next_day_focus: ["对照成交回执和结算单，逐笔核对差额。"],
      }
      : nextResponse;
    return { choices: [{ message: { content: JSON.stringify(response) } }] };
  });
  const env = {
    STOCK_REVIEW_MODEL: "default",
    LLM_BASE_URL: `${provider.url}/v1`,
    LLM_API_KEY: "test-review-key",
    LLM_MODEL: "test-review-model",
  };
  const beforeEnv = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  t.after(async () => {
    for (const [key, value] of beforeEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await provider.close();
  });
  Object.assign(process.env, env);
  t.mock.property(config, "modelCallsEnabled", true);

  const fallback = await generateDailyInvestmentReview({ reviewDate: date, attemptTag: "review-reject-placeholder" });
  assert.match(fallback.daily_review_md, /当日模拟盘1 笔卖单结算[^\n]+净盈亏 -4.00 元/);
  assert.match(fallback.daily_review_md, /累计2 笔卖单结算[^\n]+净盈亏 9.00 元/);
  assert.doesNotMatch(fallback.daily_review_md, /\bnull\b|totalEquity/);
  assert.match(prompts[0]!, /白云机场[^\n]+毛盈亏 3.00 元[^\n]+净盈亏 -4.00 元/);
  assert.match(prompts[0]!, /复盘日存档依据/);
  assert.match(prompts[0]!, /当日盘后量化模型排名缺失/);
  assert.doesNotMatch(prompts[0]!, /未来跟踪|\bnull\b|totalEquity/);
  assert.deepEqual(await listDistilledInsights({ status: "ACTIVE" }).then((items) =>
    items.filter((item) => item.sourceDates.includes(date))), []);

  await sql`UPDATE stock_investment_reviews SET data_summary_json = data_summary_json
    || '{"totalEquity":1025, "availableCash":525, "openPositionsCount":1}'::jsonb
    WHERE review_date = ${date}::date`;
  nextResponse = body;
  const accepted = await generateDailyInvestmentReview({ reviewDate: date, attemptTag: "review-accept-chinese" });
  assert.equal(accepted.daily_review_md, body.daily_review_md);
  assert.equal(accepted.insights_md, body.insights_md);
  assert.equal(accepted.data_summary_json.modelInsightsComplete, true);
  assert.equal(accepted.data_summary_json.totalEquity, 1025);
  assert.match(prompts[1]!, /当日模拟盘账户快照：总权益 1025.00 元，可用资金 525.00 元，持仓 1 只/);
  assert.equal(accepted.lessons_json.length, 1);
  assert.deepEqual(await listDistilledInsights({ status: "ACTIVE" }).then((items) =>
    items.filter((item) => item.sourceDates.includes(date))), []);
  assert.equal(DailyReviewInsightsSchema.safeParse({ next_day_focus: ["核对 totalFees=null 的记录"] }).success, false);
});

test("investment journal summarizes HOLD_DECISION RETAINED receipts without raw enum leakage", async (t) => {
  const date = "2026-10-14";
  const planId = "plan_hold_journal_prompt";
  await sql`DELETE FROM stock_investment_reviews WHERE review_date = ${date}::date`;
  await sql`DELETE FROM stock_decision_logs WHERE plan_id = ${planId}`;
  await recordDecisionLog({
    decisionKey: `plan:${planId}:SH601800:HOLD`,
    businessDate: date,
    decisionType: "HOLD_DECISION",
    planId,
    instrument: "SH601800",
    stockName: "中国交建",
    sectorName: "建筑",
    action: "HOLD",
    modelUsed: "kimi-3 + decision-model",
    reasoningMd: "未跌破证伪线继续持有",
    riskVerdict: "ALLOW",
    executionResult: {
      status: "RETAINED",
      reason: "PLAN_HOLD_RETAINED",
      quantity: 5200,
      last_price: 6.35,
    },
  });

  const prompts: string[] = [];
  const provider = await stub((_hit, req) => {
    prompts.push(JSON.parse(req.body).messages.find((m: { role: string }) => m.role === "user").content);
    const isInsights = prompts.at(-1)?.includes("【上一步已生成");
    const response = isInsights
      ? { lessons: [], distilled_insights: [], next_day_focus: ["继续观察证伪线"] }
      : {
          headline: "中国交建盘中核验留仓",
          daily_review_md: "## 今天发生了什么\n中国交建盘中核验按计划继续持有。\n## 最值得复盘的决定\n未破证伪线维持留仓。",
          insights_md: "持有计划已核验留仓时不产生买卖委托，核对留仓回执即可。",
          decision_reflections: [{ decision_key: `plan:${planId}:SH601800:HOLD`, reflection: "盘中核验留仓，执行正常。" }],
        };
    return { choices: [{ message: { content: JSON.stringify(response) } }] };
  });
  const env = {
    STOCK_REVIEW_MODEL: "default",
    LLM_BASE_URL: `${provider.url}/v1`,
    LLM_API_KEY: "test-hold-review-key",
    LLM_MODEL: "test-hold-review-model",
  };
  const beforeEnv = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  t.after(async () => {
    for (const [key, value] of beforeEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await provider.close();
    await sql`DELETE FROM stock_investment_reviews WHERE review_date = ${date}::date`;
    await sql`DELETE FROM stock_decision_logs WHERE plan_id = ${planId}`;
  });
  Object.assign(process.env, env);
  t.mock.property(config, "modelCallsEnabled", true);

  const review = await generateDailyInvestmentReview({ reviewDate: date, attemptTag: "review-hold-retained" });
  assert.equal(review.headline, "中国交建盘中核验留仓");
  assert.match(prompts[0]!, /当日无买卖委托成交（持仓续跟计划已按盘中核验留仓/);
  assert.match(prompts[0]!, /【当日持仓续跟与执行回执】/);
  assert.match(prompts[0]!, /中国交建：盘中已核验并按计划继续持有（留仓 5200 股，盘中核验价 6.35 元）/);
  assert.doesNotMatch(prompts[0]!, /PLAN_HOLD_RETAINED/);
});

test("valuation thresholds, yield inversion, ties, invalid data and historical cutoff", () => {
  assert.deepEqual([0, 20, 20.01, 49.99, 50, 79.99, 80, 100].map(band), [0, 0, 1, 1, 2, 2, 3, 3]);
  const counts = { below: 89, equal: 2, count: 100 };
  assert.equal(valuationRank(counts, "PE"), 90);
  assert.ok(Math.abs(valuationRank(counts, "DY") - 10) < 1e-8);
  assert.equal(valuationRank({ below: 0, equal: 100, count: 100 }, "PB"), 50);
  const history = Array.from({ length: 52 }, (_, day) => ({
    date: new Date(Date.UTC(2026, 0, day + 1)).toISOString().slice(0, 10), value: day + 1,
  }));
  const points = [...history, ...weeklySeries("bad|20160301,100|20260302,100|20260225,-1|20260301,26")];
  const row = summarize(points.reverse(), "PS", "2026-03-01")!;
  assert.deepEqual([row.count, row.below, row.equal, row.start, row.date], [53, 25, 2, "2026-01-01", "2026-03-01"]);
  assert.equal(summarize(points, "PE", "2026-02-25"), null);
  assert.equal(summarize(history.slice(0, 5), "PE", "2026-03-01"), null);
  assert.ok(Math.abs(nextLevel(1, 2) - 0.9216) < 1e-9);
});

test("valuation sources preserve metric identity, dates and missing cells", () => {
  const row = universe.find((i) => i.code === "HSTECH")!;
  const html = '<table><tr><th>指数</th><th>数据日</th><th>PB</th><th>PS</th><th>PS 分位</th></tr>' +
    '<tr id="idx-HSTECH"><td><a href="/index/hstech/">恒生科技</a></td><td data-v="2026-11-11"></td>' +
    '<td data-v="2.18"></td><td data-v="1.40"></td><td data-v="1.2"></td></tr></table>';
  const values: unknown[] = [];
  for (const h of [html, html.replace("hstech", "hsi"), html.replace("1.2", "")]) {
    parsePercentiles(h, [row], (_, v) => values.push(v));
  }
  assert.deepEqual(values, [{ date: "2026-11-11", value: 1.4, rank: 1.2 }]);
  const history = Array.from({ length: 120 }, (_, i) => "[Date.UTC(" + (2017 + Math.floor(i / 12)) + ", " + i % 12 + ", 1),20.2]");
  const monthly = "calculated on <b>11 December 2026</b>; detailPE_data = [" + history.join(",") + "];";
  assert.equal(monthlyProxy(monthly, "2026-12-10"), null);
  assert.equal(monthlyProxy(monthly, "2026-12-12")?.rank, 50);
  assert.deepEqual(treasuryPair([
    { SOLAR_DATE: "2026-11-12", EMM00166466: 1.65, EMG00001310: 5.01 },
    { SOLAR_DATE: "2026-11-11", EMM00166466: 1.60, EMG00001310: null },
    { SOLAR_DATE: "2026-11-10", EMM00166466: 1.5965, EMG00001310: 4.98 },
  ], "2026-11-11"), { date: "2026-11-10", cn: 1.5965, us: 4.98 });
});

test("core valuation separates published readings from reference values", async (t) => {
  const app = await buildApp();
  t.after(() => app.close());
  const policy = await app.inject({ method: "GET", url: "/api/stock/policy" });
  assert.equal(policy.statusCode, 200);
  assert.deepEqual(policy.json(), { data: null });
  assert.equal((await app.inject({ method: "GET", url: "/api/stock/policy?date=2026-02-30" })).statusCode, 400);
  const unavailable = await app.inject({ method: "GET", url: "/api/stock/valuation/broadcast?summary=1" });
  assert.equal(unavailable.statusCode, 200);
  assert.deepEqual(unavailable.json(), { data: null });
  const invalid = await app.inject({ method: "GET", url: "/api/stock/valuation/broadcast?date=2026-02-30" });
  assert.equal(invalid.statusCode, 400);
  const res = await app.inject({ method: "GET", url: "/api/stock/valuation" });
  assert.equal(res.statusCode, 200);
  const page = res.json<ValuationPage>();
  assert.equal(page.snapshot, null);
  const rows = page.universe;
  assert.equal(new Set(rows.map((r) => r.code)).size, 80);
  assert.deepEqual(["PE", "PB", "DY", "PS"].map((m) => rows.filter((r) => r.metric === m).length), [24, 44, 9, 3]);
  assert.deepEqual([0, 1, 2, 3].map((i) => rows.filter((r) => band(r.rank) === i).length), [31, 14, 26, 9]);
  const checks = rows.filter((r) => r.csi);
  assert.equal(checks.length, 11);
  assert.equal(checks.filter((r) => band(valuationRank(r.csi!, "PE")) === band(r.rank)).length, 7);
  assert.equal(rows.filter((r) => r.lx && toCents(r.lx.day) === toCents(r.reference)).length, 21);
  assert.equal(rows.find((r) => r.code === "000985")!.rank, 70.6);
});

test("insight picks do not invent an upside when the model provides no estimate", () => {
  const list = sanitizeStocks([
    { code: "600519", name: "贵州茅台" },
    { code: "000333", name: "美的集团", gain_range: "不确定" },
  ]);
  assert.deepEqual(list.map(s => s.gain_range), ["", ""]);
});

test("insight replay selects from the available quant batch with programme evidence, excluding later runs", async () => {
  const day = "2026-10-28";
  const [sector] = await sql`SELECT slug FROM stock_sectors WHERE name = '电网设备' LIMIT 1`;
  await sql`INSERT INTO stock_xwlb_days(report_date,status,analyzed_at)
    VALUES ('2026-10-27','done','2026-10-27 20:00+08')`;
  const [clip] = await sql`INSERT INTO stock_xwlb_items(report_date,seq,title,body,created_at)
    VALUES ('2026-10-27',2,'电网工程','电网工程投运。','2026-10-27 19:50+08') RETURNING id`;
  await sql`INSERT INTO stock_sector_mentions(report_date,xwlb_item_id,sector_slug,direction,excerpt,created_at)
    VALUES ('2026-10-27',${clip.id},${sector.slug},'利好','电网工程投运','2026-10-27 20:00+08')`;
  await sql`INSERT INTO stock_reports(report_date,slot,summary,market_mood,updated_at)
    VALUES (${day},'mid','午间样例','震荡','2026-10-28 12:01+08')`;
  for (const [version, at, instrument] of [
    ["early", "2026-10-27 17:00+08", "SH600406"],
    ["late", "2026-10-28 16:00+08", "SH600407"],
  ]) {
    const [model] = await sql`INSERT INTO stock_model_versions(model_id,artifact_hash,algorithm,feature_set,role_mode,ensemble_weight,contract_hash,created_at)
      VALUES ('ENSEMBLE_FUSION',${version},'Test','Test','ACTIVE',1,'test',${at}) RETURNING id`;
    await sql`INSERT INTO stock_prediction_ranks(model_version_id,model_id,prediction_date,execution_date,instrument,stock_name,rank,score,sector_name,created_at)
      VALUES (${model.id},'ENSEMBLE_FUSION','2026-10-27',${day},${instrument},'样本电网',1,1,'电网设备',${at})`;
  }
  const response = await getOverviewData({ date: day, slot: "mid" });
  const picks = response.report?.selection;
  assert.deepEqual(picks?.items.map(r => [r.code, r.policy.date, r.policy.seq, r.status]),
    [["600406", "2026-10-27", 2, "待验证"]]);
  assert.equal(picks?.replayed, true);
  assert.equal((await getOverviewData({ date: day, slot: "pre" })).report, null);
  await sql`INSERT INTO stock_xwlb_days(report_date,status,analyzed_at)
    VALUES (${day},'done','2026-10-28 20:00+08')`;
  assert.equal((await getOverviewData({ date: day, slot: "mid" })).topSectors.endDate, "2026-10-27");
  assert.equal(picks?.rankDate, "2026-10-27");
  assert.deepEqual(response.report?.stocks, []);

  await sql`INSERT INTO stock_market_signal_snapshots(signal_date,scope,snapshot_json,captured_at)
    VALUES (${day},'mid','{"date":"2026-10-28","degraded":false,"boardFlowIndex":{"电网设备":{"mainNetYi":1,"changePct":-2}}}','2026-10-28 13:10+08'),
           (${day},'post','{"date":"2026-10-28","degraded":false,"hotStockReasonByCode":{"600406":"午后涨停"}}','2026-10-28 15:10+08')`;
  await sql`INSERT INTO stock_telegraphs(id,ctime,title,content,created_at)
    SELECT id,extract(epoch FROM '2026-10-28 10:30+08'::timestamptz),title,body,at::timestamptz
    FROM (VALUES (91001,'样本电网：中标','样本电网(600406.SH)中标','2026-10-28 10:35+08'),
                 (91002,'样本电网：错码','样本电网(600407.SH)','2026-10-28 10:36+08'),
                 (91003,'样本电网：补录','样本电网(600406.SH)','2026-10-28 16:00+08')) t(id,title,body,at)`;
  const refresh = async () => (await getOverviewData({ date: day, slot: "mid" })).report!.selection!.items[0];
  const named = await refresh();
  assert.equal(named.headline?.title, "样本电网：中标");
  assert.equal(named.status, "优先研究");
  assert.equal(named.hot, undefined);
  assert.equal(named.board, undefined);
  await sql`UPDATE stock_market_signal_snapshots SET captured_at = '2026-10-28 11:40+08'
    WHERE signal_date=${day} AND scope='mid'`;
  assert.equal((await refresh()).status, "待验证");
  await sql`INSERT INTO stock_event_facts(event_key,source_type,source_id,published_at,observed_at,event_role,content,instruments,created_at)
    VALUES ('insight-veto','cninfo_announcement','demo','2026-10-28 10:10+08','2026-10-28 11:00+08',
            'RISK_ONLY','风险警示',ARRAY['SH600406'],'2026-10-28 11:30+08')`;
  assert.equal(await refresh(), undefined);
});

const insightRank = { date: "2026-10-27", code: "600406", name: "样本电网", sector: "电网设备", rank: 1 };
const policySignal = { date: "2026-10-27", seq: 2, sector: "电网设备", direction: "利好", excerpt: "电网工程投运" };

test("insight eligibility vetoes known risks, ambiguous or superseded policy evidence and unsupported excerpts", () => {
  const flags = [{ isSt: true }, { isStale: true }, { isDelisted: true }, { riskOnlyVeto: true }, { recentLimitDowns10d: 3 }];
  const ranks = flags.map((risk, i) => ({ ...insightRank, code: String(600400 + i), risk }));
  ranks.push({ ...insightRank, name: "*ST样本", code: "600405", risk: { isSt: false } });
  assert.deepEqual(selectInsights({ ranks, policies: [policySignal] }), []);
  for (const policies of [
    [policySignal, { ...policySignal, direction: "承压" }],
    [policySignal, { ...policySignal, date: "2026-10-28", direction: "承压", excerpt: "" }],
    [{ ...policySignal, excerpt: "" }],
    [{ ...policySignal, sector: "电网" }],
  ]) assert.deepEqual(selectInsights({ ranks: [insightRank], policies }), []);
  assert.deepEqual(selectInsights({ ranks: [insightRank], policies: [policySignal], riskLevels: { "600406": "HIGH" } }), []);
});

test("insight priority needs corroboration, keeps one per sector and leaves room empty", () => {
  const sectors = ["电网设备", "电网设备", "半导体", "银行", "通信设备", "工业金属", "证券"];
  const ranks = sectors.map((sector, i) => ({ ...insightRank, code: String(600401 + i), sector, rank: i + 1 }));
  const policies = sectors.map(sector => ({ ...policySignal, sector }));
  const positive = { mainNetYi: 1, changePct: 1 };
  const market = {
    boards: { 电网设备: positive, 半导体: positive, 银行: positive, 通信设备: positive,
      工业金属: { mainNetYi: -1, changePct: 2 }, 证券: { mainNetYi: 1, changePct: -2 } },
    hot: { "600402": "设备中标" },
  };
  const picks = selectInsights({ ranks, policies, market });
  assert.deepEqual(picks.filter(p => p.status === "优先研究").map(p => p.code), ["600402", "600403", "600404"]);
  assert.deepEqual(picks.filter(p => p.status === "待验证").map(p => p.sector), ["工业金属", "证券"]);
  assert.deepEqual(selectInsights({ ranks, policies }).filter(p => p.status === "优先研究"), []);
});

test("insight confirmation only uses the matching programme's first available close, never future returns", () => {
  const checked = "2026-10-28T09:45:00.000Z";
  const cutoff = new Date("2026-10-28T12:35:00.000Z");
  const study = studyReport({
    checked, missed: 0,
    sessions: [{ date: "2026-10-27", close: 100, context: null }, { date: "2026-10-28", close: 102, context: null }],
    episodes: [{ date: policySignal.date, timely: true, items: [
      { name: "电网设备", direction: "利好", board: { name: "电网设备Ⅱ", code: "BK1111" } },
    ] }],
    prices: { BK1111: { "2026-10-27": { close: 100, net: 0 }, "2026-10-28": { close: 104, net: 2 } } },
  });
  const input = { ranks: [insightRank], policies: [policySignal], study, cutoff };
  const [pick] = selectInsights(input);
  assert.equal(pick.status, "优先研究");
  assert.equal(pick.confirmation?.netYi, 2);
  assert.equal(pick.confirmation?.date, "2026-10-28");
  assert.equal(pick.confirmation?.confirmed, true);
  assert.ok(!JSON.stringify(pick).includes("outcomes"));
  assert.equal(selectInsights({ ...input, cutoff: new Date("2026-10-28T08:00:00Z") })[0].status, "待验证");
  assert.equal(selectInsights({ ...input, policies: [{ ...policySignal, date: "2026-10-28" }] })[0].confirmation, undefined);
  const divergent = { ...study, events: study.events.map(e => ({ ...e, flow: -1, confirmed: false })) };
  const market = { boards: {}, hot: { "600406": "热度" } };
  assert.equal(selectInsights({ ...input, market, study: divergent })[0].status, "待验证");
});

test("insight valuations describe mapped indices without promoting stocks or backfilling newer data", () => {
  const cutoff = new Date("2026-10-28T12:35:00Z");
  const valuations = { checked: "2026-10-28T08:00:00Z", missed: [],
    readings: { "399986": { date: "2026-10-27", rank: 12, value: 1 } } };
  const input = { cutoff, valuations, ranks: [{ ...insightRank, sector: "银行" }], policies: [{ ...policySignal, sector: "银行" }] };
  const [pick] = selectInsights(input);
  assert.equal(pick.status, "待验证");
  assert.equal(pick.indices?.[0]?.code, "399986");
  assert.equal(pick.indices?.[0]?.rank, 12);
  for (const snapshot of [
    { ...valuations, missed: ["399986"] }, { ...valuations, checked: "2026-10-28T14:00:00Z" },
    { ...valuations, readings: { "399986": { date: "2026-10-12", rank: 12, value: 1 } } },
  ]) assert.equal(selectInsights({ ...input, valuations: snapshot })[0].indices?.length ?? 0, 0);
});

test("insight generation freezes the selection independently of AI names and keeps it after later edits", async t => {
  const date = "2026-10-30";
  const provider = await stub(() => ({
    choices: [{ message: { content: JSON.stringify({ summary: "政策观察", market_mood: "震荡", stocks: [] }) } }],
  }));
  const env = { STOCK_REPORT_MODEL: "default", LLM_BASE_URL: provider.url + "/v1",
    LLM_API_KEY: "test-insight", LLM_MODEL: "test-insight" };
  const original = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  t.after(async () => {
    for (const [k, v] of original) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
    await provider.close();
  });
  Object.assign(process.env, env);
  t.mock.property(config, "modelCallsEnabled", true);
  await sql`INSERT INTO stock_telegraphs(id,ctime,title,content,created_at)
    VALUES (91004,extract(epoch FROM '2026-10-30 09:30+08'::timestamptz),'测试电报','测试内容','2026-10-30 09:31+08')`;
  const created = await generateSlotReport(date, "mid", { attemptTag: "test-insight" });
  assert.equal(created.selection?.replayed, false);
  assert.equal(created.selection?.rankDate, null);
  assert.deepEqual(created.stocks, []);
  const [model] = await sql`INSERT INTO stock_model_versions(model_id,artifact_hash,algorithm,feature_set,role_mode,ensemble_weight,contract_hash)
    VALUES ('ENSEMBLE_FUSION','later-edit','Test','Test','ACTIVE',1,'test') RETURNING id`;
  await sql`INSERT INTO stock_prediction_ranks(model_version_id,model_id,prediction_date,execution_date,instrument,stock_name,rank,score,sector_name,created_at)
    VALUES (${model.id},'ENSEMBLE_FUSION','2026-10-29',${date},'SH600406','样本电网',1,1,'电网设备','2026-10-29 18:00+08')`;
  assert.deepEqual((await getOverviewData({ date })).report?.selection, created.selection);
  assert.equal(provider.hits(), 1);
});

test("insight report rejects out-of-scope AI picks and cannot manufacture upside or dual confirmation", () => {
  const sample = { name: "样本", code: "600406", horizon: "中线", strength: "强", sector: "电网设备",
    logic: "电网工程投运，核实订单转化", signal_source: "财联社催化", gain_range: "+8%~+30%" };
  const raw = [sample, { ...sample, code: "300750" }, { ...sample, code: "600405", strength: "中" },
    { ...sample, code: "600404", horizon: "短线" }, { ...sample, code: "600403", name: "*ST样本" }];
  const opts = { markets: ["主板"], horizons: ["中线"], strengths: ["强"] };
  const picks = sanitizeReportStocks(raw, "mid", opts);
  assert.deepEqual(picks.map(s => [s.code, s.gain_range, s.signal_source]), [["600406", "", "财联社催化"]]);
});

test("insight displays only the archived sector figures and never treats a risk headline as corroboration", () => {
  const board = { mainNetYi: 2, changePct: 0.5, leader: "其他公司", note: "内部" };
  const rank = { ...insightRank, headline: { id: 123, time: 100, title: "样本电网：股东拟减持" } };
  const [p] = selectInsights({ ranks: [rank], policies: [policySignal], market: { boards: { 电网设备: board }, hot: {} } });
  assert.equal(p.status, "待验证");
  assert.deepEqual(p.board, { mainNetYi: 2, changePct: 0.5 });
});

test("persistHoldExecutionReceipts backfills HOLD_DECISION execution_result_json without clobbering original rationale or outcome", async () => {
  const planId = "plan_hold_receipt_test";
  const businessDate = "2099-06-05";
  const holdInst = "SH601800";
  const overriddenInst = "SH600585";
  const missingInst = "SH600000";

  await recordDecisionLog({
    decisionKey: `plan:${planId}:${holdInst}:HOLD`,
    businessDate,
    decisionType: "HOLD_DECISION",
    planId,
    instrument: holdInst,
    stockName: "中国交建",
    action: "HOLD",
    modelUsed: "kimi-3 + decision-model",
    jevDecision: { verdict: "YES", yesProb: 0.82 },
    reasoningMd: "原始持仓续跟理由",
    riskVerdict: "CAP",
  });
  await recordDecisionLog({
    decisionKey: `plan:${planId}:${overriddenInst}:HOLD`,
    businessDate,
    decisionType: "HOLD_DECISION",
    planId,
    instrument: overriddenInst,
    stockName: "海螺水泥",
    action: "HOLD",
    modelUsed: "kimi-3 + decision-model",
    reasoningMd: "海螺持仓续跟理由",
    riskVerdict: "ALLOW",
  });
  await recordDecisionLog({
    decisionKey: `plan:${planId}:${missingInst}:HOLD`,
    businessDate,
    decisionType: "HOLD_DECISION",
    planId,
    instrument: missingInst,
    stockName: "浦发银行",
    action: "HOLD",
    modelUsed: "kimi-3 + decision-model",
    reasoningMd: "空仓样本",
    riskVerdict: "ALLOW",
  });

  const activeItems = [
    { instrument: holdInst, stockName: "中国交建", sectorName: "建筑", action: "HOLD" as const, targetWeightPct: 0, priceBand: "", invalidationRule: "跌破5.70", rationale: "续持", quantScore: 0.5, sentimentScore: 0.1, rank: 10, signalScore: 60, signalLevel: "HOLD_TRACK" as const, signalReasons: [], riskBlocked: false },
    { instrument: overriddenInst, stockName: "海螺水泥", sectorName: "水泥", action: "HOLD" as const, targetWeightPct: 0, priceBand: "", invalidationRule: "跌破17.34", rationale: "续持", quantScore: 0.5, sentimentScore: 0.1, rank: 12, signalScore: 60, signalLevel: "HOLD_TRACK" as const, signalReasons: [], riskBlocked: false },
    { instrument: missingInst, stockName: "浦发银行", sectorName: "银行", action: "HOLD" as const, targetWeightPct: 0, priceBand: "", invalidationRule: "", rationale: "续持", quantScore: 0.5, sentimentScore: 0.1, rank: 15, signalScore: 55, signalLevel: "HOLD_TRACK" as const, signalReasons: [], riskBlocked: false },
  ];

  try {
    // Non-SUCCESS (e.g. OUTSIDE_TRADING_HOURS) must leave execution_result_json untouched.
    await persistHoldExecutionReceipts({
      planId,
      today: businessDate,
      intraday: true,
      activeItems,
      orders: [],
      result: { status: "SKIPPED", reason: "OUTSIDE_TRADING_HOURS", orders: [], skipped: [], deferred: [] },
    });
    const [beforeRow] = await sql<{ execution_result_json: Record<string, unknown> }[]>`
      SELECT execution_result_json FROM stock_decision_logs WHERE decision_key = ${`plan:${planId}:${holdInst}:HOLD`}
    `;
    assert.deepEqual(beforeRow?.execution_result_json, {});

    await persistHoldExecutionReceipts({
      planId,
      today: businessDate,
      intraday: true,
      activeItems,
      orders: [{
        client_order_id: `PAPER:SELL:${businessDate}:${overriddenInst}:A1`,
        instrument: overriddenInst,
        stock_name: "海螺水泥",
        status: "FILLED",
        quantity: 1700,
        filled_quantity: 1700,
        price: 17.0,
        average_fill_price: 17.0,
        fee_total: 15.0,
      }],
      result: {
        status: "SUCCESS",
        executionMode: "paper",
        riskTemp: 36,
        maxExposureRatio: 0.5,
        skipped: [{
          instrument: holdInst,
          reason: "PLAN_HOLD_RETAINED",
          stock_name: "中国交建",
          quantity: 5200,
          available_quantity: 5200,
          avg_cost: 5.92,
          last_price: 6.47,
          pnl_pct: 0.092905,
          hold_days: 14,
          cur_rank: 10,
        }],
        deferred: [],
      },
    });

    const rows = await sql<{
      decision_key: string;
      model_used: string;
      reasoning_md: string;
      risk_verdict: string;
      outcome_status: string;
      execution_result_json: Record<string, unknown>;
    }[]>`
      SELECT decision_key, model_used, reasoning_md, risk_verdict, outcome_status, execution_result_json
      FROM stock_decision_logs
      WHERE plan_id = ${planId}
      ORDER BY decision_key
    `;
    const byKey = new Map(rows.map((r) => [r.decision_key, r]));

    const retained = byKey.get(`plan:${planId}:${holdInst}:HOLD`);
    assert.equal(retained?.model_used, "kimi-3 + decision-model");
    assert.equal(retained?.reasoning_md, "原始持仓续跟理由");
    assert.equal(retained?.risk_verdict, "CAP");
    assert.equal(retained?.outcome_status, "PENDING");
    assert.equal(retained?.execution_result_json.status, "RETAINED");
    assert.equal(retained?.execution_result_json.reason, "PLAN_HOLD_RETAINED");
    assert.equal(retained?.execution_result_json.quantity, 5200);
    assert.equal(retained?.execution_result_json.last_price, 6.47);

    const overridden = byKey.get(`plan:${planId}:${overriddenInst}:HOLD`);
    assert.equal(overridden?.execution_result_json.status, "OVERRIDDEN_BY_SELL");
    assert.equal(overridden?.execution_result_json.order_status, "FILLED");
    assert.equal(overridden?.execution_result_json.filled_quantity, 1700);

    const noPos = byKey.get(`plan:${planId}:${missingInst}:HOLD`);
    assert.equal(noPos?.execution_result_json.status, "NO_HELD_POSITION");
  } finally {
    await sql`DELETE FROM stock_decision_logs WHERE plan_id = ${planId}`;
  }
});

test("manual SELL runs on COMPLETED plan, kill-switch honors account env, and non-integer pagination guards do not 500", async (t) => {
  const instant = new Date("2026-10-09T10:15:00+08:00");
  t.mock.timers.enable({ apis: ["Date"], now: instant });
  const fetchOrig = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetchOrig>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "www.szse.cn") return fetchOrig(input, init);
    return Promise.resolve(Response.json({ data: [{ jyrq: "2026-10-09", jybz: 1 }] }));
  });

  await sql`INSERT INTO stock_trade_plans
    (plan_id, business_date, target_execution_date, evidence_hash, status, reviewed_by, items_json)
    VALUES ('manual-completed-sell', '2026-09-30', '2026-10-09', 'e-manual', 'COMPLETED', 'system:open-paper-auto', '[]'::jsonb)`;

  const prevMode = process.env.STOCK_EXECUTION_MODE;
  const prevKey = process.env.STOCK_TRADING_ACCOUNT_KEY;
  try {
    const sellResult = await executeTradePlanNow({ planId: "manual-completed-sell", side: "SELL" }) as { status?: string };
    assert.ok(sellResult && typeof sellResult.status === "string");
    const [afterPlan] = await sql<{ status: string }[]>`SELECT status FROM stock_trade_plans WHERE plan_id = 'manual-completed-sell'`;
    assert.equal(afterPlan?.status, "COMPLETED");

    process.env.STOCK_EXECUTION_MODE = "live";
    process.env.STOCK_TRADING_ACCOUNT_KEY = "live:custom-test";
    const ks = await toggleAccountKillSwitch(true, "test-lock");
    assert.equal(ks.accountKey, "live:custom-test");
    const [acct] = await sql<{ account_key: string; execution_mode: string; kill_switch_active: boolean }[]>`
      SELECT account_key, execution_mode, kill_switch_active FROM stock_trading_accounts WHERE account_key = 'live:custom-test'
    `;
    assert.equal(acct?.execution_mode, "live");
    assert.equal(acct?.kill_switch_active, true);

    const xwlb = await listXwlbDays(10.5, Number.POSITIVE_INFINITY);
    assert.equal(xwlb.limit, 10);
    assert.equal(xwlb.page, 1);
    const telegraphs = await listTelegraphs({ limit: 10.5, cursor: 10.5 });
    assert.ok(Array.isArray(telegraphs));
    const decisions = await queryDecisionLogs({ limit: 10.5 });
    assert.ok(Array.isArray(decisions));
  } finally {
    if (prevMode === undefined) delete process.env.STOCK_EXECUTION_MODE;
    else process.env.STOCK_EXECUTION_MODE = prevMode;
    if (prevKey === undefined) delete process.env.STOCK_TRADING_ACCOUNT_KEY;
    else process.env.STOCK_TRADING_ACCOUNT_KEY = prevKey;
    await sql`DELETE FROM stock_trade_plans WHERE plan_id = 'manual-completed-sell'`;
    await sql`DELETE FROM stock_trading_accounts WHERE account_key = 'live:custom-test'`;
  }
});

test("trade plan enriches raw signal snapshots with policy-capital resonance and preserves full industry flow list", async () => {
  const date = "2026-10-12";
  const pharmaSec = STANDARD_SECTORS.find((s) => s.name === "化学制药");
  assert.ok(pharmaSec);
  const fillerFlows = Array.from({ length: 14 }, (_, i) => ({
    rank: i + 1,
    code: `BK0${100 + i}`,
    name: `填充行业${i}`,
    changePct: 0.5,
    mainNetYi: 1.0,
    mainPct: 1.0,
    leader: "",
  }));
  const rawSnapshot = {
    date,
    updatedAt: `${date}T15:30:00.000Z`,
    degraded: false,
    sentiment: { ztCount: 40, zbCount: 10, dtCount: 2, breakRate: 20, maxHeight: 4, yztAvgPct: 2.1, promotionRate: 25, ladder: [{ days: 4, count: 1 }] },
    hotThemes: [{ theme: "化学制药", count: 8, samples: ["鲁抗医药"] }],
    leaders: [{ code: "600789", name: "鲁抗医药", price: 11.2, changePct: 10.02, limitDays: 2, firstSeal: "09:35:00", sealFundYi: 1.8, industry: "化学制药", reason: "流感+化学制药", boardType: "换手板" }],
    industryFlows: [
      ...fillerFlows,
      { rank: 15, code: "BK0465", name: "化学制药", changePct: 2.35, mainNetYi: 18.5, mainPct: 6.2, leader: "鲁抗医药" },
      { rank: 16, code: "BK0999", name: "测试远端板块", changePct: 2.0, mainNetYi: 10.5, mainPct: 4.0, leader: "" },
    ],
    conceptFlows: [],
    boardFlowIndex: { 化学制药: { changePct: 2.35, mainNetYi: 18.5, leader: "鲁抗医药" } },
    hotStockReasonByCode: { "600789": "2连板 · 流感+化学制药" },
  };
  await sql`INSERT INTO stock_xwlb_days (report_date, status, summary, market_mood, analyzed_at)
    VALUES (${date}::date, 'done', '医药政策催化', '偏多', ${`${date}T12:30:00.000Z`}::timestamptz)
    ON CONFLICT (report_date) DO UPDATE SET status = 'done', analyzed_at = EXCLUDED.analyzed_at`;
  await sql`INSERT INTO stock_sector_mentions (report_date, xwlb_item_id, sector_slug, direction, excerpt)
    VALUES
      (${date}::date, 991001, ${pharmaSec.slug}, '利好', '测试提及1'),
      (${date}::date, 991002, ${pharmaSec.slug}, '利好', '测试提及2'),
      (${date}::date, 991003, ${pharmaSec.slug}, '利好', '测试提及3')`;
  await sql`INSERT INTO stock_market_signal_snapshots (signal_date, scope, snapshot_json, captured_at)
    VALUES (${date}::date, 'daily', ${sql.json(rawSnapshot as never)}, ${`${date}T15:30:00.000Z`}::timestamptz)
    ON CONFLICT (signal_date, scope) DO UPDATE SET snapshot_json = EXCLUDED.snapshot_json`;
  const [mv] = await sql<{ id: string }[]>`
    INSERT INTO stock_model_versions (model_id, artifact_hash, algorithm, feature_set, role_mode, ensemble_weight, contract_hash)
    VALUES ('ENSEMBLE_FUSION', 'test_resonance_plan_v1', 'ContinuousRankEnsemble', 'LGB+XGB+LSTM', 'ACTIVE', 1.0, 'c_res')
    ON CONFLICT (artifact_hash) DO UPDATE SET updated_at = now()
    RETURNING id
  `;
  await sql`
    INSERT INTO stock_prediction_ranks (
      model_version_id, model_id, prediction_date, execution_date, instrument,
      stock_name, rank, score, expected_return, up_prob, downside_quantile, sentiment_score, sector_name, meta_json
    )
    VALUES
      (${Number(mv!.id)}, 'ENSEMBLE_FUSION', ${date}::date, '2026-10-13'::date, 'SH600789', '鲁抗医药', 1, 0.91, 0.018, 0.62, -0.025, 0.35, '化学制药', '{"close":11.2}'::jsonb),
      (${Number(mv!.id)}, 'ENSEMBLE_FUSION', ${date}::date, '2026-10-13'::date, 'SH600790', '远端样本', 2, 0.80, 0.010, 0.55, -0.030, 0.10, '测试远端板块', '{"close":9.5}'::jsonb)
    ON CONFLICT (model_version_id, prediction_date, instrument) DO UPDATE SET score = EXCLUDED.score
  `;

  let createdPlanId: string | null = null;
  try {
    const plan = await generateEvidenceFrozenTradePlan({ businessDate: date, generatedBy: "open-arena" });
    createdPlanId = plan.plan_id;
    const [stored] = await sql<{ evidence_json: { hotSectors?: Array<{ name: string; level: string; score: number }> } }[]>`
      SELECT evidence_json FROM stock_trade_plans WHERE plan_id = ${plan.plan_id}
    `;
    const pharmaRes = stored?.evidence_json?.hotSectors?.find((s) => s.name === "化学制药");
    assert.ok(pharmaRes, "expected hotSectors to include 化学制药");
    assert.equal(pharmaRes.level, "三振强共振");
    assert.ok(pharmaRes.score >= 60);

    const evals = (plan.risk_audit_json as { signalEvaluations?: Record<string, { reasons: string[]; signalScore: number }> }).signalEvaluations;
    assert.ok(evals?.["SH600789"]?.reasons.includes("板块政策×资金共振"), `unexpected reasons: ${JSON.stringify(evals?.["SH600789"])}`);
    assert.ok(evals?.["SH600790"]?.reasons.includes("板块主力净流入 10.5亿"), `unexpected reasons: ${JSON.stringify(evals?.["SH600790"])}`);
  } finally {
    if (createdPlanId) {
      await sql`DELETE FROM stock_decision_logs WHERE plan_id = ${createdPlanId}`;
      await sql`DELETE FROM stock_trade_plans WHERE plan_id = ${createdPlanId}`;
    }
    await sql`DELETE FROM stock_prediction_ranks WHERE model_version_id = ${Number(mv!.id)}`;
    await sql`DELETE FROM stock_model_versions WHERE id = ${Number(mv!.id)}`;
    await sql`DELETE FROM stock_market_signal_snapshots WHERE signal_date = ${date}::date AND scope = 'daily'`;
    await sql`DELETE FROM stock_sector_mentions WHERE xwlb_item_id IN (991001, 991002, 991003)`;
    await sql`DELETE FROM stock_xwlb_days WHERE report_date = ${date}::date`;
  }
});
