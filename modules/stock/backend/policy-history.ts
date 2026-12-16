import { decodeHTML } from "entities";
import { directFetch } from "@aihot/backend/lib/direct-fetch";
import { z } from "zod";
import { moduleSnapshot } from "@aihot/backend/publication/module-snapshot";
import { addDays, beijingDate, beijingTime, isValidDate } from "@aihot/contracts/time";

const clip = z.object({
  seq: z.number().int().positive(), title: z.string().min(1).max(360),
  url: z.string().regex(/^https:\/\/tv\.cctv\.com\/\d{4}\/\d{2}\/\d{2}\/VIDE[\da-zA-Z]+\.shtml$/),
  seconds: z.number().int().positive().max(7200).nullable(),
});
const series = z.array(z.object({ date: z.iso.date(), clips: z.array(clip).min(1) }));
export type Program = z.infer<typeof series>[number];
export const policyDirectory = moduleSnapshot<Program[]>("stock-policy-directory", (input) => series.parse(input));

// One listing per day. Do not infer the duration of an item within a news brief.
export function parseProgram(html: string, date: string): Program | null {
  if (!isValidDate(date)) return null;
  const seen = new Set<string>();
  const clips: Program["clips"] = [];
  let verified = false;
  for (const item of html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const m = item[1].match(/href="(https:\/\/tv\.cctv\.com\/\d{4}\/\d{2}\/\d{2}\/VIDE[\da-zA-Z]+\.shtml)"[^>]*title="([^"]+)"/);
    if (!m || seen.has(m[1])) continue;
    const title = decodeHTML(m[2]).trim();
    seen.add(m[1]);
    if (title.startsWith("《新闻联播》")) {
      verified ||= title.includes(date.replaceAll("-", ""));
      continue;
    }
    const duration = item[1].match(/<span[^>]*>\s*(\d{2}):([0-5]\d):([0-5]\d)\s*<\/span>/);
    const seconds = duration ? +duration[1] * 3600 + +duration[2] * 60 + +duration[3] : null;
    clips.push({ seq: clips.length + 1, title: title.replace(/^\[视频\]\s*/, ""), url: m[1], seconds: seconds || null });
  }
  if (!verified || !clips.length) return null;
  return { date, clips };
}

export async function refreshPolicyHistory() {
  const now = new Date();
  const today = beijingDate(now);
  const end = beijingTime(now) < "20:00" ? addDays(today, -1) : today;
  const days = new Map((await policyDirectory.read() ?? []).map((p) => [p.date, p]));
  let updated = 0;
  for (let i = 0; i < 7; i++) {
    const date = addDays(end, -i);
    if (i && days.has(date)) continue;
    try {
      const url = "https://tv.cctv.com/lm/xwlb/day/" + date.replaceAll("-", "") + ".shtml";
      const response = await directFetch(url, { signal: AbortSignal.timeout(14000) });
      if (response.status === 429 || response.status === 403) break;
      if (!response.ok) continue;
      const program = parseProgram(await response.text(), date);
      if (program && program.clips.length >= (days.get(date)?.clips.length ?? 0)) {
        days.set(date, program);
        updated++;
      }
    } catch (error) {
      console.warn("[stock/policy] unavailable", date, error instanceof Error ? error.message : "");
    }
  }
  if (updated) {
    const start = addDays(end, -729);
    await policyDirectory.publish([...days.values()].filter((p) => p.date >= start).sort((a, b) => a.date.localeCompare(b.date)));
  }
  return { updated };
}
