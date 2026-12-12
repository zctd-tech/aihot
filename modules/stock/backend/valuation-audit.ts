import { createHash } from "node:crypto";
import { z } from "zod";
import { band, benchmark, toCents, type Reference } from "../valuation.ts";
import { summarize } from "./valuation-service.ts";

type Target = Pick<Reference, "code" | "metric" | "name" | "reference" | "rank">;
type Series = { source: string; coverage: string; points: Map<string, number> };
const dateSchema = z.iso.date();

// Input is a long table of raw daily observations. The screenshot is never a history source.
export function auditValuations(input: string, targets: readonly Target[]) {
  const known = new Map(targets.map((row) => [row.code, row.metric]));
  if (known.size !== targets.length || !targets.length) throw new Error("核验清单无效");
  const lines = input.replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/);
  const delimiter = lines[0].includes("\t") ? "\t" : ",";
  const fields = (line: string) => line.split(delimiter).map((v) => v.trim().replace(/^"([^"]*)"$/, "$1"));
  if (fields(lines[0]).join(",") !== "code,metric,date,value,source,coverage") {
    throw new Error("需要原始日线表 code,metric,date,value,source,coverage");
  }

  const series = new Map<string, Series>();
  for (let n = 1; n < lines.length; n++) {
    if (!lines[n].trim()) continue;
    const [code, metric, date, value, source, coverage, ...other] = fields(lines[n]);
    const fail = (message: string) => { throw new Error(`第 ${n + 1} 行 ${message}`); };
    if (other.length || !known.has(code) || known.get(code) !== metric) fail("指数或主指标不匹配");
    if (!dateSchema.safeParse(date).success) fail("日期无效");
    if (date > benchmark || date <= "2016-11-11") continue;
    if (!source || !["complete", "partial", "candidate"].includes(coverage)) fail("来源或覆盖标记缺失");
    if (!/^-?\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value))) fail("需要未取整的原始数值");
    const s = series.get(code) ?? { source, coverage, points: new Map<string, number>() };
    if (source !== s.source || coverage !== s.coverage) fail("同一指数混用了不同来源或覆盖标记");
    if (s.points.has(date) && s.points.get(date) !== Number(value)) fail("同日记录冲突");
    s.points.set(date, Number(value));
    series.set(code, s);
  }

  const rows = targets.map(({ code, name, metric, reference, rank }) => {
    const history = series.get(code);
    const points = history ? Array.from(history.points, ([date, value]) => ({ date, value })) : [];
    const result = summarize(points, metric, benchmark);
    const actual = result?.date === benchmark ? result : null;
    const sameValue = !!actual && toCents(actual.value) === toCents(reference);
    const sameRank = !!actual && Math.round(actual.rank * 10 + 1e-9) === Math.round(rank * 10);
    const sameBand = !!actual && band(actual.rank) === band(rank);
    const matched = sameValue && sameRank && sameBand;
    const passed = matched && history?.coverage === "complete";
    return { code, name, metric, reference, rank, source: history?.source, coverage: history?.coverage,
      actual, sameValue, sameRank, sameBand, matched, passed };
  });
  const total = rows.length;
  const summary = {
    total, computed: rows.filter((r) => r.actual).length, sameValue: rows.filter((r) => r.sameValue).length,
    sameRank: rows.filter((r) => r.sameRank).length, sameBand: rows.filter((r) => r.sameBand).length,
    matched: rows.filter((r) => r.matched).length, passed: rows.filter((r) => r.passed).length,
  };
  return { benchmark, sha256: createHash("sha256").update(input).digest("hex"), summary, rows };
}
