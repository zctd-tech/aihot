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

let telegraphRunner: ((data: TelegraphAnalyzeJob[]) => Promise<unknown>) | null = null;
let xwlbRunner: ((data: XwlbAnalyzeJob[]) => Promise<unknown>) | null = null;
let reportRunner: ((data: ReportGenerateJob[]) => Promise<unknown>) | null = null;

export function bindStockQueueRunners(runners: {
  telegraph: (data: TelegraphAnalyzeJob[]) => Promise<unknown>;
  xwlb: (data: XwlbAnalyzeJob[]) => Promise<unknown>;
  report: (data: ReportGenerateJob[]) => Promise<unknown>;
}): void {
  telegraphRunner = runners.telegraph;
  xwlbRunner = runners.xwlb;
  reportRunner = runners.report;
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
