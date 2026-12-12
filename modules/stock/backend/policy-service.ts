import { publishedBoardDays } from "@aihot/backend/publication/stock-broadcast";
import { addDays } from "@aihot/contracts/time";
import { broadcastEditions } from "./broadcast-service.ts";
import { policyDirectory } from "./policy-history.ts";
import { makePolicyPage } from "./policy-model.ts";
import { valuationPage } from "./valuation-service.ts";
import { fundsPublication } from "./funds-service.ts";

export async function policyPage(date?: string, code?: string, lookup?: { q?: string; issue?: string; offset?: number }) {
  const [editions, valuation, directory, funds] = await Promise.all([
    broadcastEditions(), valuationPage(), policyDirectory.read(), fundsPublication.read(),
  ]);
  const cutoff = date ?? editions.at(-1)?.date;
  if (!cutoff || !editions.some((e) => e.date === cutoff)) return null;
  const sessions = funds?.sessions ?? [];
  const from = addDays(cutoff, -6);
  const expected = sessions.filter((s) => s.date > from && s.date <= cutoff).map((s) => s.date);
  const boards = await publishedBoardDays(expected);
  return makePolicyPage(editions, valuation, directory ?? [], sessions, boards, cutoff, code, lookup);
}
