import { directFetch } from "@aihot/backend/lib/direct-fetch";
import {
  MINDMESH_BASE_URL,
  normalizeIndieCategory,
  safeHttpUrl,
  type IndieFeedMode,
  type IndieHotRawItem,
  type IndieRawItem,
  type IndieReportFlash,
  type IndieReportKind,
  type IndieReportRecord,
  type IndieReportSection,
  type IndieReportSectionItem,
} from "./types.ts";

const HEADERS: Record<string, string> = {
  "User-Agent": "GuanlanBot/1.0 (+https://aihot.yofoon.com)",
  Accept: "application/json, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
};

const FETCH_TIMEOUT_MS = 15_000;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)));
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function extractXmlTag(block: string, tag: string): string | null {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(block);
  if (!m) return null;
  return decodeHtmlEntities(m[1]!).trim();
}

function parseAuthorName(rawAuthor: string | null): string {
  if (!rawAuthor) return "独立开发雷达";
  const m = /\(([^()]+)\)\s*$/.exec(rawAuthor.trim());
  if (m && m[1]?.trim()) return m[1].trim();
  return rawAuthor.replace(/^[^\s@]+@[^\s@]+\s*/, "").trim() || "独立开发雷达";
}

function parseIsoUtc(raw: unknown): string | null {
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

function toIsoUtc(raw: unknown, fallbackIso?: string): string {
  return parseIsoUtc(raw) ?? fallbackIso ?? new Date(0).toISOString();
}

function extractIdFromUrl(url: string): string | null {
  const m = /\/items\/([a-z0-9_-]+)/i.exec(url);
  return m?.[1] ?? null;
}

/**
 * 解析独立开发雷达 RSS 2.0 XML（/feed.xml、/feed/full.xml、/feed/all.xml）。
 * 自动从 <description> 中提取真实原文链接（🔗 阅读原文）并剥离聚合尾注。
 */
export function parseMindmeshRssXml(xml: string, defaultSelected = true): IndieRawItem[] {
  const out: IndieRawItem[] = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  for (const match of xml.matchAll(itemRe)) {
    const block = match[1]!;
    const title = extractXmlTag(block, "title") ?? "";
    const rawLink = extractXmlTag(block, "link") ?? "";
    const link = safeHttpUrl(rawLink);
    const guid = extractXmlTag(block, "guid") ?? extractIdFromUrl(rawLink) ?? "";
    const pubDate = extractXmlTag(block, "pubDate");
    const categoryRaw = extractXmlTag(block, "category");
    const authorRaw = extractXmlTag(block, "author");
    const descHtml = extractXmlTag(block, "description") ?? "";

    if (!guid || !title || !link) continue;

    let originalUrl = link;
    const origMatch = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>\s*阅读原文\s*<\/a>/i.exec(descHtml);
    if (origMatch?.[1]) {
      const candidate = safeHttpUrl(decodeHtmlEntities(origMatch[1]));
      if (candidate) originalUrl = candidate;
    }

    const paragraphs: string[] = [];
    for (const pm of descHtml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
      const text = stripTags(pm[1]!);
      if (!text) continue;
      if (text.includes("阅读原文") && text.length <= 24) continue;
      if (/^via\s+独立开发雷达/i.test(text)) continue;
      paragraphs.push(text);
    }
    const summary = paragraphs.length > 0 ? paragraphs.join(" ") : stripTags(descHtml);
    const publishedAt = parseIsoUtc(pubDate);

    out.push({
      id: guid,
      title,
      originalTitle: null,
      summary,
      reason: null,
      category: normalizeIndieCategory(categoryRaw),
      score: null,
      selected: defaultSelected,
      sourceName: parseAuthorName(authorRaw),
      originalUrl,
      remoteItemUrl: link,
      publishedAt,
      discoveredAt: publishedAt,
    });
  }
  return out;
}

function mapV1Item(raw: Record<string, unknown>, fallbackSelected: boolean): IndieRawItem | null {
  const id = String(raw.id ?? "").trim();
  const title = String(raw.title ?? "").trim();
  if (!id || !title) return null;

  const links = (raw.links && typeof raw.links === "object" ? raw.links : {}) as Record<string, unknown>;
  const source = (raw.source && typeof raw.source === "object" ? raw.source : {}) as Record<string, unknown>;
  const remoteItemUrl = safeHttpUrl(String(links.aihot ?? `${MINDMESH_BASE_URL}/items/${id}`)) || `${MINDMESH_BASE_URL}/items/${id}`;
  const originalUrl = safeHttpUrl(String(links.original ?? "")) || remoteItemUrl;
  const publishedAt = parseIsoUtc(raw.publishedAt);
  const discoveredAt = parseIsoUtc(raw.discoveredAt) ?? publishedAt;
  const rawScore = raw.score;
  const score = rawScore !== null && rawScore !== undefined && Number.isFinite(Number(rawScore))
    ? Number(rawScore)
    : null;
  const originalTitle = typeof raw.originalTitle === "string" && raw.originalTitle.trim()
    ? raw.originalTitle.trim()
    : null;
  const reason = typeof raw.reason === "string" && raw.reason.trim()
    ? raw.reason.trim()
    : null;

  return {
    id,
    title,
    originalTitle,
    summary: String(raw.summary ?? "").trim(),
    reason,
    category: normalizeIndieCategory(typeof raw.category === "string" ? raw.category : null),
    score,
    selected: typeof raw.selected === "boolean" ? raw.selected : fallbackSelected,
    sourceName: String(source.name ?? "独立开发雷达").trim() || "独立开发雷达",
    originalUrl,
    remoteItemUrl,
    publishedAt,
    discoveredAt,
  };
}

export async function fetchMindmeshV1Items(
  mode: IndieFeedMode,
  limit = 50,
  cursor?: string,
): Promise<{ items: IndieRawItem[]; nextCursor: string | null; hasMore: boolean }> {
  const qs = new URLSearchParams({
    mode,
    window: "7d",
    limit: String(Math.max(1, Math.min(limit, 50))),
  });
  if (cursor) qs.set("cursor", cursor);
  const url = `${MINDMESH_BASE_URL}/api/v1/items?${qs.toString()}`;
  const res = await directFetch(url, { headers: HEADERS, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`MindMesh v1 items (${mode}) HTTP ${res.status}`);
  const data = (await res.json()) as {
    items?: unknown[];
    page?: { hasMore?: boolean; nextCursor?: string | null };
  };
  const items: IndieRawItem[] = [];
  for (const row of data.items ?? []) {
    if (row && typeof row === "object") {
      const mapped = mapV1Item(row as Record<string, unknown>, mode === "selected");
      if (mapped) items.push(mapped);
    }
  }
  return {
    items,
    hasMore: Boolean(data.page?.hasMore),
    nextCursor: typeof data.page?.nextCursor === "string" ? data.page.nextCursor : null,
  };
}

export async function fetchMindmeshRssItems(mode: IndieFeedMode): Promise<IndieRawItem[]> {
  const feedPath = mode === "selected" ? "/feed/full.xml" : "/feed/all.xml";
  const res = await directFetch(`${MINDMESH_BASE_URL}${feedPath}`, {
    headers: HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`MindMesh RSS (${feedPath}) HTTP ${res.status}`);
  const xml = await res.text();
  return parseMindmeshRssXml(xml, mode === "selected");
}

/**
 * 优先走结构化 v1 接口（带原始出处链接、AI 评分与推荐理由），异常时自动无缝回退到长期固定的 RSS 2.0 源。
 */
export async function fetchMindmeshItemsWithFallback(
  mode: IndieFeedMode,
  pages = 1,
): Promise<{ items: IndieRawItem[]; via: "api" | "rss" }> {
  try {
    const collected: IndieRawItem[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < Math.max(1, pages); i++) {
      const page = await fetchMindmeshV1Items(mode, 50, cursor);
      collected.push(...page.items);
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
    }
    return { items: collected, via: "api" };
  } catch {
    const items = await fetchMindmeshRssItems(mode);
    return { items, via: "rss" };
  }
}

export async function fetchMindmeshHotTopics(): Promise<IndieHotRawItem[]> {
  const res = await directFetch(`${MINDMESH_BASE_URL}/api/v1/hot-topics`, {
    headers: HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`MindMesh hot-topics HTTP ${res.status}`);
  const data = (await res.json()) as { items?: unknown[] };
  const out: IndieHotRawItem[] = [];
  for (const raw of data.items ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const id = String(r.id ?? "").trim();
    const title = String(r.title ?? "").trim();
    if (!id || !title) continue;
    const links = (r.links && typeof r.links === "object" ? r.links : {}) as Record<string, unknown>;
    const source = (r.source && typeof r.source === "object" ? r.source : {}) as Record<string, unknown>;
    const remoteItemUrl = safeHttpUrl(String(links.aihot ?? `${MINDMESH_BASE_URL}/items/${id}`)) || `${MINDMESH_BASE_URL}/items/${id}`;
    const originalUrl = safeHttpUrl(String(links.original ?? "")) || remoteItemUrl;
    const remoteStoryUrl = typeof links.story === "string" ? (safeHttpUrl(links.story) || null) : null;
    const sourceNames = Array.isArray(r.sourceNames)
      ? r.sourceNames.map((s) => String(s ?? "").trim()).filter(Boolean)
      : [];
    out.push({
      rank: Number(r.rank) || out.length + 1,
      id,
      title,
      sourceName: String(source.name ?? sourceNames[0] ?? "独立开发雷达").trim(),
      originalUrl,
      remoteItemUrl,
      remoteStoryUrl,
      sourceCount: Number(r.sourceCount) || sourceNames.length || 1,
      signalCount: Number(r.signalCount) || 0,
      participantCount: Number(r.participantCount) || Number(r.sourceCount) || 1,
      sourceNames,
      latestAt: toIsoUtc(r.latestAt),
    });
  }
  return out;
}

function mapReportSectionItem(raw: unknown): IndieReportSectionItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const title = String(r.title ?? "").trim();
  if (!title) return null;
  const links = (r.links && typeof r.links === "object" ? r.links : {}) as Record<string, unknown>;
  const source = (r.source && typeof r.source === "object" ? r.source : {}) as Record<string, unknown>;
  const remoteItemUrl = safeHttpUrl(String(links.aihot ?? ""));
  const originalUrl = safeHttpUrl(String(links.original ?? "")) || remoteItemUrl;
  return {
    id: extractIdFromUrl(remoteItemUrl),
    title,
    summary: String(r.summary ?? "").trim(),
    sourceName: String(source.name ?? "独立开发雷达").trim() || "独立开发雷达",
    originalUrl,
    remoteItemUrl: remoteItemUrl || originalUrl,
    publishedAt: typeof r.publishedAt === "string" ? parseIsoUtc(r.publishedAt) : null,
  };
}

function mapReportFlash(raw: unknown): IndieReportFlash | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const title = String(r.title ?? "").trim();
  if (!title) return null;
  const links = (r.links && typeof r.links === "object" ? r.links : {}) as Record<string, unknown>;
  const source = (r.source && typeof r.source === "object" ? r.source : {}) as Record<string, unknown>;
  const remoteItemUrl = safeHttpUrl(String(links.aihot ?? ""));
  const originalUrl = safeHttpUrl(String(links.original ?? "")) || remoteItemUrl;
  return {
    id: extractIdFromUrl(remoteItemUrl),
    title,
    sourceName: String(source.name ?? "独立开发雷达").trim() || "独立开发雷达",
    originalUrl,
    remoteItemUrl: remoteItemUrl || originalUrl,
    publishedAt: typeof r.publishedAt === "string" ? parseIsoUtc(r.publishedAt) : null,
  };
}

export async function fetchMindmeshReportIndex(
  kind: IndieReportKind,
  limit = 12,
): Promise<Array<{ key: string; generatedAt: string }>> {
  const endpoint = kind === "daily" ? "dailies" : kind === "weekly" ? "weeklies" : "monthlies";
  const keyField = kind === "daily" ? "date" : kind === "weekly" ? "week" : "month";
  const res = await directFetch(`${MINDMESH_BASE_URL}/api/v1/${endpoint}?limit=${Math.max(1, Math.min(limit, 30))}`, {
    headers: HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`MindMesh ${endpoint} index HTTP ${res.status}`);
  const data = (await res.json()) as { items?: Array<Record<string, unknown>> };
  const out: Array<{ key: string; generatedAt: string }> = [];
  for (const row of data.items ?? []) {
    const key = String(row?.[keyField] ?? "").trim();
    if (!key) continue;
    out.push({ key, generatedAt: toIsoUtc(row?.generatedAt) });
  }
  return out;
}

export async function fetchMindmeshReportDetail(
  kind: IndieReportKind,
  key = "latest",
): Promise<IndieReportRecord | null> {
  const endpoint = kind === "daily" ? "dailies" : kind === "weekly" ? "weeklies" : "monthlies";
  const keyField = kind === "daily" ? "date" : kind === "weekly" ? "week" : "month";
  const res = await directFetch(`${MINDMESH_BASE_URL}/api/v1/${endpoint}/${encodeURIComponent(key)}`, {
    headers: HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`MindMesh ${endpoint}/${key} HTTP ${res.status}`);
  const data = (await res.json()) as { report?: Record<string, unknown> | null };
  const report = data.report;
  if (!report || typeof report !== "object") return null;

  const periodKey = String(report[keyField] ?? "").trim();
  if (!periodKey) return null;

  const lead = (report.lead && typeof report.lead === "object" ? report.lead : null) as Record<string, unknown> | null;
  const links = (report.links && typeof report.links === "object" ? report.links : {}) as Record<string, unknown>;
  const leadTitle = String(lead?.title ?? report.headline ?? `${periodKey} 独立开发${kind === "daily" ? "日报" : kind === "weekly" ? "周报" : "月报"}`).trim();
  const leadParagraph = String(lead?.leadParagraph ?? "").trim();
  const overview = typeof report.overview === "string" && report.overview.trim() ? report.overview.trim() : null;
  const remoteUrl = safeHttpUrl(String(links.aihot ?? "")) || `${MINDMESH_BASE_URL}/${kind}/${periodKey}`;

  const sections: IndieReportSection[] = [];
  for (const sec of Array.isArray(report.sections) ? report.sections : []) {
    if (!sec || typeof sec !== "object") continue;
    const s = sec as Record<string, unknown>;
    const items = (Array.isArray(s.items) ? s.items : [])
      .map(mapReportSectionItem)
      .filter((x): x is IndieReportSectionItem => x !== null);
    if (items.length === 0) continue;
    sections.push({
      label: String(s.label ?? "重点动态").trim() || "重点动态",
      summary: typeof s.summary === "string" && s.summary.trim() ? s.summary.trim() : null,
      items,
    });
  }

  const highlights = (Array.isArray(report.highlights) ? report.highlights : [])
    .map(mapReportSectionItem)
    .filter((x): x is IndieReportSectionItem => x !== null);

  const flashes = (Array.isArray(report.flashes) ? report.flashes : [])
    .map(mapReportFlash)
    .filter((x): x is IndieReportFlash => x !== null);

  return {
    kind,
    periodKey,
    generatedAt: toIsoUtc(report.generatedAt),
    leadTitle,
    leadParagraph,
    overview,
    remoteUrl,
    payload: {
      periodStart: typeof report.periodStart === "string" ? report.periodStart : null,
      periodEnd: typeof report.periodEnd === "string" ? report.periodEnd : null,
      windowStart: typeof report.windowStart === "string" ? report.windowStart : null,
      windowEnd: typeof report.windowEnd === "string" ? report.windowEnd : null,
      sections,
      highlights,
      flashes,
    },
  };
}
