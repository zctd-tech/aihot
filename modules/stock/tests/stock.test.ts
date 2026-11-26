import assert from "node:assert/strict";
import { after, before, test } from "node:test";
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
import { saveTelegraphs, listTelegraphs } from "../backend/telegraph-service.ts";
import { parseTencentQuoteText, toTencentPrefixedCode } from "../backend/tencent-quote-fetcher.ts";
import { computeMacroExposureCap, evaluateTradePlanRisk } from "../backend/risk-engine.ts";
import { generateDailyInvestmentReview, queryDecisionLogs } from "../backend/investment-journal-service.ts";
import { generateEvidenceFrozenTradePlan, reviewTradePlan, TradePlanStateError } from "../backend/trade-plan-service.ts";
import { splitManualXwlbText } from "../backend/xwlb-fetcher.ts";
import { shouldTriggerXwlbAnalysis } from "../backend/xwlb-service.ts";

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

    const sessionRes = await app.inject({ method: "GET", url: "/api/stock/admin/session" });
    assert.equal(sessionRes.statusCode, 200);
    assert.equal(sessionRes.json().isAdmin, false);

    // 未登录调用管理员写接口和按需解读接口必须返回 401
    for (const req of [
      { method: "POST" as const, url: "/api/stock/admin/telegraphs/900001/analyze" },
      { method: "POST" as const, url: "/api/stock/admin/reports/regenerate", payload: { slot: "evening" } },
      { method: "POST" as const, url: "/api/stock/admin/daily/regenerate", payload: { date: "2026-11-25" } },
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

  // Open paper verification endpoints work without login in paper mode
  const openReviewRes = await app.inject({ method: "POST", url: "/api/stock/open/review", payload: { date: "2026-11-25" } });
  assert.equal(openReviewRes.statusCode, 200);
  const openPlanRes = await app.inject({ method: "POST", url: "/api/stock/open/plan", payload: { date: "2026-11-25" } });
  assert.equal(openPlanRes.statusCode, 200);

  // Unauthenticated admin write endpoints MUST still return 401
  const unauthQuant = await app.inject({ method: "POST", url: "/api/stock/admin/quant/run", payload: { mode: "sentiment" } });
  assert.equal(unauthQuant.statusCode, 401);
  const unauthPlan = await app.inject({ method: "POST", url: "/api/stock/admin/plans/generate", payload: {} });
  assert.equal(unauthPlan.statusCode, 401);
  await app.close();
});
