import { directFetch } from "@aihot/backend/lib/direct-fetch";
import type { BoardFlowItem } from "./types.ts";

export interface ThsSectorRaw {
  slug: string;
  code: string;
  name: string;
  categoryGroup: "同花顺行业" | "同花顺概念";
}

interface ThsGnHiddenEntry {
  platecode?: string;
  platename?: string;
  cid?: string | number;
  "199112"?: number | string;
  zjjlr?: number | string;
}

const HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Referer: "https://q.10jqka.com.cn/",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};

async function fetchGbkPage(url: string): Promise<string> {
  const res = await directFetch(url, { headers: HEADERS, signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`THS HTTP ${res.status} (${url})`);
  const buf = await res.arrayBuffer();
  return new TextDecoder("gbk").decode(buf);
}

function parseGnHiddenJson(gnHtml: string): Map<string, ThsGnHiddenEntry> {
  const byCid = new Map<string, ThsGnHiddenEntry>();
  const m = gnHtml.match(/id="gnSection"\s+value='([^']+)'/) ?? gnHtml.match(/id="gnSection"\s+value="([^"]+)"/);
  if (!m?.[1]) return byCid;
  try {
    const parsed = JSON.parse(m[1]) as Record<string, ThsGnHiddenEntry>;
    for (const entry of Object.values(parsed)) {
      if (entry && entry.cid !== undefined) {
        byCid.set(String(entry.cid).trim(), entry);
      }
    }
  } catch {
    // 忽略解析异常，回退链接解析
  }
  return byCid;
}

/**
 * 实时从同花顺行情中心同步全量「行业（90个）」+「概念（361个）」官方板块列表。
 * 保持 slug=ths-{cid} 稳定以兼容历史关联，同时从 #gnSection 提取真实 885xxx/886xxx 板块代码。
 */
export async function fetchThsSectorsLive(): Promise<ThsSectorRaw[]> {
  const [hyHtml, gnHtml] = await Promise.all([
    fetchGbkPage("https://q.10jqka.com.cn/thshy/"),
    fetchGbkPage("https://q.10jqka.com.cn/gn/"),
  ]);

  const gnHiddenByCid = parseGnHiddenJson(gnHtml);

  const hyMap = new Map<string, string>();
  for (const m of hyHtml.matchAll(/\/thshy\/detail\/code\/(\d+)\/"[^>]*>([^<]+)</g)) {
    const code = m[1]!.trim();
    const name = m[2]!.trim();
    if (code && name && !hyMap.has(code)) hyMap.set(code, name);
  }

  const gnMap = new Map<string, { name: string; plateCode: string }>();
  for (const m of gnHtml.matchAll(/\/gn\/detail\/code\/(\d+)\/"[^>]*>([^<]+)</g)) {
    const cid = m[1]!.trim();
    const name = m[2]!.trim();
    if (cid && name && !gnMap.has(cid)) {
      const realCode = gnHiddenByCid.get(cid)?.platecode?.trim() || cid;
      gnMap.set(cid, { name, plateCode: realCode });
    }
  }

  const out: ThsSectorRaw[] = [];
  const usedNames = new Set<string>();
  for (const [code, name] of hyMap.entries()) {
    if (usedNames.has(name)) continue;
    usedNames.add(name);
    out.push({ slug: `ths-${code}`, code, name, categoryGroup: "同花顺行业" });
  }
  for (const [cid, { name, plateCode }] of gnMap.entries()) {
    if (usedNames.has(name)) continue;
    usedNames.add(name);
    out.push({ slug: `ths-${cid}`, code: plateCode, name, categoryGroup: "同花顺概念" });
  }
  return out;
}

/**
 * 直接从同花顺概念首页 #gnSection 提取 290+ 个同花顺原生概念板块的实时涨跌幅与主力净流入（亿），
 * 免 Cookie、无 401 反爬、不封 IP，板块名与 stock_sectors 100% 同源对齐。
 */
export async function fetchThsConceptLiveFlows(): Promise<BoardFlowItem[]> {
  try {
    const gnHtml = await fetchGbkPage("https://q.10jqka.com.cn/gn/");
    const byCid = parseGnHiddenJson(gnHtml);
    const items: BoardFlowItem[] = [];
    for (const entry of byCid.values()) {
      const name = String(entry.platename ?? "").trim();
      if (!name) continue;
      const changePct = Number(Number.parseFloat(String(entry["199112"] ?? "0")).toFixed(2)) || 0;
      const mainNetYi = Number(Number.parseFloat(String(entry.zjjlr ?? "0")).toFixed(2)) || 0;
      items.push({
        rank: 0,
        code: String(entry.platecode ?? entry.cid ?? ""),
        name,
        changePct,
        mainNetYi,
        mainPct: 0,
        leader: "",
      });
    }
    items.sort((a, b) => b.mainNetYi - a.mainNetYi);
    return items.map((it, i) => ({ ...it, rank: i + 1 }));
  } catch {
    return [];
  }
}
