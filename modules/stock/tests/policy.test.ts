import test from "node:test";
import assert from "node:assert/strict";
import { addDays } from "@aihot/contracts/time";
import { parseProgram, type Program } from "../backend/policy-history.ts";
import type { Edition } from "../backend/broadcast-model.ts";
import { findClips, makePolicyPage, policyFlows, policyTrail, progress } from "../backend/policy-model.ts";
import { universe } from "../backend/valuation-service.ts";
import type { ValuationPage } from "../valuation.ts";

const day = "2026-12-11";
const at = (offset: number) => addDays(day,offset);
const url = "https://tv.cctv.com/2026/12/11/VIDEabc.shtml";
const clip = { title: "风电项目投入运行", url, seconds: 123, seq: 1 };
const vals: ValuationPage = {
  today: at(1), universe, snapshot: { checked: day + "T13:00:00.000Z", missed: [],
    readings: { "399808": { rank: 6, value: 2.4, date: day } } },
};
const report = (date: string, direction = "利好"): Edition => ({
  date, late: false, available: date + "T12:00:00.000Z",
  stories: [{ title: clip.title, url, seq: 1, names: {},
    tags: [{ sector: "风电", direction, exact: true, excerpt: "风电平台投入运行", topics: [] }] }],
});
const sessions = [-7,-4,-3,-2,-1,0].map(offset => ({ date: at(offset), close: 100 }));
const board = { day: at(-4), boards: { 风电: { mainNetYi: -3, changePct: 2 } } };

test("the CCTV directory accepts the requested full episode, excludes it from clips and merges duplicate links", () => {
  const li = (src: string,title: string) => '<li><a href="' + src + '" title="' + title + '"></a><span>00:02:03</span></li>';
  const html = li(url.replace("abc","full"), "《新闻联播》 20261211 19:00") + li(url,"[视频]" + clip.title) +
    li(url,clip.title) + li("https://example.org/video", "irrelevant");
  assert.deepEqual(parseProgram(html, day), {date: day,clips:[clip]});
  assert.equal(parseProgram(html,at(-1)),null);
  assert.equal(parseProgram(li(url,"无整期"), day),null);
});

test("a title and a matching transcript yield one milestone, while headline duration counts once", () => {
  const e = report(day);
  const a = policyTrail([{date:day,clips:[clip]}], [e], "399808", day);
  assert.equal(a.timeline.length,1);
  assert.equal(a.timeline[0].source,"联播原文");
  assert.equal(a.timeline[0].stage,"建设投运");
  assert.deepEqual([a.seconds,a.front,a.headlineHits],[123,1,1]);
  e.stories[0].tags[0].exact = false;
  assert.equal(policyTrail([], [e],"399808",day).timeline.length,0);
});

test("CCTV order may change without moving the original station link to the wrong story", () => {
  const page = makePolicyPage([report(day)], vals, [{date:day,clips:[{...clip,seq:2}]}], sessions, [], day)!;
  assert.equal(page.current[0].seq,1);
  assert.equal(page.current[0].order,2);
  assert.equal(page.current[0].seconds,123);
  assert.equal(page.trail.timeline.length,1);
  assert.equal(page.trail.timeline[0].seq,1);
  assert.equal(page.trail.timeline[0].order,2);
});

test("a specific topic inside a brief does not receive the entire clip's duration in headline totals", () => {
  const a = policyTrail([{date:day,clips:[{...clip,title:"国内联播快讯"}]}],[report(day)],"399808",day);
  assert.equal(a.seconds,0);
  assert.equal(a.headlineHits,0);
  assert.equal(a.timeline.length,1);
});

test("97 consecutive directory dates are needed for a 90-day comparison; future broadcasts never appear", () => {
  const days: Program[] = Array.from({length:98},(_,i)=>({
    date: at(i-96), clips:[{...clip,title:i<96?"其他":clip.title}],
  }));
  const a = policyTrail(days,[], "399808",day);
  assert.equal(a.weeklyMean,0);
  assert.equal(a.weekly,1);
  assert.equal(a.firstIn90,true);
  assert.equal(a.count,97);
  assert.equal(policyTrail(days.slice(1),[],"399808",day).weeklyMean,null);
  assert.equal(policyTrail(days.slice(1),[],"399808",day).firstIn90,false);
});

test("weekend reports share one settled board flow even if their original stories have different dates", () => {
  const hits = policyFlows([report(at(-6)),report(at(-5))],sessions,[board],day);
  assert.equal(hits.length,1);
  assert.equal(hits[0].stories.length,2);
  assert.equal(hits[0].net,-3);
  assert.equal(hits[0].state,"背离");
  assert.equal(hits[0].traded,at(-4));
  const mixed = policyFlows([report(at(-6)),report(at(-5),"承压")],sessions,[board],day);
  assert.equal(mixed[0].direction,"混合");
  assert.equal(mixed[0].state,"中性或混合");
  assert.equal(policyFlows([report(at(-6),"承压")],sessions,[board],day)[0].state,"同向");
});

test("future, missing, unmatched and neutral flows remain outside same or opposite counts", () => {
  const hit = report(at(-6));
  const [future] = policyFlows([hit],sessions,[board],at(-5));
  assert.equal(future.net,null);
  assert.equal(future.state,"待开市");
  const [missing] = policyFlows([hit],sessions,[{...board,day:at(-3)}],day);
  assert.equal(missing.state,"缺收盘");
  assert.equal(missing.net,null);
  assert.equal(policyFlows([hit],sessions,[{...board,boards:{}}],day)[0].state,"未匹配");
  const zero = { ...board, boards: { 风电: { mainNetYi:0,changePct:-3 } } };
  assert.equal(policyFlows([hit],sessions,[zero],day)[0].state,"中性或混合");
});

test("historical date selection excludes future valuations, later directory entries and future activity", () => {
  const editions = [report(at(-1)), report(day)];
  const page = makePolicyPage(editions,vals,[{date:day,clips:[clip]}],sessions,[board],at(-1))!;
  assert.equal(page.rows.find(r=>r.code==="399808")!.quote,null);
  assert.equal(page.rows.find(r=>r.code==="399808")!.recent,1);
  assert.equal(page.trail.headlineHits,0);
  assert.equal(page.priorComplete,false);
  assert.deepEqual(page.current[0].newNames,[]);
  assert.equal(makePolicyPage(editions,vals,[],sessions,[],at(-2)),null);
  const latest = makePolicyPage(editions,vals,[],sessions,[])!;
  assert.equal(latest.rows.find(r=>r.code==="399808")!.quote?.tier,0);
  assert.equal(latest.rows.length,26);
});

test("a new sector requires seven complete previous episodes; older claims do not prevent it", () => {
  const series: Edition[] = Array.from({ length: 7 }, (_,i)=>({...report(at(i-7)),stories:[]}));
  const page = makePolicyPage([report(at(-8)),...series,report(day)],vals,[],sessions,[])!;
  assert.deepEqual(page.current[0].newNames,["风电"]);
  assert.deepEqual(makePolicyPage([...series.slice(1),report(day)],vals,[],sessions,[])!.current[0].newNames,[]);
});

test("announcements for future projects are not counted as completed construction or earnings", () => {
  assert.equal(progress("预计明年风电项目将投产"),"规划部署");
  assert.equal(progress("风电项目中标"),"招标签约");
  assert.equal(progress("下达专项资金"),"支持措施");
  assert.equal(progress("风电装机同比增长12%"),"经营数据");
  assert.equal(progress("2026年营业收入增长15%"),"业绩披露");
});

test("year directory searches and pages within the cutoff and supports one-day inspection", () => {
  const days: Program[] = Array.from({length:25},(_,i) => ({date:at(i-23),clips:[{ ...clip,title:"5G 新闻 " + i }]}));
  assert.equal(findClips(days,day,"5g")!.hits,24);
  assert.equal(findClips(days,day,"5g",undefined,20)!.clips.length,4);
  assert.equal(findClips(days,day,"5g")!.clips[0].date,day);
  assert.equal(findClips(days,day,"",at(-14))!.clips[0].date,at(-14));
  assert.equal(findClips(days,day,"无结果")!.hits,0);
  assert.equal(findClips([],day),null);
});
