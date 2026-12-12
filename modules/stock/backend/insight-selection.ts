import { publishedInsightInputs, type PolicySignal, type RankedStock } from "@aihot/backend/publication/stock-insights";
import { addDays, beijingAt, beijingDate } from "@aihot/contracts/time";
import { relatedCodes } from "../broadcast.ts";
import type { Snapshot } from "../valuation.ts";
import { universe, valuationPage } from "./valuation-service.ts";
import type { Study } from "../funds-study.ts";
import { publishedStudy } from "./funds-study-service.ts";
import type { ReportSlot, RiskRadarSnapshot } from "./types.ts";
import { boardFor } from "./paper-funds.ts";
import type { InsightPick, InsightSelection } from "../insights.ts";
import { hasRiskName, isLegacyBseCode, marketFromCode } from "./code-validator.ts";

type Inputs = {
  ranks: RankedStock[];
  policies: PolicySignal[];
  valuations?: Snapshot | null;
  study?: Study | null;
  cutoff?: Date;
  riskLevels?: Record<string, string>;
  market?: { boards: Record<string, NonNullable<InsightPick["board"]>>; hot: Record<string, string> };
};

function indexContext({ valuations, cutoff }: Inputs, sector: string) {
  if (!valuations || !cutoff || Date.parse(valuations.checked) > cutoff.getTime()) return;
  const date = beijingDate(cutoff.getTime());
  return relatedCodes([sector]).flatMap(code => {
    const v = valuations.readings[code];
    const index = universe.find(item => item.code === code);
    if (!index || !v || v.date > date || v.date < addDays(date, -7) || valuations.missed.includes(code)) return [];
    return [{ code, name: index.name, date: v.date, metric: index.metric, rank: v.rank }];
  });
}

function firstClose({ study, cutoff }: Inputs, hit: PolicySignal): InsightPick["confirmation"] {
  if (!study || !cutoff || Date.parse(study.checked) > cutoff.getTime()) return;
  const rows = study.events.filter(e => e.dates.includes(hit.date) && e.confirmation && e.confirmation > hit.date
    && beijingAt(e.confirmation, "15:00").getTime() <= Date.parse(study.checked));
  const code = boardFor(hit.sector, rows);
  const event = rows.find(e => e.code === code);
  if (!event?.confirmation || event.direction !== "利好" || event.confirmed == null
      || event.flow == null || event.relative == null) return;
  return { name: event.name, date: event.confirmation, netYi: event.flow, relative: event.relative, confirmed: event.confirmed };
}

export function selectInsights(input: Inputs): InsightPick[] {
  const items: InsightPick[] = [];
  for (const row of input.ranks) {
    if (!marketFromCode(row.code) || isLegacyBseCode(row.code) || !row.name.trim() || !row.sector.trim()) continue;
    const risk = row.risk;
    if (risk?.isSt || risk?.isDelisted || risk?.isStale || risk?.riskOnlyVeto || (risk?.recentLimitDowns10d ?? 0) > 2
      || hasRiskName(row.name) || ["CRITICAL", "HIGH"].includes(input.riskLevels?.[row.code] ?? "")) continue;

    const mentions = input.policies.filter(p => p.sector === row.sector);
    const hit = mentions.filter(p => p.direction === "利好" && p.excerpt.trim())
      .sort((a, b) => b.date.localeCompare(a.date))[0];
    if (!hit || mentions.some(p => p.date >= hit.date && p.direction !== "利好")) continue;

    const quote = input.market?.boards?.[row.sector];
    const board = quote && Number.isFinite(quote.changePct) && Number.isFinite(quote.mainNetYi)
      ? { changePct: quote.changePct, mainNetYi: quote.mainNetYi } : undefined;
    const headlineRisk = /减持|预亏|亏损|下滑|下降|立案|处罚|诉讼|退市|停牌|违约|风险提示|终止/.test(row.headline?.title ?? "");
    const reason = input.market?.hot?.[row.code];
    const hot = typeof reason === "string" ? reason.trim().slice(0, 80) : undefined;
    const confirmation = firstClose(input, hit);
    const aligned = board && board.mainNetYi > 0 && board.changePct > 0;
    const conflict = headlineRisk || confirmation?.confirmed === false || (board && (board.mainNetYi < 0 || board.changePct < 0));
    items.push({
      code: row.code, name: row.name, sector: row.sector, rank: row.rank, board, hot, headline: row.headline ?? undefined,
      confirmation, headlineRisk, indices: indexContext(input, row.sector),
      status: !conflict && (confirmation?.confirmed || aligned || hot || row.headline) ? "优先研究" : "待验证",
      policy: { date: hit.date, seq: hit.seq, excerpt: hit.excerpt },
    });
  }
  items.sort((a, b) => Number(a.status === "待验证") - Number(b.status === "待验证")
    || Number(!!b.confirmation?.confirmed) - Number(!!a.confirmation?.confirmed)
    || Number(!!b.headline) - Number(!!a.headline) || Number(!!b.hot) - Number(!!a.hot) || a.rank - b.rank || a.code.localeCompare(b.code));
  const leaders = [...Map.groupBy(items, i => i.sector).values()].map(group => group[0]);
  return [...leaders.filter(i => i.status === "优先研究").slice(0, 3),
    ...leaders.filter(i => i.status === "待验证")];
}

export async function insightSelection(
  date: string, slot: ReportSlot, window: { startSec: number; endSec: number },
  opts: { at: Date; replayed: boolean; risk?: RiskRadarSnapshot | null },
): Promise<InsightSelection> {
  const cutoff = new Date(Math.min(opts.at.getTime(), window.endSec * 1000));
  // Older reports can only be reconstructed from dated rows, never from rolling files or today's radar.
  const [input, study, valuations] = await Promise.all([
    publishedInsightInputs(date, slot, window.startSec, cutoff),
    opts.replayed ? null : publishedStudy().catch(() => null),
    opts.replayed ? null : valuationPage().then(v => v.snapshot).catch(() => null),
  ]);
  const radar = opts.risk?.date === date && Date.parse(opts.risk.updatedAt) <= cutoff.getTime() ? opts.risk : null;
  const riskLevels = radar && Object.fromEntries(Object.entries(radar.riskByCode).map(([code, value]) => [code, value.level]));
  return {
    cutoff: cutoff.toISOString(), replayed: opts.replayed, rankDate: input.ranks[0]?.date ?? null,
    radar: !radar ? "缺失" : radar.degraded ? "部分" : "已核对",
    items: selectInsights({ ...input, cutoff, study, valuations, riskLevels: riskLevels ?? undefined }),
  };
}
