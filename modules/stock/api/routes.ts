import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { sessionPrincipal, type AdminPrincipal } from "@aihot/backend/admin/auth";
import { PUBLIC_API_CORS } from "@aihot/contracts/http-policy";
import { beijingDate } from "@aihot/contracts/time";
import { marketFromCode } from "../backend/code-validator.ts";
import { eventPage } from "../backend/events.ts";
import { policyPage } from "../backend/policy-service.ts";
import { fundsPage } from "../backend/funds-page.ts";
import { broadcastPage } from "../backend/broadcast-service.ts";
import { valuationPage } from "../backend/valuation-service.ts";
import { fetchIndices } from "../backend/indices-fetcher.ts";
import { fetchStockFundamental, fetchStockFundamentalsBatch } from "../backend/fundamentals-fetcher.ts";
import { fetchMacroRadar } from "../backend/macro-fetcher.ts";
import { fetchRiskRadar } from "../backend/risk-radar-fetcher.ts";
import { fetchSentimentWave } from "../backend/sentiment-wave-fetcher.ts";
import {
  DailyEditionConflictError,
  generateDailyEdition,
  getDailyEditionPage,
  getLatestDailyEditionPublic,
} from "../backend/daily-edition-service.ts";
import {
  currentStockPeriodKey,
  generatePeriodEdition,
  getLatestPeriodEditionPublic,
  getPeriodEditionPage,
  PeriodEditionConflictError,
} from "../backend/period-edition-service.ts";
import {
  generateDailyInvestmentReview,
  getInvestmentJournalPage,
  listDistilledInsights,
  queryDecisionLogs,
} from "../backend/investment-journal-service.ts";
import { getTrackingDashboardData } from "../backend/position-tracking-service.ts";
import { getOverviewData, generateSlotReport, ReportConflictError } from "../backend/report-service.ts";
import { QuantBridgeBusyError, runQuantCli } from "../backend/quant-bridge.ts";
import { getQuantDashboardData, getTradingConsoleData, toggleAccountKillSwitch } from "../backend/quant-console-service.ts";
import { getCrossLinkedMarketSignals } from "../backend/resonance-service.ts";
import { getSectorDetail, getSectorRanking, listAllSectors, upsertSector } from "../backend/sector-service.ts";
import { fetchTencentQuotes } from "../backend/tencent-quote-fetcher.ts";
import {
  getClsSyncHealth,
  listTelegraphs,
  listTelegraphsSince,
  streamAnalyzeTelegraph,
  TelegraphConflictError,
} from "../backend/telegraph-service.ts";
import {
  executeTradePlanNow,
  executeScheduledPlanSide,
  generateEvidenceFrozenTradePlan,
  reviewTradePlan,
  TradePlanStateError,
} from "../backend/trade-plan-service.ts";
import type { ReportSlot, SectorWindow, TelegraphLevel } from "../backend/types.ts";
import {
  analyzeXwlbDay,
  getLatestCompletedXwlbPublic,
  getXwlbDayDetail,
  listXwlbDays,
  upsertManualXwlb,
  XwlbConflictError,
} from "../backend/xwlb-service.ts";

const RegenerateSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  slot: z.enum(["pre", "mid", "post", "evening"]).default("evening"),
  markets: z.array(z.string()).optional(),
  horizons: z.array(z.string()).optional(),
  strengths: z.array(z.string()).optional(),
});

const RegenerateDailySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const RegenerateWeeklySchema = z.object({
  key: z.string().regex(/^\d{4}-W\d{2}$/).optional(),
});

const RegenerateMonthlySchema = z.object({
  key: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
});

const ManualXwlbSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  content: z.string().min(20),
  overwrite: z.boolean().optional(),
});

const UpsertSectorSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/).min(2).max(40),
  name: z.string().min(2).max(30),
  categoryGroup: z.string().min(2).max(30),
  scopeHint: z.string().max(200).optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
});

async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<AdminPrincipal | null> {
  reply.header("Cache-Control", "private, no-store");
  const admin = await sessionPrincipal(req.headers.cookie);
  if (!admin) {
    reply.code(401).send({ error: "unauthorized", message: "请先登录 AIHOT 管理员后台" });
    return null;
  }
  if (req.method !== "GET" && req.method !== "HEAD" && req.headers["x-csrf-token"] !== admin.csrf) {
    reply.code(403).send({ error: "forbidden", message: "CSRF 校验失败，请刷新页面后重试" });
    return null;
  }
  return admin;
}

function parseWindow(raw: unknown): SectorWindow {
  if (raw === "30d" || raw === "1d") return raw;
  return "7d";
}

function parseSlot(raw: unknown): ReportSlot | undefined {
  if (raw === "pre" || raw === "mid" || raw === "post" || raw === "evening") return raw;
  return undefined;
}

function parseLevel(raw: unknown): TelegraphLevel | undefined {
  if (raw === "A" || raw === "B" || raw === "C") return raw;
  return undefined;
}

export function registerStockRoutes(app: FastifyInstance): void {
  // ── 公开只读接口 ──────────────────────────────────────────────────────────

  app.get("/api/stock/events", async (req, reply) => {
    const parsed = z.object({
      date: z.iso.date().optional(), seq: z.coerce.number().int().positive().max(10000).optional(),
      wire: z.coerce.number().int().positive().optional(), source: z.enum(["wire", "tv"]).optional(),
      verified: z.literal("1").optional(),
    }).refine(q => !(q.seq && (!q.date || q.wire)) && !(q.verified && (q.seq || q.wire))).safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_query" });
    const data = await eventPage({ ...parsed.data, verified: parsed.data.verified === "1" });
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/stock/policy", async (req, reply) => {
    const parsed = z.object({
      date: z.iso.date().optional(), code: z.string().regex(/^[A-Za-z0-9-]{1,24}$/).optional(),
      q: z.string().trim().max(60).optional(), issue: z.iso.date().optional(),
      offset: z.coerce.number().int().min(0).max(100000).optional(),
    }).safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_query" });
    const data = await policyPage(parsed.data.date, parsed.data.code, parsed.data);
    return reply.header("Cache-Control", "public, max-age=60").send({ data });
  });

  app.get("/api/stock/funds", async (req, reply) => {
    const parsed = z.object({ news: z.iso.date().optional(), study: z.literal("1").optional() }).safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_date" });
    return reply.header("Cache-Control", "public, max-age=60").send(await fundsPage(parsed.data.news, parsed.data.study === "1"));
  });

  app.get("/api/stock/valuation/broadcast", async (req, reply) => {
    const parsed = z.object({
      date: z.iso.date().optional(), code: z.string().regex(/^[A-Za-z0-9-]{1,24}$/).optional(),
      summary: z.literal("1").optional(), scope: z.literal("theme").optional(),
    }).safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_query" });
    const { date, code, summary } = parsed.data;
    const data = await broadcastPage({ date, code, summary: summary === "1", themed: parsed.data.scope === "theme" });
    return reply.header("Cache-Control", "public, max-age=60").send({ data });
  });

  app.get("/api/stock/valuation", async (_req, reply) => {
    return reply.header("Cache-Control", "public, max-age=300").send(await valuationPage());
  });

  app.get("/api/stock/indices", async (_req, reply) => {
    const data = await fetchIndices();
    return reply.header("Cache-Control", "public, max-age=15").send({ items: data });
  });

  app.get("/api/stock/quotes", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const raw = (q.codes ?? "").trim();
    if (!raw) return reply.header("Cache-Control", "public, max-age=15").send({ quotes: {} });
    const codes = raw.split(",").map((c) => c.trim()).filter(Boolean).slice(0, 50);
    const quotes = await fetchTencentQuotes(codes);
    return reply.header("Cache-Control", "public, max-age=15").send({ quotes });
  });

  app.get("/api/stock/signals", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await getCrossLinkedMarketSignals({
      reportDate: q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date) ? q.date : undefined,
      slot: parseSlot(q.slot),
    });
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/stock/macro", async (_req, reply) => {
    const data = await fetchMacroRadar();
    return reply.header("Cache-Control", "public, max-age=30").send(data);
  });

  app.get("/api/stock/risk-radar", async (_req, reply) => {
    const data = await fetchRiskRadar();
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/stock/sentiment-wave", async (_req, reply) => {
    const data = await fetchSentimentWave();
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/stock/fundamentals", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const raw = (q.codes ?? "").trim();
    if (!raw) return reply.header("Cache-Control", "public, max-age=300").send({ fundamentals: {} });
    const codes = raw.split(",").map((c) => c.trim()).filter(Boolean).slice(0, 12);
    const quotes = await fetchTencentQuotes(codes).catch(() => ({}));
    const hints: Record<string, { price?: number; turnoverPct?: number }> = {};
    for (const [c, qt] of Object.entries(quotes)) {
      hints[c] = { price: qt.price, turnoverPct: qt.turnoverPct };
    }
    const fundamentals = await fetchStockFundamentalsBatch(codes, hints);
    return reply.header("Cache-Control", "public, max-age=300").send({ fundamentals });
  });

  app.get("/api/stock/fundamentals/:code", async (req, reply) => {
    const { code } = req.params as { code: string };
    const checked = marketFromCode(code);
    if (!checked) {
      return reply.code(400).send({ error: "invalid_code", message: "请输入有效的 6 位 A 股代码" });
    }
    const digits = checked.code;
    const [quotes, radar] = await Promise.all([
      fetchTencentQuotes([digits]).catch(() => ({} as Record<string, import("../backend/types.ts").StockQuote>)),
      fetchRiskRadar().catch(() => null),
    ]);
    const qt = quotes[digits];
    const data = await fetchStockFundamental(digits, {
      price: qt?.price,
      turnoverPct: qt?.turnoverPct,
      includeCyq: true,
    });
    return reply.header("Cache-Control", "public, max-age=300").send({
      fundamental: data,
      quote: qt ?? null,
      riskBadge: radar?.riskByCode?.[digits] ?? null,
    });
  });

  app.get("/api/stock/overview", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await getOverviewData({ date: q.date, slot: parseSlot(q.slot) });
    return reply.header("Cache-Control", "public, max-age=30").send(data);
  });

  app.get("/api/stock/telegraphs", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const limit = q.limit ? Number(q.limit) : 50;
    const cursor = q.cursor ? Number(q.cursor) : undefined;
    const cursorId = q.cursorId ? Number(q.cursorId) : undefined;
    const [items, sync] = await Promise.all([
      listTelegraphs({
        limit: Number.isFinite(limit) ? limit : 50,
        cursor: cursor && Number.isFinite(cursor) ? cursor : undefined,
        cursorId: cursorId && Number.isFinite(cursorId) ? cursorId : undefined,
        level: parseLevel(q.level),
      }),
      getClsSyncHealth(),
    ]);
    return reply.header("Cache-Control", "no-cache").send({ items, sync });
  });

  /** SSE 实时电报推送（支持 ?since=<ctime> 断线补拉 + 15s 增量推送与心跳）。 */
  app.get("/api/stock/telegraphs/stream", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let lastCtime = q.since && Number.isFinite(Number(q.since))
      ? Number(q.since)
      : Math.floor(Date.now() / 1000);

    const writeEvent = (event: string, payload: unknown) => {
      if (raw.writableEnded) return;
      raw.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const pushDelta = async () => {
      try {
        const [items, sync] = await Promise.all([
          listTelegraphsSince(lastCtime, 50),
          getClsSyncHealth(),
        ]);
        if (items.length > 0) {
          lastCtime = Math.max(lastCtime, ...items.map((i) => i.ctime));
          writeEvent("telegraphs", { items, sync });
        } else {
          writeEvent("ping", { ts: Date.now(), sync });
        }
      } catch {
        writeEvent("ping", { ts: Date.now() });
      }
    };

    let closed = false;
    let timer: NodeJS.Timeout | undefined;
    req.raw.on("close", () => {
      closed = true;
      if (timer) clearInterval(timer);
      if (!raw.writableEnded) raw.end();
    });

    await pushDelta();
    if (!closed && !raw.writableEnded) {
      timer = setInterval(() => { void pushDelta(); }, 15_000);
    }
  });

  app.get("/api/stock/sectors", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await getSectorRanking(parseWindow(q.window));
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/stock/sectors/:slug", async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const q = req.query as Record<string, string | undefined>;
    const [data, signals] = await Promise.all([
      getSectorDetail(slug, parseWindow(q.window)),
      getCrossLinkedMarketSignals().catch(() => null),
    ]);
    if (!data) return reply.code(404).send({ error: "not_found", message: "板块不存在" });
    return reply.header("Cache-Control", "public, max-age=60").send({
      ...data,
      liveSignal: signals?.sectorSignalsBySlug?.[slug] ?? null,
    });
  });

  app.get("/api/stock/xwlb", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await listXwlbDays(Number(q.limit) || 30, Number(q.page) || 1);
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/stock/xwlb/:date", async (req, reply) => {
    const { date } = req.params as { date: string };
    const data = await getXwlbDayDetail(date);
    if (!data) return reply.code(404).send({ error: "not_found", message: "暂无该日期的新闻联播记录" });
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  /** 供本机微信晚报推送脚本与外部消费的只读公开 API v1 接口。 */
  app.get("/api/v1/stock/xwlb/latest", async (_req, reply) => {
    for (const [k, v] of Object.entries(PUBLIC_API_CORS)) reply.header(k, v);
    const data = await getLatestCompletedXwlbPublic();
    return reply.header("Cache-Control", "no-store").send({ data });
  });

  app.get("/api/stock/daily", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await getDailyEditionPage(q.date);
    if (!data) return reply.code(404).send({ error: "not_found", message: "暂无该日期的股市复盘日报" });
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/stock/daily/:date", async (req, reply) => {
    const { date } = req.params as { date: string };
    const data = await getDailyEditionPage(date);
    if (!data || !data.edition) return reply.code(404).send({ error: "not_found", message: "暂无该日期的股市复盘日报" });
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/v1/stock/daily/latest", async (_req, reply) => {
    for (const [k, v] of Object.entries(PUBLIC_API_CORS)) reply.header(k, v);
    const data = await getLatestDailyEditionPublic();
    return reply.header("Cache-Control", "no-store").send({ data });
  });

  app.get("/api/stock/weekly", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await getPeriodEditionPage("weekly", q.key);
    if (!data) return reply.code(404).send({ error: "not_found", message: "暂无该期的股市复盘周报" });
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/stock/weekly/:key", async (req, reply) => {
    const { key } = req.params as { key: string };
    const data = await getPeriodEditionPage("weekly", key);
    if (!data || !data.edition) return reply.code(404).send({ error: "not_found", message: "暂无该期的股市复盘周报" });
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/v1/stock/weekly/latest", async (_req, reply) => {
    for (const [k, v] of Object.entries(PUBLIC_API_CORS)) reply.header(k, v);
    const data = await getLatestPeriodEditionPublic("weekly");
    return reply.header("Cache-Control", "no-store").send({ data });
  });

  app.get("/api/stock/monthly", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await getPeriodEditionPage("monthly", q.key);
    if (!data) return reply.code(404).send({ error: "not_found", message: "暂无该期的股市复盘月报" });
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/stock/monthly/:key", async (req, reply) => {
    const { key } = req.params as { key: string };
    const data = await getPeriodEditionPage("monthly", key);
    if (!data || !data.edition) return reply.code(404).send({ error: "not_found", message: "暂无该期的股市复盘月报" });
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/v1/stock/monthly/latest", async (_req, reply) => {
    for (const [k, v] of Object.entries(PUBLIC_API_CORS)) reply.header(k, v);
    const data = await getLatestPeriodEditionPublic("monthly");
    return reply.header("Cache-Control", "no-store").send({ data });
  });

  app.get("/api/stock/quant", async (_req, reply) => {
    const data = await getQuantDashboardData();
    return reply.header("Cache-Control", "public, max-age=30").send(data);
  });

  app.get("/api/v1/stock/quant/latest", async (_req, reply) => {
    for (const [k, v] of Object.entries(PUBLIC_API_CORS)) reply.header(k, v);
    const data = await getQuantDashboardData();
    return reply.header("Cache-Control", "no-store").send({
      data: {
        predictionDate: data.predictionDate,
        executionDate: data.executionDate,
        top10: data.rankings.slice(0, 10),
        models: data.models,
        evaluations: data.evaluations.slice(0, 2),
      },
    });
  });

  app.get("/api/stock/trading", async (_req, reply) => {
    const data = await getTradingConsoleData();
    return reply.header("Cache-Control", "no-cache").send(data);
  });

  app.get("/api/stock/tracking", async (_req, reply) => {
    const data = await getTrackingDashboardData();
    return reply.header("Cache-Control", "no-cache").send(data);
  });

  app.get("/api/v1/stock/tracking/latest", async (_req, reply) => {
    for (const [k, v] of Object.entries(PUBLIC_API_CORS)) reply.header(k, v);
    const data = await getTrackingDashboardData();
    return reply.header("Cache-Control", "no-store").send({ data });
  });

  app.get("/api/stock/journal", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await getInvestmentJournalPage({
      date: q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date) ? q.date : undefined,
      q: q.q,
      action: q.action,
      outcome: q.outcome,
    });
    return reply.header("Cache-Control", "no-cache").send(data);
  });

  app.get("/api/stock/journal/:date", async (req, reply) => {
    const { date } = req.params as { date: string };
    const q = req.query as Record<string, string | undefined>;
    const data = await getInvestmentJournalPage({
      date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined,
      q: q.q,
      action: q.action,
      outcome: q.outcome,
    });
    return reply.header("Cache-Control", "no-cache").send(data);
  });

  app.get("/api/stock/decisions", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const limit = q.limit ? Number(q.limit) : 80;
    const items = await queryDecisionLogs({
      q: q.q,
      action: q.action,
      outcome: q.outcome,
      date: q.date,
      limit: Number.isFinite(limit) ? limit : 80,
    });
    return reply.header("Cache-Control", "no-cache").send({ items });
  });

  app.get("/api/stock/insights", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const limit = q.limit ? Number(q.limit) : 24;
    const items = await listDistilledInsights({
      status: q.status === "ALL" ? "ALL" : "ACTIVE",
      limit: Number.isFinite(limit) ? limit : 24,
    });
    return reply.header("Cache-Control", "no-cache").send({ items });
  });

  app.get("/api/v1/stock/journal/latest", async (_req, reply) => {
    for (const [k, v] of Object.entries(PUBLIC_API_CORS)) reply.header(k, v);
    const data = await getInvestmentJournalPage({});
    return reply.header("Cache-Control", "no-store").send({
      data: {
        review: data.review,
        distilledInsights: data.distilledInsights,
        decisionStats: data.decisionStats,
        recentDecisions: data.decisions.slice(0, 15),
      },
    });
  });

  app.get("/api/v1/stock/decisions", async (req, reply) => {
    for (const [k, v] of Object.entries(PUBLIC_API_CORS)) reply.header(k, v);
    const q = req.query as Record<string, string | undefined>;
    const limit = q.limit ? Number(q.limit) : 50;
    const items = await queryDecisionLogs({
      q: q.q,
      action: q.action,
      outcome: q.outcome,
      date: q.date,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    return reply.header("Cache-Control", "no-store").send({ data: items });
  });

  // ── 管理员触发模拟验证写接口（需管理员登录，严格限定 paper 模拟盘 + 冷却防刷） ────
  const openActionCooldowns = new Map<string, number>();
  const enforceOpenPaperGuard = (action: string, cooldownMs: number, reply: FastifyReply): boolean => {
    reply.header("Cache-Control", "no-store");
    if ((process.env.STOCK_EXECUTION_MODE ?? "paper").toLowerCase() === "live") {
      reply.code(403).send({ error: "live_mode_protected", message: "当前为实盘模式，开放验证接口已禁用" });
      return false;
    }
    const now = Date.now();
    const last = openActionCooldowns.get(action) ?? 0;
    const remainSec = Math.ceil((cooldownMs - (now - last)) / 1000);
    if (now - last < cooldownMs && process.env.NODE_ENV !== "test") {
      reply.code(429).send({ error: "rate_limited", message: `操作过于频繁，请 ${remainSec} 秒后重试` });
      return false;
    }
    openActionCooldowns.set(action, now);
    return true;
  };

  app.post("/api/stock/open/plan", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    if (!enforceOpenPaperGuard("open:plan", 15_000, reply)) return;
    const body = (req.body ?? {}) as { date?: string };
    try {
      const plan = await generateEvidenceFrozenTradePlan({
        businessDate: body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : undefined,
        generatedBy: "admin",
        attemptTag: `admin:${Date.now()}`,
      });
      return { ok: true, plan };
    } catch (error) {
      return reply.code(500).send({ error: "plan_failed", message: error instanceof Error ? error.message : "交易计划生成失败" });
    }
  });

  app.post("/api/stock/open/execute", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    if (!enforceOpenPaperGuard("open:execute", 10_000, reply)) return;
    const body = (req.body ?? {}) as { planId?: string; side?: string };
    const side = body.side === "SELL" ? "SELL" : "BUY";
    try {
      const planId = body.planId?.trim() || null;
      const result = planId ? await executeTradePlanNow({ planId, side }) : await executeScheduledPlanSide(side);
      return { ok: true, planId, side, result };
    } catch (error) {
      if (error instanceof TradePlanStateError || error instanceof QuantBridgeBusyError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(500).send({ error: "exec_failed", message: error instanceof Error ? error.message : "模拟执行失败" });
    }
  });

  app.post("/api/stock/open/review", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    if (!enforceOpenPaperGuard("open:review", 15_000, reply)) return;
    const body = (req.body ?? {}) as { date?: string };
    try {
      const review = await generateDailyInvestmentReview({
        reviewDate: body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : undefined,
        attemptTag: `admin:${Date.now()}`,
      });
      return { ok: true, review };
    } catch (error) {
      return reply.code(500).send({ error: "review_failed", message: error instanceof Error ? error.message : "每日复盘生成失败" });
    }
  });

  app.post("/api/stock/open/quant", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    if (!enforceOpenPaperGuard("open:quant", 45_000, reply)) return;
    const body = (req.body ?? {}) as { mode?: string; forceTrain?: boolean };
    const mode = body.mode && ["sentiment", "daily-pipeline", "train-rank"].includes(body.mode)
      ? body.mode
      : "daily-pipeline";
    const cliArgs = [mode];
    if (body.forceTrain && (mode === "train-rank" || mode === "daily-pipeline")) {
      cliArgs.push("--force-train");
    }
    try {
      const result = await runQuantCli(cliArgs, { lockKey: mode, timeoutMs: 900_000 });
      return { ok: true, mode, result };
    } catch (error) {
      if (error instanceof QuantBridgeBusyError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      req.log.error({ err: error }, "Stock quant task failed");
      return reply.code(500).send({ error: "quant_failed", message: "量化流水线运行失败" });
    }
  });

  /** 前端探测当前用户是否为 AIHOT 管理员（绝不泄露给共享缓存）。 */
  app.get("/api/stock/admin/session", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const admin = await sessionPrincipal(req.headers.cookie);
    if (!admin) return { isAdmin: false };
    return { isAdmin: true, name: admin.name, csrf: admin.csrf };
  });

  // ── 管理员门控写操作与按需流式 AI 接口 ───────────────────────────────────

  app.post("/api/stock/admin/telegraphs/:id/analyze", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;

    const id = Number((req.params as { id: string }).id);
    if (!Number.isFinite(id) || id <= 0) {
      return reply.code(400).send({ error: "invalid_request", message: "电报 ID 无效" });
    }

    reply.hijack();
    const raw = reply.raw;
    const ac = new AbortController();
    req.raw.on("close", () => ac.abort());

    const sendEvent = (type: string, payload: Record<string, unknown>) => {
      if (raw.writableEnded) return;
      raw.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
    };

    try {
      raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      sendEvent("progress", { message: "正在连接模型生成结构化解读..." });
      const result = await streamAnalyzeTelegraph(id, (delta) => sendEvent("chunk", { delta }), ac.signal);
      sendEvent("done", { id, summary: result.summary, analysis: result.analysis });
    } catch (error) {
      if (error instanceof TelegraphConflictError) {
        sendEvent("error", { code: 409, message: error.message });
      } else {
        const msg = error instanceof Error ? error.message : "解读失败";
        sendEvent("error", { code: msg === "NOT_FOUND" ? 404 : 500, message: msg === "NOT_FOUND" ? "电报不存在" : msg });
      }
    } finally {
      if (!raw.writableEnded) raw.end();
    }
  });

  app.post("/api/stock/admin/reports/regenerate", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const parsed = RegenerateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", message: "筛选参数格式错误" });
    }
    const targetDate = parsed.data.date ?? beijingDate(Date.now());
    try {
      const report = await generateSlotReport(targetDate, parsed.data.slot, {
        constraints: {
          markets: parsed.data.markets,
          horizons: parsed.data.horizons,
          strengths: parsed.data.strengths,
        },
        generatedBy: "admin",
        attemptTag: `admin:${Date.now()}`,
      });
      return { report };
    } catch (error) {
      if (error instanceof ReportConflictError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(500).send({ error: "generation_failed", message: error instanceof Error ? error.message : "生成失败" });
    }
  });

  app.post("/api/stock/admin/daily/regenerate", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const parsed = RegenerateDailySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", message: "日期格式应为 YYYY-MM-DD" });
    }
    const targetDate = parsed.data.date ?? beijingDate(Date.now());
    try {
      const edition = await generateDailyEdition(targetDate, {
        generatedBy: "admin",
        attemptTag: `admin:${Date.now()}`,
      });
      return { edition };
    } catch (error) {
      if (error instanceof DailyEditionConflictError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(500).send({ error: "generation_failed", message: error instanceof Error ? error.message : "股市复盘日报生成失败" });
    }
  });

  app.post("/api/stock/admin/weekly/regenerate", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const parsed = RegenerateWeeklySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", message: "周报期号格式应为 YYYY-Www" });
    }
    const targetKey = parsed.data.key ?? currentStockPeriodKey("weekly");
    try {
      const edition = await generatePeriodEdition("weekly", targetKey, {
        generatedBy: "admin",
        attemptTag: `admin:${Date.now()}`,
      });
      return { edition };
    } catch (error) {
      if (error instanceof PeriodEditionConflictError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(500).send({ error: "generation_failed", message: error instanceof Error ? error.message : "股市复盘周报生成失败" });
    }
  });

  app.post("/api/stock/admin/monthly/regenerate", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const parsed = RegenerateMonthlySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", message: "月报期号格式应为 YYYY-MM" });
    }
    const targetKey = parsed.data.key ?? currentStockPeriodKey("monthly");
    try {
      const edition = await generatePeriodEdition("monthly", targetKey, {
        generatedBy: "admin",
        attemptTag: `admin:${Date.now()}`,
      });
      return { edition };
    } catch (error) {
      if (error instanceof PeriodEditionConflictError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(500).send({ error: "generation_failed", message: error instanceof Error ? error.message : "股市复盘月报生成失败" });
    }
  });

  app.post("/api/stock/admin/xwlb", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const parsed = ManualXwlbSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", message: "请填写有效日期与至少 20 字的新闻联播正文" });
    }
    const targetDate = parsed.data.date ?? beijingDate(Date.now());
    try {
      const result = await upsertManualXwlb(
        `admin:${admin.userId ?? admin.name}`,
        { date: targetDate, content: parsed.data.content, overwrite: parsed.data.overwrite },
        req.id,
      );
      return result;
    } catch (error) {
      if (error instanceof XwlbConflictError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(500).send({ error: "xwlb_failed", message: error instanceof Error ? error.message : "补录分析失败" });
    }
  });

  app.post("/api/stock/admin/xwlb/:date/reanalyze", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const { date } = req.params as { date: string };
    try {
      const result = await analyzeXwlbDay(date, { attemptTag: `admin:${Date.now()}`, triggerEveningReport: true });
      return result;
    } catch (error) {
      if (error instanceof XwlbConflictError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(500).send({ error: "xwlb_failed", message: error instanceof Error ? error.message : "重新分析失败" });
    }
  });

  app.get("/api/stock/admin/sectors", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    return { items: await listAllSectors() };
  });

  app.patch("/api/stock/admin/sectors", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const parsed = UpsertSectorSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_request", message: "板块参数无效" });
    }
    const saved = await upsertSector(`admin:${admin.userId ?? admin.name}`, parsed.data, req.id);
    return { sector: saved };
  });

  // ── 量化流水线、Agent 交易计划与模拟/受控执行管理员写接口 ──────────────────

  app.post("/api/stock/admin/quant/run", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const body = (req.body ?? {}) as { mode?: string; forceTrain?: boolean };
    const mode = body.mode && ["collect", "sentiment", "train-rank", "daily-pipeline", "settle-review"].includes(body.mode)
      ? body.mode
      : "daily-pipeline";
    const cliArgs = [mode];
    if (body.forceTrain && (mode === "train-rank" || mode === "daily-pipeline")) {
      cliArgs.push("--force-train");
    }
    try {
      const result = await runQuantCli(cliArgs, { lockKey: mode, timeoutMs: 900_000 });
      return { ok: true, mode, result };
    } catch (error) {
      if (error instanceof QuantBridgeBusyError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(500).send({ error: "quant_failed", message: error instanceof Error ? error.message : "量化任务执行失败" });
    }
  });

  app.post("/api/stock/admin/plans/generate", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const body = (req.body ?? {}) as { date?: string };
    try {
      const plan = await generateEvidenceFrozenTradePlan({
        businessDate: body.date && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : undefined,
        generatedBy: "admin",
        attemptTag: `admin:${Date.now()}`,
      });
      return { plan };
    } catch (error) {
      return reply.code(500).send({ error: "plan_failed", message: error instanceof Error ? error.message : "交易计划生成失败" });
    }
  });

  app.post("/api/stock/admin/plans/:planId/review", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const { planId } = req.params as { planId: string };
    const body = (req.body ?? {}) as { decision?: string; note?: string };
    if (body.decision !== "APPROVED" && body.decision !== "REJECTED") {
      return reply.code(400).send({ error: "invalid_request", message: "decision 必须为 APPROVED 或 REJECTED" });
    }
    try {
      const updated = await reviewTradePlan({
        planId,
        decision: body.decision,
        reviewedBy: `admin:${admin.name}`,
        note: body.note,
      });
      return { plan: updated };
    } catch (error) {
      if (error instanceof TradePlanStateError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(400).send({ error: "review_failed", message: error instanceof Error ? error.message : "复核失败" });
    }
  });

  app.post("/api/stock/admin/plans/:planId/execute", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const { planId } = req.params as { planId: string };
    const body = (req.body ?? {}) as { side?: string };
    const side = body.side === "SELL" ? "SELL" : "BUY";
    try {
      const result = await executeTradePlanNow({ planId, side });
      return { ok: true, result };
    } catch (error) {
      if (error instanceof TradePlanStateError || error instanceof QuantBridgeBusyError) {
        return reply.code(409).send({ error: "conflict", message: error.message });
      }
      return reply.code(500).send({ error: "exec_failed", message: error instanceof Error ? error.message : "执行失败" });
    }
  });

  app.post("/api/stock/admin/trading/kill-switch", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    const body = (req.body ?? {}) as { active?: boolean; reason?: string };
    const state = await toggleAccountKillSwitch(Boolean(body.active), body.reason ?? null);
    return state;
  });
}
