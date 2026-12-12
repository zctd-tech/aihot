import { z } from "zod";
import type { Horizon } from "./funds-study.ts";

const day = z.iso.date();
const num = z.number().nullable();
const boardSchema = z.object({
  code: z.string().regex(/^BK\d{4,6}$/), name: z.string(), dates: z.array(day).min(1),
  direction: z.enum(["利好", "承压"]), netYi: num, relative: num,
  aligned: z.boolean().nullable(), confirmed: z.boolean().nullable(),
  instruments: z.array(z.string()),
});
export const snapshotSchema = z.object({
  version: z.literal(1), date: day, checked: z.iso.datetime(),
  environment: z.object({ date: day, spread: z.number(), median: z.number() }).nullable(),
  market: z.object({
    checked: z.iso.datetime(), peRank: num, dr007: num, etfRate: num, breadth: num, turnoverGap: num, pcr: num,
  }).nullable(),
  boards: z.array(boardSchema),
});
export type PaperFunds = z.infer<typeof snapshotSchema>;
export type PaperReview = {
  snapshot: PaperFunds;
  followUp: Record<string, { entry: string | null; excess: Record<Horizon, number | "pending" | "missing"> }>;
};
