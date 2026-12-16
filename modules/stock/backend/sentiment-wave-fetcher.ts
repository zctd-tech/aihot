import { decodeHTML } from "entities";
import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { sql } from "@aihot/backend/db";
import { marketFromCode } from "./code-validator.ts";
import { fetchRiskRadar } from "./risk-radar-fetcher.ts";
import { fetchTencentQuotes, toTencentPrefixedCode } from "./tencent-quote-fetcher.ts";
import type {
  FishTier,
  InteractionQaItem,
  SentimentWaveSnapshot,
  SentimentWaveStock,
} from "./types.ts";

/**
 * 开放验证舆情雷达：「风浪越大，鱼越贵」（移植自 a-stock-data Layer 10 §10.1 / §10.2 / §10.3）：
 * - §10.2 同花顺人气热榜（dq.10jqka.com.cn，零封 IP）
 * - §10.2 东财人气榜 + 概念命中（emappdata.eastmoney.com，独立域名，不走 push2）
 * - §10.1 巨潮深市互动易最新回复（irm.cninfo.com.cn）
 * - §10.3 上交所上证 e 互动最新回复（sns.sseinfo.com）
 * - 融合腾讯实时盘口波幅、24h 财联社电报提及、龙虎榜/排雷风控雷达与 AIHOT 量化排名，输出「风浪指数」与「鱼价分级」。
 */

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const THS_HOT_URL =
  "https://dq.10jqka.com.cn/fuyao/hot_list_data/out/hot_list/v1/stock?stock_type=a&type=hour&list_type=normal";
const EM_HOT_LIST_URL = "https://emappdata.eastmoney.com/stockrank/getAllCurrentList";
const EM_HOT_CONCEPT_URL = "https://emappdata.eastmoney.com/stockrank/getHotStockRankList";
const EM_HOT_BODY = { appId: "appId01", globalId: "786e4c21-70dc-435a-93bb-38" };
const CNINFO_IRM_SEARCH_URL =
  "https://irm.cninfo.com.cn/newircs/index/search?_t=1&keyWord=&pageSize=12&pageNum=1&searchTypes=11,";
const SSE_E_FEEDS_URL =
  "https://sns.sseinfo.com/ajax/feeds.do?type=11&pageSize=12&lastid=-1&show=1&page=1";

const CACHE_TTL_MS = 2 * 60 * 1000;

let waveCache: { at: number; data: SentimentWaveSnapshot } | null = null;
let waveInFlight: Promise<SentimentWaveSnapshot> | null = null;

interface ThsHotEntry {
  rank: number;
  code: string;
  name: string;
  heat: number | null;
  rankChg: number | null;
  concepts: string[];
  tag: string | null;
}

interface EmHotEntry {
  rank: number;
  code: string;
  sc: string;
  rankChg: number | null;
}

function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number.parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
}

function cleanText(raw: string): string {
  return decodeHTML(raw.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function formatBeijingMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const bj = new Date(ms + 8 * 3600_000);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, "0");
  const d = String(bj.getUTCDate()).padStart(2, "0");
  const hh = String(bj.getUTCHours()).padStart(2, "0");
  const mm = String(bj.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

/** 换算上证 e 互动的绝对/相对时间文案为北京时间 `YYYY-MM-DD HH:MM`（纯函数，便于单测）。 */
export function parseSseTimeText(raw: string, nowMs = Date.now()): string {
  const text = raw.trim();
  if (!text) return "";
  const bjNow = new Date(nowMs + 8 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const fmt = (d: Date) =>
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;

  const abs = text.match(/(\d{4})\s*[年\-/]\s*(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?\s*(\d{1,2}):(\d{2})/);
  if (abs) {
    return `${abs[1]}-${pad(Number(abs[2]))}-${pad(Number(abs[3]))} ${pad(Number(abs[4]))}:${abs[5]}`;
  }
  const dayWord = text.match(/^(今天|昨天|前天)\s*(\d{1,2}):(\d{2})$/);
  if (dayWord) {
    const offset = dayWord[1] === "昨天" ? 1 : dayWord[1] === "前天" ? 2 : 0;
    const target = new Date(bjNow.getTime() - offset * 86_400_000);
    target.setUTCHours(Number(dayWord[2]), Number(dayWord[3]), 0, 0);
    return fmt(target);
  }
  const md = text.match(/^(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})$/);
  if (md) {
    const target = new Date(Date.UTC(bjNow.getUTCFullYear(), Number(md[1]) - 1, Number(md[2]), Number(md[3]), Number(md[4])));
    return fmt(target);
  }
  const ago = text.match(/^(\d+)\s*(秒|分钟|小时|天)前$/);
  if (ago) {
    const unitMs =
      ago[2] === "秒" ? 1_000 : ago[2] === "分钟" ? 60_000 : ago[2] === "小时" ? 3_600_000 : 86_400_000;
    return fmt(new Date(bjNow.getTime() - Number(ago[1]) * unitMs));
  }
  if (text === "刚刚" || text === "刚才") return fmt(bjNow);
  const clock = text.match(/^(\d{1,2}):(\d{2})$/);
  if (clock) {
    const target = new Date(bjNow.getTime());
    target.setUTCHours(Number(clock[1]), Number(clock[2]), 0, 0);
    return fmt(target);
  }
  return text;
}

/** 解析上证 e 互动 HTML 问答列表（纯函数，便于单测）。 */
export function parseSseFeedHtml(html: string, nowMs = Date.now()): InteractionQaItem[] {
  const chunks = html.split(/<div class="m_feed_item[^"]*" id="item-/).slice(1);
  const out: InteractionQaItem[] = [];
  for (const chunk of chunks) {
    const idMatch = chunk.match(/^(\d+)/);
    if (!idMatch) continue;
    const itemId = idMatch[1]!;
    const qaIdx = chunk.indexOf('class="m_feed_detail m_qa"');
    if (qaIdx < 0) continue;
    const askPart = chunk.slice(0, qaIdx);
    const ansPart = chunk.slice(qaIdx);

    const qMatch = askPart.match(/<div class="m_feed_txt"[^>]*>\s*<a[^>]*>:(.*?)\((\d{6})\)<\/a>([\s\S]*?)<\/div>/);
    const aMatch = ansPart.match(/<div class="m_feed_txt"[^>]*>([\s\S]*?)<\/div>/);
    const tMatch = ansPart.match(/<div class="m_feed_from"[^>]*>\s*<span>([^<]+)<\/span>/)
      ?? askPart.match(/<div class="m_feed_from"[^>]*>\s*<span>([^<]+)<\/span>/);
    if (!qMatch || !aMatch) continue;

    const name = cleanText(qMatch[1]!);
    const code = qMatch[2]!;
    if (!marketFromCode(code)) continue;
    const question = cleanText(qMatch[3]!);
    const answer = cleanText(aMatch[1]!);
    if (!question || !answer) continue;

    out.push({
      id: `sse:${itemId}`,
      platform: "上证e互动",
      code,
      name,
      question: question.slice(0, 180),
      answer: answer.slice(0, 260),
      time: tMatch ? parseSseTimeText(tMatch[1]!, nowMs) : "",
      inHotList: false,
    });
  }
  return out;
}

/**
 * 「风浪越大，鱼越贵」综合风浪指数计算（0–100，确定性纯函数）：
 * - 舆情双榜热度 (0–45)：同花顺热榜 + 东财人气榜，双榜共振额外加权
 * - 热度飙升动能 (0–20)：排名蹿升幅度 + 强势连板/人气标签
 * - 盘面风浪波幅 (0–20)：换手率 + 日内振幅 + 涨跌幅绝对值（真实资金博弈烈度）
 * - 催化与资金验证 (0–15)：龙虎榜净买 + 24h电报点名 + 互动易/e互动回复 + 量化覆盖
 */
export function computeWaveFishScore(input: {
  thsRank: number | null;
  thsRankChg: number | null;
  thsTag: string | null;
  emRank: number | null;
  emRankChg: number | null;
  turnoverPct: number | null;
  amplitudePct: number | null;
  changePct: number | null;
  lhbNetBuyWan: number | null;
  telegraphHits24h: number;
  hasInteractionReply: boolean;
  quantRank: number | null;
}): { waveScore: number; fishTier: FishTier } {
  // 1. 双榜热度（上限 45）
  let buzzPts = 0;
  if (input.thsRank !== null && input.thsRank > 0) {
    buzzPts += Math.max(3, Math.round(24 * (1 - Math.min(input.thsRank - 1, 50) / 55)));
  }
  if (input.emRank !== null && input.emRank > 0) {
    buzzPts += Math.max(3, Math.round(24 * (1 - Math.min(input.emRank - 1, 50) / 55)));
  }
  if (input.thsRank !== null && input.emRank !== null) {
    buzzPts += 6; // 双榜共振
  }
  buzzPts = Math.min(45, buzzPts);

  // 2. 热度飙升动能（上限 20）
  const bestSurge = Math.max(input.thsRankChg ?? 0, input.emRankChg ?? 0);
  let surgePts = 0;
  if (bestSurge >= 30) surgePts += 16;
  else if (bestSurge >= 15) surgePts += 12;
  else if (bestSurge >= 5) surgePts += 8;
  else if (bestSurge > 0) surgePts += 4;
  if (input.thsTag && /(板|连涨|龙头|持续上榜|飙升)/.test(input.thsTag)) {
    surgePts += 6;
  }
  surgePts = Math.min(20, surgePts);

  // 3. 盘面风浪波幅（上限 20）；盘前/集合竞价（09:15-09:30）行情归零时按其余 80 分制折算，避免人气龙头评分骤降
  const turn = Math.max(0, input.turnoverPct ?? 0);
  const amp = Math.max(0, input.amplitudePct ?? 0);
  const absChg = Math.abs(input.changePct ?? 0);
  const noIntradayQuote = turn <= 0 && amp <= 0 && absChg <= 0.001;
  let wavePts = 0;
  if (!noIntradayQuote) {
    if (turn >= 15) wavePts += 9;
    else if (turn >= 8) wavePts += 7;
    else if (turn >= 4) wavePts += 4;
    else if (turn >= 1.5) wavePts += 2;

    if (amp >= 10 || absChg >= 8) wavePts += 11;
    else if (amp >= 6 || absChg >= 5) wavePts += 8;
    else if (amp >= 3.5 || absChg >= 2.5) wavePts += 5;
    else if (amp > 0 || absChg > 0) wavePts += 2;
    wavePts = Math.min(20, wavePts);
  }

  // 4. 催化与资金验证（上限 15）
  let catPts = 0;
  if (input.lhbNetBuyWan !== null) {
    catPts += input.lhbNetBuyWan > 0 ? 6 : 3;
  }
  if (input.telegraphHits24h >= 2) catPts += 5;
  else if (input.telegraphHits24h === 1) catPts += 3;
  if (input.hasInteractionReply) catPts += 4;
  if (input.quantRank !== null && input.quantRank <= 20) catPts += 4;
  catPts = Math.min(15, catPts);

  const rawScore = noIntradayQuote
    ? ((buzzPts + surgePts + catPts) / 80) * 100
    : buzzPts + surgePts + wavePts + catPts;
  const waveScore = Math.max(0, Math.min(100, Math.round(rawScore)));
  const fishTier: FishTier = waveScore >= 76 ? "深海大鱼" : waveScore >= 58 ? "浪尖肥鱼" : "暗流潜鱼";
  return { waveScore, fishTier };
}

async function fetchThsHotList(): Promise<ThsHotEntry[]> {
  try {
    const res = await directFetch(THS_HOT_URL, {
      headers: { "User-Agent": UA, Referer: "https://eq.10jqka.com.cn/" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      data?: {
        stock_list?: Array<{
          order?: number;
          code?: string;
          name?: string;
          rate?: string | number;
          hot_rank_chg?: number;
          tag?: { concept_tag?: string[]; popularity_tag?: string } | null;
        }>;
      };
    };
    const list = json?.data?.stock_list ?? [];
    const out: ThsHotEntry[] = [];
    for (const it of list.slice(0, 60)) {
      const code = String(it.code ?? "").replace(/\D/g, "");
      if (!marketFromCode(code)) continue;
      out.push({
        rank: Number(it.order ?? out.length + 1),
        code,
        name: String(it.name ?? "").trim(),
        heat: toNum(it.rate),
        rankChg: toNum(it.hot_rank_chg),
        concepts: Array.isArray(it.tag?.concept_tag) ? it.tag!.concept_tag!.filter(Boolean).slice(0, 4) : [],
        tag: it.tag?.popularity_tag ? String(it.tag.popularity_tag).trim() : null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchEmHotRank(): Promise<EmHotEntry[]> {
  try {
    const res = await directFetch(EM_HOT_LIST_URL, {
      method: "POST",
      headers: { "User-Agent": UA, "Content-Type": "application/json" },
      body: JSON.stringify({ ...EM_HOT_BODY, marketType: "", pageNo: 1, pageSize: 50 }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      data?: Array<{ sc?: string; rk?: number; hisRc?: number }>;
    };
    const rows = Array.isArray(json?.data) ? json.data : [];
    const out: EmHotEntry[] = [];
    for (const it of rows) {
      const sc = String(it.sc ?? "").trim().toUpperCase();
      const code = sc.slice(2).replace(/\D/g, "");
      if (!marketFromCode(code)) continue;
      out.push({
        rank: Number(it.rk ?? out.length + 1),
        code,
        sc,
        rankChg: toNum(it.hisRc),
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchEmHotConcepts(scList: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const targets = scList.slice(0, 8);
  const chunkSize = 4;
  for (let i = 0; i < targets.length; i += chunkSize) {
    const batch = targets.slice(i, i + chunkSize);
    await Promise.all(
      batch.map(async (sc) => {
        try {
          const res = await directFetch(EM_HOT_CONCEPT_URL, {
            method: "POST",
            headers: { "User-Agent": UA, "Content-Type": "application/json" },
            body: JSON.stringify({ ...EM_HOT_BODY, srcSecurityCode: sc }),
            signal: AbortSignal.timeout(5_000),
          });
          if (!res.ok) return;
          const json = (await res.json()) as { data?: Array<{ conceptName?: string }> };
          const names = (json.data ?? [])
            .map((x) => String(x.conceptName ?? "").trim())
            .filter(Boolean)
            .slice(0, 3);
          if (names.length > 0) out[sc.slice(2)] = names;
        } catch {
          // 忽略单票概念补齐异常
        }
      }),
    );
  }
  return out;
}

async function fetchCninfoIrmLatest(): Promise<InteractionQaItem[]> {
  try {
    const res = await directFetch(CNINFO_IRM_SEARCH_URL, {
      method: "POST",
      headers: { "User-Agent": UA, Referer: "https://irm.cninfo.com.cn/" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      results?: Array<{
        indexId?: string;
        stockCode?: string;
        companyShortName?: string;
        mainContent?: string;
        attachedContent?: string;
        attachedPubDate?: string | number;
        updateDate?: string | number;
      }>;
    };
    const out: InteractionQaItem[] = [];
    for (const r of json.results ?? []) {
      const code = String(r.stockCode ?? "").replace(/\D/g, "");
      const question = cleanText(String(r.mainContent ?? ""));
      const answer = cleanText(String(r.attachedContent ?? ""));
      if (!marketFromCode(code) || !question || !answer) continue;
      const ts = Number(r.attachedPubDate ?? r.updateDate ?? 0);
      out.push({
        id: `irm:${r.indexId ?? `${code}-${ts}`}`,
        platform: "深市互动易",
        code,
        name: String(r.companyShortName ?? code).trim(),
        question: question.slice(0, 180),
        answer: answer.slice(0, 260),
        time: formatBeijingMs(ts),
        inHotList: false,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchSseEInteractionLatest(): Promise<InteractionQaItem[]> {
  try {
    const res = await directFetch(SSE_E_FEEDS_URL, {
      headers: { "User-Agent": UA, Referer: "https://sns.sseinfo.com/" },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    return parseSseFeedHtml(html);
  } catch {
    return [];
  }
}

async function buildSentimentWaveSnapshot(): Promise<SentimentWaveSnapshot> {
  const sinceSec = Math.floor(Date.now() / 1000) - 24 * 3600;
  const [thsList, emList, irmList, sseList, riskRadar, teleRows, quantRows] = await Promise.all([
    fetchThsHotList(),
    fetchEmHotRank(),
    fetchCninfoIrmLatest(),
    fetchSseEInteractionLatest(),
    fetchRiskRadar({ waitForFresh: false }).catch(() => null),
    sql<{ title: string | null; content: string }[]>`
      SELECT title, content
      FROM stock_telegraphs
      WHERE ctime >= ${sinceSec}
      ORDER BY ctime DESC
      LIMIT 180
    `.catch(() => []),
    sql<{ instrument: string; rank: number }[]>`
      WITH latest_run AS (
        SELECT r2.prediction_date, r2.model_version_id
        FROM stock_prediction_ranks r2
        JOIN stock_model_versions mv ON mv.id = r2.model_version_id
        WHERE r2.model_id = 'ENSEMBLE_FUSION'
          AND r2.prediction_date = (SELECT max(prediction_date) FROM stock_prediction_ranks WHERE model_id = 'ENSEMBLE_FUSION')
        ORDER BY mv.created_at DESC, mv.id DESC
        LIMIT 1
      )
      SELECT r.instrument, r.rank
      FROM stock_prediction_ranks r
      JOIN latest_run lr ON lr.prediction_date = r.prediction_date AND lr.model_version_id = r.model_version_id
      WHERE r.model_id = 'ENSEMBLE_FUSION'
    `.catch(() => []),
  ]);

  const thsByCode = new Map(thsList.map((x) => [x.code, x]));
  const emByCode = new Map(emList.map((x) => [x.code, x]));
  const quantRankByCode = new Map(quantRows.map((r) => [r.instrument.slice(2), Number(r.rank)]));

  // 合并候选池：优先双榜共振 + 同花顺 Top25 + 东财 Top25（去重最多 40 只送腾讯实时行情补齐）
  const candidateOrder: string[] = [];
  const seen = new Set<string>();
  const addCode = (c: string) => {
    if (!seen.has(c) && candidateOrder.length < 40) {
      seen.add(c);
      candidateOrder.push(c);
    }
  };
  for (const t of thsList) {
    if (emByCode.has(t.code)) addCode(t.code);
  }
  for (const t of thsList.slice(0, 25)) addCode(t.code);
  for (const e of emList.slice(0, 25)) addCode(e.code);

  const scForConcepts = candidateOrder
    .slice(0, 8)
    .map((c) => emByCode.get(c)?.sc ?? (toTencentPrefixedCode(c)?.toUpperCase() ?? `SZ${c}`));

  const [quotes, emConceptsByCode] = await Promise.all([
    fetchTencentQuotes(candidateOrder).catch(() => ({} as Record<string, import("./types.ts").StockQuote>)),
    fetchEmHotConcepts(scForConcepts).catch(() => ({} as Record<string, string[]>)),
  ]);

  // 互动问答归并 & 标记是否处于全网热榜
  const allInteractions: InteractionQaItem[] = [...irmList, ...sseList]
    .map((qa) => ({ ...qa, inHotList: thsByCode.has(qa.code) || emByCode.has(qa.code) }))
    .sort((a, b) => Number(b.inHotList) - Number(a.inHotList) || b.time.localeCompare(a.time));
  const interactionCodeSet = new Set(allInteractions.map((qa) => qa.code));

  const riskByCode = riskRadar?.riskByCode ?? {};
  const conceptCounter = new Map<string, number>();

  const stocks: SentimentWaveStock[] = [];
  for (const code of candidateOrder) {
    const ths = thsByCode.get(code) ?? null;
    const em = emByCode.get(code) ?? null;
    const qt = quotes[code] ?? null;
    const name = ths?.name || qt?.name || code;
    if (!name || name === code) continue;

    // 统计近 24h 财联社电报点名次数
    let teleHits = 0;
    for (const tr of teleRows) {
      if ((tr.title && (tr.title.includes(name) || tr.title.includes(code))) ||
          tr.content.includes(name) ||
          tr.content.includes(code)) {
        teleHits += 1;
      }
    }

    const concepts = Array.from(
      new Set([...(ths?.concepts ?? []), ...(emConceptsByCode[code] ?? [])]),
    ).slice(0, 4);
    for (const cp of concepts) {
      conceptCounter.set(cp, (conceptCounter.get(cp) ?? 0) + 1);
    }

    const badge = riskByCode[code] ?? null;
    const reefWarnings: string[] = [];
    if (badge?.inMonitorPool) reefWarnings.push("重点监控池");
    if (badge?.hasPriceAnomaly) reefWarnings.push("严重异常波动");
    if (badge && (badge.lockupRatioPct ?? 0) >= 5 && (badge.lockupDaysAway ?? 99) <= 14) {
      reefWarnings.push(`近期解禁${badge.lockupRatioPct?.toFixed(1)}%`);
    }
    if (badge && (badge.reductionPctTotal ?? 0) >= 1) {
      reefWarnings.push(`股东减持${badge.reductionPctTotal?.toFixed(1)}%`);
    }
    if (badge && (badge.pledgeRatioPct ?? 0) >= 45) {
      reefWarnings.push(`高质押${badge.pledgeRatioPct?.toFixed(0)}%`);
    }
    if (badge?.lhbNetBuyWan !== null && badge?.lhbNetBuyWan !== undefined && badge.lhbNetBuyWan <= -5000) {
      reefWarnings.push(`龙虎榜净卖${Math.abs(badge.lhbNetBuyWan / 10000).toFixed(2)}亿`);
    }

    const quantRank = quantRankByCode.get(code) ?? null;
    const hasInteractionReply = interactionCodeSet.has(code);
    const { waveScore, fishTier } = computeWaveFishScore({
      thsRank: ths?.rank ?? null,
      thsRankChg: ths?.rankChg ?? null,
      thsTag: ths?.tag ?? null,
      emRank: em?.rank ?? null,
      emRankChg: em?.rankChg ?? null,
      turnoverPct: qt?.turnoverPct ?? null,
      amplitudePct: qt?.amplitudePct ?? null,
      changePct: qt?.changePct ?? null,
      lhbNetBuyWan: badge?.lhbNetBuyWan ?? null,
      telegraphHits24h: teleHits,
      hasInteractionReply,
      quantRank,
    });

    const reasonParts: string[] = [];
    if (ths && em) reasonParts.push(`同花顺#${ths.rank}×东财#${em.rank}双榜共振`);
    else if (ths) reasonParts.push(`同花顺热榜#${ths.rank}`);
    else if (em) reasonParts.push(`东财人气#${em.rank}`);
    const surge = Math.max(ths?.rankChg ?? 0, em?.rankChg ?? 0);
    if (surge >= 5) reasonParts.push(`人气飙升↑${surge}位`);
    if (badge?.lhbNetBuyWan && badge.lhbNetBuyWan > 0) {
      reasonParts.push(`龙虎榜净买+${(badge.lhbNetBuyWan / 10000).toFixed(2)}亿`);
    }
    if (teleHits > 0) reasonParts.push(`24h电报催化${teleHits}次`);
    if (hasInteractionReply) reasonParts.push("最新互动回复实锤");
    if (qt && qt.turnoverPct >= 8) reasonParts.push(`高换手${qt.turnoverPct.toFixed(1)}%强博弈`);

    stocks.push({
      code,
      name,
      waveScore,
      fishTier,
      dualListResonance: Boolean(ths && em),
      thsRank: ths?.rank ?? null,
      thsHeat: ths?.heat ?? null,
      thsRankChg: ths?.rankChg ?? null,
      thsTag: ths?.tag ?? null,
      emRank: em?.rank ?? null,
      emRankChg: em?.rankChg ?? null,
      concepts,
      price: qt && qt.price > 0 ? qt.price : null,
      changePct: qt ? qt.changePct : null,
      turnoverPct: qt ? qt.turnoverPct : null,
      amplitudePct: qt ? qt.amplitudePct : null,
      mcapYi: qt && qt.mcapYi > 0 ? qt.mcapYi : null,
      telegraphHits24h: teleHits,
      lhbNetBuyWan: badge?.lhbNetBuyWan ?? null,
      quantRank,
      hasInteractionReply,
      reefWarnings,
      valueReason: reasonParts.join(" · ") || "全网舆情高度聚焦",
    });
  }

  stocks.sort(
    (a, b) =>
      b.waveScore - a.waveScore ||
      Number(b.dualListResonance) - Number(a.dualListResonance) ||
      (a.thsRank ?? 999) - (b.thsRank ?? 999),
  );

  const topStocks = stocks.slice(0, 20);
  const hottestConcepts = [...conceptCounter.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => ({ name, count }));

  const degraded = thsList.length === 0 && emList.length === 0;

  return {
    updatedAt: new Date().toISOString(),
    degraded,
    summary: {
      totalTracked: topStocks.length,
      dualResonanceCount: topStocks.filter((s) => s.dualListResonance).length,
      deepSeaCount: topStocks.filter((s) => s.fishTier === "深海大鱼").length,
      maxWaveScore: topStocks[0]?.waveScore ?? 0,
      lhbOverlapCount: topStocks.filter((s) => s.lhbNetBuyWan !== null).length,
      interactionCount: allInteractions.length,
      hottestConcepts,
    },
    stocks: topStocks,
    interactions: allInteractions.slice(0, 14),
  };
}

function emptyWaveSnapshot(): SentimentWaveSnapshot {
  return {
    updatedAt: new Date().toISOString(),
    degraded: true,
    summary: {
      totalTracked: 0,
      dualResonanceCount: 0,
      deepSeaCount: 0,
      maxWaveScore: 0,
      lhbOverlapCount: 0,
      interactionCount: 0,
      hottestConcepts: [],
    },
    stocks: [],
    interactions: [],
  };
}

export async function fetchSentimentWave(opts: { waitForFresh?: boolean } = {}): Promise<SentimentWaveSnapshot> {
  const now = Date.now();
  if (waveCache && now - waveCache.at < CACHE_TTL_MS) {
    return waveCache.data;
  }
  if (!waveInFlight) {
    waveInFlight = buildSentimentWaveSnapshot()
      .then((data) => {
        if (!data.degraded || !waveCache) {
          waveCache = { at: Date.now(), data };
        }
        return waveCache ? waveCache.data : data;
      })
      .catch(() => waveCache?.data ?? emptyWaveSnapshot())
      .finally(() => {
        waveInFlight = null;
      });
  }
  if (waveCache && !opts.waitForFresh) return waveCache.data;
  if (!opts.waitForFresh) {
    const raced = await Promise.race([
      waveInFlight,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_200)),
    ]);
    return raced ?? waveCache?.data ?? emptyWaveSnapshot();
  }
  return waveInFlight;
}
