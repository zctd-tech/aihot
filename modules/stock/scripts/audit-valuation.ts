import { readFile } from "node:fs/promises";
import { auditValuations } from "../backend/valuation-audit.ts";
import { universe } from "../backend/valuation-service.ts";

// Offline only. Never writes to the published valuation snapshot.
const path = process.argv[2];
if (!path) throw new Error("用法 node modules/stock/scripts/audit-valuation.ts history.csv");
const report = auditValuations(await readFile(path, "utf8"), universe);
console.log(JSON.stringify(report, null, 2));
if (report.summary.total !== 80 || report.summary.passed !== 80) process.exitCode = 1;
