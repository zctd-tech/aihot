import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sessionPrincipal, type AdminPrincipal } from "@aihot/backend/admin/auth";
import { PUBLIC_API_CORS } from "@aihot/contracts/http-policy";
import {
  getIndieHotTopics,
  getIndieReportView,
  listIndieItems,
  listPublicSelectedIndieItems,
  syncIndieFeeds,
  syncIndieReports,
} from "../backend/sync-service.ts";
import { INDIE_CATEGORIES, MINDMESH_BASE_URL, type IndieFeedMode, type IndieReportKind } from "../backend/types.ts";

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

function parseMode(raw: unknown): IndieFeedMode {
  return raw === "all" ? "all" : "selected";
}

function parseReportKind(raw: unknown): IndieReportKind {
  if (raw === "weekly" || raw === "monthly") return raw;
  return "daily";
}

export function registerIndieRoutes(app: FastifyInstance): void {
  app.get("/api/indie/items", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const minScore = q.minScore && Number.isFinite(Number(q.minScore)) ? Number(q.minScore) : null;
    const page = q.page && Number.isFinite(Number(q.page)) ? Number(q.page) : 1;
    const limit = q.limit && Number.isFinite(Number(q.limit)) ? Number(q.limit) : 40;
    const data = await listIndieItems({
      mode: parseMode(q.mode),
      category: q.category ?? null,
      q: q.q ?? null,
      minScore,
      page,
      limit,
    });
    return reply.header("Cache-Control", "public, max-age=30").send({
      ...data,
      categories: INDIE_CATEGORIES,
      sourceSite: {
        name: "独立开发雷达",
        url: MINDMESH_BASE_URL,
        rssUrl: `${MINDMESH_BASE_URL}/feed.xml`,
      },
    });
  });

  app.get("/api/indie/hot", async (_req, reply) => {
    const data = await getIndieHotTopics();
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  app.get("/api/indie/reports", async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const data = await getIndieReportView(parseReportKind(q.kind), q.key ?? null);
    return reply.header("Cache-Control", "public, max-age=60").send(data);
  });

  /** 供本机微信高分实时推送脚本与外部 Agent 消费的公开 v1 接口。 */
  app.get("/api/v1/indie/selected", async (req, reply) => {
    for (const [k, v] of Object.entries(PUBLIC_API_CORS)) reply.header(k, v);
    const q = req.query as Record<string, string | undefined>;
    const windowDays = q.window === "30d" ? 30 : q.window === "1d" ? 1 : 7;
    const minScore = q.minScore && Number.isFinite(Number(q.minScore)) ? Number(q.minScore) : null;
    const limit = q.limit && Number.isFinite(Number(q.limit)) ? Number(q.limit) : 100;
    const rows = await listPublicSelectedIndieItems({ windowDays, minScore, limit });
    return reply.header("Cache-Control", "no-store").send({
      schemaVersion: 1,
      count: rows.length,
      items: rows.map((item) => ({
        id: item.id,
        title: item.title,
        originalTitle: item.originalTitle,
        summary: item.summary,
        reason: item.reason,
        score: item.score,
        selected: item.selected,
        category: item.category,
        categoryLabel: item.categoryLabel,
        source: { name: item.sourceName },
        links: {
          indie: `/indie?q=${encodeURIComponent(item.title.slice(0, 24))}`,
          original: item.originalUrl,
          mindmesh: item.remoteItemUrl,
        },
        publishedAt: item.publishedAt,
        discoveredAt: item.discoveredAt,
      })),
    });
  });

  app.get("/api/indie/admin/session", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const admin = await sessionPrincipal(req.headers.cookie);
    if (!admin) return { isAdmin: false };
    return { isAdmin: true, name: admin.name, csrf: admin.csrf };
  });

  app.post("/api/indie/admin/sync", async (req, reply) => {
    const admin = await requireAdmin(req, reply);
    if (!admin) return;
    try {
      const [feeds, reports] = await Promise.all([
        syncIndieFeeds(),
        syncIndieReports(5),
      ]);
      return {
        ok: true,
        upsertedItems: feeds.upsertedItems,
        hotCount: feeds.hotCount,
        syncedReports: reports.syncedReports,
      };
    } catch (error) {
      return reply.code(500).send({
        error: "sync_failed",
        message: error instanceof Error ? error.message : "同步失败",
      });
    }
  });
}
