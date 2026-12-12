import { addDays } from "@aihot/contracts/time";
import type { BoardDay } from "@aihot/backend/publication/stock-broadcast";
import type { Milestone, PolicyPage } from "../policy.ts";
import { coverage, relatedCodes } from "../broadcast.ts";
import { band, type ValuationPage } from "../valuation.ts";
import { buildPulses, type Edition } from "./broadcast-model.ts";
import { boardLookup, compareBroadcast, eventDays } from "./funds-page.ts";
import type { Point } from "./funds-model.ts";
import type { Program } from "./policy-history.ts";

// Literal headline vocabulary is deliberately separate from sector tags on transcripts.
const vocabulary: Record<string, string[]> = {
  "930633": ["旅游", "文旅", "景区", "游客", "酒店", "入境游"],
  "399971": ["文化产业", "电视", "文艺", "电影", "票房", "传媒", "短剧", "网络视听", "影视"],
  "399808": ["新能源", "光伏", "风电", "风能", "绿色电力", "储能", "锂电池", "动力电池", "核电", "绿电"],
  H30590: ["机器人", "具身智能"], "000827": ["生态治理", "污水", "环保", "污染治理", "固废", "污染防治", "垃圾处理"],
  "000807": ["食品", "饮料", "白酒", "乳业"], "399997": ["白酒", "酿酒"], "930707": ["养殖", "生猪", "畜牧", "猪肉"],
  "930697": ["家电", "家用电器", "空调"], "930641": ["中医药", "中药"], "399989": ["医疗", "就医", "医院"],
  H30217: ["医疗器械", "医疗装备", "医疗设备"], "931152": ["创新药", "新药获批"],
  "000991": ["医药", "药品", "制药", "创新药", "新药", "生物医药"], "399967": ["国防科技", "军工", "军民融合", "航空发动机"],
  H30184: ["半导体", "集成电路", "芯片"], "980017": ["芯片", "集成电路", "半导体"],
  "931079": ["5G", "6G", "通信设备", "光通信"], "000993": ["数字经济", "工业互联网", "半导体", "人工智能", "网络安全", "算力", "数据中心"],
  "399995": ["基建", "基础设施", "高铁", "桥梁", "水利", "地下管网", "高速铁路"],
  "399393": ["房地产", "楼市", "商品房", "住房", "保交房"], "399986": ["商业银行", "银行业", "银行贷款", "银行信贷"],
  H30035: ["证券业", "保险业", "保险公司", "资本市场"], "930708": ["有色金属", "稀土", "黄金产业", "铜矿", "铝业"],
  "399998": ["煤炭", "煤矿", "煤电"], "000813": ["化工", "化学工业", "化肥"],
};

export function progress(text: string) {
  if (/有望|预计|即将|拟于|计划于|力争|将于|尚未|未能|将累计|争取|将投产|将投运/.test(text)) return "规划部署";
  if (/净利润|营业收入|利润总额|企业营收|财报/.test(text) && /\d/.test(text)) return "业绩披露";
  if (/投运|投产|通车|开工|交付|建成|投入运行|竣工|正式开通|并网/.test(text)) return "建设投运";
  if (/中标|签约|招标|订单|采购合同/.test(text)) return "招标签约";
  if (/拨付|下达|贴息|补贴|专项资金|专项债|减免|税收优惠|印发|发布.{0,12}(?:办法|细则|意见)/.test(text)) return "支持措施";
  if (/产量|销量|销售额|出口|增长|装机|客流|同比|环比|突破|营收|入境/.test(text) && /\d/.test(text)) return "经营数据";
  if (/规划|部署|推进|研究|探索|加快|加大|加强|提出|高质量发展|行动方案/.test(text)) return "规划部署";
  return "行业动态";
}
const words = ["研究", "探索", "提出", "推动", "推进", "加快", "印发", "下达", "启动", "实施", "落地", "开工", "投入运行", "投产", "投运", "建成"];
const wording = (s: string) => words.findLast((word) => s.includes(word));
const dailyKey = (date: string, seq: number) => date + "/" + seq;

export function policyFlows(editions: Edition[], sessions: Point[], snapshots: BoardDay[], cutoff: string) {
  const days = sessions.filter((s) => s.date <= cutoff);
  const lookup = boardLookup(snapshots);
  const groups = new Map<string, {
    name: string; board: string | null; net: number | null; excess: number | null;
    state: string; traded: string | null; directions: Set<string>;
    stories: Map<string, {date: string; seq: number; title: string; late: boolean}>;
    names: Set<string>;
  }>();
  for (const e of editions) {
    if (e.date > cutoff || e.date < addDays(cutoff, -6)) continue;
    const { base, after } = eventDays(e.date, days);
    const mentions = e.stories.flatMap((s) => s.tags.map((t) => ({
      name: t.sector, slug: t.sector, seq: s.seq, title: s.title, direction: t.direction,
    })));
    for (const r of compareBroadcast(mentions, lookup, base, after)) {
      const traded = after[0]?.date ?? null;
      const key = (traded ?? e.date) + "/" + (r.label ?? r.name);
      const group = groups.get(key) ?? {
        name: r.name, board: r.label, net: r.flow, excess: r.one?.excess ?? null, state: r.outcome, traded,
        directions: new Set<string>(), names: new Set<string>(), stories: new Map(),
      };
      for (const n of [r.name, ...r.aliases]) group.names.add(n);
      for (const s of r.stories) group.stories.set(dailyKey(e.date, s.seq), { ...s, date: e.date, late: e.late });
      group.directions.add(r.direction);
      groups.set(key, group);
    }
  }
  return [...groups.values()].map((g) => {
    const direction = g.directions.size === 1 ? [...g.directions][0] : "混合";
    const sign = direction === "利好" ? 1 : ["承压", "利空"].includes(direction) ? -1 : 0;
    const state = !g.traded ? (g.state === "无基准" ? "无基准" : "待开市")
      : !g.board || g.net === null ? g.state
      : !sign || !g.net ? "中性或混合" : Math.sign(g.net) === sign ? "同向" : "背离";
    return {
      sector: g.board ?? g.name, names: [...g.names], traded: g.traded, direction, state, net: g.net,
      excess: g.excess, stories: [...g.stories.values()].reverse(), codes: relatedCodes([...g.names]),
    };
  }).sort((a,b) => (b.traded ?? "").localeCompare(a.traded ?? "") || Math.abs(b.net ?? 0) - Math.abs(a.net ?? 0));
}

export function policyTrail(archive: Program[], editions: Edition[], code: string, date: string) {
  const start = addDays(date, -364);
  const days = archive.filter((p) => p.date >= start && p.date <= date);
  const terms = vocabulary[code];
  const pattern = (text: string) => terms.find((s) => text.includes(s));
  const matches = days.flatMap((p) => p.clips.flatMap((c) => {
    const term = pattern(c.title);
    return term ? [{ ...c, date: p.date, term }] : [];
  }));
  const points = Array.from({ length: 12 }, (_, i) => {
    const first = addDays(date, -359 + 30 * i), last = addDays(first, 29);
    const entries = matches.filter((m) => m.date >= first && m.date <= last);
    const count = days.filter((d) => d.date >= first && d.date <= last).length;
    return { first, last, count, hits: entries.length, seconds: entries.reduce((sum,r) => sum + (r.seconds ?? 0), 0) };
  });
  const from = addDays(date, -6);
  const previous = addDays(from, -90);
  const prior = days.filter((d) => d.date < from && d.date >= previous);
  const pastHits = matches.filter((m) => m.date >= previous && m.date < from).length;
  const currentHits = matches.filter((m) => m.date >= from).length;
  const complete = prior.length === 90 && days.filter((d) => d.date >= from).length === 7;
  let weeks = 0;
  for (let i = 0; i < 52; i++) {
    const left = addDays(from, -7 * i), right = addDays(date, -7 * i);
    if (days.filter((d) => d.date >= left && d.date <= right).length !== 7 ||
        !matches.some((m) => m.date >= left && m.date <= right)) break;
    weeks++;
  }
  const related = coverage[code];
  const events = new Map<string, Milestone>();
  for (const m of matches) {
    events.set(m.url, { ...m, stage: progress(m.title), detail: m.title, cue: wording(m.title), source: "央视标题", late: false });
  }
  const metadata = new Map(days.flatMap((p) => p.clips.map((c) => [c.url,c] as const)));
  for (const e of editions) {
    if (e.date < start || e.date > date) continue;
    for (const item of e.stories) {
      const linked = item.tags.filter((t) => related.includes(t.sector) && t.exact && t.excerpt);
      if (!linked.length) continue;
      const detail = [...new Set(linked.map((t) => t.excerpt))].join(" / ");
      const key = item.url ?? dailyKey(e.date, item.seq);
      const source = item.url && metadata.get(item.url);
      const context = /快讯|简讯/.test(item.title) ? detail : item.title + " " + detail;
      const phrase = [item.title, ...linked.map((t) => t.excerpt)].find((s) => pattern(s) && wording(s));
      events.set(key, {
        date: e.date, seq: item.seq, title: item.title, url: item.url, seconds: source ? source.seconds : null,
        order: source ? source.seq : undefined,
        term: phrase ? pattern(phrase) : undefined, cue: phrase ? wording(phrase) : undefined, stage: progress(context), source: "联播原文", detail, late: e.late,
      });
    }
  }
  const timeline = [...events.values()].sort((a,b) => b.date.localeCompare(a.date) || a.seq - b.seq);
  const cues = timeline.filter((t) => t.term && t.cue && (t.title.includes(t.cue) || t.detail.includes(t.cue)));
  let pair: Milestone[] = [];
  for (const a of cues) {
    const b = cues.find((e) => e.date < a.date && e.term === a.term && e.cue !== a.cue);
    if (b) { pair = [b, a]; break; }
  }
  return {
    code, start, terms, count: days.length, titles: days.reduce((n,p) => n + p.clips.length,0), points, timeline, pair,
    headlineHits: matches.length, front: matches.filter((m) => m.seq <= 3).length,
    seconds: matches.reduce((sum,m) => sum + (m.seconds ?? 0), 0), durations: matches.filter((m) => m.seconds).length,
    weekly: currentHits, weeklyMean: complete ? pastHits * 7 / 90 : null,
    weeks, firstIn90: complete && !pastHits && currentHits > 0, priorDays: prior.length,
  };
}

export function findClips(archive: Program[], cutoff: string, query = "", issue?: string, offset = 0): PolicyPage["directory"] {
  const start = addDays(cutoff, -364);
  const series = archive.filter((r) => r.date >= start && r.date <= cutoff);
  if (!series.length) return null;
  const last = series.at(-1)!.date;
  const day = issue && issue <= last && issue >= series[0].date ? issue : last;
  const term = query.trim().toLowerCase();
  const clips = series.slice().reverse().flatMap((r) => {
    if (!term && r.date !== day) return [];
    return r.clips.filter((c) => !term || c.title.toLowerCase().includes(term)).map((c) => ({ ...c, date: r.date }));
  });
  const index = offset >= 0 && offset < clips.length ? Math.floor(offset/20) * 20 : 0;
  return {
    first: series[0].date, last, day, query: query.trim(), offset: index, total: series.length,
    hits: clips.length, clips: clips.slice(index,index+20),
  };
}

export function makePolicyPage(
  editions: Edition[], valuations: ValuationPage, archive: Program[], sessions: Point[], boards: BoardDay[],
  requested?: string, focused = "399808", lookup?: { q?: string; issue?: string; offset?: number },
): PolicyPage | null {
  const pulse = buildPulses(editions, { bars: {}, ranks: {} }, {}, requested);
  if (!pulse) return null;
  const { date, from, previousFrom, previousEnd, previousEpisodes, recentEpisodes, dates } = pulse;
  const active = editions.filter((e) => e.date <= date);
  const today = active.at(-1)!;
  const program = archive.find((p) => p.date === date);
  const prior = active.filter((e) => e.date >= addDays(date, -7) && e.date < date);
  const priorNames = new Set(prior.flatMap((e) => e.stories.flatMap((s) => s.tags.map((t) => t.sector))));
  const current = today.stories.map((s) => {
    const sectors = [...new Set(s.tags.map((t) => t.sector))];
    const item = program?.clips.find((c) => c.url === s.url);
    const clip = s.tags.find((t) => t.exact && t.excerpt);
    return {
      seq: s.seq, order: item?.seq, title: s.title, url: s.url, seconds: item?.seconds, sectors,
      newNames: prior.length === 7 ? sectors.filter((n) => !priorNames.has(n)) : [],
      quote: clip?.excerpt, codes: relatedCodes(sectors),
      stage: /快讯|简讯/.test(s.title) ? "综合快讯" : progress(s.title + " " + s.tags.filter((t) => t.exact).map((t) => t.excerpt).join(" ")),
    };
  });
  const rows = valuations.universe.flatMap((r) => {
    const p = pulse.codes[r.code];
    if (!p) return [];
    const v = valuations.snapshot?.readings[r.code];
    const quote = v && v.date <= date && v.date >= addDays(date,-7) && !valuations.snapshot?.missed.includes(r.code)
      ? { date: v.date, rank: v.rank, metric: r.metric, tier: band(v.rank), weekly: r.source === "pingan" } : null;
    return [{
      code: r.code, name: r.name, quote, recent: p.recent, previous: p.previous, days: p.days, daily: p.daily,
      evidence: p.evidence, risks: p.risks, priorRisks: p.priorRisks,
    }];
  });
  const flows = policyFlows(active, sessions, boards, date);
  const code = rows.find((r) => r.code === focused)?.code ?? "399808";
  return {
    date, from, previousFrom, previousEnd, previousEpisodes, recentEpisodes, dates, rows, current,
    late: today.late, priorComplete: prior.length === 7, flows,
    boardDates: boards.filter((b) => b.day <= date).map((b) => b.day),
    directory: findClips(archive, date, lookup?.q, lookup?.issue, lookup?.offset),
    trail: policyTrail(archive, active, code, date),
  };
}
