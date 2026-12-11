import { acquireStockTaskLock } from "./stock-task-lock.ts";
import { sql } from "@aihot/backend/db";
import { addDays, beijingDate, beijingTime, isoWeekLabel, isoWeekRange, isValidDate, monthRange } from "@aihot/contracts/time";
import { runStockChatJson } from "./llm.ts";
import { buildPeriodEditionPrompt, DailyEditionSchema, PERIOD_EDITION_PROMPT_VERSION } from "./prompts.ts";
import { ensureStandardSectors, STANDARD_SECTORS } from "./sectors-seed.ts";
import type {
  DailyEditionContent,
  DailyMarketSnapshot,
  DailySectorDivergenceRow,
  DivergenceDirection,
  PeriodCoveredDailySummary,
  PeriodEditionNavItem,
  PeriodMarketSnapshot,
  StockPeriodEditionDetail,
  StockPeriodKind,
  StockPick,
  WindDirection,
} from "./types.ts";


export class PeriodEditionConflictError extends Error {
  readonly code = "conflict";
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function periodRange(kind: StockPeriodKind, key: string): { start: string; end: string } | null {
  return kind === "weekly" ? isoWeekRange(key) : monthRange(key);
}

/** 当前北京时间所属的周/月 key（如 2026-W48 / 2026-11）。 */
export function currentStockPeriodKey(kind: StockPeriodKind, now = new Date()): string {
  const today = beijingDate(now);
  return kind === "weekly" ? isoWeekLabel(today) : today.slice(0, 7);
}

/**
 * 最近一个应出刊的完整股市复盘周报 key：
 * A 股周一至周五交易，周六 09:00 起本周周报到期；周六 09:00 前及周一至周五则对应上一完整 ISO 周。
 */
export function dueStockWeekly(now = new Date()): string {
  const today = beijingDate(now);
  const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // 0=Mon .. 5=Sat, 6=Sun
  if (dow === 6 || (dow === 5 && beijingTime(now) >= "09:00")) {
    return isoWeekLabel(today);
  }
  return isoWeekLabel(addDays(today, -dow - 7));
}

/** 最近一个应出刊的完整股市复盘月报 key：每月 1 日 09:30 起上月月报到期。 */
export function dueStockMonthly(now = new Date()): string {
  const [y, m, d] = beijingDate(now).split("-").map(Number) as [number, number, number];
  const due = d > 1 || beijingTime(now) >= "09:30";
  const back = due ? 1 : 2;
  const total = y * 12 + (m - 1) - back;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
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
  return Math.max(3, Math.min(15, Math.ceil(chunks.join("").length / 420)));
}

/** 生成（或重算）指定周/月的《股市复盘》周报或月报。 */
export async function generatePeriodEdition(
  kind: StockPeriodKind,
  periodKey: string,
  opts: { generatedBy?: "schedule" | "admin"; attemptTag?: string } = {},
): Promise<StockPeriodEditionDetail> {
  const range = periodRange(kind, periodKey);
  if (!range) throw new Error(`Invalid ${kind} key: ${periodKey}`);
  const lockId = `${kind}:${periodKey}`;
  const release = await acquireStockTaskLock(`period:${lockId}`, () => new PeriodEditionConflictError(`${periodKey} 股市复盘${kind === "weekly" ? "周报" : "月报"}正在生成中，请勿重复提交`));

  try {
    await ensureStandardSectors();
    const { start: periodStart, end: periodEnd } = range;

    const [dailyRows, xwlbRows, sectorRows, prevPeriodRows] = await Promise.all([
      sql<{
        report_date: string;
        issue_number: number;
        title: string;
        lead_paragraph: string;
        wind_direction: WindDirection;
        risk_appetite_score: number;
        xwlb_divergence_direction: DivergenceDirection;
        xwlb_divergence_score: number;
        market_snapshot_json: DailyMarketSnapshot;
        content_json: DailyEditionContent;
      }[]>`
        SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, issue_number, title, lead_paragraph,
               wind_direction, risk_appetite_score, xwlb_divergence_direction, xwlb_divergence_score,
               market_snapshot_json, content_json
        FROM stock_daily_editions
        WHERE is_trading_day AND report_date BETWEEN ${periodStart}::date AND ${periodEnd}::date
        ORDER BY report_date ASC
      `,
      sql<{ report_date: string; market_mood: string; summary: string }[]>`
        SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, market_mood, summary
        FROM stock_xwlb_days
        WHERE status = 'done' AND report_date BETWEEN ${periodStart}::date AND ${periodEnd}::date
        ORDER BY report_date ASC
      `,
      sql<{
        sector_slug: string;
        cnt: number;
        bullish_cnt: number;
        sub_concepts: string[];
      }[]>`
        SELECT m.sector_slug,
               count(*)::int AS cnt,
               count(*) FILTER (WHERE m.direction = '利好')::int AS bullish_cnt,
               coalesce(
                 (SELECT array_agg(DISTINCT sc)
                  FROM stock_sector_mentions m2, jsonb_array_elements_text(m2.sub_concepts) AS sc
                  WHERE m2.sector_slug = m.sector_slug
                    AND m2.report_date BETWEEN ${periodStart}::date AND ${periodEnd}::date),
                 ARRAY[]::text[]
               ) AS sub_concepts
        FROM stock_sector_mentions m
        WHERE m.report_date BETWEEN ${periodStart}::date AND ${periodEnd}::date
        GROUP BY m.sector_slug
        ORDER BY cnt DESC, bullish_cnt DESC
        LIMIT 16
      `,
      sql<{
        period_key: string;
        issue_number: number;
        period_start: string;
        period_end: string;
        title: string;
        lead_paragraph: string;
        wind_direction: WindDirection;
        risk_appetite_score: number;
        xwlb_divergence_direction: DivergenceDirection;
        xwlb_divergence_score: number;
        covered_days: number;
      }[]>`
        SELECT period_key, issue_number,
               to_char(period_start, 'YYYY-MM-DD') AS period_start,
               to_char(period_end, 'YYYY-MM-DD') AS period_end,
               title, lead_paragraph, wind_direction, risk_appetite_score,
               xwlb_divergence_direction, xwlb_divergence_score, covered_days
        FROM stock_period_editions
        WHERE kind = ${kind} AND period_key < ${periodKey}
        ORDER BY period_key DESC
        LIMIT 4
      `,
    ]);

    if (dailyRows.length === 0 && xwlbRows.length === 0) {
      throw new Error(`${periodKey}（${periodStart} ~ ${periodEnd}）内暂无日报或联播数据，暂无法生成股市复盘${kind === "weekly" ? "周报" : "月报"}`);
    }

    const sectorBySlug = new Map(STANDARD_SECTORS.map((s) => [s.slug, s]));
    const sectorSlugByName = new Map(STANDARD_SECTORS.map((s) => [s.name, s.slug]));

    const topSectors = sectorRows.map((r) => ({
      slug: r.sector_slug,
      name: sectorBySlug.get(r.sector_slug)?.name ?? r.sector_slug,
      count: Number(r.cnt),
      bullishCount: Number(r.bullish_cnt),
      topSubConcepts: Array.isArray(r.sub_concepts) ? r.sub_concepts.slice(0, 3) : [],
    }));

    const avgRiskScore = dailyRows.length > 0
      ? clamp(dailyRows.reduce((s, d) => s + Number(d.risk_appetite_score), 0) / dailyRows.length, 5, 96)
      : 50;
    const avgDivergenceScore = dailyRows.length > 0
      ? clamp(dailyRows.reduce((s, d) => s + Number(d.xwlb_divergence_score), 0) / dailyRows.length, -96, 96)
      : 0;

    const sentimentDays = dailyRows.map((d) => d.market_snapshot_json?.sentiment).filter((s): s is NonNullable<typeof s> => Boolean(s));
    const avgZtCount = sentimentDays.length > 0
      ? Math.round(sentimentDays.reduce((s, x) => s + x.ztCount, 0) / sentimentDays.length)
      : null;
    const avgDtCount = sentimentDays.length > 0
      ? Math.round(sentimentDays.reduce((s, x) => s + x.dtCount, 0) / sentimentDays.length)
      : null;

    // 汇总各日报中的板块对照矩阵
    const matrixAgg = new Map<
      string,
      {
        sector: string;
        sectorSlug: string | null;
        days: number;
        changeSum: number;
        changeCnt: number;
        netSum: number;
        netCnt: number;
        posDays: number;
        negDays: number;
        xwlbCount: number;
        lastReason: string;
      }
    >();

    for (const d of dailyRows) {
      for (const row of d.content_json?.xwlbDivergence?.sectorMatrix ?? []) {
        const name = row.sector.trim();
        if (!name) continue;
        const cur = matrixAgg.get(name) ?? {
          sector: name,
          sectorSlug: row.sectorSlug ?? sectorSlugByName.get(name) ?? null,
          days: 0,
          changeSum: 0,
          changeCnt: 0,
          netSum: 0,
          netCnt: 0,
          posDays: 0,
          negDays: 0,
          xwlbCount: 0,
          lastReason: "",
        };
        cur.days += 1;
        if (row.changePct !== null && Number.isFinite(row.changePct)) {
          cur.changeSum += row.changePct;
          cur.changeCnt += 1;
        }
        if (row.mainNetYi !== null && Number.isFinite(row.mainNetYi)) {
          cur.netSum += row.mainNetYi;
          cur.netCnt += 1;
        }
        if (row.status === "正向共振" || row.status === "正向超预期") cur.posDays += 1;
        else if (row.status === "反向背离") cur.negDays += 1;
        if (row.reason) cur.lastReason = row.reason;
        matrixAgg.set(name, cur);
      }
    }

    for (const sec of topSectors.slice(0, 8)) {
      const cur = matrixAgg.get(sec.name);
      if (cur) {
        cur.xwlbCount = sec.count;
      } else {
        matrixAgg.set(sec.name, {
          sector: sec.name,
          sectorSlug: sec.slug,
          days: 0,
          changeSum: 0,
          changeCnt: 0,
          netSum: 0,
          netCnt: 0,
          posDays: 0,
          negDays: 0,
          xwlbCount: sec.count,
          lastReason: "",
        });
      }
    }

    const sectorBaselineMatrix: DailySectorDivergenceRow[] = [...matrixAgg.values()]
      .sort((a, b) => b.days * 3 + b.xwlbCount - (a.days * 3 + a.xwlbCount))
      .slice(0, 8)
      .map((item) => {
        const avgChg = item.changeCnt > 0 ? Number((item.changeSum / item.changeCnt).toFixed(2)) : null;
        const sumNet = item.netCnt > 0 ? Number(item.netSum.toFixed(2)) : null;
        const status: DailySectorDivergenceRow["status"] =
          item.posDays > item.negDays
            ? "正向共振"
            : item.negDays > item.posDays
              ? "反向背离"
              : item.days > 0
                ? "结构分化"
                : "资金观望";
        return {
          sector: item.sector,
          sectorSlug: item.sectorSlug,
          xwlbSignal: item.xwlbCount > 0 ? `本期联播 ${item.xwlbCount} 次` : `日报追踪 ${item.days} 期`,
          marketAction: [
            avgChg !== null ? `日均${avgChg >= 0 ? "+" : ""}${avgChg.toFixed(2)}%` : "",
            sumNet !== null ? `累计主力${sumNet >= 0 ? "+" : ""}${sumNet.toFixed(2)}亿` : "",
          ].filter(Boolean).join(" · ") || "区间震荡观察",
          changePct: avgChg,
          mainNetYi: sumNet,
          status,
          reason: item.lastReason,
        };
      });

    const prompt = buildPeriodEditionPrompt({
      kind,
      periodKey,
      periodStart,
      periodEnd,
      dailyEditions: dailyRows.map((d) => ({
        date: d.report_date,
        issueNumber: d.issue_number,
        title: d.title,
        leadParagraph: d.lead_paragraph,
        windDirection: d.wind_direction,
        riskAppetiteScore: d.risk_appetite_score,
        xwlbDivergenceDirection: d.xwlb_divergence_direction,
        xwlbDivergenceScore: d.xwlb_divergence_score,
        shortTermStance: d.content_json?.horizons?.shortTerm?.stance ?? "",
        themes: (d.content_json?.crossDay?.themeTrajectories ?? []).map((t) => t.theme).slice(0, 4),
        keyEvents: (d.content_json?.keyEvents ?? []).slice(0, 3).map((e) => ({
          title: e.title,
          impact: e.impact,
          level: e.level,
        })),
      })),
      xwlbDays: xwlbRows.map((x) => ({
        date: x.report_date,
        mood: x.market_mood || "震荡",
        summary: x.summary,
      })),
      topSectors,
      sectorBaselineMatrix,
      avgRiskScore,
      avgDivergenceScore,
      avgZtCount,
      avgDtCount,
      recentPeriods: prevPeriodRows.map((p) => ({
        key: p.period_key,
        kind,
        issueNumber: p.issue_number,
        periodStart: p.period_start,
        periodEnd: p.period_end,
        title: p.title,
        leadParagraph: p.lead_paragraph,
        windDirection: p.wind_direction,
        riskAppetiteScore: p.risk_appetite_score,
        xwlbDivergenceDirection: p.xwlb_divergence_direction,
        xwlbDivergenceScore: p.xwlb_divergence_score,
        coveredDays: p.covered_days,
      })),
    });

    const res = await runStockChatJson({
      capability: "stockDaily",
      purpose: kind === "weekly" ? "stock_weekly_edition" : "stock_monthly_edition",
      subject: `${kind}:${periodKey}`,
      promptVersion: PERIOD_EDITION_PROMPT_VERSION,
      system: prompt.system,
      user: prompt.user,
      schema: DailyEditionSchema,
      maxTokens: 5400,
      temperature: 0.25,
      attemptTag: opts.attemptTag,
    });

    const baselineByName = new Map(sectorBaselineMatrix.map((m) => [m.sector, m]));
    const mergedMatrix: DailySectorDivergenceRow[] = [];
    const usedSectors = new Set<string>();

    for (const item of res.data.xwlb_divergence.sector_matrix) {
      const name = item.sector.trim();
      if (!name || usedSectors.has(name)) continue;
      usedSectors.add(name);
      const base = baselineByName.get(name);
      mergedMatrix.push({
        sector: name,
        sectorSlug: base?.sectorSlug ?? sectorSlugByName.get(name) ?? null,
        xwlbSignal: base?.xwlbSignal ?? "联播周期主线",
        marketAction: base?.marketAction ?? "区间结构演绎",
        changePct: base?.changePct ?? null,
        mainNetYi: base?.mainNetYi ?? null,
        status: item.status,
        reason: item.reason || base?.reason || "",
      });
    }
    for (const base of sectorBaselineMatrix) {
      if (mergedMatrix.length >= 6) break;
      if (usedSectors.has(base.sector)) continue;
      usedSectors.add(base.sector);
      mergedMatrix.push(base);
    }

    const riskScore = clamp(
      Math.max(avgRiskScore - 18, Math.min(avgRiskScore + 18, res.data.market_wind.risk_appetite_score)),
      5,
      96,
    );
    const divergenceScore = clamp(
      Math.max(avgDivergenceScore - 20, Math.min(avgDivergenceScore + 20, res.data.xwlb_divergence.score)),
      -96,
      96,
    );

    const xwlbMoodCounts = new Map<string, number>();
    for (const x of xwlbRows) {
      const mood = x.market_mood || "震荡";
      xwlbMoodCounts.set(mood, (xwlbMoodCounts.get(mood) ?? 0) + 1);
    }
    const dominantXwlbMood =
      [...xwlbMoodCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "震荡";
    const dominantMarketMood = riskScore >= 60 ? "偏多" : riskScore <= 40 ? "偏空" : "震荡";

    const content: DailyEditionContent = {
      title: res.data.title.trim(),
      subtitle: res.data.subtitle.trim(),
      leadParagraph: res.data.lead_paragraph.trim(),
      highlights: res.data.highlights.slice(0, 3).map((h) => ({
        title: h.title.trim(),
        tag: h.tag.trim() || "复盘",
        summary: h.summary.trim(),
        anchor: h.anchor,
      })),
      crossDay: {
        summary: res.data.cross_day.summary.trim(),
        prevDate: dailyRows[0]?.report_date ?? periodStart,
        prevChecks: res.data.cross_day.prev_checks.slice(0, 4).map((c) => ({
          date: c.date.trim() || periodEnd,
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
        intradayEvolution: [],
        analysis: res.data.market_wind.analysis.trim(),
        capitalDrivers: res.data.market_wind.capital_drivers.map((s) => s.trim()).filter(Boolean).slice(0, 5),
        riskAlerts: res.data.market_wind.risk_alerts.map((s) => s.trim()).filter(Boolean).slice(0, 4),
      },
      xwlbDivergence: {
        direction: res.data.xwlb_divergence.direction,
        score: divergenceScore,
        xwlbMood: dominantXwlbMood,
        marketMood: dominantMarketMood,
        summary: res.data.xwlb_divergence.summary.trim(),
        attribution: res.data.xwlb_divergence.attribution.trim(),
        expectationGap: res.data.xwlb_divergence.expectation_gap.trim(),
        sectorMatrix: mergedMatrix.slice(0, 6),
      },
      horizons: {
        shortTerm: {
          window: res.data.horizons.short_term.window || (kind === "weekly" ? "下周 · 战术节奏" : "下月前半程 · 战术节奏"),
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

    const coveredDays = dailyRows.length > 0 ? dailyRows.length : xwlbRows.length;
    const marketSnapshot: PeriodMarketSnapshot = {
      periodStart,
      periodEnd,
      coveredDays,
      avgRiskAppetiteScore: avgRiskScore,
      avgDivergenceScore,
      avgZtCount,
      avgDtCount,
      topSectors: topSectors.slice(0, 6).map((s) => ({ name: s.name, slug: s.slug, count: s.count })),
      readingMinutes: estimateReadingMinutes(content),
    };

    const saved = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext(${`stock_period_issue_number:${kind}`}))`;
      const [existing] = await tx<{ issue_number: number }[]>`
        SELECT issue_number FROM stock_period_editions WHERE kind = ${kind} AND period_key = ${periodKey}
      `;
      let issueNumber = existing?.issue_number;
      if (!issueNumber) {
        const [next] = await tx<{ n: number }[]>`
          SELECT (greatest(coalesce(max(issue_number), 0), count(*)::int) + 1)::int AS n
          FROM stock_period_editions
          WHERE kind = ${kind}
        `;
        issueNumber = next!.n;
      }

      const [row] = await tx<{
        id: string;
        kind: StockPeriodKind;
        period_key: string;
        issue_number: number;
        period_start: string;
        period_end: string;
        title: string;
        lead_paragraph: string;
        wind_direction: WindDirection;
        risk_appetite_score: number;
        xwlb_divergence_direction: DivergenceDirection;
        xwlb_divergence_score: number;
        covered_days: number;
        market_snapshot_json: PeriodMarketSnapshot;
        content_json: DailyEditionContent;
        generated_by: string;
        created_at: Date;
        updated_at: Date;
      }[]>`
        INSERT INTO stock_period_editions (
          kind, period_key, issue_number, period_start, period_end, title, lead_paragraph,
          wind_direction, risk_appetite_score, xwlb_divergence_direction, xwlb_divergence_score,
          covered_days, market_snapshot_json, content_json, generated_by, updated_at
        )
        VALUES (
          ${kind}, ${periodKey}, ${issueNumber}, ${periodStart}::date, ${periodEnd}::date,
          ${content.title}, ${content.leadParagraph}, ${content.marketWind.direction}, ${riskScore},
          ${content.xwlbDivergence.direction}, ${divergenceScore}, ${coveredDays},
          ${tx.json(marketSnapshot as never)}, ${tx.json(content as never)},
          ${opts.generatedBy ?? "schedule"}, now()
        )
        ON CONFLICT (kind, period_key) DO UPDATE SET
          period_start = EXCLUDED.period_start,
          period_end = EXCLUDED.period_end,
          title = EXCLUDED.title,
          lead_paragraph = EXCLUDED.lead_paragraph,
          wind_direction = EXCLUDED.wind_direction,
          risk_appetite_score = EXCLUDED.risk_appetite_score,
          xwlb_divergence_direction = EXCLUDED.xwlb_divergence_direction,
          xwlb_divergence_score = EXCLUDED.xwlb_divergence_score,
          covered_days = EXCLUDED.covered_days,
          market_snapshot_json = EXCLUDED.market_snapshot_json,
          content_json = EXCLUDED.content_json,
          generated_by = EXCLUDED.generated_by,
          updated_at = now()
        RETURNING
          id, kind, period_key, issue_number,
          to_char(period_start, 'YYYY-MM-DD') AS period_start,
          to_char(period_end, 'YYYY-MM-DD') AS period_end,
          title, lead_paragraph, wind_direction, risk_appetite_score,
          xwlb_divergence_direction, xwlb_divergence_score, covered_days,
          market_snapshot_json, content_json, generated_by, created_at, updated_at
      `;
      return row!;
    });

    return {
      id: Number(saved.id),
      kind: saved.kind,
      key: saved.period_key,
      issueNumber: saved.issue_number,
      periodStart: saved.period_start,
      periodEnd: saved.period_end,
      title: saved.title,
      leadParagraph: saved.lead_paragraph,
      windDirection: saved.wind_direction,
      riskAppetiteScore: saved.risk_appetite_score,
      xwlbDivergenceDirection: saved.xwlb_divergence_direction,
      xwlbDivergenceScore: saved.xwlb_divergence_score,
      coveredDays: saved.covered_days,
      prevKey: null,
      nextKey: null,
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

export async function listPeriodEditions(kind: StockPeriodKind, limit = 60): Promise<PeriodEditionNavItem[]> {
  const safeLimit = Math.max(1, Math.min(limit, 240));
  const rows = await sql<{
    period_key: string;
    kind: StockPeriodKind;
    issue_number: number;
    period_start: string;
    period_end: string;
    title: string;
    wind_direction: WindDirection;
    risk_appetite_score: number;
    xwlb_divergence_direction: DivergenceDirection;
    xwlb_divergence_score: number;
    covered_days: number;
  }[]>`
    SELECT period_key, kind, issue_number,
           to_char(period_start, 'YYYY-MM-DD') AS period_start,
           to_char(period_end, 'YYYY-MM-DD') AS period_end,
           title, wind_direction, risk_appetite_score,
           xwlb_divergence_direction, xwlb_divergence_score, covered_days
    FROM stock_period_editions
    WHERE kind = ${kind}
    ORDER BY period_key DESC
    LIMIT ${safeLimit}
  `;
  return rows.map((r) => ({
    key: r.period_key,
    kind: r.kind,
    issueNumber: r.issue_number,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    title: r.title,
    windDirection: r.wind_direction,
    riskAppetiteScore: r.risk_appetite_score,
    xwlbDivergenceDirection: r.xwlb_divergence_direction,
    xwlbDivergenceScore: r.xwlb_divergence_score,
    coveredDays: r.covered_days,
  }));
}

export async function hasPeriodEdition(kind: StockPeriodKind, periodKey: string): Promise<boolean> {
  if (!periodRange(kind, periodKey)) return false;
  const [row] = await sql<{ ok: number }[]>`
    SELECT 1 AS ok FROM stock_period_editions WHERE kind = ${kind} AND period_key = ${periodKey} LIMIT 1
  `;
  return Boolean(row);
}

/** 获取指定周/月（或最新一期）《股市复盘》周报/月报详情 + 归档目录 + 本期逐日列表 + 趋势 + 关联标的。 */
export async function getPeriodEditionPage(kind: StockPeriodKind, keyOrLatest?: string) {
  const index = await listPeriodEditions(kind, 120);
  const today = beijingDate(Date.now());
  const currentPeriodKey = currentStockPeriodKey(kind);
  const requested = keyOrLatest && keyOrLatest !== "latest" ? keyOrLatest : undefined;
  if (requested && !periodRange(kind, requested)) return null;

  const targetKey = requested ?? index[0]?.key ?? null;
  if (!targetKey) {
    return {
      kind,
      today,
      currentPeriodKey,
      edition: null,
      index: [] as PeriodEditionNavItem[],
      trend: [] as Array<{
        key: string;
        label: string;
        to: string;
        issueNumber: number;
        windDirection: WindDirection;
        xwlbDivergenceDirection: DivergenceDirection;
        xwlbDivergenceScore: number;
      }>,
      coveredDailies: [] as PeriodCoveredDailySummary[],
      relatedStocks: [] as StockPick[],
    };
  }

  const [row] = await sql<{
    id: string;
    kind: StockPeriodKind;
    period_key: string;
    issue_number: number;
    period_start: string;
    period_end: string;
    title: string;
    lead_paragraph: string;
    wind_direction: WindDirection;
    risk_appetite_score: number;
    xwlb_divergence_direction: DivergenceDirection;
    xwlb_divergence_score: number;
    covered_days: number;
    market_snapshot_json: PeriodMarketSnapshot;
    content_json: DailyEditionContent;
    generated_by: string;
    created_at: Date;
    updated_at: Date;
  }[]>`
    SELECT id, kind, period_key, issue_number,
           to_char(period_start, 'YYYY-MM-DD') AS period_start,
           to_char(period_end, 'YYYY-MM-DD') AS period_end,
           title, lead_paragraph, wind_direction, risk_appetite_score,
           xwlb_divergence_direction, xwlb_divergence_score, covered_days,
           market_snapshot_json, content_json, generated_by, created_at, updated_at
    FROM stock_period_editions
    WHERE kind = ${kind} AND period_key = ${targetKey}
    LIMIT 1
  `;

  if (!row) {
    if (requested) return null;
    return {
      kind,
      today,
      currentPeriodKey,
      edition: null,
      index,
      trend: [],
      coveredDailies: [] as PeriodCoveredDailySummary[],
      relatedStocks: [] as StockPick[],
    };
  }

  const [neighbors, dailyRows, stockReportRows] = await Promise.all([
    sql<{ prev_k: string | null; next_k: string | null }[]>`
      SELECT
        (SELECT period_key FROM stock_period_editions WHERE kind = ${kind} AND period_key < ${targetKey} ORDER BY period_key DESC LIMIT 1) AS prev_k,
        (SELECT period_key FROM stock_period_editions WHERE kind = ${kind} AND period_key > ${targetKey} ORDER BY period_key ASC LIMIT 1) AS next_k
    `,
    sql<{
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
      WHERE is_trading_day AND report_date BETWEEN ${row.period_start}::date AND ${row.period_end}::date
      ORDER BY report_date ASC
    `,
    sql<{ stocks_json: StockPick[] }[]>`
      SELECT report.stocks_json
      FROM stock_reports report
      WHERE report.report_date BETWEEN ${row.period_start}::date AND ${row.period_end}::date
        AND NOT EXISTS (SELECT 1 FROM stock_daily_editions edition
          WHERE edition.report_date = report.report_date AND NOT edition.is_trading_day)
      ORDER BY report_date DESC, CASE slot WHEN 'evening' THEN 0 WHEN 'post' THEN 1 WHEN 'mid' THEN 2 ELSE 3 END
    `,
  ]);

  // 按周期内出现频次汇总重点关注标的（取前 6 只）
  const stockFreq = new Map<string, { pick: StockPick; count: number }>();
  for (const r of stockReportRows) {
    if (!Array.isArray(r.stocks_json)) continue;
    for (const pick of r.stocks_json) {
      if (!pick?.code) continue;
      const cur = stockFreq.get(pick.code);
      if (cur) cur.count += 1;
      else stockFreq.set(pick.code, { pick, count: 1 });
    }
  }
  const relatedStocks = [...stockFreq.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 6)
    .map((x) => x.pick);

  const coveredDailies: PeriodCoveredDailySummary[] = dailyRows.map((d) => ({
    date: d.report_date,
    issueNumber: d.issue_number,
    title: d.title,
    windDirection: d.wind_direction,
    riskAppetiteScore: d.risk_appetite_score,
    xwlbDivergenceDirection: d.xwlb_divergence_direction,
    xwlbDivergenceScore: d.xwlb_divergence_score,
  }));

  const edition: StockPeriodEditionDetail = {
    id: Number(row.id),
    kind: row.kind,
    key: row.period_key,
    issueNumber: row.issue_number,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    title: row.title,
    leadParagraph: row.lead_paragraph,
    windDirection: row.wind_direction,
    riskAppetiteScore: row.risk_appetite_score,
    xwlbDivergenceDirection: row.xwlb_divergence_direction,
    xwlbDivergenceScore: row.xwlb_divergence_score,
    coveredDays: row.covered_days,
    prevKey: neighbors[0]?.prev_k ?? null,
    nextKey: neighbors[0]?.next_k ?? null,
    marketSnapshot: row.market_snapshot_json,
    content: row.content_json,
    generatedBy: row.generated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };

  // 若已有 ≥2 期同类周/月报，展示同类连续走势；若仅 1 期则展示本期内逐日偏离度走势
  const periodTrend = index
    .filter((item) => item.key <= edition.key)
    .slice(0, 12)
    .reverse();

  const trend = periodTrend.length >= 2
    ? periodTrend.map((item) => ({
        key: item.key,
        label: kind === "weekly" ? item.key.slice(5) : `${Number(item.key.slice(5, 7))}月`,
        to: `/stock/${kind}/${item.key}`,
        issueNumber: item.issueNumber,
        windDirection: item.windDirection,
        xwlbDivergenceDirection: item.xwlbDivergenceDirection,
        xwlbDivergenceScore: item.xwlbDivergenceScore,
      }))
    : coveredDailies.map((d) => ({
        key: d.date,
        label: d.date.slice(5),
        to: `/stock/daily/${d.date}`,
        issueNumber: d.issueNumber,
        windDirection: d.windDirection,
        xwlbDivergenceDirection: d.xwlbDivergenceDirection,
        xwlbDivergenceScore: d.xwlbDivergenceScore,
      }));

  return {
    kind,
    today,
    currentPeriodKey,
    edition,
    index,
    trend,
    coveredDailies,
    relatedStocks,
  };
}

/** 定时任务自动补刊到期的股市复盘周报/月报（无数据则静默跳过，不报错刷告警）。 */
export async function composeDueStockPeriodEdition(kind: StockPeriodKind, now = new Date()) {
  const due = kind === "weekly" ? dueStockWeekly(now) : dueStockMonthly(now);
  const keyFormat = kind === "weekly" ? 'IYYY-"W"IW' : "YYYY-MM";
  const [candidate] = await sql<{ period_key: string }[]>`
    SELECT periods.period_key
    FROM (
      SELECT DISTINCT to_char(report_date, ${keyFormat}) AS period_key
      FROM stock_daily_editions
      WHERE is_trading_day AND report_date BETWEEN (${beijingDate(now)}::date - 90) AND ${beijingDate(now)}::date
    ) periods
    WHERE periods.period_key <= ${due}
      AND NOT EXISTS (SELECT 1 FROM stock_period_editions e WHERE e.kind = ${kind} AND e.period_key = periods.period_key)
    ORDER BY periods.period_key DESC
    LIMIT 1
  `;
  return candidate ? generatePeriodEdition(kind, candidate.period_key, { generatedBy: "schedule" }) : null;
}

/** 供外部消费的公开只读最新一期股市复盘周报/月报摘要。 */
export async function getLatestPeriodEditionPublic(kind: StockPeriodKind) {
  const page = await getPeriodEditionPage(kind, "latest");
  if (!page?.edition) return null;
  const e = page.edition;
  return {
    kind: e.kind,
    key: e.key,
    issueNumber: e.issueNumber,
    periodStart: e.periodStart,
    periodEnd: e.periodEnd,
    coveredDays: e.coveredDays,
    title: e.title,
    subtitle: e.content.subtitle,
    leadParagraph: e.leadParagraph,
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
    detailPath: `/stock/${e.kind}/${e.key}`,
    updatedAt: e.updatedAt,
  };
}
