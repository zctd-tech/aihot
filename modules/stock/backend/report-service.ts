import { acquireStockTaskLock } from "./stock-task-lock.ts";
import { sql } from "@aihot/backend/db";
import { currentPublication } from "@aihot/backend/publication/current";
import { addDays, beijingAt, beijingDate, beijingTime, isValidDate } from "@aihot/contracts/time";
import { sanitizeReportStocks } from "./code-validator.ts";
import type { InsightSelection } from "../insights.ts";
import { insightSelection } from "./insight-selection.ts";
import { runStockChatJson } from "./llm.ts";
import { fetchMacroRadar } from "./macro-fetcher.ts";
import { getReportMarketSignals } from "./market-signals-fetcher.ts";
import { buildSlotReportPrompt, SLOT_REPORT_PROMPT_VERSION, SlotReportSchema } from "./prompts.ts";
import { enrichMarketSignalsWithXwlb } from "./resonance-matcher.ts";
import { fetchRiskRadar } from "./risk-radar-fetcher.ts";
import { ensureStandardSectors, STANDARD_SECTORS } from "./sectors-seed.ts";
import { getSectorRanking } from "./sector-service.ts";
import type { ReportConstraints, ReportSlot, StockPick } from "./types.ts";


export class ReportConflictError extends Error {
  readonly code = "conflict";
}

function slotWindowBounds(date: string, slot: ReportSlot): { startSec: number; endSec: number } {
  const prevDay = addDays(date, -1);
  if (slot === "pre") {
    return {
      startSec: Math.floor(beijingAt(prevDay, "15:30").getTime() / 1000),
      endSec: Math.floor(beijingAt(date, "08:35").getTime() / 1000),
    };
  }
  if (slot === "mid") {
    return {
      startSec: Math.floor(beijingAt(date, "08:00").getTime() / 1000),
      endSec: Math.floor(beijingAt(date, "12:05").getTime() / 1000),
    };
  }
  if (slot === "post") {
    return {
      startSec: Math.floor(beijingAt(date, "08:00").getTime() / 1000),
      endSec: Math.floor(beijingAt(date, "15:35").getTime() / 1000),
    };
  }
  // evening: 覆盖全天电报
  return {
    startSec: Math.floor(beijingAt(date, "00:00").getTime() / 1000),
    endSec: beijingAt(addDays(date, 1), "00:00").getTime() / 1000 - 1,
  };
}

/** 生成指定日期与时段的双信号融合报告（新闻联播近 7 天板块主线 + 当前时段财联社电报）。 */
export async function generateSlotReport(
  reportDate: string,
  slot: ReportSlot,
  opts: { constraints?: ReportConstraints; generatedBy?: "schedule" | "admin"; attemptTag?: string } = {},
) {
  if (!isValidDate(reportDate)) throw new Error(`Invalid date: ${reportDate}`);
  const lockKey = `${reportDate}:${slot}`;
  const release = await acquireStockTaskLock(`report:${lockKey}`, () => new ReportConflictError("该时段报告正在生成中，请勿重复提交"));

  try {
    await ensureStandardSectors();
    const isLiveDate = reportDate === beijingDate(Date.now());
    const window = slotWindowBounds(reportDate, slot);
    const { startSec, endSec } = window;
    const broadcastDate = slot === "evening" ? reportDate : addDays(reportDate, -1);
    const latest = new Date(Math.min(Date.now(), endSec * 1000));

    const [abTeles, cTeles, rank7d, rank1d, xwlbRow, marketSignals, macroRadar, riskRadar] = await Promise.all([
      sql<{ ctime: string; level: string; title: string | null; content: string }[]>`
        SELECT ctime, level, title, content
        FROM stock_telegraphs
        WHERE ctime BETWEEN ${startSec} AND ${endSec} AND created_at <= ${latest} AND level IN ('A', 'B')
        ORDER BY ctime DESC
        LIMIT 50
      `,
      sql<{ ctime: string; level: string; title: string | null; content: string }[]>`
        SELECT ctime, level, title, content
        FROM stock_telegraphs
        WHERE ctime BETWEEN ${startSec} AND ${endSec} AND created_at <= ${latest} AND level = 'C'
        ORDER BY ctime DESC
        LIMIT 30
      `,
      getSectorRanking("7d", broadcastDate),
      getSectorRanking("1d", broadcastDate),
      sql<{ summary: string }[]>`
        SELECT summary FROM stock_xwlb_days
        WHERE status = 'done' AND report_date <= ${broadcastDate}::date AND analyzed_at <= ${latest}
        ORDER BY report_date DESC LIMIT 1
      `,
      getReportMarketSignals(reportDate, slot),
      isLiveDate ? fetchMacroRadar({ waitForFresh: false }).catch(() => null) : null,
      isLiveDate ? fetchRiskRadar({ waitForFresh: false }).catch(() => null) : null,
    ]);

    let telegraphs = [...abTeles, ...cTeles];
    if (!telegraphs.length) {
      // 若窗口内尚无电报（例如刚部署或周末），回退取最近 40 条重要电报以保证报告言之有物
      telegraphs = await sql<{ ctime: string; level: string; title: string | null; content: string }[]>`
        SELECT ctime, level, title, content
        FROM stock_telegraphs
        WHERE ctime <= ${endSec} AND created_at <= ${latest}
        ORDER BY CASE level WHEN 'A' THEN 0 WHEN 'B' THEN 1 ELSE 2 END, ctime DESC
        LIMIT 40
      `;
    }

    if (!telegraphs.length && !rank7d.items.length) {
      throw new Error("暂无电报或新闻联播数据，无法生成报告");
    }

    const todayMap = new Map(rank1d.items.map((x) => [x.slug, x.count]));
    const topSectors = rank7d.items.slice(0, 10).map((s) => ({
      name: s.name,
      count7d: s.count,
      todayCount: todayMap.get(s.slug) ?? 0,
      subConcepts: s.topSubConcepts.slice(0, 3),
    }));

    const enrichedSignals = marketSignals?.date === reportDate
      ? enrichMarketSignalsWithXwlb({
          signals: marketSignals,
          allSectors: STANDARD_SECTORS,
          rank7d: rank7d.items,
          rank1d: rank1d.items,
          focusStocks: [],
        })
      : null;

    const selection = await insightSelection(reportDate, slot, window, { at: new Date(), replayed: false, risk: riskRadar });
    const prompt = buildSlotReportPrompt({
      date: reportDate,
      slot,
      topSectors,
      xwlbSummary: xwlbRow[0]?.summary ?? null,
      telegraphs: telegraphs.map((t) => ({
        time: beijingTime(Number(t.ctime) * 1000),
        level: t.level,
        title: t.title,
        content: t.content,
      })),
      marketSignals: enrichedSignals,
      macroRadar,
      riskRadar,
      constraints: opts.constraints,
    });

    const res = await runStockChatJson({
      capability: "stockReport",
      purpose: "stock_slot_report",
      subject: `report:${reportDate}:${slot}`,
      promptVersion: SLOT_REPORT_PROMPT_VERSION,
      system: prompt.system,
      user: prompt.user,
      schema: SlotReportSchema,
      maxTokens: 4200,
      temperature: 0.2,
      attemptTag: opts.attemptTag,
    });

    const stocks = sanitizeReportStocks(res.data.stocks, slot, opts.constraints, riskRadar);

    const [saved] = await sql<{
      id: string;
      report_date: string;
      slot: string;
      summary: string;
      market_mood: string;
      stocks_json: StockPick[];
      constraints_json: ReportConstraints;
      generated_by: string;
      updated_at: Date;
    }[]>`
      INSERT INTO stock_reports (report_date, slot, summary, market_mood, stocks_json, constraints_json, generated_by, updated_at, selection_json)
      VALUES (${reportDate}::date, ${slot}, ${res.data.summary.slice(0, 140)}, ${res.data.market_mood}, ${sql.json(stocks as never)}, ${sql.json((opts.constraints ?? {}) as never)}, ${opts.generatedBy ?? "schedule"}, now(), ${sql.json(selection)})
      ON CONFLICT (report_date, slot) DO UPDATE SET
        summary = EXCLUDED.summary,
        market_mood = EXCLUDED.market_mood,
        stocks_json = EXCLUDED.stocks_json,
        selection_json = EXCLUDED.selection_json,
        constraints_json = EXCLUDED.constraints_json,
        generated_by = EXCLUDED.generated_by,
        updated_at = now()
      RETURNING id, to_char(report_date, 'YYYY-MM-DD') AS report_date, slot, summary, market_mood, stocks_json, constraints_json, generated_by, updated_at
    `;

    return {
      id: Number(saved!.id),
      date: saved!.report_date,
      slot: saved!.slot as ReportSlot,
      summary: saved!.summary,
      marketMood: saved!.market_mood,
      selection,
      stocks: Array.isArray(saved!.stocks_json) ? saved!.stocks_json : [],
      constraints: saved!.constraints_json ?? {},
      generatedBy: saved!.generated_by,
      updatedAt: saved!.updated_at.toISOString(),
    };
  } finally {
    await release();
  }
}

/** 获取「投资洞察」总览页数据：最新或指定日期/时段报告、可用时段、近 30 天历史日期与近 7 天板块 Top5。 */
export async function getOverviewData(opts: { date?: string; slot?: ReportSlot } = {}) {
  await ensureStandardSectors();
  return overview(opts.date && isValidDate(opts.date) ? opts.date : undefined, opts.slot, beijingDate(Date.now()));
}

const overview = currentPublication(async (date: string | undefined, requestedSlot: ReportSlot | undefined, today: string) => {
  const recentDatesRows = await sql<{ d: string }[]>`
    SELECT DISTINCT to_char(report_date, 'YYYY-MM-DD') AS d
    FROM stock_reports
    ORDER BY d DESC
    LIMIT 30
  `;
  const availableDates = recentDatesRows.map((r) => r.d);
  const targetDate = date ?? availableDates[0] ?? today;

  const dayReports = await sql<{
    id: string;
    report_date: string;
    slot: ReportSlot;
    selection_json: InsightSelection | null;
    summary: string;
    market_mood: string;
    stocks_json: StockPick[];
    constraints_json: ReportConstraints;
    generated_by: string;
    updated_at: Date;
  }[]>`
    SELECT id, to_char(report_date, 'YYYY-MM-DD') AS report_date, slot, selection_json, summary, market_mood, stocks_json, constraints_json, generated_by, updated_at
    FROM stock_reports
    WHERE report_date = ${targetDate}::date
    ORDER BY CASE slot WHEN 'evening' THEN 0 WHEN 'post' THEN 1 WHEN 'mid' THEN 2 ELSE 3 END
  `;

  const picked = (requestedSlot ? dayReports.find((r) => r.slot === requestedSlot) : dayReports[0]) ?? null;
  const slot = picked?.slot ?? requestedSlot;
  const broadcastDate = !slot || slot === "evening" ? targetDate : addDays(targetDate, -1);
  const [rank7d, rank30d, rank1d, selection] = await Promise.all([
    getSectorRanking("7d", broadcastDate),
    getSectorRanking("30d", broadcastDate),
    getSectorRanking("1d", broadcastDate),
    picked ? picked.selection_json ?? insightSelection(targetDate, picked.slot, slotWindowBounds(targetDate, picked.slot), {
      at: picked.updated_at, replayed: true,
    }) : null,
  ]);

  return {
    date: targetDate,
    availableDates,
    availableSlots: dayReports.map((r) => r.slot),
    report: picked
      ? {
          id: Number(picked.id),
          selection,
          date: picked.report_date,
          slot: picked.slot,
          summary: picked.summary,
          marketMood: picked.market_mood,
          stocks: Array.isArray(picked.stocks_json) ? picked.stocks_json : [],
          constraints: picked.constraints_json ?? {},
          generatedBy: picked.generated_by,
          updatedAt: picked.updated_at.toISOString(),
        }
      : null,
    topSectors: {
      "7d": rank7d.items.slice(0, 5),
      "30d": rank30d.items.slice(0, 5),
      "1d": rank1d.items.slice(0, 5),
      endDate: rank7d.endDate,
    },
  };
});
