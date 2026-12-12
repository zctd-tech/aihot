import assert from "node:assert/strict";
import test from "node:test";
import { auditValuations } from "../backend/valuation-audit.ts";

const target = { code: "000001", name: "示例", metric: "PE" as const, reference: 7.12, rank: 49.5 };
const header = "code,metric,date,value,source,coverage";
const history = Array.from({ length: 100 }, (_, i) => {
  const date = new Date(Date.UTC(2026, 10, 11 - i)).toISOString().slice(0, 10);
  return `000001,PE,${date},${i === 0 ? 7.121 : i < 50 ? 6 : 8},test,complete`;
});
const csv = [header, ...history].join("\n");

test("strict audit keeps missing indices in the denominator and recomputes without reading target values", () => {
  const reports = auditValuations(csv, [target, { ...target, code: "000002" }]);
  assert.deepEqual(reports.summary, { total: 2, computed: 1, sameValue: 1, sameRank: 1, sameBand: 1, matched: 1, passed: 1 });
  const changed = auditValuations(csv, [{ ...target, reference: 7.13, rank: 49.6 }]);
  assert.deepEqual(changed.rows[0].actual, reports.rows[0].actual);
  assert.equal(changed.summary.sameBand, 1);
  assert.equal(changed.summary.passed, 0);
  assert.equal(auditValuations(csv.replaceAll(",PE,", ",DY,"), [{ ...target, metric: "DY", rank: 50.5 }]).summary.passed, 1);
});

test("strict audit does not fill dates from earlier observations or accept partial or candidate series", () => {
  const report = (table: string) => auditValuations(table, [target]).summary;
  assert.equal(report([header, ...history.slice(1)].join("\n")).computed, 0);
  assert.equal(report([header, history[0]].join("\n")).passed, 0);
  assert.equal(report(csv.replaceAll(",complete", ",partial")).passed, 0);
  assert.equal(report(csv.replaceAll(",complete", ",candidate")).passed, 0);
  assert.equal(report([csv, history[0], history[0].replace("2026-11-11", "2026-11-12")].join("\n")).passed, 1);
  assert.throws(() => report([csv, history[0].replace("7.121", "8")].join("\n")), /冲突/);
  assert.throws(() => report(csv.replace("test", "second-source")), /混用/);
  assert.throws(() => report(csv.replace("PE", "PB")), /不匹配/);
  assert.throws(() => report("指数,分位\n000001,49.5"), /原始日线/);
});
