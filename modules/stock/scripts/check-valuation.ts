import { setTimeout as pause } from "node:timers/promises";
import { benchmark } from "../valuation.ts";
import { csiHistory, summarize, universe } from "../backend/valuation-service.ts";

// Read-only, explicit reproduction. Never called by the test runner or a page.
for (const row of universe) {
  const ref = row.csi;
  if (!ref) continue;
  await pause(2500);
  const result = summarize(await csiHistory(row.code), row.metric, benchmark);
  const same = result?.date === benchmark && result.start === ref.start && result.count === ref.count
    && result.value === ref.value && result.below === ref.below && result.equal === ref.equal;
  console.log(row.code, row.name, same ? "OK" : "历史数据有变化", result);
  if (!same) process.exitCode = 1;
}
