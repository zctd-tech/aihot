import { defineQueue } from "@aihot/backend/modules";

export interface TelegraphAnalyzeJob {
  telegraphId: number;
  attemptTag?: string;
}

export interface XwlbAnalyzeJob {
  reportDate: string;
  attemptTag?: string;
}

export interface ReportGenerateJob {
  reportDate: string;
  slot: "pre" | "mid" | "post" | "evening";
  attemptTag?: string;
}

export interface DailyEditionGenerateJob {
  reportDate: string;
  attemptTag?: string;
}

export interface QuantPipelineJob {
  mode: "collect" | "sentiment" | "train-rank" | "daily-pipeline" | "settle-review";
  forceTrain?: boolean;
}

export interface TradePlanGenerateJob {
  businessDate: string;
  attemptTag?: string;
}

let telegraphRunner: ((data: TelegraphAnalyzeJob[]) => Promise<unknown>) | null = null;
let xwlbRunner: ((data: XwlbAnalyzeJob[]) => Promise<unknown>) | null = null;
let reportRunner: ((data: ReportGenerateJob[]) => Promise<unknown>) | null = null;
let dailyRunner: ((data: DailyEditionGenerateJob[]) => Promise<unknown>) | null = null;
let quantRunner: ((data: QuantPipelineJob[]) => Promise<unknown>) | null = null;
let tradePlanRunner: ((data: TradePlanGenerateJob[]) => Promise<unknown>) | null = null;

export function bindStockQueueRunners(runners: {
  telegraph: (data: TelegraphAnalyzeJob[]) => Promise<unknown>;
  xwlb: (data: XwlbAnalyzeJob[]) => Promise<unknown>;
  report: (data: ReportGenerateJob[]) => Promise<unknown>;
  daily: (data: DailyEditionGenerateJob[]) => Promise<unknown>;
  quant?: (data: QuantPipelineJob[]) => Promise<unknown>;
  tradePlan?: (data: TradePlanGenerateJob[]) => Promise<unknown>;
}): void {
  telegraphRunner = runners.telegraph;
  xwlbRunner = runners.xwlb;
  reportRunner = runners.report;
  dailyRunner = runners.daily;
  quantRunner = runners.quant ?? null;
  tradePlanRunner = runners.tradePlan ?? null;
}

export const stockTelegraphQueue = defineQueue<TelegraphAnalyzeJob>({
  name: "stock.telegraph-analyze",
  options: { policy: "short", retryLimit: 1, retryDelay: 30, expireInSeconds: 300 },
  worker: { batchSize: 1, pollingIntervalSeconds: 5 },
  run: async (items) => {
    if (!telegraphRunner) throw new Error("stockTelegraphQueue runner not bound");
    return telegraphRunner(items);
  },
});

export const stockXwlbQueue = defineQueue<XwlbAnalyzeJob>({
  name: "stock.xwlb-analyze",
  options: { policy: "singleton", retryLimit: 1, retryDelay: 60, expireInSeconds: 600 },
  worker: { batchSize: 1, pollingIntervalSeconds: 10 },
  run: async (items) => {
    if (!xwlbRunner) throw new Error("stockXwlbQueue runner not bound");
    return xwlbRunner(items);
  },
});

export const stockReportQueue = defineQueue<ReportGenerateJob>({
  name: "stock.report-generate",
  options: { policy: "short", retryLimit: 1, retryDelay: 60, expireInSeconds: 600 },
  worker: { batchSize: 1, pollingIntervalSeconds: 10 },
  run: async (items) => {
    if (!reportRunner) throw new Error("stockReportQueue runner not bound");
    return reportRunner(items);
  },
});

export const stockDailyQueue = defineQueue<DailyEditionGenerateJob>({
  name: "stock.daily-generate",
  options: { policy: "singleton", retryLimit: 1, retryDelay: 90, expireInSeconds: 600 },
  worker: { batchSize: 1, pollingIntervalSeconds: 10 },
  run: async (items) => {
    if (!dailyRunner) throw new Error("stockDailyQueue runner not bound");
    return dailyRunner(items);
  },
});

export const stockQuantPipelineQueue = defineQueue<QuantPipelineJob>({
  name: "stock.quant-pipeline",
  options: { policy: "singleton", retryLimit: 1, retryDelay: 120, expireInSeconds: 1800 },
  worker: { batchSize: 1, pollingIntervalSeconds: 15 },
  run: async (items) => {
    if (!quantRunner) throw new Error("stockQuantPipelineQueue runner not bound");
    return quantRunner(items);
  },
});

export const stockTradePlanQueue = defineQueue<TradePlanGenerateJob>({
  name: "stock.trade-plan",
  options: { policy: "singleton", retryLimit: 1, retryDelay: 60, expireInSeconds: 600 },
  worker: { batchSize: 1, pollingIntervalSeconds: 10 },
  run: async (items) => {
    if (!tradePlanRunner) throw new Error("stockTradePlanQueue runner not bound");
    return tradePlanRunner(items);
  },
});
