import { z } from "zod";
import { addDays, beijingDate, beijingTime } from "@aihot/contracts/time";
import { coverage, pilots, themes, type BroadcastPage, type BroadcastTag, type Hit, type Pulse } from "../broadcast.ts";

const day = z.iso.date();
const member = z.object({ code: z.string(), name: z.string(), weight: z.number().nonnegative().max(100) });
const weightFile = z.object({ date: day, recorded: day, names: z.array(member) });
export const weightsSchema = z.record(z.string(), z.array(weightFile));
export type Weights = z.infer<typeof weightsSchema>;
export const marketSchema = z.object({
  bars: z.record(z.string(), z.array(z.object({ date: day, open: z.number().positive(), close: z.number().positive() }))),
  ranks: z.record(z.string(), z.record(day, z.number().min(0).max(100))),
});
export type Market = z.infer<typeof marketSchema>;
export const editionsSchema = z.array(z.object({
  date: day, late: z.boolean(), available: z.iso.datetime(),
  stories: z.array(z.object({
    seq: z.number(), title: z.string(), url: z.string().nullable(),
    tags: z.array(z.object({ sector: z.string(), direction: z.string(), excerpt: z.string(), exact: z.boolean(), topics: z.array(z.string()) })),
    names: z.record(z.string(), z.array(member)),
  })),
}));
export type Edition = z.infer<typeof editionsSchema>[number];

export function weightsAt(weights: Weights, code: string, date: string) {
  return weights[code]?.filter((w) => w.date <= date).sort((a, b) => b.date.localeCompare(a.date))[0];
}

// Do not attribute an entire industry report to a constituent. A place name like 长白山
// needs corporate context. Multi-item news briefs use only the relevant excerpt.
export function namedMembers(weights: Weights, date: string, title: string, body: string, tags: BroadcastTag[]) {
  const found: Edition["stories"][number]["names"] = {};
  for (const code of pilots) {
    const related = tags.filter((t) => coverage[code].includes(t.sector));
    if (!related.length) continue;
    const text = title + "\n" + (/快讯|简讯/.test(title) ? related.filter((t) => t.exact).map((t) => t.excerpt).join("\n") : body);
    const members = weightsAt(weights, code, date)?.names.filter((m) => {
      const i = text.indexOf(m.name);
      if (i < 0 || m.name.length < 3) return false;
      const context = text.slice(Math.max(0, i - 14), i + m.name.length + 16);
      return context.includes(m.code) || /股份|公司|集团|董事|总经理|投资建设|发布公告|承建|中标|签约|交付|投产|订单|旗下/.test(context);
    });
    if (members?.length) found[code] = members;
  }
  return found;
}

const progress = /投产|交付|投运|投入运行|中标|签约|开工|落地|正式实施|上线|建成|获批|通车|投放|启用/;
const activity = /增长|下降|同比|环比|累计|出口|入境|营收|客流|销量|装机|达到|突破|新增/;
const riskText = /降价|下滑|收缩|反垄断|处罚|削减|关停|产能过剩|监管趋严|限产|集采降/;
function classify(text: string) {
  if (/预计|拟于|计划|将于|将累计|即将|有望|力争|拟投/.test(text)) return "计划预告";
  if (progress.test(text)) return "项目进展";
  if (activity.test(text) && /\d|[一二三四五六七八九十百千万亿]成/.test(text)) return "经营数据";
  if (/通知|意见|办法|政策|规划|方案|部署|印发|国务院|实施/.test(text)) return "政策动向";
  return "行业背景";
}

export function linkEditions(editions: Edition[], code: string, themed = false) {
  const names = (themed && themes[code]) || coverage[code];
  const seen = new Set<string>();
  const signatures = new Map<string, string>();
  const hits: Hit[] = [];
  for (const e of editions) {
    for (const story of e.stories) {
      const tags = story.tags.filter((t) => names.includes(t.sector));
      const id = e.date + "/" + story.seq;
      if (!tags.length || seen.has(id)) continue;
      seen.add(id);
      const text = [...new Set(tags.map((t) => t.excerpt).filter(Boolean))].join(" ");
      const signature = (text || story.title).replace(/[\s，。！？、：“”]/g, "");
      const prior = signatures.get(signature);
      const repeat = !!prior && prior >= addDays(e.date, -7);
      signatures.set(signature, e.date);
      const verified = tags.filter((t) => t.exact).map((t) => t.excerpt).join(" ");
      const kind = verified ? classify(verified) : "板块摘要";
      const pressure = tags.some((t) => t.direction === "承压") || riskText.test(text);
      hits.push({
        date: e.date, seq: story.seq, title: story.title, url: story.url, tags, kind, repeat, pressure,
        newEvidence: !repeat && (kind === "经营数据" || kind === "项目进展"),
        mentions: story.names[code] ?? [], late: e.late, available: e.available,
      });
    }
  }
  return hits;
}

export function buildPulses(editions: Edition[], market: Market, weights: Weights, asOf?: string, themed = false): BroadcastPage | null {
  const all = editions.filter((e) => !asOf || e.date <= asOf);
  const date = all.at(-1)?.date;
  if (!date || (asOf && asOf !== date)) return null;
  const from = addDays(date, -6), previousFrom = addDays(date, -13);
  const archive = all.filter((e) => e.date >= addDays(date, -103));
  const dates = archive.map((e) => e.date);
  const periods = Array.from({ length: 14 }, (_, i) => addDays(previousFrom, i));
  const codes: Record<string, Pulse> = {};
  for (const code of Object.keys(coverage)) {
    const hits = linkEditions(archive, code, themed);
    const stories = hits.filter((h) => h.date >= previousFrom).reverse();
    const recent = stories.filter((h) => h.date >= from);
    const previous = stories.filter((h) => h.date < from);
    const daily = periods.map((d) => dates.includes(d) ? stories.filter((s) => s.date === d).length : null);
    const pastStart = addDays(from, -90);
    const past = dates.filter((d) => d >= pastStart && d < from);
    const baseline = past.length === 90 ? hits.filter((h) => h.date >= pastStart && h.date < from).length * 7 / 90 : null;
    const w = weightsAt(weights, code, date);
    const names = new Map<string, Hit["mentions"][number]>();
    if (w) for (const story of recent) {
      if (story.date < w.date) continue;
      for (const n of story.mentions) names.set(n.code, n);
    }
    const bars = market.bars[code]?.filter((b) => b.date <= date).slice(-6);
    codes[code] = {
      recent: recent.length, previous: previous.length, days: new Set(recent.map((s) => s.date)).size,
      priorDays: new Set(previous.map((s) => s.date)).size, daily, baseline, stories,
      evidence: recent.filter((h) => h.newEvidence).length,
      risks: recent.filter((h) => h.pressure).length, priorRisks: previous.filter((h) => h.pressure).length,
      weight: w && { date: w.date, recorded: w.recorded, size: w.names.length, names: [...names.values()] },
      move: bars?.length === 6 ? { date: bars[5].date, pct: 100 * (bars[5].close / bars[0].close - 1) } : undefined,
    };
  }
  return {
    date, themed, dates: editions.map((e) => e.date).reverse(), codes, from, previousFrom, previousEnd: addDays(from, -1),
    recentEpisodes: dates.filter((d) => d >= from).length,
    previousEpisodes: dates.filter((d) => d >= previousFrom && d < from).length,
  };
}

export function firstEntryAfter(report: string, available: string, dates: string[]) {
  const day = beijingDate(available);
  const time = beijingTime(available);
  return dates.find((d) => d > report && (d > day || (d === day && time < "09:30")));
}
