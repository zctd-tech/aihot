import type { FundsPage } from "../funds.ts";
import { beijingDate } from "@aihot/contracts/time";
import {
  broadcastDates, publishedBoardDays, publishedMentions, type BroadcastMention, type BoardDay,
} from "@aihot/backend/publication/stock-broadcast";
import { normalizeBoardCore } from "./resonance-matcher.ts";
import { spread, type Point } from "./funds-model.ts";
import { valuationPage } from "./valuation-service.ts";
import { publishedStudy } from "./funds-study-service.ts";
import { fundsPublication } from "./funds-service.ts";

// First session strictly after the broadcast. A missing observation never shifts a window.
export function eventDays(date: string, sessions: Point[]) {
  const base = sessions.findLast(d => d.date <= date);
  return { base, after: base ? sessions.filter(d => d.date > date).slice(0, 5) : [] };
}

// Build one name index per session, with exact names taking precedence over unique aliases.
export function boardLookup(observations: BoardDay[]) {
  const boards = new Map(observations.map(d => [d.day, d.boards]));
  const aliases = new Map<string, Map<string, string[]>>();
  return {
    boards,
    resolve(day: string, name: string) {
      const first = boards.get(day);
      if (!first) return;
      if (Object.hasOwn(first, name)) return name;
      const core = normalizeBoardCore(name);
      if (core.length < 2) return;
      let names = aliases.get(day);
      if (!names) {
        names = Map.groupBy(Object.keys(first), normalizeBoardCore);
        aliases.set(day, names);
      }
      const matches = names.get(core);
      return matches?.length === 1 ? matches[0] : undefined;
    },
  };
}

export function compareBroadcast(mentions: BroadcastMention[], observations: BoardDay[] | ReturnType<typeof boardLookup>, base: Point | undefined, after: Point[]) {
  const { boards, resolve } = Array.isArray(observations) ? boardLookup(observations) : observations;
  const first = after[0] && boards.get(after[0].date);
  // Resolve conservatively, then count each observed market series only once.
  const labels = new Map<string, string>();
  for (const { name, slug } of mentions) {
    if (!first) break;
    const label = resolve(after[0].date, name);
    if (label !== undefined) labels.set(slug, label);
  }
  const grouped = Map.groupBy(mentions, r => labels.has(r.slug) ? "board:" + labels.get(r.slug) : "sector:" + r.slug);
  return [...grouped.values()].map(items => {
    const label = labels.get(items[0].slug) ?? null;
    const { name, slug } = items.find(r => r.name === label) ?? items[0];
    const aliases = [...new Set(items.map(r => r.name))].filter(n => n !== name);
    const directions = new Set(items.map(i => i.direction === "承压" ? "利空" : i.direction));
    const direction = directions.size > 1 ? "混合" : items[0].direction;
    const stories = [...new Map(items.map(r => [r.seq, { title: r.title, seq: r.seq }])).values()];
    const window = (n: number) => {
      if (!base || after.length < n || !label) return null;
      let factor = 1;
      for (const day of after.slice(0, n)) {
        const change = boards.get(day.date)?.[label]?.changePct;
        if (change == null || !Number.isFinite(change) || change < -100) return null;
        factor *= 1 + change / 100;
      }
      const change = (factor - 1) * 100;
      const excess = change - (after[n-1].close / base.close - 1) * 100;
      return { change, excess };
    };
    const net = label && first ? first[label].mainNetYi : null;
    const flow = net != null && Number.isFinite(net) ? net : null;
    const one = window(1);
    const outcome = !after.length ? (base ? "待开市" : "无基准") : !first ? "缺收盘" :
      !label ? "未匹配" : !one || flow == null ? "缺数据" :
      direction !== "利好" && direction !== "利空" && direction !== "承压" ? "仅观察" :
      !flow || !one.excess || Math.sign(flow) !== Math.sign(one.excess) ? "分化" :
      (one.excess > 0) === (direction === "利好") ? "同向" : "反向";
    return { name, slug, aliases, stories, direction, label, flow, one, three: window(3), five: window(5), outcome };
  });
}

export async function fundsPage(selected?: string, withStudy = false): Promise<FundsPage> {
  const [funds, valuation, dates] = await Promise.all([fundsPublication.view(), valuationPage(), broadcastDates()]);
  const newsDate = selected ?? dates[0];
  const { base, after } = eventDays(newsDate ?? "", funds?.sessions ?? []);
  const [mentions, boards] = newsDate ? await Promise.all([
    publishedMentions(newsDate), publishedBoardDays(after.map(d => d.date)),
  ]) : [[], []];
  const news = newsDate ? {
    date: newsDate, base, after, rows: compareBroadcast(mentions, boards, base, after),
    context: funds?.contexts.find(r => r.date === base?.date),
    backdrop: funds?.history.find(r => r.date === base?.date),
    response: funds?.history.find(r => r.date === after[0]?.date),
    pcr: funds?.derivatives.find(r => r.date === base?.date)?.pcr,
  } : null;
  const history = funds?.history ?? [];
  const market = history.at(-1);
  const yields = valuation.snapshot?.yields;
  const hs300 = valuation.snapshot?.readings["000300"];
  const rank = market && history.length >= 52
    ? history.reduce((sum, h) => sum + (h.equalPe === market.equalPe ? 0.5 : Number(h.equalPe < market.equalPe)), 0) * 100 / history.length
    : null;
  return {
    ...(withStudy && { study: await publishedStudy() }),
    today: beijingDate(Date.now()), hs300, yields, premium: spread(market, yields),
    count: history.length, start: history[0]?.date, rank, dates, news,
    funds: funds ? { ...funds, contexts: funds.contexts.slice(-1), history: history.slice(-10), sessions: funds.sessions.slice(-6), derivatives: funds.derivatives.slice(-5) } : null,
  };
}
