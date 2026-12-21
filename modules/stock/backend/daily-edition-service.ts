import { isConfirmedTradingDay } from "./trading-calendar.ts";
import { acquireStockTaskLock } from "./stock-task-lock.ts";
import { sql } from "@aihot/backend/db";
import { addDays, beijingAt, beijingDate, beijingTime, isValidDate } from "@aihot/contracts/time";
import { computeDailyQuantBaseline } from "./daily-divergence.ts";
import { fetchIndices } from "./indices-fetcher.ts";
import { runStockChatJson } from "./llm.ts";
import { fetchMacroRadar } from "./macro-fetcher.ts";
import { getReportMarketSignals } from "./market-signals-fetcher.ts";
import { buildDailyEditionPrompt, DAILY_EDITION_PROMPT_VERSION, DailyEditionSchema } from "./prompts.ts";
import { enrichMarketSignalsWithXwlb } from "./resonance-matcher.ts";
import { fetchRiskRadar } from "./risk-radar-fetcher.ts";
import { ensureStandardSectors, STANDARD_SECTORS } from "./sectors-seed.ts";
import { getSectorRanking } from "./sector-service.ts";
import type {
  DailyEditionContent,
  DailyEditionNavItem,
  DailyMarketSnapshot,
  DailySectorDivergenceRow,
  DivergenceDirection,
  ReportSlot,
  StockDailyEditionDetail,
  StockPick,
  WindDirection,
} from "./types.ts";


export class DailyEditionConflictError extends Error {
  readonly code = "conflict";
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(n)));
}

function estimateReadingMinutes(content: DailyEditionContent): number {
  const chunks = [
    content.title,
    content.subtitle,
    content.leadParagraph,
    content.crossDay.summary,
    ...content.crossDay.prevChecks.map((c) => `${c.prediction}${c.actual}${c.comment}`),
    ...content.crossDay.themeTrajectories.map((t) => `${t.theme}${t.evolution}`),
    content.marketWind.summary,
    content.marketWind.analysis,
    content.xwlbDivergence.summary,
    content.xwlbDivergence.attribution,
    content.xwlbDivergence.expectationGap,
    content.horizons.shortTerm.summary,
    content.horizons.mediumTerm.summary,
    content.horizons.longTerm.summary,
    ...content.keyEvents.map((e) => `${e.title}${e.impact}`),
  ];
  const chars = chunks.join("").length;
  return Math.max(2, Math.min(12, Math.ceil(chars / 420)));
}

/** 生成（或重算）指定日期的完整《股市复盘 · 日报》。 */
export async function generateDailyEdition(
  reportDate: string,
  opts: { generatedBy?: "schedule" | "admin"; attemptTag?: string } = {},
): Promise<StockDailyEditionDetail> {
  if (!isValidDate(reportDate)) throw new Error(`Invalid reportDate: ${reportDate}`);
  if (!(await isConfirmedTradingDay(reportDate))) throw new Error("股市日报只为已确认的交易日出刊");
  const release = await acquireStockTaskLock(`daily:${reportDate}`, () => new DailyEditionConflictError(`${reportDate} 股市复盘日报正在生成中，请勿重复提交`));

  try {
    await ensureStandardSectors();
    const todayStr = beijingDate(Date.now());
    const isLiveDate = reportDate === todayStr;
    const startSec = Math.floor(beijingAt(reportDate, "00:00").getTime() / 1000);
    const endSec = beijingAt(addDays(reportDate, 1), "00:00").getTime() / 1000 - 1;

    const [
      liveIndices,
      rawSignals,
      macroRadar,
      riskRadar,
      slotRows,
      xwlbRows,
      rank1d,
      rank7d,
      rank30d,
      recentEditionRows,
      fallbackXwlbRows,
      fallbackReportRows,
      abTeles,
      savedSnapshotRows,
    ] = await Promise.all([
      isLiveDate ? fetchIndices().catch(() => []) : Promise.resolve([]),
      getReportMarketSignals(reportDate, "daily"),
      isLiveDate ? fetchMacroRadar({ waitForFresh: false }).catch(() => null) : Promise.resolve(null),
      isLiveDate ? fetchRiskRadar({ waitForFresh: false }).catch(() => null) : Promise.resolve(null),
      sql<{ slot: ReportSlot; market_mood: string; summary: string; stocks_json: StockPick[] }[]>`
        SELECT slot, market_mood, summary, stocks_json
        FROM stock_reports
        WHERE report_date = ${reportDate}::date
        ORDER BY CASE slot WHEN 'pre' THEN 0 WHEN 'mid' THEN 1 WHEN 'post' THEN 2 ELSE 3 END
      `,
      sql<{ report_date: string; market_mood: string; summary: string; insight_md: string; segment_count: number }[]>`
        SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, market_mood, summary, insight_md, segment_count
        FROM stock_xwlb_days
        WHERE status = 'done' AND report_date <= ${reportDate}::date
        ORDER BY report_date DESC
        LIMIT 1
      `,
      getSectorRanking("1d", reportDate),
      getSectorRanking("7d", reportDate),
      getSectorRanking("30d", reportDate),
      sql<{
        report_date: string;
        issue_number: number;
        title: string;
        lead_paragraph: string;
        wind_direction: WindDirection;
        risk_appetite_score: number;
        xwlb_divergence_direction: DivergenceDirection;
        xwlb_divergence_score: number;
        content_json: DailyEditionContent;
      }[]>`
        SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, issue_number, title, lead_paragraph,
               wind_direction, risk_appetite_score, xwlb_divergence_direction, xwlb_divergence_score, content_json
        FROM stock_daily_editions
        WHERE is_trading_day AND report_date < ${reportDate}::date
        ORDER BY report_date DESC
        LIMIT 7
      `,
      sql<{ report_date: string; market_mood: string; summary: string }[]>`
        SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, market_mood, summary
        FROM stock_xwlb_days
        WHERE status = 'done' AND report_date < ${reportDate}::date
        ORDER BY report_date DESC
        LIMIT 5
      `,
      sql<{ report_date: string; market_mood: string; summary: string }[]>`
        SELECT DISTINCT ON (report_date) to_char(report_date, 'YYYY-MM-DD') AS report_date, market_mood, summary
        FROM stock_reports
        WHERE report_date < ${reportDate}::date
        ORDER BY report_date DESC, CASE slot WHEN 'evening' THEN 0 WHEN 'post' THEN 1 WHEN 'mid' THEN 2 ELSE 3 END
        LIMIT 5
      `,
      sql<{ ctime: string; level: string; title: string | null; content: string }[]>`
        SELECT ctime, level, title, content
        FROM stock_telegraphs
        WHERE ctime BETWEEN ${startSec} AND ${endSec} AND level IN ('A', 'B')
        ORDER BY CASE level WHEN 'A' THEN 0 ELSE 1 END, ctime DESC
        LIMIT 30
      `,
      sql<{ market_snapshot_json: DailyMarketSnapshot }[]>`
        SELECT market_snapshot_json FROM stock_daily_editions WHERE is_trading_day AND report_date = ${reportDate}::date
      `,
    ]);

    const savedSnapshot = savedSnapshotRows[0]?.market_snapshot_json;
    const archivedIndices = savedSnapshot?.indices ?? [];
    const indices = liveIndices.some((index) => index.value !== "--")
      ? liveIndices.map((index) => index.value === "--" ? archivedIndices.find((old) => old.key === index.key) ?? index : index)
      : archivedIndices.length ? archivedIndices : liveIndices;
    let telegraphs = abTeles;
    if (telegraphs.length < 8) {
      const more = await sql<{ ctime: string; level: string; title: string | null; content: string }[]>`
        SELECT ctime, level, title, content
        FROM stock_telegraphs
        WHERE ctime BETWEEN ${startSec} AND ${endSec}
        ORDER BY CASE level WHEN 'A' THEN 0 WHEN 'B' THEN 1 ELSE 2 END, ctime DESC
        LIMIT 24
      `;
      if (more.length > telegraphs.length) telegraphs = more;
    }

    const latestFocusStocks =
      [...slotRows]
        .reverse()
        .find((r) => Array.isArray(r.stocks_json) && r.stocks_json.length > 0)?.stocks_json ?? [];

    const validSignals = rawSignals && !rawSignals.degraded && rawSignals.date === reportDate ? rawSignals : null;
    const enrichedSignals = validSignals
      ? enrichMarketSignalsWithXwlb({
          signals: validSignals,
          allSectors: STANDARD_SECTORS,
          rank7d: rank7d.items,
          rank1d: rank1d.items,
          focusStocks: latestFocusStocks,
        })
      : null;

    const xwlbDay = xwlbRows[0]
      ? {
          date: xwlbRows[0].report_date,
          mood: xwlbRows[0].market_mood || "震荡",
          summary: xwlbRows[0].summary,
          insightMd: xwlbRows[0].insight_md || "",
          segmentCount: xwlbRows[0].segment_count,
        }
      : null;

    const { baseline: computedBaseline, sectorBaselineMatrix } = computeDailyQuantBaseline({
      indices,
      signals: enrichedSignals,
      slotMoods: slotRows.map((r) => ({ slot: r.slot, mood: r.market_mood })),
      xwlbMood: xwlbDay?.mood ?? null,
      rank1d: rank1d.items,
      rank7d: rank7d.items,
    });

    const baseline = !validSignals && savedSnapshot?.quantBaseline ? savedSnapshot.quantBaseline : computedBaseline;

    const fallbackReportByDate = new Map(fallbackReportRows.map((r) => [r.report_date, r]));
    const fallbackHistory = fallbackXwlbRows.map((x) => {
      const rep = fallbackReportByDate.get(x.report_date);
      return {
        date: x.report_date,
        xwlbMood: x.market_mood || "震荡",
        xwlbSummary: x.summary,
        reportMood: rep?.market_mood ?? null,
        reportSummary: rep?.summary ?? null,
      };
    });

    const recentEditions = recentEditionRows.map((e) => ({
      date: e.report_date,
      issueNumber: e.issue_number,
      title: e.title,
      windDirection: e.wind_direction,
      riskAppetiteScore: e.risk_appetite_score,
      xwlbDivergenceDirection: e.xwlb_divergence_direction,
      xwlbDivergenceScore: e.xwlb_divergence_score,
      leadParagraph: e.lead_paragraph,
      shortTermSummary: e.content_json?.horizons?.shortTerm?.summary ?? "",
      themeNames: (e.content_json?.crossDay?.themeTrajectories ?? []).map((t) => t.theme).slice(0, 5),
    }));

    const prompt = buildDailyEditionPrompt({
      date: reportDate,
      indices,
      signals: enrichedSignals,
      macroRadar: macroRadar ?? savedSnapshot?.macro ?? null,
      riskRadar,
      slotReports: slotRows.map((r) => ({ slot: r.slot, mood: r.market_mood, summary: r.summary })),
      xwlbDay,
      rank1d: rank1d.items,
      rank7d: rank7d.items,
      rank30d: rank30d.items,
      baseline,
      sectorBaselineMatrix,
      recentEditions,
      fallbackHistory,
      telegraphs: telegraphs.map((t) => ({
        time: beijingTime(Number(t.ctime) * 1000),
        level: t.level,
        title: t.title,
        content: t.content,
      })),
    });

    const res = await runStockChatJson({
      capability: "stockDaily",
      purpose: "stock_daily_edition",
      subject: `daily:${reportDate}`,
      promptVersion: DAILY_EDITION_PROMPT_VERSION,
      system: prompt.system,
      user: prompt.user,
      schema: DailyEditionSchema,
      maxTokens: 5200,
      temperature: 0.25,
      attemptTag: opts.attemptTag,
    });

    // 将规则量化矩阵中的真实涨跌幅、主力净流入、板块 slug 锚定回 LLM 输出的 sectorMatrix，防止数据漂移
    const baselineByName = new Map(sectorBaselineMatrix.map((m) => [m.sector, m]));
    const sectorSlugByName = new Map(STANDARD_SECTORS.map((s) => [s.name, s.slug]));
    const mergedMatrix: DailySectorDivergenceRow[] = [];
    const usedSectors = new Set<string>();

    for (const item of res.data.xwlb_divergence.sector_matrix) {
      const name = item.sector.trim();
      if (!name || usedSectors.has(name)) continue;
      usedSectors.add(name);
      const base = baselineByName.get(name);
      const slug = base?.sectorSlug ?? sectorSlugByName.get(name) ?? null;
      const live = slug ? enrichedSignals?.sectorSignalsBySlug?.[slug] : undefined;
      mergedMatrix.push({
        sector: name,
        sectorSlug: slug,
        xwlbSignal: base?.xwlbSignal ?? (live?.xwlb7dCount ? `近7日${live.xwlb7dCount}次` : "联播关联主线"),
        marketAction: base?.marketAction ?? (
          live && (live.changePct !== null || live.mainNetYi !== null)
            ? [
                live.changePct !== null ? `${live.changePct >= 0 ? "+" : ""}${live.changePct.toFixed(2)}%` : "",
                live.mainNetYi !== null ? `主力${live.mainNetYi >= 0 ? "+" : ""}${live.mainNetYi.toFixed(2)}亿` : "",
              ].filter(Boolean).join(" · ")
            : "暂无显著异动"
        ),
        changePct: base?.changePct ?? live?.changePct ?? null,
        mainNetYi: base?.mainNetYi ?? live?.mainNetYi ?? null,
        status: item.status,
        reason: item.reason || base?.reason || "",
      });
    }
    // 补齐规则矩阵里的高权重板块，确保对照表至少有 4 行
    for (const base of sectorBaselineMatrix) {
      if (mergedMatrix.length >= 6) break;
      if (usedSectors.has(base.sector)) continue;
      usedSectors.add(base.sector);
      mergedMatrix.push(base);
    }

    // 分数以量化基线为锚，允许模型在 ±20 范围内按定性证据修正，杜绝极端跳变
    const riskScore = clamp(
      Math.max(baseline.baseRiskScore - 20, Math.min(baseline.baseRiskScore + 20, res.data.market_wind.risk_appetite_score)),
      5,
      96,
    );
    const divergenceScore = clamp(
      Math.max(baseline.baseDivergenceScore - 22, Math.min(baseline.baseDivergenceScore + 22, res.data.xwlb_divergence.score)),
      -96,
      96,
    );

    const prevDate = recentEditionRows[0]?.report_date ?? fallbackXwlbRows[0]?.report_date ?? null;
    const latestMarketMood =
      slotRows[slotRows.length - 1]?.market_mood ??
      (riskScore >= 60 ? "偏多" : riskScore <= 40 ? "偏空" : "震荡");

    const styleHeadline = res.data.style_verdict?.headline?.trim() || "";
    const styleTaboo = res.data.style_verdict?.taboo?.trim() || "";
    const rawMicro = res.data.market_wind.short_term_micro;
    const microLadder = rawMicro?.ladder_summary?.trim() || "";
    const microMainVsBranch = rawMicro?.main_vs_branch?.trim() || "";
    const microTargets = (rawMicro?.high_targets ?? [])
      .slice(0, 6)
      .map((t) => ({
        name: t.name.trim(),
        code: t.code ? t.code.trim() : null,
        status: t.status.trim(),
        note: t.note.trim(),
      }))
      .filter((t) => t.name.length > 0);

    const content: DailyEditionContent = {
      title: res.data.title.trim(),
      subtitle: res.data.subtitle.trim(),
      leadParagraph: res.data.lead_paragraph.trim(),
      ...(styleHeadline || styleTaboo
        ? { styleVerdict: { headline: styleHeadline, taboo: styleTaboo } }
        : {}),
      highlights: res.data.highlights.slice(0, 3).map((h) => ({
        title: h.title.trim(),
        tag: h.tag.trim() || "焦点",
        summary: h.summary.trim(),
        anchor: h.anchor,
      })),
      crossDay: {
        summary: res.data.cross_day.summary.trim(),
        prevDate,
        prevChecks: res.data.cross_day.prev_checks.slice(0, 4).map((c) => ({
          date: c.date.trim() || (prevDate ?? reportDate),
          prediction: c.prediction.trim(),
          actual: c.actual.trim(),
          status: c.status,
          comment: c.comment.trim(),
        })),
        themeTrajectories: res.data.cross_day.theme_trajectories.slice(0, 5).map((t) => ({
          theme: t.theme.trim(),
          sectorSlug: sectorSlugByName.get(t.theme.trim()) ?? null,
          stage: t.stage,
          streakDays: t.streak_days,
          linkedDates: t.linked_dates.filter((d) => isValidDate(d)).slice(0, 5),
          evolution: t.evolution.trim(),
        })),
      },
      marketWind: {
        direction: res.data.market_wind.direction,
        riskAppetiteScore: riskScore,
        capitalStyle: res.data.market_wind.capital_style.trim(),
        summary: res.data.market_wind.summary.trim(),
        intradayEvolution: slotRows.map((r) => ({
          slot: r.slot,
          mood: r.market_mood,
          summary: r.summary,
        })),
        analysis: res.data.market_wind.analysis.trim(),
        capitalDrivers: res.data.market_wind.capital_drivers.map((s) => s.trim()).filter(Boolean).slice(0, 5),
        riskAlerts: res.data.market_wind.risk_alerts.map((s) => s.trim()).filter(Boolean).slice(0, 4),
        ...(microLadder || microMainVsBranch || microTargets.length > 0
          ? {
              shortTermMicro: {
                ladderSummary: microLadder,
                mainVsBranch: microMainVsBranch,
                highTargets: microTargets,
              },
            }
          : {}),
      },
      xwlbDivergence: {
        direction: res.data.xwlb_divergence.direction,
        score: divergenceScore,
        xwlbMood: xwlbDay?.mood ?? "暂无",
        marketMood: latestMarketMood,
        summary: res.data.xwlb_divergence.summary.trim(),
        attribution: res.data.xwlb_divergence.attribution.trim(),
        expectationGap: res.data.xwlb_divergence.expectation_gap.trim(),
        sectorMatrix: mergedMatrix.slice(0, 6),
      },
      horizons: {
        shortTerm: {
          window: res.data.horizons.short_term.window || "1-5 个交易日 · 情绪与催化博弈",
          stance: res.data.horizons.short_term.stance,
          summary: res.data.horizons.short_term.summary,
          drivers: res.data.horizons.short_term.drivers.slice(0, 4),
          focusSectors: res.data.horizons.short_term.focus_sectors.slice(0, 5),
          tactics: res.data.horizons.short_term.tactics,
          invalidation: res.data.horizons.short_term.invalidation,
        },
        mediumTerm: {
          window: res.data.horizons.medium_term.window || "1-3 个月 · 景气验证与政策落地",
          stance: res.data.horizons.medium_term.stance,
          summary: res.data.horizons.medium_term.summary,
          drivers: res.data.horizons.medium_term.drivers.slice(0, 4),
          focusSectors: res.data.horizons.medium_term.focus_sectors.slice(0, 5),
          tactics: res.data.horizons.medium_term.tactics,
          invalidation: res.data.horizons.medium_term.invalidation,
        },
        longTerm: {
          window: res.data.horizons.long_term.window || "6-12 个月+ · 产业周期与宏观格局",
          stance: res.data.horizons.long_term.stance,
          summary: res.data.horizons.long_term.summary,
          drivers: res.data.horizons.long_term.drivers.slice(0, 4),
          focusSectors: res.data.horizons.long_term.focus_sectors.slice(0, 5),
          tactics: res.data.horizons.long_term.tactics,
          invalidation: res.data.horizons.long_term.invalidation,
        },
      },
      keyEvents: res.data.key_events.slice(0, 6).map((e) => ({
        time: e.time,
        level: e.level,
        title: e.title.trim(),
        impact: e.impact.trim(),
        sectors: e.sectors.slice(0, 3),
        followUpDate: e.follow_up_date && isValidDate(e.follow_up_date) ? e.follow_up_date : null,
      })),
    };

    const marketSnapshot: DailyMarketSnapshot = {
      indices,
      sentiment: enrichedSignals?.sentiment ?? savedSnapshot?.sentiment ?? null,
      topIndustryFlows: enrichedSignals?.industryFlows?.slice(0, 5) ?? savedSnapshot?.topIndustryFlows ?? [],
      topConceptFlows: enrichedSignals?.conceptFlows?.slice(0, 5) ?? savedSnapshot?.topConceptFlows ?? [],
      hotThemes: enrichedSignals?.hotThemes?.slice(0, 8) ?? savedSnapshot?.hotThemes ?? [],
      resonances: enrichedSignals?.resonances?.slice(0, 6) ?? savedSnapshot?.resonances ?? [],
      macro: macroRadar ?? savedSnapshot?.macro ?? null,
      riskSummary: riskRadar && !riskRadar.degraded
        ? {
            monitorCount: riskRadar.monitorPool.length,
            anomalyCount: riskRadar.anomalyPool.length,
            crossAlertNames: riskRadar.crossAlerts.slice(0, 5).map((x) => `${x.name}(${x.code})`),
            lhbTopBuy: riskRadar.dragonTigerTopBuy.slice(0, 5).map((x) => ({
              code: x.code,
              name: x.name,
              netBuyWan: x.netBuyWan,
            })),
          }
        : savedSnapshot?.riskSummary ?? null,
      quantBaseline: baseline,
      readingMinutes: estimateReadingMinutes(content),
      telegraphCount: telegraphs.length,
      xwlbSegmentCount: xwlbDay?.segmentCount ?? 0,
    };

    const saved = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('stock_daily_issue_number'))`;
      const [existing] = await tx<{ issue_number: number }[]>`
        SELECT issue_number FROM stock_daily_editions WHERE is_trading_day AND report_date = ${reportDate}::date
      `;
      let issueNumber = existing?.issue_number;
      if (!issueNumber) {
        const [next] = await tx<{ n: number }[]>`
          SELECT (greatest(coalesce(max(issue_number), 0), count(*)::int) + 1)::int AS n FROM stock_daily_editions
        `;
        issueNumber = next!.n;
      }

      const [row] = await tx<{
        id: string;
        issue_number: number;
        report_date: string;
        title: string;
        lead_paragraph: string;
        wind_direction: WindDirection;
        risk_appetite_score: number;
        xwlb_divergence_direction: DivergenceDirection;
        xwlb_divergence_score: number;
        prev_date: string | null;
        market_snapshot_json: DailyMarketSnapshot;
        content_json: DailyEditionContent;
        generated_by: string;
        created_at: Date;
        updated_at: Date;
      }[]>`
        INSERT INTO stock_daily_editions (
          issue_number, report_date, title, lead_paragraph, wind_direction, risk_appetite_score,
          xwlb_divergence_direction, xwlb_divergence_score, prev_date, market_snapshot_json,
          content_json, generated_by, updated_at
        )
        VALUES (
          ${issueNumber}, ${reportDate}::date, ${content.title}, ${content.leadParagraph},
          ${content.marketWind.direction}, ${riskScore}, ${content.xwlbDivergence.direction},
          ${divergenceScore}, ${recentEditionRows[0]?.report_date ?? null}::date,
          ${tx.json(marketSnapshot as never)}, ${tx.json(content as never)},
          ${opts.generatedBy ?? "schedule"}, now()
        )
        ON CONFLICT (report_date) DO UPDATE SET
          title = EXCLUDED.title,
          lead_paragraph = EXCLUDED.lead_paragraph,
          wind_direction = EXCLUDED.wind_direction,
          risk_appetite_score = EXCLUDED.risk_appetite_score,
          xwlb_divergence_direction = EXCLUDED.xwlb_divergence_direction,
          xwlb_divergence_score = EXCLUDED.xwlb_divergence_score,
          prev_date = EXCLUDED.prev_date,
          market_snapshot_json = EXCLUDED.market_snapshot_json,
          is_trading_day = true,
          content_json = EXCLUDED.content_json,
          generated_by = EXCLUDED.generated_by,
          updated_at = now()
        RETURNING
          id, issue_number, to_char(report_date, 'YYYY-MM-DD') AS report_date,
          title, lead_paragraph, wind_direction, risk_appetite_score,
          xwlb_divergence_direction, xwlb_divergence_score,
          to_char(prev_date, 'YYYY-MM-DD') AS prev_date,
          market_snapshot_json, content_json, generated_by, created_at, updated_at
      `;
      return row!;
    });

    return {
      id: Number(saved.id),
      issueNumber: saved.issue_number,
      date: saved.report_date,
      title: saved.title,
      leadParagraph: saved.lead_paragraph,
      windDirection: saved.wind_direction,
      riskAppetiteScore: saved.risk_appetite_score,
      xwlbDivergenceDirection: saved.xwlb_divergence_direction,
      xwlbDivergenceScore: saved.xwlb_divergence_score,
      prevDate: saved.prev_date,
      nextDate: null,
      marketSnapshot: saved.market_snapshot_json,
      content: saved.content_json,
      generatedBy: saved.generated_by,
      createdAt: saved.created_at.toISOString(),
      updatedAt: saved.updated_at.toISOString(),
    };
  } finally {
    await release();
  }
}

export async function listDailyEditions(limit = 90): Promise<DailyEditionNavItem[]> {
  const safeLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.trunc(limit) : 90, 365));
  const rows = await sql<{
    report_date: string;
    issue_number: number;
    title: string;
    wind_direction: WindDirection;
    risk_appetite_score: number;
    xwlb_divergence_direction: DivergenceDirection;
    xwlb_divergence_score: number;
  }[]>`
    SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, issue_number, title,
           wind_direction, risk_appetite_score, xwlb_divergence_direction, xwlb_divergence_score
    FROM stock_daily_editions
    WHERE is_trading_day
    ORDER BY report_date DESC
    LIMIT ${safeLimit}
  `;
  return rows.map((r) => ({
    date: r.report_date,
    issueNumber: r.issue_number,
    title: r.title,
    windDirection: r.wind_direction,
    riskAppetiteScore: r.risk_appetite_score,
    xwlbDivergenceDirection: r.xwlb_divergence_direction,
    xwlbDivergenceScore: r.xwlb_divergence_score,
  }));
}

export async function hasDailyEdition(reportDate: string): Promise<boolean> {
  if (!isValidDate(reportDate)) return false;
  const [row] = await sql<{ ok: number }[]>`
    SELECT 1 AS ok FROM stock_daily_editions WHERE is_trading_day AND report_date = ${reportDate}::date LIMIT 1
  `;
  return Boolean(row);
}

/** 获取指定日期（或最新一期）《股市日报》完整详情 + 归档目录 + 偏离度走势 + 关联标的。 */
export async function getDailyEditionPage(dateOrLatest?: string) {
  const index = await listDailyEditions(120);
  const today = beijingDate(Date.now());
  const requested = dateOrLatest && dateOrLatest !== "latest" ? dateOrLatest : undefined;
  if (requested && !isValidDate(requested)) return null;

  const targetDate = requested ?? index[0]?.date ?? null;
  if (!targetDate) {
    return {
      today,
      edition: null,
      index: [],
      trend: [],
      relatedStocks: [] as StockPick[],
    };
  }

  const [row] = await sql<{
    id: string;
    issue_number: number;
    report_date: string;
    title: string;
    lead_paragraph: string;
    wind_direction: WindDirection;
    risk_appetite_score: number;
    xwlb_divergence_direction: DivergenceDirection;
    xwlb_divergence_score: number;
    prev_date: string | null;
    market_snapshot_json: DailyMarketSnapshot;
    content_json: DailyEditionContent;
    generated_by: string;
    created_at: Date;
    updated_at: Date;
  }[]>`
    SELECT id, issue_number, to_char(report_date, 'YYYY-MM-DD') AS report_date,
           title, lead_paragraph, wind_direction, risk_appetite_score,
           xwlb_divergence_direction, xwlb_divergence_score,
           to_char(prev_date, 'YYYY-MM-DD') AS prev_date,
           market_snapshot_json, content_json, generated_by, created_at, updated_at
    FROM stock_daily_editions
    WHERE is_trading_day AND report_date = ${targetDate}::date
    LIMIT 1
  `;

  if (!row) {
    if (requested) return null;
    return { today, edition: null, index, trend: [], relatedStocks: [] as StockPick[] };
  }

  // 计算真实前后期链接与当日精选标的
  const [neighbors, stockRows] = await Promise.all([
    sql<{ prev_d: string | null; next_d: string | null }[]>`
      SELECT
        (SELECT to_char(report_date, 'YYYY-MM-DD') FROM stock_daily_editions WHERE is_trading_day AND report_date < ${targetDate}::date ORDER BY report_date DESC LIMIT 1) AS prev_d,
        (SELECT to_char(report_date, 'YYYY-MM-DD') FROM stock_daily_editions WHERE is_trading_day AND report_date > ${targetDate}::date ORDER BY report_date ASC LIMIT 1) AS next_d
    `,
    sql<{ stocks_json: StockPick[] }[]>`
      SELECT stocks_json
      FROM stock_reports
      WHERE report_date = ${targetDate}::date
      ORDER BY CASE slot WHEN 'evening' THEN 0 WHEN 'post' THEN 1 WHEN 'mid' THEN 2 ELSE 3 END
      LIMIT 1
    `,
  ]);

  const edition: StockDailyEditionDetail = {
    id: Number(row.id),
    issueNumber: row.issue_number,
    date: row.report_date,
    title: row.title,
    leadParagraph: row.lead_paragraph,
    windDirection: row.wind_direction,
    riskAppetiteScore: row.risk_appetite_score,
    xwlbDivergenceDirection: row.xwlb_divergence_direction,
    xwlbDivergenceScore: row.xwlb_divergence_score,
    prevDate: neighbors[0]?.prev_d ?? null,
    nextDate: neighbors[0]?.next_d ?? null,
    marketSnapshot: row.market_snapshot_json,
    content: row.content_json,
    generatedBy: row.generated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };

  // 近 14 期（含当前及之前，按时间正序）用于渲染联播偏离度 & 风险偏好趋势
  const trend = index
    .filter((item) => item.date <= edition.date)
    .slice(0, 14)
    .reverse();

  return {
    today,
    edition,
    index,
    trend,
    relatedStocks: Array.isArray(stockRows[0]?.stocks_json) ? stockRows[0]!.stocks_json : [],
  };
}

/** 供外部消费或微信推送的公开只读最新一期《股市日报》摘要。 */
export async function getLatestDailyEditionPublic() {
  const page = await getDailyEditionPage("latest");
  if (!page?.edition) return null;
  const e = page.edition;
  return {
    issueNumber: e.issueNumber,
    reportDate: e.date,
    title: e.title,
    subtitle: e.content.subtitle,
    leadParagraph: e.leadParagraph,
    styleVerdict: e.content.styleVerdict ?? null,
    windDirection: e.windDirection,
    riskAppetiteScore: e.riskAppetiteScore,
    xwlbDivergenceDirection: e.xwlbDivergenceDirection,
    xwlbDivergenceScore: e.xwlbDivergenceScore,
    xwlbDivergenceSummary: e.content.xwlbDivergence.summary,
    horizons: {
      shortTerm: e.content.horizons.shortTerm.stance,
      mediumTerm: e.content.horizons.mediumTerm.stance,
      longTerm: e.content.horizons.longTerm.stance,
    },
    detailPath: `/stock/daily/${e.date}`,
    updatedAt: e.updatedAt,
  };
}
