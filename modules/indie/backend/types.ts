export type IndieReportKind = "daily" | "weekly" | "monthly";
export type IndieFeedMode = "selected" | "all";

export interface IndieCategoryDef {
  key: string;
  label: string;
  rssPath: string;
  fullRssPath: string;
}

export const MINDMESH_BASE_URL = "https://newshub.mindmesh.site";

export const INDIE_CATEGORIES: readonly IndieCategoryDef[] = [
  { key: "ai-models", label: "需求机会", rssPath: "/feed/category/ai-models.xml", fullRssPath: "/feed/full/category/ai-models.xml" },
  { key: "ai-products", label: "产品发布", rssPath: "/feed/category/ai-products.xml", fullRssPath: "/feed/full/category/ai-products.xml" },
  { key: "tip", label: "设计体验", rssPath: "/feed/category/tip.xml", fullRssPath: "/feed/full/category/tip.xml" },
  { key: "opinion", label: "开发运维", rssPath: "/feed/category/opinion.xml", fullRssPath: "/feed/full/category/opinion.xml" },
  { key: "industry", label: "上线渠道", rssPath: "/feed/category/industry.xml", fullRssPath: "/feed/full/category/industry.xml" },
  { key: "paper", label: "增长运营", rssPath: "/feed/category/paper.xml", fullRssPath: "/feed/full/category/paper.xml" },
] as const;

const KEY_TO_LABEL = new Map<string, string>(INDIE_CATEGORIES.map((c) => [c.key, c.label]));
const LABEL_TO_KEY = new Map<string, string>(INDIE_CATEGORIES.map((c) => [c.label, c.key]));

export function normalizeIndieCategory(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s) return "ai-products";
  if (KEY_TO_LABEL.has(s)) return s;
  const byLabel = LABEL_TO_KEY.get(s);
  if (byLabel) return byLabel;
  return "ai-products";
}

export function isKnownIndieCategory(raw: string | null | undefined): boolean {
  const s = (raw ?? "").trim();
  return KEY_TO_LABEL.has(s) || LABEL_TO_KEY.has(s);
}

export function indieCategoryLabel(key: string | null | undefined): string {
  if (!key) return "产品发布";
  const direct = KEY_TO_LABEL.get(key);
  if (direct) return direct;
  if (LABEL_TO_KEY.has(key)) return key;
  return "其他";
}

export function safeHttpUrl(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s) return "";
  try {
    const parsed = new URL(s);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? s : "";
  } catch {
    return "";
  }
}

export interface IndieRawItem {
  id: string;
  title: string;
  originalTitle: string | null;
  summary: string;
  reason: string | null;
  category: string;
  score: number | null;
  selected: boolean;
  sourceName: string;
  originalUrl: string;
  remoteItemUrl: string;
  publishedAt: string | null;
  discoveredAt: string | null;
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

export interface IndieHotRawItem {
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
}

export interface IndieHotItemView extends IndieHotRawItem {
  summary: string | null;
  reason: string | null;
  score: number | null;
  category: string | null;
  categoryLabel: string | null;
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

export interface IndieReportPayload {
  periodStart?: string | null;
  periodEnd?: string | null;
  windowStart?: string | null;
  windowEnd?: string | null;
  sections: IndieReportSection[];
  highlights: IndieReportSectionItem[];
  flashes: IndieReportFlash[];
}

export interface IndieReportRecord {
  kind: IndieReportKind;
  periodKey: string;
  generatedAt: string;
  leadTitle: string;
  leadParagraph: string;
  overview: string | null;
  remoteUrl: string;
  payload: IndieReportPayload;
}

export interface IndieReportView extends IndieReportRecord {
  syncedAt: string;
}

export interface IndieSyncHealth {
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastError: string | null;
  degraded: boolean;
}
