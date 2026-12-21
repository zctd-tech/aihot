import "../../../tests/setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { buildApp } from "../../../apps/api/src/app.ts";
import { stockServerModule } from "../server.ts";
import { studyPublication } from "../backend/funds-study-service.ts";
import { studyReport, type StudyLedger } from "../backend/funds-study.ts";
import { closeObservation, freezeForPlan, observationFor, paperReview } from "../backend/paper-funds.ts";
import { generateEvidenceFrozenTradePlan } from "../backend/trade-plan-service.ts";
import { fundsPublication } from "../backend/funds-service.ts";
import type { TradingConsoleResponse } from "../web/api.ts";

after(closeDb);
const date = "2026-11-25";
const now = Date.parse("2026-11-25T13:40:00Z");
const board = { name:"白酒", code:"BK0896" };
const candidates = [{ instrument:"SH600519", sectorName:"白酒概念" }];
const ledger: StudyLedger = {
  checked:"2026-11-25T09:45:00.000Z", missed:0,
  sessions:[
    { date:"2026-11-24", close:100, context:{date:"2026-11-23",spread:5,median:4} },
    { date, close:102, context:{date:"2026-11-24",spread:4,median:4} },
  ],
  episodes:[{ date:"2026-11-24",timely:true,items:[{ name:"白酒", direction:"利好", board }] }],
  prices:{ BK0896:{ "2026-11-24":{ close:100, net:1 }, [date]:{ close:104,net:2 } } },
};
const study = studyReport(ledger);
const funds = { checked:ledger.checked, sessions:ledger.sessions, contexts:[{date,dr007:1.4}], derivatives:[], history:[], missed:[] };
const sources = { study, funds };

test("a paper plan has a strict observation cutoff and a unique sector mapping", () => {
  const freeze = (checked:string) => freezeForPlan({study:{...study, checked}, funds},date,date,candidates,now);
  for (const stamp of ["2026-11-25T06:00:00Z","2026-11-25T13:45:00Z","2026-11-26T00:00:00Z"]) {
    assert.equal(freeze(stamp),null);
  }
  assert.equal(freezeForPlan(sources,date,"2026-11-24",candidates,now),null);
  assert.equal(freezeForPlan(sources,"2026-11-26","2026-11-26",candidates,now),null);
  assert.equal(freezeForPlan({study:null,funds},date,date,candidates,now),null);
  const result = freeze(ledger.checked)!;
  assert.equal(result.market?.dr007,1.4);
  assert.equal(observationFor(result,"SH600519")?.code,board.code);
  assert.equal(observationFor(result,"SH600520"),null);
  assert.equal(freezeForPlan({study,funds:{...funds,checked:"2026-11-25T13:48:00Z"}},date,date,candidates,now)?.market,null);
  const ambiguous = { ...study, events:[...study.events,{...study.events[0],code:"BK1111",name:"白酒行业"}] };
  assert.equal(observationFor(closeObservation({study:ambiguous,funds},candidates),"SH600519"),null);
  assert.equal(observationFor(closeObservation(sources,[{instrument:"SH600519",sectorName:"白酒设备"}]),"SH600519"),null);
});

test("post-entry results never enter a snapshot or backfill an unrelated programme", () => {
  const snapshot = freezeForPlan(sources,date,date,candidates,now)!;
  const before = JSON.stringify(snapshot);
  const event = structuredClone(study.events[0]);
  event.entry="2026-11-26";
  event.outcomes[1]={date:"2026-11-27",board:1,index:3,excess:-2};
  const after = { ...study, through:"2026-11-27", events:[event] };
  assert.equal(paperReview(snapshot,date,after)?.followUp[board.code].excess[1],-2);
  assert.equal(JSON.stringify(snapshot),before);
  assert.ok(!before.includes("outcomes") && !before.includes("entry"));
  event.dates=["2026-11-23"];
  assert.deepEqual(paperReview(snapshot,date,after)?.followUp,{});
  assert.equal(paperReview(null,date,after),null);
  assert.equal(paperReview(snapshot,"2026-11-24",after),null);
  const projected = paperReview({...snapshot,secret:"test"},date,after)!;
  assert.equal("secret" in projected.snapshot,false);
});

test("paper-only evidence is hashed, archived, projected to the public console and never grants extra points or places an order",async t=>{
  t.mock.timers.enable({apis:["Date"],now});
  t.mock.method(globalThis,"fetch",async () => { throw new Error("Offline paper fixture"); });
  installModules([stockServerModule]);
  const app=await buildApp();
  t.after(()=>app.close());
  await sql`WITH mv AS (
    INSERT INTO stock_model_versions (model_id,artifact_hash,algorithm,feature_set,role_mode,ensemble_weight,contract_hash)
    VALUES ('ENSEMBLE_FUSION','paper_funds_test','ContinuousRankEnsemble','LGB+XGB+LSTM','ACTIVE',1,'v1') RETURNING id)
    INSERT INTO stock_prediction_ranks (model_version_id,model_id,prediction_date,execution_date,instrument,
      stock_name,rank,score,expected_return,up_prob,downside_quantile,sentiment_score,sector_name,meta_json)
    SELECT id,'ENSEMBLE_FUSION','2026-11-25','2026-11-26','SH600519','测试样本',1,0.91,0.018,0.62,-0.025,0.35,'白酒','{"close":1500}'::jsonb FROM mv`;
  await sql`INSERT INTO stock_reports (report_date,slot,summary,market_mood,stocks_json,constraints_json,generated_by)
    VALUES ('2026-11-25','evening','模拟测试','偏多','[{"code":"600519","name":"测试样本","sector":"白酒"}]'::jsonb,'{}'::jsonb,'schedule')`;
  const make = () => generateEvidenceFrozenTradePlan({businessDate:date,generatedBy:"open-arena"});
  const read = async () => (await app.inject({method:"GET",url:"/api/stock/trading"})).json<TradingConsoleResponse>();
  const old = await make();
  await studyPublication.publish(ledger);
  await fundsPublication.publish(funds);
  const plan=await make();
  assert.notEqual(plan.evidence_hash,old.evidence_hash);
  assert.equal(plan.items_json.length,1);
  assert.ok(plan.items_json[0].signalReasons?.some(r => r.includes("三项符合")));
  const [log]=await sql`SELECT evidence_json->'fundsBoard' AS board FROM stock_decision_logs WHERE plan_id=${plan.plan_id}`;
  assert.equal(log.board.code,board.code);
  assert.deepEqual(plan.risk_audit_json.signalEvaluations,old.risk_audit_json.signalEvaluations);
  assert.deepEqual(plan.items_json.map(p=>p.action),old.items_json.map(p=>p.action));
  const [row]=await sql`SELECT evidence_json->'fundsObservation' AS snapshot FROM stock_trade_plans WHERE plan_id=${plan.plan_id}`;
  assert.equal(row.snapshot.boards[0].confirmed,true);
  assert.deepEqual(row.snapshot.boards[0].instruments,["SH600519"]);
  assert.equal(row.snapshot.boards[0].outcomes,undefined);
  const consoleData=await read();
  assert.equal(consoleData.fundsPreview?.date,date);
  assert.equal(consoleData.plans.find(p=>p.planId===old.plan_id)?.fundsReview,null);
  const item=consoleData.plans.find(p=>p.planId===plan.plan_id)!;
  assert.deepEqual(item.fundsReview?.snapshot,row.snapshot);
  assert.equal(item.fundsReview?.followUp[board.code].excess[1],"pending");
  assert.equal(consoleData.orderAttempts.length,0);
  const newer=structuredClone(ledger);
  newer.checked="2026-11-27T09:45:00.000Z";
  for(const [date,close] of [["2026-11-26",200],["2026-11-27",210]] as const){
    newer.sessions.push({date,close:100,context:null});
    newer.prices.BK0896[date]={close,net:1};
  }
  await studyPublication.publish(newer);
  const reviewed=(await read()).plans.find(p=>p.planId===plan.plan_id)!;
  assert.deepEqual(reviewed.fundsReview?.snapshot,row.snapshot);
  assert.equal(reviewed.evidenceHash,plan.evidence_hash);
  assert.ok(Math.abs(Number(reviewed.fundsReview?.followUp[board.code].excess[1])-5)<1e-8);
  const prior = process.env.STOCK_EXECUTION_MODE;
  try {
    process.env.STOCK_EXECUTION_MODE="live";
    const outside=await read();
    assert.equal(outside.fundsPreview,null);
    assert.ok(outside.plans.every(p=>p.fundsReview==null));
  } finally {
    if (prior==null) delete process.env.STOCK_EXECUTION_MODE;
    else process.env.STOCK_EXECUTION_MODE=prior;
  }
});
