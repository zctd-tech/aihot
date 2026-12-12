import { currentPublication } from "@aihot/backend/publication/current";
import { publishedBoardDays } from "@aihot/backend/publication/stock-broadcast";
import { addDays } from "@aihot/contracts/time";
import type { ValuationPage } from "../valuation.ts";
import type { Edition } from "./broadcast-model.ts";
import { broadcastEditions } from "./broadcast-service.ts";
import type { Point } from "./funds-model.ts";
import { policyDirectory, type Program } from "./policy-history.ts";
import { findClips, makePolicyPage } from "./policy-model.ts";
import { universe, valuationPage } from "./valuation-service.ts";
import { fundsPublication } from "./funds-service.ts";

// Searching or paging the directory does not change the market or the policy trail.
const policy = currentPublication(async (
  editions: Edition[], snapshot: ValuationPage["snapshot"], today: string, directory: Program[] | null,
  sessions: Point[] | undefined, cutoff: string, code?: string,
) => {
  const from = addDays(cutoff, -6);
  const expected = (sessions ?? []).filter(s => s.date > from && s.date <= cutoff).map(s => s.date);
  const boards = await publishedBoardDays(expected);
  return makePolicyPage(editions, { today, snapshot, universe }, directory ?? [], sessions ?? [], boards, cutoff, code);
});

export async function policyPage(date?: string, code?: string, lookup?: { q?: string; issue?: string; offset?: number }) {
  const [editions, valuation, directory, funds] = await Promise.all([
    broadcastEditions(), valuationPage(), policyDirectory.view(), fundsPublication.view(),
  ]);
  const cutoff = date ?? editions.at(-1)?.date;
  if (!cutoff || !editions.some(e => e.date === cutoff)) return null;
  const page = await policy(editions, valuation.snapshot, valuation.today, directory, funds?.sessions, cutoff, code);
  if (!page || !(lookup?.q || lookup?.issue || lookup?.offset)) return page;
  return { ...page, directory: findClips(directory ?? [], cutoff, lookup.q, lookup.issue, lookup.offset) };
}
