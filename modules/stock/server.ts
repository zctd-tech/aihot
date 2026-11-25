import { config } from "@aihot/backend/config";
import { defineServerModule } from "@aihot/backend/modules";
import { beijingDate } from "@aihot/contracts/time";
import { registerStockRoutes } from "./api/routes.ts";
import { warmMarketSignals } from "./backend/market-signals-fetcher.ts";
import { bindStockQueueRunners, stockReportQueue, stockTelegraphQueue, stockXwlbQueue } from "./backend/queues.ts";
import { generateSlotReport } from "./backend/report-service.ts";
import { ensureStandardSectors, syncThsSectorsFromLive } from "./backend/sectors-seed.ts";
import {
  analyzeTelegraphBackground,
  getClsSyncHealth,
  pollClsMinuteWindow,
  retainTelegraphs,
} from "./backend/telegraph-service.ts";
import { isTradingDay } from "./backend/trading-calendar.ts";
import { analyzeXwlbDay, probeXwlbDay } from "./backend/xwlb-service.ts";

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
    for (const item of items) results.push(await generateSlotReport(item.reportDate, item.slot, { generatedBy: "schedule", attemptTag: item.attemptTag }));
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
  },
  queues: [stockTelegraphQueue, stockXwlbQueue, stockReportQueue],
  schedules: [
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
      when: () => collecting() && config.modelCallsEnabled,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isTradingDay(today))) return;
        return generateSlotReport(today, "pre", { generatedBy: "schedule" });
      },
    },
    {
      name: "stock.report-mid",
      cron: "0 12 * * 1-5",
      missed: "once",
      when: () => collecting() && config.modelCallsEnabled,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isTradingDay(today))) return;
        return generateSlotReport(today, "mid", { generatedBy: "schedule" });
      },
    },
    {
      name: "stock.report-post",
      cron: "30 15 * * 1-5",
      missed: "once",
      when: () => collecting() && config.modelCallsEnabled,
      run: async () => {
        const today = beijingDate(Date.now());
        if (!(await isTradingDay(today))) return;
        return generateSlotReport(today, "post", { generatedBy: "schedule" });
      },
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
