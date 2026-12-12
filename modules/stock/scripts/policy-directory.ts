// Import local official CCTV listings named YYYYMMDD.html. Never modifies daily analysis or model queues.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { beijingDate } from "@aihot/contracts/time";
import { parseProgram, policyDirectory } from "../backend/policy-history.ts";

const dir = process.argv[2];
if (!dir) throw new Error("Expected a directory containing YYYYMMDD.html");
const days = new Map((await policyDirectory.read() ?? []).map((p) => [p.date, p]));
const rejected: string[] = [];
const today = beijingDate(Date.now());
for (const file of (await readdir(dir)).sort()) {
  if (!/^\d{8}\.html$/.test(file)) continue;
  const date = file.slice(0, 4) + "-" + file.slice(4, 6) + "-" + file.slice(6, 8);
  const program = parseProgram(await readFile(join(dir, file), "utf8"), date);
  if (program && date <= today && program.clips.length >= (days.get(date)?.clips.length ?? 0)) days.set(date, program);
  else rejected.push(file);
}
if (!days.size) throw new Error("No verified CCTV listings");
const archive = [...days.values()].sort((a,b) => a.date.localeCompare(b.date));
await policyDirectory.publish(archive);
console.log({ dates: archive.length, first: archive[0].date, last: archive.at(-1)?.date,
  clips: archive.reduce((n, p) => n + p.clips.length, 0), rejected });
