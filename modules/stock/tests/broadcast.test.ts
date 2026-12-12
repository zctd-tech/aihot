import assert from "node:assert/strict";
import test from "node:test";
import { addDays } from "@aihot/contracts/time";
import { coverage, relatedCodes, broadcastUrl, type BroadcastTag } from "../broadcast.ts";
import { buildPulses, firstEntryAfter, linkEditions, namedMembers, type Edition, type Market, type Weights } from "../backend/broadcast-model.ts";
import { evaluate, freeze, study } from "../backend/broadcast-study.ts";
import { dailyPBRanks, tradingBars } from "../backend/broadcast-market.ts";
import { universe } from "../backend/valuation-service.ts";

const code = "930633";
const day = "2026-12-11";
const dayAt = (n: number) => addDays(day, n);
const tag = (sector = "旅游概念", excerpt = "入境旅客同比增长30%", exact = true): BroadcastTag =>
  ({ sector, excerpt, direction: "中性", topics: [], exact });
const edition = (date: string, tags: BroadcastTag[] = []): Edition => ({
  date, available: date + "T12:00:00.000Z", late: false,
  stories: tags.length ? [{ seq: 5, title: "报道", url: null, tags, names: {} }] : [],
});
const market: Market = { bars: {}, ranks: { [code]: { [dayAt(-1)]: 15, [day]: 85 } } };
const member = { code: "000001", name: "旅游甲", weight: 4.25 };
const weights: Weights = { [code]: [{ date: dayAt(-11), recorded: dayAt(-10), names: [member] }] };

test("broadcast only maps explicit sectors and existing indexes", () => {
  assert.equal(Object.keys(coverage).length, 26);
  for (const c of Object.keys(coverage)) assert.ok(universe.some((r) => r.code === c));
  assert.deepEqual(relatedCodes(["旅游概念", "旅游及酒店"]), [code]);
  assert.deepEqual(relatedCodes(["风电设备", "风电", "柔性直流输电"]), ["399808"]);
  assert.deepEqual(relatedCodes(["其他"]), []);
  assert.equal(broadcastUrl(code, day, 5), "/stock/valuation?view=broadcast&index=930633&date=2026-12-11&seq=5");
});

test("three wind sectors retain all excerpts while counting one segment, missing days stay null", () => {
  const current = edition(day, ["风电", "风电设备", "柔性直流输电"].map((n) => tag(n, "项目投入运行")));
  current.stories.push(current.stories[0]);
  const page = buildPulses([edition(dayAt(-7), [tag("风电")]), current], market, {})!;
  const p = page.codes["399808"];
  assert.deepEqual([p.recent, p.previous, p.days, p.evidence, p.stories[0].tags.length], [1, 1, 1, 1, 3]);
  assert.equal(p.daily.at(-2), null);
  assert.equal(p.baseline, null);
  assert.equal(page.codes[code].daily.at(-1), 0);
  assert.equal(page.recentEpisodes, 1);
  assert.equal(buildPulses([current], market, {}, dayAt(-1)), null);
});

test("weekly boundaries, theme-only filters and 90-day history do not use newer editions", () => {
  const days = Array.from({ length: 98 }, (_, i) => edition(dayAt(i - 96), [tag(i === 96 ? "旅游及酒店" : "旅游概念")]));
  const all = buildPulses(days, market, {}, day)!;
  const themed = buildPulses(days, market, {}, day, true)!;
  assert.equal(all.codes[code].baseline, 7);
  assert.equal(all.codes[code].recent, 7);
  assert.equal(themed.codes[code].recent, 6);
  assert.equal(themed.codes[code].previous, 7);
  assert.equal(all.codes[code].stories[0].date, day);
  assert.equal(buildPulses(days.slice(1), market, {}, day)!.codes[code].baseline, null);
});

test("identical excerpts, plans, unverified summaries and adverse mentions remain distinct", () => {
  const hits = linkEditions([edition(dayAt(-4), [tag()]), edition(dayAt(-3), [tag()]),
    edition(dayAt(-2), [tag("旅游概念", "明年预计投运")]), edition(dayAt(-1), [tag("旅游概念", "投产", false)]),
    edition(day, [tag("旅游概念", "客流下滑")])], code);
  assert.deepEqual(hits.map((h) => h.newEvidence), [true, false, false, false, false]);
  assert.equal(hits[1].repeat, true);
  assert.equal(hits[4].pressure, true);
});

test("name matching checks context and report date, omits other news in briefs, deduplicates constituent weights", () => {
  const text = "旅游甲公司宣布中标";
  assert.deepEqual(namedMembers(weights, dayAt(-12), "报道", text, [tag()]), {});
  assert.deepEqual(namedMembers(weights, day, "报道", "旅游甲景点", [tag()]), {});
  assert.deepEqual(namedMembers(weights, day, "国内联播快讯", text, [tag()]), {});
  const e = edition(day, [tag()]);
  e.stories[0].names = namedMembers(weights, day, "报道", text, [tag()]);
  e.stories.push({ ...e.stories[0], seq: 6 });
  const p = buildPulses([e], market, weights)!.codes[code];
  assert.deepEqual(p.weight?.names, [member]);
  assert.equal(p.recent, 2);
});

test("only timely editions are frozen with prior PB, captured weights and immutable first availability", () => {
  const e = edition(day, [tag()]);
  e.stories[0].names = { [code]: [member] };
  const late = { ...edition(dayAt(1), [tag()]), late: true };
  const ledger = freeze([], [e, late], market, weights, day + "T13:00:00.000Z");
  assert.equal(ledger.length, 2);
  assert.equal(ledger[0].rank, 15);
  assert.equal(ledger[0].weight, 4.25);
  assert.equal(ledger[0].weightDate, dayAt(-11));
  assert.deepEqual(ledger[0].confirmed, [5]);
  assert.deepEqual(freeze(ledger, [edition(day)], market, {}, dayAt(1) + "T04:00:00.000Z"), ledger);
  const replay = freeze([], [e, late], market, weights, dayAt(1) + "T04:00:00.000Z");
  assert.equal(replay[0].weight, null);
  const s = study(replay, market, [e, late], code);
  assert.deepEqual([s.online, s.replay, s.late, s.missing], [0, 1, 1, 0]);
  assert.equal(s.tests.replayweight[0].pending, 0);
  assert.equal(freeze([], [e], { bars: {}, ranks: { [code]: { [day]: 10 } } }, weights, e.available).length, 0);
});

test("publication after the opening bell rolls to the next trading session", () => {
  const calendar = [dayAt(3), dayAt(4)];
  assert.equal(firstEntryAfter(day, dayAt(3) + "T01:29:00.000Z", calendar), dayAt(3));
  assert.equal(firstEntryAfter(day, dayAt(3) + "T01:30:00.000Z", calendar), dayAt(4));
  assert.equal(firstEntryAfter(day, dayAt(4) + "T04:30:00.000Z", calendar), undefined);
});

test("one Friday to Sunday opening, no cross-band matching, equal horizons and no reuse of controls", () => {
  const dates = Array.from({ length: 7 }, (_, n) => dayAt(n + 3));
  const bars = {
    "000985": dates.map((date) => ({ date, open: 100, close: 101 })),
    [code]: dates.map((date, i) => ({ date, open: 100, close: [110, 88, 99, 104, 106, 108, 100][i] })),
  };
  const o = freeze([], [edition(day)], market, weights, day + "T13:00:00.000Z")[0];
  const event = { ...o, date: dayAt(2), heat: true, evidence: true, available: dayAt(2) + "T13:00:00.000Z" };
  const control = { ...o, date: dayAt(3), available: dayAt(3) + "T13:00:00.000Z" };
  const sample = [o, event, control];
  const r = evaluate(sample, bars, 5, "evidence");
  assert.equal(r.examples[0].report, dayAt(2));
  assert.equal(r.event?.n, 1);
  assert.equal(r.control?.n, 1);
  assert.equal(r.event?.win, 100);
  assert.ok(Math.abs(r.event!.excess - 5) < 1e-6);
  assert.ok(Math.abs(r.event!.drawdown + 20) < 1e-6);
  assert.equal(evaluate([o, event, { ...control, rank: 55 }], bars, 5, "heat").unpaired, 1);
  assert.equal(evaluate([...sample, { ...event, date: dayAt(4) }], bars, 5, "heat").unpaired, 1);
  for (const n of [20, 60]) assert.equal(evaluate(sample, bars, n, "heat").pending, 2);
});

test("PB series ignore future prices and duplicate dates, CSI requires a matching code and a traded open", () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ date: dayAt(i - 59), pb: 3 }));
  const source = { assetType: "index", meta: { dataCode: code + ".CSI" },
    rows: [...rows, ...rows, { date: dayAt(1), pb: 0.5 }, { date: dayAt(-70), pb: -3 }] };
  const ranks = dailyPBRanks(source, code, day);
  assert.equal(Object.keys(ranks).length, 9);
  assert.equal(ranks[day], 50);
  assert.equal(ranks[dayAt(1)], undefined);
  assert.throws(() => dailyPBRanks(source, "399808", day));
  const bar = { tradeDate: day.replaceAll("-", ""), indexCode: code, open: 123, close: 126, tradingVol: 30 };
  const data = [bar, bar, { ...bar, tradeDate: "20261210", tradingVol: 0 }, { ...bar, tradeDate: "20261212" }];
  assert.deepEqual(tradingBars({ data }, code, day), [{ date: day, open: 123, close: 126 }]);
  assert.throws(() => tradingBars({ data }, "000985", day));
});
