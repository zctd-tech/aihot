import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays } from "@aihot/contracts/time";
import { freezeEpisodes, requiredPrices, resolveStudyBoard, studyReport, studySessions, type StudyLedger } from "../backend/funds-study.ts";
import { boardDirectory, decodeHistory } from "../backend/funds-study-service.ts";
import { evaluate } from "../funds-study.ts";

const board = { name: "半导体", code: "BK1036" };
const days = ["12-04","12-07","12-08","12-09","12-10","12-11","12-14","12-15"].map(d => "2026-" + d);
const episode = { date: "2026-12-04", timely: true, items: [{ name: board.name, board, direction: "利好" }] };
function example(): StudyLedger {
  return {
    checked:"2026-12-15T13:00:00.000Z", missed:0, episodes:structuredClone([episode]),
    sessions:days.map((date,i) => ({
      date, close:[100,101,100,102,103,104,106,111][i], context:{ date:"2026-12-03", spread:4, median:3 },
    })),
    prices:{ BK1036:Object.fromEntries(days.map((d,i) => [d,{ close:[100,150,200,208,210,218,220,220][i], net:1 }])) },
  };
}
const approx = (actual:number, target:number) => assert.ok(Math.abs(actual-target) < 1e-9);

test("the reporting lag and 250-session reference exclude the observation itself, current close and future revisions", () => {
  const index = Array.from({length:254}, (_, i) => ({date:addDays("2025-01-01", i),close:100,pe:10}));
  const yields = new Map(index.map(({date},i) => [date,i / 100]));
  const sessions = studySessions(index, yields);
  assert.equal(sessions[250].context,null);
  const env = sessions[251].context!;
  assert.equal(env.date,index[250].date);
  approx(env.median,10-1.245);
  approx(env.spread,7.5);
  index[251].pe = 80;
  yields.set(index[252].date,99);
  assert.deepEqual(studySessions(index,yields)[251].context,env);
  yields.delete(index[0].date);
  assert.equal(studySessions(index,yields)[251].context,null);
});

test("only unique names resolve, mappings freeze, and late interpretations cannot enter", () => {
  const boards = boardDirectory('<a href="/bkzj/BK1036.html">半导体</a><a href="/bkzj/BK0475.html">银行Ⅱ</a>');
  assert.equal(resolveStudyBoard("银行",boards)?.code,"BK0475");
  assert.equal(resolveStudyBoard("半导体概念",boards)?.code,board.code);
  assert.equal(resolveStudyBoard("半导体设备",boards),undefined);
  assert.equal(resolveStudyBoard("半导体板块",[...boards,{code:"BK1234",name:"半导体概念"}]),undefined);
  const fresh = [{ ...episode, items: [{ name:"银行",direction:"承压" }] }, { ...episode,date:"2026-12-05",timely:false }];
  const result = freezeEpisodes(fresh,[episode],boards);
  assert.deepEqual(result[0],episode);
  assert.deepEqual(result[1].items,[]);
  assert.deepEqual(studyReport({...example(),episodes:result}).excluded,["2026-12-05"]);
});

test("decode the historical closing level, reconcile main flow and keep a missing net separate from zero", () => {
  const data = { ...board, klines:[
    "2026-12-07,200000000,-2,-3,80000000,120000000,218.50,0.00",
    "2026-12-08,,0,0,0,0,218.00,0.00",
    "2026-12-09,50000000,0,0,0,0,217.00,0.00",
    "2026-12-10,0,0,0,0,0,216.00,0.00",
  ] };
  const bars = decodeHistory({data},board,"2026-12-09");
  assert.deepEqual(bars[days[1]],{ close:218.5,net:2 });
  assert.equal(bars[days[2]].net,null);
  assert.equal(bars[days[3]].net,null);
  assert.equal(bars[days[4]],undefined);
  assert.throws(() => decodeHistory({data},{...board,code:"BK9999"},"2026-12-09"));
});

test("weekend labels share Monday confirmation and Tuesday close; huge pre-entry gains do not enter outcomes", () => {
  const ledger = example();
  ledger.episodes.push({...episode,date:"2026-12-06"});
  assert.deepEqual([...requiredPrices(ledger.episodes,ledger.sessions).get(board.code)!.days],days);
  const report = studyReport(ledger);
  assert.equal(report.events.length,1);
  assert.equal(report.merged,1);
  const [event] = report.events;
  assert.deepEqual(event.dates,["2026-12-04","2026-12-06"]);
  assert.equal(event.confirmation,days[1]);
  assert.equal(event.entry,days[2]);
  assert.equal(event.confirmed,true);
  approx(event.relative!,49);
  for (const [i,value] of [[1,2],[3,5],[5,-1]] as const) {
    const outcome=event.outcomes[i];
    assert.ok(typeof outcome === "object");
    assert.equal(outcome.date,days[2+i]);
    approx(outcome.excess,value);
  }
  ledger.episodes.push({...episode,date:"2026-12-05",items:[{...episode.items[0],direction:"承压"}]});
  assert.equal(studyReport(ledger).events.length,0);
  assert.equal(studyReport(ledger).ambiguous,1);
});

test("missing marks never roll forward, no-flow cases never enter the baseline, and pending is distinct", () => {
  const ledger = example();
  ledger.sessions.pop();
  const event=() => studyReport(ledger).events[0];
  assert.equal(event().outcomes[5],"pending");
  delete ledger.prices.BK1036[days[4]];
  assert.equal(event().outcomes[3],"missing");
  assert.equal(typeof event().outcomes[1],"object");
  ledger.prices.BK1036[days[1]].net = 0;
  assert.equal(event().confirmed,false);
  ledger.prices.BK1036[days[1]].net = null;
  assert.equal(event().confirmed,null);
  assert.equal(evaluate([event()],1).groups[0].n,0);
  ledger.sessions.length = 1;
  assert.equal(event().outcomes[1],"pending");
  assert.equal(event().confirmation,null);
});

test("pressure uses negative relative returns and outflows, zero excess is not a hit", () => {
  const ledger = example();
  ledger.episodes[0].items[0].direction="承压";
  ledger.sessions[0].context!.spread = 2;
  ledger.prices.BK1036[days[1]] = {close:98,net:-2};
  ledger.prices.BK1036[days[3]].close = 204;
  const { events } = studyReport(ledger);
  assert.equal(evaluate(events,1).groups[2].wins,0);
  const group=evaluate(events,5).groups[2];
  assert.equal(group.wins,1);
  approx(group.mean!,1);
});

test("the unconfirmed comparator respects environment and the matched estimate weights dates equally", () => {
  const [e] = studyReport(example()).events;
  const row = (confirmation:string, confirmed:boolean, excess:number) => ({
    ...e, confirmation, confirmed, outcomes:{...e.outcomes,3:{date:days[5],board:excess,index:0,excess}},
  });
  const rows = [row(days[1],true,2),row(days[1],true,4),row(days[1],false,2),
    row(days[2],true,1),row(days[2],false,4),row(days[3],true,10),
    {...row(days[3],false,8),environment:{...e.environment!,aligned:false}}];
  const result=evaluate(rows,3);
  assert.deepEqual(result.groups.map(g=>g.n),[7,6,4,2]);
  assert.equal(result.paired.n,2);
  assert.equal(result.paired.mean,-1);
  assert.deepEqual(result.excludingOne,[-3,1]);
  assert.equal(result.daily[0].detail[0].yes.n,2);
  assert.equal(result.daily[2].diff,null);
  assert.equal(result.paired.wins,1);
  assert.equal(result.groups[2].median,3);
  assert.equal(evaluate([],1).groups[2].rate,null);
});
