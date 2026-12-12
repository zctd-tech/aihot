import assert from "node:assert/strict";
import { after, test } from "node:test";
import { addDays, beijingAt, beijingDate } from "@aihot/contracts/time";
import { closeDb, sql } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import type { MarketMention } from "@aihot/backend/publication/stock-events";
import { buildApp } from "../../../apps/api/src/app.ts";
import { stockServerModule } from "../server.ts";
import { type EventPage } from "../events.ts";
import { makeEventPage } from "../backend/events.ts";
import { decodeCloses, eventPrices, reconcileCandles, requiredEventPrices } from "../backend/event-prices.ts";
import { fundsPublication } from "../backend/funds-service.ts";
import { ensureStandardSectors } from "../backend/sectors-seed.ts";
import { decodeHistory } from "../backend/funds-study-service.ts";
import { type Bars } from "../backend/funds-study.ts";

after(closeDb);

const mention: MarketMention = {
  date: "2026-12-06", title: "风电政策发布", seq: 3, wire: null, observed: 500, timely: true,
  name: "风电设备", slug: "wind", direction: "利好", excerpt: "新增100兆瓦",
  stocks: [{ code: "601615", name: "明阳智能" }],
};
const sessions = ["04","07","08","09","10","11"].map((d,i) => ({ date: "2026-12-" + d, close: 100+i }));
const bars: Bars = Object.fromEntries(sessions.map((d,i) => [d.date, { close: 100+i*2, net: -i }]));
const prices = { checked: "2026-12-11T09:00:00.000Z", through: "2026-12-11", stocks: { "601615": { name: "明阳智能", bars } } };
const input = {
  today: "2026-12-12", mentions: [mention], sessions, prices, study: null,
  boards: sessions.slice(1).map(d => ({ day:d.date, boards: { 风电设备: { mainNetYi: 3, changePct: 0.5 } } })),
};

test("the event score counts each story once and cannot see later news, backfills, or future prices", () => {
  const second = { ...mention, slug: "wind2", name: "风电", stocks: [] };
  const older = { ...mention, date: "2026-12-05", observed: 410 };
  const delayed = { ...mention, date: "2026-12-04", observed: 420, timely: false };
  const later = { ...mention, date: "2026-12-07", observed: 610 };
  const query = { date: mention.date, seq: 3 };
  const before = makeEventPage({ ...input, prices: null, sessions: [], boards: [],
    mentions: [mention, second, older, { ...second, date: older.date, observed: older.observed }] }, query);
  const after = makeEventPage({ ...input, mentions: [mention, second, older, delayed, later,
    { ...older, seq: 8, observed: 550 }] }, query);
  assert.equal(before.items.length, 2);
  assert.deepEqual(before.detail?.parts, after.detail?.parts);
  assert.equal(after.detail?.score, 80);
  assert.equal(after.detail?.boards[0].recent, 2);
  assert.ok(after.detail?.boards[0].related.some(r => r.date === later.date));
  assert.equal(before.detail?.base, null);
  assert.equal(before.detail?.observed, false);
  assert.equal(makeEventPage({ ...input, mentions: [delayed] }).stats.length, 0);
});

test("weekend event uses Friday close and fixed sessions, with separate board/stock flows and unsigned effect size", () => {
  const page = makeEventPage(input);
  const item = page.detail!;
  assert.equal(item.base, "2026-12-04");
  assert.deepEqual(item.horizons.map(h => h?.date), ["2026-12-07","2026-12-09","2026-12-11"]);
  const s = item.boards[0];
  assert.equal(s.board.net, 3);
  assert.equal(s.stocks[0].net, -1);
  assert.equal(item.observed, true);
  assert.ok(Math.abs(s.stocks[0].changes[1]!.excess - 3) < 1e-8);
  assert.ok(Math.abs(page.stats[0].terms[2].mean! - 5) < 1e-8);
  const broken = structuredClone(input);
  delete broken.prices.stocks["601615"].bars["2026-12-08"];
  const result = makeEventPage(broken);
  assert.deepEqual(result.detail!.boards[0].stocks[0].changes.map(Boolean), [true,false,false]);
  assert.deepEqual(result.stats[0].terms.map(t => t.count), [1,0,0]);
  const early = makeEventPage({ ...input, sessions: sessions.slice(0,2) });
  assert.deepEqual(early.detail!.horizons.slice(1), [null,null]);
  const noNet = structuredClone(input);
  noNet.prices.stocks["601615"].bars["2026-12-07"].net = null;
  assert.equal(makeEventPage(noNet, { verified: true }).detail, null);
  assert.ok(makeEventPage(noNet).detail!.boards[0].stocks[0].changes[0]);
});

test("a conflicting company name or incomplete group never contributes a partial event to the statistics", () => {
  const mismatch = structuredClone(input);
  mismatch.prices.stocks["601615"].name = "另一家公司";
  const stock = makeEventPage(mismatch).detail!.boards[0].stocks[0];
  assert.equal(stock.mismatch, "另一家公司");
  assert.equal(stock.net, null);
  assert.deepEqual(stock.changes, [null,null,null]);
  const mixed = { ...mention, stocks: [...mention.stocks, { code:"600001", name:"缺数样本" }] };
  assert.equal(makeEventPage({ ...input, mentions: [mixed] }).stats[0].terms[0].count, 0);
  const negative = structuredClone(input);
  negative.prices.stocks["601615"].bars["2026-12-07"].close = 99;
  assert.ok(Math.abs(makeEventPage(negative).stats[0].terms[0].mean! - 2) < 1e-8);
});

test("the collector requests only completed windows and validates tickers, flows, dividends and missing trades", () => {
  assert.equal(requiredEventPrices([mention],sessions.slice(0,1)).size, 0);
  const selected = requiredEventPrices([mention, mention],sessions).get("601615")!;
  assert.deepEqual([...selected.first], ["2026-12-07"]);
  assert.equal(selected.days.size, 6);
  const raw = { qt: { sh601615: ["1","明阳智能","601615"] },
    day: [["2026-12-04","10","11","12","9","100",{ FHcontent:"10派1元" }],
      ["2026-12-07","10","11","12","9","0"],["2026-12-12","10","11","12","9","50"]] };
  assert.deepEqual(decodeCloses(raw, "sh601615", "2026-12-11").bars, { "2026-12-04": { close:11, net:null } });
  assert.throws(() => decodeCloses({ ...raw, qt:{ sh601615: ["1","甲","600000"] } }, "sh601615", "2026-12-11"));
  const ticker = { code:"601615", name:"明阳智能" };
  const flow = decodeHistory({ data: { ...ticker, klines: [
    "2026-12-04,100000000,0,0,90000000,10000000,10,1","2026-12-07,100000000,0,0,0,0,11,1",
  ] } }, ticker, "2026-12-07");
  assert.equal(flow["2026-12-04"].net, 1);
  assert.equal(flow["2026-12-07"].net, null);
});

test("public API binds a published segment and company notice to their own evidence and dates only", async t => {
  installModules([stockServerModule]);
  const app = await buildApp();
  t.after(() => app.close());
  const get = (q: string) => app.inject({ method:"GET", url:"/api/stock/events" + q });
  for (const q of ["?date=2026-02-31","?seq=1","?seq=1&date=2026-12-10&wire=2","?wire=-5","?source=x","?verified=2"]) {
    assert.equal((await get(q)).statusCode, 400);
  }
  assert.equal((await get("")).json<EventPage>().detail, null);
  const day = addDays(beijingDate(Date.now()), -6);
  const at = beijingAt(day, "20:20");
  const anchor = beijingAt(day, "13:00");
  await ensureStandardSectors();
  await sql`INSERT INTO stock_xwlb_days(report_date,status,source_mode,analyzed_at,stocks_json)
    VALUES (${day},'done','auto',${at},'[{"code":"601615","name":"明阳智能","sector":"风电设备","logic":"内部说明"},
      {"code":"600999","name":"无关公司","sector":"其他"}]'::jsonb),
      (${addDays(day,1)},'analyzing','auto',null,'[]'::jsonb)`;
  await sql`INSERT INTO stock_xwlb_items(report_date,seq,title,body,created_at)
    SELECT report_date,1,'风电平台','新增100兆瓦，未公开全文',${at} FROM stock_xwlb_days`;
  await sql`INSERT INTO stock_sector_mentions(report_date,xwlb_item_id,sector_slug,sub_concepts,direction,excerpt,created_at)
    SELECT report_date,id,(SELECT slug FROM stock_sectors WHERE name='风电设备'),
      '[]'::jsonb,'利好','新增100兆瓦。',${at} FROM stock_xwlb_items`;
  for (const [sector, clock] of [["风电设备","12:00"],["光伏设备","14:00"]]) {
    const [model] = await sql`INSERT INTO stock_model_versions(model_id,artifact_hash,algorithm,feature_set,role_mode,ensemble_weight,contract_hash)
      VALUES ('ENSEMBLE_FUSION',${clock},'Test','Test','ACTIVE',1,'test') RETURNING id`;
    await sql`INSERT INTO stock_prediction_ranks(model_version_id,model_id,prediction_date,execution_date,instrument,stock_name,rank,score,sector_name,created_at)
      VALUES (${model.id},'ENSEMBLE_FUSION',${day},${addDays(day,1)},'SH601615','明阳智能',1,1,${sector},${beijingAt(day,clock)})`;
  }
  await sql`INSERT INTO stock_telegraphs(id,ctime,title,content,created_at)
    VALUES (101,${anchor.getTime()/1000},'明阳智能：新项目','明阳智能(601615.SH)不应返回全文',${anchor}),
      (102,${anchor.getTime()/1000},'明阳智能：错误代码','明阳智能(601615.SZ)',${anchor})`;
  const response = await get("?date=" + day + "&seq=1");
  assert.equal(response.statusCode, 200);
  assert.doesNotMatch(response.body, /内部说明|全文|无关公司|错误代码/);
  const page = response.json<EventPage>();
  assert.equal(page.items.length, 2);
  assert.equal(page.detail?.boards[0].excerpt,"新增100兆瓦");
  assert.equal(page.detail?.timely,true);
  assert.deepEqual(page.detail?.stocks,["明阳智能 601615"]);
  assert.deepEqual((await get("?wire=101")).json<EventPage>().detail?.sectors,["风电设备"]);
  assert.equal((await get("?date=" + addDays(day,1))).json<EventPage>().detail,null);
  assert.equal(await eventPrices.read(),null);
  assert.equal(await fundsPublication.read(),null);
  // A write in an older transaction must invalidate the projection even if a newer one committed first.
  await sql.begin(async tx => {
    await tx`UPDATE stock_telegraphs SET title='明阳智能：项目更正' WHERE id=101`;
    await sql`UPDATE stock_telegraphs SET title='更正：错误代码' WHERE id=102`;
    assert.equal((await get("?wire=101")).json<EventPage>().detail?.title, "明阳智能：新项目");
  });
  assert.equal((await get("?wire=101")).json<EventPage>().detail?.title, "明阳智能：项目更正");
  await eventPrices.publish(prices);
  assert.equal((await get("")).json<EventPage>().checked, prices.checked);
  const changed = { ...prices, checked: "2026-12-11T10:00:00.000Z" };
  await eventPrices.publish(changed);
  assert.equal((await get("")).json<EventPage>().checked, changed.checked);
  const editable = (await eventPrices.read())!;
  editable.stocks["601615"].name = "未发布";
  assert.equal((await eventPrices.view())?.stocks["601615"].name, "明阳智能");
  await sql`UPDATE stock_sectors SET enabled=false WHERE name='风电设备'`;
  assert.deepEqual((await get("")).json<EventPage>().items, []);
});

test("untagged candles require the right ticker, closing date, time, price and volume and never supply flow", () => {
  const day = "2026-12-11";
  const fields = Array<string>(32).fill("");
  fields[0] = "明阳智能";
  fields[3] = "7.2";
  fields[8] = "123456";
  fields[30] = day;
  fields[31] = "15:30:12";
  const quote = 'var hq_str_sh601615="' + fields.join(",") + '";';
  const row = { day, close: "7.200", volume: "123456" };
  assert.deepEqual(reconcileCandles("sh601615", day, quote, [row]).bars[day], { close: 7.2, net: null });
  assert.throws(() => reconcileCandles("sh601616", day, quote, [row]));
  assert.throws(() => reconcileCandles("sh601615", day, quote.replace("15:30","14:30"), [row]));
  for (const change of [{day:"2026-12-10"},{close:"7.3"},{volume:"123457"}]) {
    assert.throws(() => reconcileCandles("sh601615", day, quote, [{ ...row, ...change }]));
  }
});
