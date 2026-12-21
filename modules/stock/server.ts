import { config } from "@aihot/backend/config";
import { enqueueOn } from "@aihot/backend/jobs/queue";
import { defineServerModule } from "@aihot/backend/modules";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { refreshPolicyHistory } from "./backend/policy-history.ts";
import { refreshFunds } from "./backend/funds-service.ts";
import { publishBroadcast } from "./backend/broadcast-service.ts";
import { refreshBroadcastMarket } from "./backend/broadcast-market.ts";
import { refreshValuations } from "./backend/valuation-service.ts";
import { registerStockRoutes } from "./api/routes.ts";
import { generateDailyEdition, hasDailyEdition } from "./backend/daily-edition-service.ts";
import { composeDueStockPeriodEdition } from "./backend/period-edition-service.ts";
import { warmMarketSignals } from "./backend/market-signals-fetcher.ts";
import {
  bindStockQueueRunners,
  stockDailyQueue,
  stockQuantPipelineQueue,
  stockReportQueue,
  stockTelegraphQueue,
  stockTradePlanQueue,
  stockXwlbQueue,
} from "./backend/queues.ts";
import { runQuantCli } from "./backend/quant-bridge.ts";
import { generateSlotReport } from "./backend/report-service.ts";
import { ensureStandardSectors, syncThsSectorsFromLive } from "./backend/sectors-seed.ts";
import {
  analyzeTelegraphBackground,
  getClsSyncHealth,
  pollClsMinuteWindow,
  retainTelegraphs,
} from "./backend/telegraph-service.ts";
import { generateScheduledInvestmentReview } from "./backend/investment-journal-service.ts";
import { runLongTermTrackingUpdate } from "./backend/position-tracking-service.ts";
import { executeScheduledPlanSide, generateEvidenceFrozenTradePlan } from "./backend/trade-plan-service.ts";
import { isConfirmedTradingDay } from "./backend/trading-calendar.ts";
import { analyzeXwlbDay, probeXwlbDay } from "./backend/xwlb-service.ts";

async function refreshScheduledInvestmentReview(date: string) {
  if (!config.modelCallsEnabled) return null;
  return generateScheduledInvestmentReview(date).catch((error: unknown) => {
    console.warn("[stock] investment review failed:", error instanceof Error ? error.message : String(error));
    return null;
  });
}

export function isWithinContinuousTradingHours(nowMs = Date.now()): boolean {
  const [hh, mm] = beijingTime(nowMs).split(":").map(Number);
  const hhmm = hh! * 60 + mm!;
  return (hhmm >= 9 * 60 + 30 && hhmm < 11 * 60 + 30) || (hhmm >= 13 * 60 && hhmm < 14 * 60 + 57);
}

bindStockQueueRunners({
  telegraph: async (items) => {
    const results = [];
    for (const item of items) results.push(await analyzeTelegraphBackground(item.telegraphId, item.attemptTag));
    return results;
  },
  xwlb: async (items) => {
    const results = [];
    for (const item of items) results.push(await analyzeXwlbDay(item.reportDate, { attemptTag: item.attemptTag, triggerEveningReport: true }));
    return results;
  },
  report: async (items) => {
    const results = [];
    for (const item of items) {
      if (!(await isConfirmedTradingDay(item.reportDate))) continue;
      const report = await generateSlotReport(item.reportDate, item.slot, { generatedBy: "schedule", attemptTag: item.attemptTag });
      results.push(report);
      // 晚间融合报告（新闻联播解析后）完成后，自动串联生成当日完整《股市日报》
      if (item.slot === "evening" && config.modelCallsEnabled) {
        await enqueueOn(
          stockDailyQueue,
          { reportDate: item.reportDate, attemptTag: item.attemptTag },
          { singletonKey: `daily:${item.reportDate}` },
        ).catch(() => {});
      }
    }
    return results;
  },
  daily: async (items) => {
    const results = [];
    for (const item of items) {
      if (!(await isConfirmedTradingDay(item.reportDate))) continue;
      results.push(await generateDailyEdition(item.reportDate, { generatedBy: "schedule", attemptTag: item.attemptTag }));
      await refreshScheduledInvestmentReview(item.reportDate);
      await composeDueStockPeriodEdition("weekly").catch((error: unknown) =>
        console.warn("[stock] weekly catch-up failed:", error instanceof Error ? error.message : String(error)),
      );
    }
    return results;
  },
  quant: async (items) => {
    const results = [];
    for (const item of items) {
      const cliArgs: string[] = [item.mode];
      if (item.forceTrain && (item.mode === "train-rank" || item.mode === "daily-pipeline")) {
        cliArgs.push("--force-train");
      }
      const result = await runQuantCli<{ predictionDate?: string; trainAndRank?: { predictionDate?: string } }>(
        cliArgs, { lockKey: item.mode },
      );
      results.push(result);
      const predictionDate = result.predictionDate ?? result.trainAndRank?.predictionDate;
      if ((item.mode === "train-rank" || item.mode === "daily-pipeline") && predictionDate) {
        await refreshScheduledInvestmentReview(predictionDate);
      }
    }
    return results;
  },
  tradePlan: async (items) => {
    const results = [];
    for (const item of items) {
      results.push(await generateEvidenceFrozenTradePlan({ businessDate: item.businessDate, generatedBy: "schedule", attemptTag: item.attemptTag }));
    }
    return results;
  },
});

const collecting = () => process.env.COLLECT_ENABLED === "true";

export const stockServerModule = defineServerModule({
  name: "stock",
  http: (app) => {
    void ensureStandardSectors().catch(() => {});
    void warmMarketSignals();
    registerStockRoutes(app);
  },
  models: {
    stockTelegraph: {
      label: "A股电报解读（财联社单条预解读与管理员按需解读）",
      env: "STOCK_TELEGRAPH_MODEL",
      purposes: ["stock_telegraph_analyze"],
    },
    stockXwlb: {
      label: "新闻联播解析（逐条标准板块映射与政策洞察）",
      env: "STOCK_XWLB_MODEL",
      purposes: ["stock_xwlb_parse"],
    },
    stockReport: {
      label: "A股时段报告（盘前/午间/盘后/晚间双信号融合推荐）",
      env: "STOCK_REPORT_MODEL",
      purposes: ["stock_slot_report"],
    },
    stockDaily: {
      label: "股市复盘（日报/周报/月报：跨日关联、股市风向、联播偏离度与短中长三周期策略）",
      env: "STOCK_DAILY_MODEL",
      purposes: ["stock_daily_edition", "stock_weekly_edition", "stock_monthly_edition"],
    },
    stockJevGate: {
      label: "百炼决策模型（decision-model，System One 是/否二元门禁裁决，不生成文本）",
      env: "STOCK_JEV_GATE_MODEL",
      purposes: ["stock_jev_binary_gate"],
    },
    stockTradePlan: {
      label: "Gemini 交易计划生成（结合冻结证据与 Qwen Jev 是/否裁决，DeepSeek 降级）",
      env: "STOCK_TRADE_PLAN_MODEL",
      purposes: ["stock_trade_plan_generate"],
    },
    stockReview: {
      label: "Gemini 每日投资复盘与心得（基于当日投资数据、决策档案与成交闭环，DeepSeek 降级）",
      env: "STOCK_REVIEW_MODEL",
      purposes: ["stock_daily_investment_review"],
    },
  },
  queues: [
    stockTelegraphQueue,
    stockXwlbQueue,
    stockReportQueue,
    stockDailyQueue,
    stockQuantPipelineQueue,
    stockTradePlanQueue,
  ],
  schedules: [
    {
      name: "stock.policy-directory",
      cron: "35 7,20,22 * * *",
      missed: "skip",
      when: collecting,
      run: () => refreshPolicyHistory(),
    },
    {
      name: "stock.funds",
      cron: "45 7,17,21 * * *",
      missed: "skip",
      when: collecting,
      run: () => refreshFunds(),
    },
    {
      name: "stock.funds-late",
      cron: "35 22 * * *",
      missed: "skip",
      when: collecting,
      run: () => refreshFunds(),
    },
    {
      name: "stock.valuation-broadcast",
      cron: "28 7,21,22 * * *",
      missed: "once",
      when: collecting,
      run: async () => {
        await refreshBroadcastMarket();
        await publishBroadcast();
      },
    },
    {
      name: "stock.valuation",
      cron: "20 7,21 * * *",
      missed: "once",
      when: collecting,
      run: () => refreshValuations(),
    },
    {
      name: "stock.ths-sectors-sync",
      cron: "0 6 * * *",
      missed: "skip",
      when: collecting,
      run: () => syncThsSectorsFromLive(),
    },
    {
      name: "stock.cls-poll",
      cron: "* * * * *",
      when: collecting,
      run: () => pollClsMinuteWindow(),
    },
    {
      name: "stock.xwlb-probe",
      cron: "45 19 * * *",
      missed: "once",
      when: collecting,
      run: () => probeXwlbDay(beijingDate(Date.now())),
    },
    {
      name: "stock.xwlb-probe-late",
      cron: "0,15,30,45 20-22 * * *",
      missed: "skip",
      when: collecting,
      run: () => probeXwlbDay(beijingDate(Date.now())),
    },
    {
      name: "stock.report-pre",
      cron: "30 8 * * 1-5",
      missed: "once",
      retryLimit: 3,
      retryDelay: 60,
      expireInSeconds: 900,
      when: () => collecting() && config.modelCallsEnabled,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isConfirmedTradingDay(today))) return;
        return generateSlotReport(today, "pre", { generatedBy: "schedule" });
      },
    },
    {
      name: "stock.report-mid",
      cron: "0 12 * * 1-5",
      missed: "once",
      retryLimit: 3,
      retryDelay: 60,
      expireInSeconds: 900,
      when: () => collecting() && config.modelCallsEnabled,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isConfirmedTradingDay(today))) return;
        return generateSlotReport(today, "mid", { generatedBy: "schedule" });
      },
    },
    {
      name: "stock.report-post",
      cron: "30 15 * * 1-5",
      missed: "once",
      retryLimit: 3,
      retryDelay: 60,
      expireInSeconds: 900,
      when: () => collecting() && config.modelCallsEnabled,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isConfirmedTradingDay(today))) return;
        return generateSlotReport(today, "post", { generatedBy: "schedule" });
      },
    },
    {
      name: "stock.daily-edition",
      cron: "30 21 * * 1-5",
      missed: "once",
      retryLimit: 3,
      retryDelay: 60,
      expireInSeconds: 900,
      when: () => collecting() && config.modelCallsEnabled,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isConfirmedTradingDay(today))) return;
        if (await hasDailyEdition(today)) return;
        return generateDailyEdition(today, { generatedBy: "schedule" });
      },
    },
    {
      name: "stock.weekly-edition",
      cron: "0 9 * * 6",
      missed: "once",
      retryLimit: 3,
      retryDelay: 120,
      expireInSeconds: 900,
      when: () => collecting() && config.modelCallsEnabled,
      run: () => composeDueStockPeriodEdition("weekly"),
    },
    {
      name: "stock.monthly-edition",
      cron: "30 9 1 * *",
      missed: "once",
      retryLimit: 3,
      retryDelay: 120,
      expireInSeconds: 900,
      when: () => collecting() && config.modelCallsEnabled,
      run: () => composeDueStockPeriodEdition("monthly"),
    },
    {
      name: "stock.quant-morning-sentiment",
      cron: "15 8 * * 1-5",
      missed: "skip",
      when: collecting,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isConfirmedTradingDay(today))) return;
        return runQuantCli(["sentiment"], { lockKey: "sentiment" });
      },
    },
    {
      name: "stock.tracking-midday",
      cron: "35 11 * * 1-5",
      missed: "skip",
      when: collecting,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isConfirmedTradingDay(today))) return;
        return runLongTermTrackingUpdate({ trackDate: today, attemptTag: `midday:${today}` });
      },
    },
    {
      name: "stock.exec-intraday",
      cron: "*/3 9-14 * * 1-5",
      missed: "skip",
      when: () => collecting() && (process.env.STOCK_EXECUTION_MODE || "paper") === "paper",
      run: async () => {
        const now = Date.now();
        if (!isWithinContinuousTradingHours(now)) return;
        const today = beijingDate(now);
        if (!(await isConfirmedTradingDay(today))) return;
        const sell = await executeScheduledPlanSide("SELL", today, { intraday: true });
        const buy = await executeScheduledPlanSide("BUY", today, { intraday: true });
        return { sell, buy };
      },
    },
    {
      name: "stock.post-close-settle",
      cron: "35 15 * * 1-5",
      missed: "skip",
      when: collecting,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isConfirmedTradingDay(today))) return;
        return runQuantCli(["settle-review"], { lockKey: "settle-review" });
      },
    },
    {
      name: "stock.quant-daily-pipeline",
      cron: "35 17 * * 1-5",
      missed: "skip",
      when: collecting,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isConfirmedTradingDay(today))) return;
        const result = await runQuantCli(["daily-pipeline"], { lockKey: "daily-pipeline", timeoutMs: 900_000 });
        await refreshScheduledInvestmentReview(today);
        return result;
      },
    },
    {
      name: "stock.trade-plan-evening",
      cron: "40 21 * * 1-5",
      missed: "skip",
      retryLimit: 3,
      retryDelay: 60,
      expireInSeconds: 900,
      when: collecting,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isConfirmedTradingDay(today))) return;
        // 晚间《新闻联播》+ 股市日报出刊后，先刷新持有中 & 卖后标的长期跟踪分析，再基于强信号门槛生成次日交易计划
        await runLongTermTrackingUpdate({ trackDate: today, attemptTag: `evening:${today}` }).catch(() => {});
        await refreshScheduledInvestmentReview(today);
        return generateEvidenceFrozenTradePlan({ businessDate: today, generatedBy: "schedule" });
      },
    },
    {
      name: "stock.quant-weekend-retrain",
      cron: "0 2 * * 6",
      missed: "skip",
      when: collecting,
      run: () => runQuantCli(["daily-pipeline", "--force-train"], { lockKey: "weekend-retrain", timeoutMs: 1_200_000 }),
    },
  ],
  alerts: async () => {
    const health = await getClsSyncHealth();
    if (!health.degraded) return [];
    return [
      {
        key: "stock.cls.degraded",
        level: "today",
        title: "财联社电报同步连续失败",
        impact: `已连续失败 ${health.consecutiveFailures} 次：${health.lastError ?? "未知错误"}`,
      },
    ];
  },
  retention: (now) => retainTelegraphs(now),
});
