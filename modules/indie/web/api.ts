export type IndieFeedMode = "selected" | "all";
export type IndieReportKind = "daily" | "weekly" | "monthly";

export function buildFeedHref(params: {
  mode: IndieFeedMode;
  category?: string | null;
  q?: string | null;
  minScore?: number | null;
  page?: number;
}): string {
  const qs = new URLSearchParams();
  if (params.mode === "all") qs.set("mode", "all");
  if (params.category) qs.set("category", params.category);
  if (params.q) qs.set("q", params.q);
  if (params.minScore) qs.set("minScore", String(params.minScore));
  if (params.page && params.page > 1) qs.set("page", String(params.page));
  const s = qs.toString();
  return s ? `/indie?${s}` : "/indie";
}

export interface IndieCategoryDef {
  key: string;
  label: string;
  rssPath: string;
  fullRssPath: string;
}

export const INDIE_CATEGORIES: readonly IndieCategoryDef[] = [
  { key: "ai-models", label: "需求机会", rssPath: "/feed/category/ai-models.xml", fullRssPath: "/feed/full/category/ai-models.xml" },
  { key: "ai-products", label: "产品发布", rssPath: "/feed/category/ai-products.xml", fullRssPath: "/feed/full/category/ai-products.xml" },
  { key: "tip", label: "设计体验", rssPath: "/feed/category/tip.xml", fullRssPath: "/feed/full/category/tip.xml" },
  { key: "opinion", label: "开发运维", rssPath: "/feed/category/opinion.xml", fullRssPath: "/feed/full/category/opinion.xml" },
  { key: "industry", label: "上线渠道", rssPath: "/feed/category/industry.xml", fullRssPath: "/feed/full/category/industry.xml" },
  { key: "paper", label: "增长运营", rssPath: "/feed/category/paper.xml", fullRssPath: "/feed/full/category/paper.xml" },
] as const;

export interface IndieSyncHealth {
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastError: string | null;
  degraded: boolean;
}

export interface IndieItemView {
  id: string;
  title: string;
  originalTitle: string | null;
  summary: string;
  reason: string | null;
  category: string;
  categoryLabel: string;
  score: number | null;
  selected: boolean;
  sourceName: string;
  originalUrl: string;
  remoteItemUrl: string;
  publishedAt: string;
  discoveredAt: string;
  syncedAt: string;
}

export interface IndieItemsResponse {
  mode: IndieFeedMode;
  category: string | null;
  q: string | null;
  minScore: number | null;
  page: number;
  pageCount: number;
  total: number;
  todayCount: number;
  highScoreCount: number;
  categoryCounts: Record<string, number>;
  categories: IndieCategoryDef[];
  items: IndieItemView[];
  sync: IndieSyncHealth;
  sourceSite: {
    name: string;
    url: string;
    rssUrl: string;
  };
}

export interface IndieHotItemView {
  rank: number;
  id: string;
  title: string;
  sourceName: string;
  originalUrl: string;
  remoteItemUrl: string;
  remoteStoryUrl: string | null;
  sourceCount: number;
  signalCount: number;
  participantCount: number;
  sourceNames: string[];
  latestAt: string;
  summary: string | null;
  reason: string | null;
  score: number | null;
  category: string | null;
  categoryLabel: string | null;
}

export interface IndieHotResponse {
  items: IndieHotItemView[];
  syncedAt: string | null;
  sync: IndieSyncHealth;
}

export interface IndieReportSectionItem {
  id: string | null;
  title: string;
  summary: string;
  sourceName: string;
  originalUrl: string;
  remoteItemUrl: string;
  publishedAt: string | null;
}

export interface IndieReportSection {
  label: string;
  summary: string | null;
  items: IndieReportSectionItem[];
}

export interface IndieReportFlash {
  id: string | null;
  title: string;
  sourceName: string;
  originalUrl: string;
  remoteItemUrl: string;
  publishedAt: string | null;
}

export interface IndieReportView {
  kind: IndieReportKind;
  periodKey: string;
  generatedAt: string;
  leadTitle: string;
  leadParagraph: string;
  overview: string | null;
  remoteUrl: string;
  payload: {
    periodStart?: string | null;
    periodEnd?: string | null;
    windowStart?: string | null;
    windowEnd?: string | null;
    sections: IndieReportSection[];
    highlights: IndieReportSectionItem[];
    flashes: IndieReportFlash[];
  };
  syncedAt: string;
}

export interface IndieReportsResponse {
  kind: IndieReportKind;
  report: IndieReportView | null;
  availableKeys: string[];
  sync: IndieSyncHealth;
}

export interface IndieAdminSession {
  isAdmin: boolean;
  name?: string;
  csrf?: string;
}

export async function fetchIndieAdminSession(): Promise<IndieAdminSession> {
  try {
    const res = await fetch("/api/indie/admin/session", { credentials: "same-origin" });
    if (!res.ok) return { isAdmin: false };
    return (await res.json()) as IndieAdminSession;
  } catch {
    return { isAdmin: false };
  }
}

export async function triggerIndieSyncClient(csrf: string): Promise<{
  ok: boolean;
  upsertedItems: number;
  hotCount: number;
  syncedReports: number;
}> {
  const res = await fetch("/api/indie/admin/sync", {
    method: "POST",
    credentials: "same-origin",
    headers: { "x-csrf-token": csrf },
  });
  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    upsertedItems?: number;
    hotCount?: number;
    syncedReports?: number;
    message?: string;
  };
  if (!res.ok || !json.ok) {
    throw new Error(json.message ?? `同步失败 (HTTP ${res.status})`);
  }
  return {
    ok: true,
    upsertedItems: json.upsertedItems ?? 0,
    hotCount: json.hotCount ?? 0,
    syncedReports: json.syncedReports ?? 0,
  };
}
