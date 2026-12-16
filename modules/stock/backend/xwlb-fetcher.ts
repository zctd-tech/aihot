import { decodeHTML } from "entities";
import { directFetch } from "@aihot/backend/lib/direct-fetch";

export interface XwlbSegment {
  seq: number;
  title: string;
  sourceUrl: string | null;
  body: string;
}

const HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

function stripTags(html: string): string {
  return decodeHTML(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

/** 从央视官网 `tv.cctv.com/lm/xwlb/day/YYYYMMDD.shtml` 抓取当日《新闻联播》全部独立新闻正文。 */
export async function fetchCctvXwlbDay(dateStr: string): Promise<XwlbSegment[]> {
  const ymd = dateStr.replace(/-/g, "");
  const indexUrl = `https://tv.cctv.com/lm/xwlb/day/${ymd}.shtml`;
  const res = await directFetch(indexUrl, { headers: HEADERS, signal: AbortSignal.timeout(12_000) });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`CCTV XWLB day HTTP ${res.status}`);
  const html = await res.text();

  const seen = new Map<string, string>();
  const linkRe = /href="(https:\/\/tv\.cctv\.com\/\d{4}\/\d{2}\/\d{2}\/VIDE[^"]+\.shtml)"[^>]*title="([^"]+)"/g;
  for (const m of html.matchAll(linkRe)) {
    const url = m[1]!;
    const rawTitle = decodeHTML(m[2]!).trim();
    if (!seen.has(url)) seen.set(url, rawTitle);
  }

  // 跳过整期合集视频（标题以《新闻联播》开头），仅保留逐条独立新闻
  const entries = [...seen.entries()].filter(([, title]) => !title.startsWith("《新闻联播》"));
  const segments: XwlbSegment[] = [];

  for (const [idx, [url, rawTitle]] of entries.entries()) {
    const title = rawTitle.replace(/^\[视频\]\s*/, "").trim();
    try {
      const segRes = await directFetch(url, { headers: HEADERS, signal: AbortSignal.timeout(12_000) });
      if (!segRes.ok) continue;
      const segHtml = await segRes.text();
      const m = segHtml.match(/id="content_area"[^>]*>([\s\S]*?)<\/div>/)
        || segHtml.match(/<div class="cnt_bd"[^>]*>([\s\S]*?)<\/div>/);
      const body = m ? stripTags(m[1]!) : "";
      if (body.length >= 15) {
        segments.push({ seq: idx + 1, title, sourceUrl: url, body });
      }
    } catch {
      // 单条失败不阻塞其余条目抓取
    }
  }
  return segments;
}

/** 将管理员手动粘贴的《新闻联播》全文拆分为结构化条目列表，便于逐条映射标准板块。 */
export function splitManualXwlbText(rawText: string): XwlbSegment[] {
  const cleaned = rawText.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return [];

  // 优先按编号行（如 "1." / "1、" / "（1）" / "一、"）或双换行切分
  const numberedChunks = cleaned
    .split(/\n(?=(?:\d+[.、)）]|[（(]\d+[）)]|[一二三四五六七八九十]+[、.]))/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 8);

  const chunks = numberedChunks.length >= 2
    ? numberedChunks
    : cleaned.split(/\n{2,}/).map((s) => s.trim()).filter((s) => s.length >= 8);

  const list = chunks.length > 0 ? chunks : [cleaned];
  return list.map((chunk, idx) => {
    const firstLine = chunk.split("\n")[0]!.trim();
    const title = firstLine.length <= 48
      ? firstLine.replace(/^(?:\d+[.、)）]|[（(]\d+[）)])\s*/, "")
      : firstLine.replace(/^(?:\d+[.、)）]|[（(]\d+[）)])\s*/, "").slice(0, 40) + "…";
    return {
      seq: idx + 1,
      title: title || `新闻联播第 ${idx + 1} 条`,
      sourceUrl: null,
      body: chunk,
    };
  });
}
