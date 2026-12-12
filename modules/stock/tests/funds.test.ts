import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { buildApp } from "../../../apps/api/src/app.ts";
import { stockServerModule } from "../server.ts";
import { publishedStudyEpisodes } from "@aihot/backend/publication/stock-broadcast";
import { fundsPublication } from "../backend/funds-service.ts";
import { basket, basisRate, distributionOf, mergeByDay, shareChanges, spread, volumeRatio } from "../backend/funds-model.ts";
import { compareBroadcast, eventDays } from "../backend/funds-page.ts";
import { parseCffex, parseOperation, reportedQuarters } from "../backend/funds-sources.ts";
import type { FundsPage } from "../funds.ts";

after(closeDb);

const date = "2026-12-11";
const stocks = [
  { symbol: "sh600001", pricechange: 1, amount: 72, mktcap: 20000, per: 20 },
  { symbol: "sz000001", pricechange: -2, amount: 20, mktcap: 10000, per: 10 },
  { symbol: "bj920001", pricechange: 0, amount: 8, mktcap: 20000, per: -10 },
  { symbol: "sh600002", pricechange: 0, amount: 0, mktcap: 10000, per: 0 },
];
test("breadth and turnover count flat trading, exclude suspensions and reject incomplete markets", () => {
  const m = distributionOf(stocks, 4, date);
  assert.equal(m.breadth, 100 / 3);
  assert.equal(m.gap, 72 - 100 / 3);
  assert.equal(m.trin, 20 / 72);
  assert.equal(m.equalPe, 15);
  assert.equal(m.weightedPe, 15);
  assert.equal(m.cap, 6);
  assert.equal(spread(m, { date: "2026-12-10", cn: 2 }), null);
  assert.equal(spread(m, { date, cn: 2 }), 100 / 15 - 2);
  assert.equal(distributionOf([stocks[0]], 1, date).trin, null);
  assert.equal(distributionOf([stocks[1]], 1, date).trin, null);
  assert.throws(() => distributionOf(stocks, 5, date));
  assert.throws(() => distributionOf([...stocks, stocks[0]], 5, date));
  assert.throws(() => distributionOf([stocks[3]], 1, date));
  assert.equal(mergeByDay([m], [m], 52).length, 1);
});

test("share changes require all 19 funds, weight by shares, and volume uses only five prior days", () => {
  const rows = basket.map((code,i) => ({code, name: code, prev: i ? 5 : 10, shares: i ? 5 : 20}));
  assert.ok(Math.abs(shareChanges(rows).rate - 10) < 1e-8);
  assert.throws(() => shareChanges(rows.slice(1)));
  assert.equal(volumeRatio([1,2,3,4,5,6]), 2);
  assert.equal(volumeRatio([1,2,3,4,5]), null);
  assert.equal(volumeRatio([1,2,3,4,0,6]), null);
});

test("do not compare overnight and seven day rates or annualize an expired contract", () => {
  assert.deepEqual(reportedQuarters("2027-04-30"), ["2026-09-30","2026-06-30"]);
  assert.deepEqual(reportedQuarters("2027-05-01"), ["2027-03-31","2026-12-31"]);
  const html = "<body>2026-12-11 09:20:00<table><tr><td>隔夜</td><td>1. 25 %</td></tr></table></body>";
  assert.deepEqual(parseOperation(html), { date, overnight: 1.25, week: null });
  assert.equal(parseOperation(html.replace("隔夜","7天")).week, 1.25);
  assert.equal(basisRate(100, 99, date, date), null);
  assert.equal(basisRate(100, 99, date, "2026-12-16")?.annual, -73);
  const row = (symbol: string, volume: number, dt = "20261211") =>
    "<dailydata><instrumentid>" + symbol + "</instrumentid><tradingday>" + dt + "</tradingday><volume>" + volume + "</volume><closeprice>99</closeprice></dailydata>";
  const xml = "<dailydatas>" + row("IF2612",1) + row("IO2612-C-3000",12) + row("IO2701-P-4000",8)
    + row("MO2612-P-4000",25) + row("IO2701-C-4000",35,"20261210") + "</dailydatas>";
  assert.deepEqual(parseCffex(xml, date), { calls: 12, puts: 8, contracts: [{symbol:"IF2612",close:99}] });
});

const sessions = ["04","07","08","09","10","11"].map(d => ({ date: "2026-12-" + d, close: d === "04" ? 100 : 101 }));
const mentions = [{slug:"chips", name:"半导体", direction:"利好", seq:1, title:"专题"}];
const data = sessions.slice(1).map(d => ({ day:d.date, boards: { 半导体: {changePct:2, mainNetYi:1} } }));
test("weekend news uses Friday context and Monday through Friday post-broadcast returns, gaps never slide", () => {
  const { base, after } = eventDays("2026-12-06", sessions);
  assert.equal(base?.date, "2026-12-04");
  assert.equal(after[0].date, "2026-12-07");
  const [r] = compareBroadcast([...mentions, ...mentions], data, base, after);
  assert.equal(r.outcome, "同向");
  assert.equal(compareBroadcast([{ ...mentions[0], direction:"承压" }], data, base, after)[0].outcome,"反向");
  assert.equal(r.stories.length, 1);
  assert.ok(Math.abs(r.five!.excess - ((1.02 ** 5 - 1) * 100 - 1)) < 1e-8);
  assert.equal(compareBroadcast(mentions, data.filter((_,i) => i !== 1), base, after)[0].three, null);
  assert.equal(compareBroadcast(mentions, data.slice(1), base, after)[0].outcome, "缺收盘");
  assert.equal(compareBroadcast(mentions, data, base, [])[0].outcome, "待开市");
  assert.equal(compareBroadcast(mentions, data, undefined, [])[0].outcome, "无基准");
  const aliases = compareBroadcast([...mentions, { ...mentions[0], slug: "alias", name: "半导体概念" }], data, base, after);
  assert.equal(aliases.length, 1);
  assert.deepEqual(aliases[0].aliases, ["半导体概念"]);
  const mixed = [...mentions, { ...mentions[0], direction: "利空" }];
  assert.equal(compareBroadcast(mixed, data, base, after)[0].outcome, "仅观察");
  assert.equal(compareBroadcast([{...mentions[0], name:"半导体设备"}], data, base, after)[0].outcome, "未匹配");
});

test("funds public route exposes completed programmes only and never substitutes an intraday capture", async t => {
  installModules([stockServerModule]);
  const app = await buildApp();
  t.after(() => app.close());
  const get = (suffix = "") => app.inject({method:"GET", url:"/api/stock/funds" + suffix});
  assert.equal((await get("?news=2026-02-31")).statusCode, 400);
  assert.equal((await get()).json<FundsPage>().funds, null);
  await fundsPublication.publish({ checked:"2026-12-11T13:00:00.000Z", sessions, missed:[], derivatives:[], history:[],
    contexts: [{date:"2026-12-04",dr007:1.35},{date:"2026-12-07",dr007:1.45}] });
  await sql`INSERT INTO stock_xwlb_days (report_date, source_mode, status, segment_count)
    VALUES ('2026-12-06','auto','done',1), ('2026-12-07','auto','analyzing',1)`;
  await sql`INSERT INTO stock_sectors (slug,name,category_group,scope_hint,sort_order)
    VALUES ('test-funds','验证板块','测试','',1)`;
  await sql`INSERT INTO stock_xwlb_items(report_date,seq,title,body)
    SELECT report_date,1,'测试主题','不应公开的文本' FROM stock_xwlb_days`;
  await sql`INSERT INTO stock_sector_mentions (report_date,xwlb_item_id,sector_slug,sub_concepts,direction,excerpt)
    SELECT report_date,id,'test-funds','[]'::jsonb,'利好','测试' FROM stock_xwlb_items`;
  const snapshot = { date:"2026-12-07", degraded:false, boardFlowIndex:{ 验证板块:{ changePct:2, mainNetYi:10 } } };
  await sql`INSERT INTO stock_market_signal_snapshots (signal_date,scope,snapshot_json,captured_at)
    VALUES ('2026-12-07','post',${sql.json(snapshot)},'2026-12-07T12:00:00+08:00')`;
  const before = await get();
  assert.equal(before.statusCode, 200);
  assert.ok(!before.body.includes("不应公开的文本"));
  assert.deepEqual(before.json<FundsPage>().dates, ["2026-12-06"]);
  assert.equal(before.json<FundsPage>().news?.rows[0].outcome, "缺收盘");
  assert.equal(before.json<FundsPage>().news?.context?.dr007, 1.35);
  assert.deepEqual((await get("?news=2026-12-07")).json<FundsPage>().news?.rows, []);
  await sql`INSERT INTO stock_market_signal_snapshots (signal_date,scope,snapshot_json,captured_at)
    VALUES ('2026-12-07','daily',${sql.json(snapshot)},'2026-12-07T20:00:00+08:00')`;
  const one = (await get()).json<FundsPage>().news?.rows[0];
  assert.equal(one?.outcome,"同向");
  assert.equal(one?.flow,10);
  assert.equal((await get("?study=1")).json<FundsPage>().study, null);
  assert.equal((await get("?study=2")).statusCode,400);
  assert.ok(!("study" in before.json<FundsPage>()));
  const history = () => publishedStudyEpisodes("2026-12-05","2026-12-07");
  assert.deepEqual([...(await history())],[{date:"2026-12-06",timely:false,items:[]}]);
  await sql`UPDATE stock_xwlb_days SET analyzed_at='2026-12-06T21:00:01+08:00' WHERE report_date='2026-12-06'`;
  await sql`UPDATE stock_sector_mentions SET created_at='2026-12-06T21:00:00+08:00' WHERE report_date='2026-12-06'`;
  assert.deepEqual((await history())[0],{date:"2026-12-06",timely:true,items:[{name:"验证板块",direction:"利好"}]});
  await sql`UPDATE stock_sector_mentions SET created_at='2026-12-07T01:00:00+08:00' WHERE report_date='2026-12-06'`;
  assert.equal((await history())[0].timely,false);
});
