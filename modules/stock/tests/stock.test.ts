import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { buildApp } from "../../../apps/api/src/app.ts";
import { stockServerModule } from "../server.ts";
import { makeClsSign } from "../backend/cls-fetcher.ts";
import { isLegacyBseCode, marketFromCode, sanitizeStocks } from "../backend/code-validator.ts";
import { computeDailyQuantBaseline } from "../backend/daily-divergence.ts";
import { aggregateHotThemes, parseSinaBoardFlowJson } from "../backend/market-signals-fetcher.ts";
import { createSectorMatcher, enrichMarketSignalsWithXwlb, matchExternalLabelToSectors } from "../backend/resonance-matcher.ts";
import { ensureStandardSectors, resetSectorSeedCache, STANDARD_SECTORS } from "../backend/sectors-seed.ts";
import { getSectorDetail, getSectorRanking } from "../backend/sector-service.ts";
import { mergeClsBatch, saveTelegraphs, listTelegraphs } from "../backend/telegraph-service.ts";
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
} from "../backend/investment-journal-service.ts";
import { getTrackingDashboardData, runLongTermTrackingUpdate } from "../backend/position-tracking-service.ts";
import { dueStockMonthly, dueStockWeekly } from "../backend/period-edition-service.ts";
import { generateEvidenceFrozenTradePlan, reviewTradePlan, TradePlanStateError } from "../backend/trade-plan-service.ts";
import { evaluateCandidatesWithQwenJev, parseNoulBool, resolveSystemOneUrl } from "../backend/qwen-decision-client.ts";
import { splitManualXwlbText } from "../backend/xwlb-fetcher.ts";
import { shouldTriggerXwlbAnalysis } from "../backend/xwlb-service.ts";
import { parseMarkdownBlocks, parseTableSeparator, splitTableRow, visibleCellLength } from "../web/components/markdown-parser.ts";

before(async () => {
  installModules([stockServerModule]);
  resetSectorSeedCache();
  await ensureStandardSectors();
});

after(closeDb);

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
  assert.ok(String(review.insights_md).length > 20);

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

test("daily investment review distills & reinforces insights across days and feeds them into open verification", async () => {
  await sql`DELETE FROM stock_review_insights`;
  await sql`DELETE FROM stock_investment_reviews WHERE review_date IN ('2026-11-26', '2026-11-27')`;

  // Lazy backfill automatically distills existing historical reviews (2026-11-25) when library is empty
  const backfilled = await listDistilledInsights({ status: "ACTIVE", limit: 20 });
  assert.ok(backfilled.length >= 2, `expected >= 2 backfilled insights from 2026-11-25, got ${backfilled.length}`);
  assert.ok(backfilled.every((i) => i.reinforceCount === 1));
  assert.ok(backfilled.every((i) => i.sourceDates.includes("2026-11-25")));

  // Day 1 review (2026-11-26) reinforces existing insights across days
  await generateDailyInvestmentReview({ reviewDate: "2026-11-26" });
  const day1 = await listDistilledInsights({ status: "ACTIVE", limit: 20 });
  const l1AfterDay1 = day1.find((i) => i.title.includes("L1 仓位阀门"));
  assert.ok(l1AfterDay1, "expected persisted L1 insight");
  assert.equal(l1AfterDay1.reinforceCount, 2);

  // Same-day regeneration must be idempotent on reinforceCount
  await generateDailyInvestmentReview({ reviewDate: "2026-11-26" });
  const day1Repeat = await listDistilledInsights({ status: "ACTIVE", limit: 20 });
  const l1Repeat = day1Repeat.find((i) => i.insightKey === l1AfterDay1.insightKey);
  assert.equal(l1Repeat?.reinforceCount, 2);

  // Day 2 review (2026-11-27) reinforces matching insights again and increments reinforceCount + confidence
  await generateDailyInvestmentReview({ reviewDate: "2026-11-27" });
  const day2 = await listDistilledInsights({ status: "ACTIVE", limit: 20 });
  const reinforced = day2.find((i) => i.insightKey === l1AfterDay1.insightKey);
  assert.ok(reinforced, "expected reinforced L1 insight");
  assert.equal(reinforced.reinforceCount, 3);
  assert.deepEqual(reinforced.sourceDates, ["2026-11-25", "2026-11-26", "2026-11-27"]);
  assert.ok(reinforced.confidence > l1AfterDay1.confidence, "expected confidence to grow with new review date");

  // Open verification trade plan must consume persisted review insights and update appliedCount
  const plan = await generateEvidenceFrozenTradePlan({ businessDate: "2026-11-27", generatedBy: "open-arena" });
  const audit = plan.risk_audit_json as {
    appliedReviewInsights?: Array<{ insightKey: string; title: string }>;
    reviewInsightNote?: string;
  };
  assert.ok(Array.isArray(audit.appliedReviewInsights) && audit.appliedReviewInsights.length >= 1, "expected open verification plan to apply distilled review insights");
  assert.ok((audit.reviewInsightNote ?? "").length > 0, "expected reviewInsightNote on open verification plan");

  const afterPlan = await listDistilledInsights({ status: "ACTIVE", limit: 20 });
  const applied = afterPlan.filter((i) => i.appliedCount >= 1 && i.lastAppliedDate === "2026-11-27");
  assert.ok(applied.length >= 1, "expected appliedCount and lastAppliedDate recorded after open verification");

  // Long-term tracking also captures distilledInsights in insightContext
  await runLongTermTrackingUpdate({ trackDate: "2026-11-27", attemptTag: "test:tracking-insights" });
  const dash = await getTrackingDashboardData();
  const held = dash.holding.find((w) => w.instrument === "SH600050");
  const trackInsights = (held?.notes[0]?.insightContext as { distilledInsights?: unknown[] } | undefined)?.distilledInsights;
  assert.ok(Array.isArray(trackInsights) && trackInsights.length >= 1, "expected distilledInsights inside tracking insightContext");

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
      attemptTag: `test:decision-model:${Date.now()}`,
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
