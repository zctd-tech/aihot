import crypto from "node:crypto";
import { sql, type Tx } from "@aihot/backend/db";

export type InsightAppliesTo = "BUY" | "SELL" | "HOLD" | "RISK" | "ALL";

export interface DistilledInsightInput {
  insightKey?: string;
  category: string;
  title: string;
  summary: string;
  actionRule: string;
  appliesTo?: InsightAppliesTo | string;
  confidence?: number;
}

export interface DistilledInsightView {
  id: number;
  insightKey: string;
  category: string;
  title: string;
  summary: string;
  actionRule: string;
  appliesTo: InsightAppliesTo;
  status: "ACTIVE" | "ARCHIVED";
  confidence: number;
  reinforceCount: number;
  appliedCount: number;
  firstReviewDate: string;
  lastReviewDate: string;
  lastAppliedDate: string | null;
  sourceDates: string[];
  updatedAt: string;
}

const VALID_APPLIES_TO = new Set<InsightAppliesTo>(["BUY", "SELL", "HOLD", "RISK", "ALL"]);

function normalizeTitleFingerprint(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s\-_—–·.,，。；;：:！!？?（）()【】[\]「」『』"'`]/g, "");
}

export function inferInsightAppliesTo(category: string, text: string): InsightAppliesTo {
  const combined = `${category} ${text}`;
  const hasRisk = /仓位|风控|熔断|冰点|回撤|上限|敞口|雷区|排雷|监控池/.test(combined);
  const hasBuy = /买入|买点|开仓|建仓|准入|追高|低吸|选股|放量突破/.test(combined);
  const hasSell = /卖出|卖点|离场|止盈|止损|卖飞|清仓|减仓|退仓/.test(combined);
  const hasHold = /持仓|持有|跟踪|留痕|验证/.test(combined);

  if (hasBuy && !hasSell) return "BUY";
  if (hasSell && !hasBuy) return "SELL";
  if (hasRisk) return "RISK";
  if (hasHold && !hasBuy && !hasSell) return "HOLD";
  return "ALL";
}

export function normalizeAppliesTo(raw: string | undefined, category: string, text: string): InsightAppliesTo {
  const upper = (raw ?? "").trim().toUpperCase() as InsightAppliesTo;
  if (VALID_APPLIES_TO.has(upper)) return upper;
  return inferInsightAppliesTo(category, text);
}

export function buildInsightKey(category: string, title: string, providedKey?: string): string {
  const cleaned = (providedKey ?? "").trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9_:-]{3,63}$/.test(cleaned)) return cleaned;
  const fp = normalizeTitleFingerprint(`${category}:${title}`);
  const hash = crypto.createHash("sha1").update(fp || title.trim()).digest("hex").slice(0, 12);
  return `ins_${hash}`;
}

export function distillInsightsFromLessons(
  lessons: Array<{
    tag?: string;
    title?: string;
    detail?: string;
    ruleUpdate?: string;
    rule_update?: string;
  }>,
): DistilledInsightInput[] {
  const out: DistilledInsightInput[] = [];
  for (const l of lessons) {
    const title = (l.title ?? "").trim();
    const summary = (l.detail ?? "").trim();
    const actionRule = (l.ruleUpdate ?? l.rule_update ?? "").trim() || summary;
    if (title.length < 2 || (!summary && !actionRule)) continue;
    const category = (l.tag ?? "").trim() || "交易纪律";
    out.push({
      category,
      title,
      summary: summary || actionRule,
      actionRule,
      appliesTo: inferInsightAppliesTo(category, `${title} ${summary} ${actionRule}`),
      confidence: 0.72,
    });
  }
  return out;
}

interface InsightRow {
  id: string;
  insight_key: string;
  category: string;
  title: string;
  summary: string;
  action_rule: string;
  applies_to: string;
  status: string;
  confidence: number;
  reinforce_count: number;
  applied_count: number;
  first_review_date: string;
  last_review_date: string;
  last_applied_date: string | null;
  source_dates_json: unknown;
  updated_at: Date;
}

function mapInsightRow(r: InsightRow): DistilledInsightView {
  const sourceDates = Array.isArray(r.source_dates_json)
    ? r.source_dates_json.map((d) => String(d)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    : [];
  const appliesTo = VALID_APPLIES_TO.has(r.applies_to as InsightAppliesTo)
    ? (r.applies_to as InsightAppliesTo)
    : "ALL";
  return {
    id: Number(r.id),
    insightKey: r.insight_key,
    category: r.category,
    title: r.title,
    summary: r.summary,
    actionRule: r.action_rule,
    appliesTo,
    status: r.status === "ARCHIVED" ? "ARCHIVED" : "ACTIVE",
    confidence: Number(Number(r.confidence ?? 0.72).toFixed(2)),
    reinforceCount: Number(r.reinforce_count ?? 1),
    appliedCount: Number(r.applied_count ?? 0),
    firstReviewDate: r.first_review_date,
    lastReviewDate: r.last_review_date,
    lastAppliedDate: r.last_applied_date,
    sourceDates,
    updatedAt: r.updated_at.toISOString(),
  };
}

/**
 * 将单日复盘提炼出的心得沉淀进长期心得库（支持跨日去重、强化计数、置信度递增与规则迭代）。
 * 同日重复执行严格幂等，不会虚增 reinforce_count。
 */
export async function persistDistilledReviewInsights(opts: {
  reviewDate: string;
  insights: DistilledInsightInput[];
}, transaction?: Tx): Promise<DistilledInsightView[]> {
  const { reviewDate, insights } = opts;
  if (!insights.length) return [];

  async function persist(tx: Tx) {
    // Fingerprint matching can select an existing row with a different key.
    await tx`LOCK TABLE stock_review_insights IN SHARE ROW EXCLUSIVE MODE`;
    const existingRows = await tx<InsightRow[]>`
      SELECT id, insight_key, category, title, summary, action_rule, applies_to, status,
             confidence, reinforce_count, applied_count,
             to_char(first_review_date, 'YYYY-MM-DD') AS first_review_date,
             to_char(last_review_date, 'YYYY-MM-DD') AS last_review_date,
             to_char(last_applied_date, 'YYYY-MM-DD') AS last_applied_date,
             source_dates_json, updated_at
      FROM stock_review_insights
    `;

    const byKey = new Map<string, InsightRow>();
    const byTitleFp = new Map<string, InsightRow>();
    for (const row of existingRows) {
      byKey.set(row.insight_key, row);
      const fp = normalizeTitleFingerprint(row.title);
      if (fp && (row.status === "ARCHIVED" || !byTitleFp.has(fp))) byTitleFp.set(fp, row);
    }

    const saved: DistilledInsightView[] = [];
    const seenKeys = new Set<string>();

    for (const raw of insights) {
      const title = raw.title.trim().slice(0, 80);
      const summary = (raw.summary || raw.actionRule || "").trim().slice(0, 400);
      const actionRule = (raw.actionRule || raw.summary || "").trim().slice(0, 320);
      if (title.length < 2 || (!summary && !actionRule)) continue;

      const category = (raw.category || "交易纪律").trim().slice(0, 30);
      const appliesTo = normalizeAppliesTo(raw.appliesTo, category, `${title} ${summary} ${actionRule}`);
      const incomingConf = Math.max(0.4, Math.min(0.95, Number.isFinite(raw.confidence) ? Number(raw.confidence) : 0.72));

      const matchedExisting =
        (raw.insightKey ? byKey.get(raw.insightKey.trim().toLowerCase()) : undefined) ??
        byTitleFp.get(normalizeTitleFingerprint(title));

      const insightKey = matchedExisting?.insight_key ?? buildInsightKey(category, title, raw.insightKey);
      if (matchedExisting?.status === "ARCHIVED" || seenKeys.has(insightKey)) continue;
      seenKeys.add(insightKey);

      const prevDates = Array.isArray(matchedExisting?.source_dates_json)
        ? matchedExisting.source_dates_json.map((d) => String(d)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
        : [];
      const isNewDate = !prevDates.includes(reviewDate);
      const mergedDates = Array.from(new Set([...prevDates, reviewDate])).sort();
      const reinforceCount = mergedDates.length;
      const confidence = matchedExisting
        ? Number(Math.min(0.98, Math.max(matchedExisting.confidence, incomingConf) + (isNewDate ? 0.05 : 0)).toFixed(2))
        : Number(incomingConf.toFixed(2));
      const firstDate = matchedExisting && matchedExisting.first_review_date < reviewDate
        ? matchedExisting.first_review_date
        : reviewDate;
      const lastDate = matchedExisting && matchedExisting.last_review_date > reviewDate
        ? matchedExisting.last_review_date
        : reviewDate;

      const [row] = await tx<InsightRow[]>`
        INSERT INTO stock_review_insights (
          insight_key, category, title, summary, action_rule, applies_to, status,
          confidence, reinforce_count, first_review_date, last_review_date, source_dates_json, updated_at
        )
        VALUES (
          ${insightKey}, ${category}, ${title}, ${summary}, ${actionRule}, ${appliesTo}, 'ACTIVE',
          ${confidence}, ${reinforceCount}, ${firstDate}::date, ${lastDate}::date,
          ${tx.json(mergedDates as never)}, now()
        )
        ON CONFLICT (insight_key) DO UPDATE SET
          category = EXCLUDED.category,
          title = EXCLUDED.title,
          summary = EXCLUDED.summary,
          action_rule = EXCLUDED.action_rule,
          applies_to = EXCLUDED.applies_to,
          confidence = EXCLUDED.confidence,
          reinforce_count = EXCLUDED.reinforce_count,
          first_review_date = LEAST(stock_review_insights.first_review_date, EXCLUDED.first_review_date),
          last_review_date = GREATEST(stock_review_insights.last_review_date, EXCLUDED.last_review_date),
          source_dates_json = EXCLUDED.source_dates_json,
          updated_at = now()
        RETURNING id, insight_key, category, title, summary, action_rule, applies_to, status,
                  confidence, reinforce_count, applied_count,
                  to_char(first_review_date, 'YYYY-MM-DD') AS first_review_date,
                  to_char(last_review_date, 'YYYY-MM-DD') AS last_review_date,
                  to_char(last_applied_date, 'YYYY-MM-DD') AS last_applied_date,
                  source_dates_json, updated_at
      `;
      if (row) {
        byKey.set(row.insight_key, row);
        const fp = normalizeTitleFingerprint(row.title);
        if (fp) byTitleFp.set(fp, row);
        saved.push(mapInsightRow(row));
      }
    }

    return saved;
  }
  return transaction ? persist(transaction) : sql.begin(persist);
}

/**
 * 若心得库尚为空但历史已有每日复盘记录，自动按时间正序回填沉淀一次，确保既有部署无缝衔接。
 */
export async function ensureDistilledInsightsBackfilled(): Promise<number> {
  const [cntRow] = await sql<{ cnt: string }[]>`
    SELECT count(*)::text AS cnt FROM stock_review_insights
  `;
  if (Number(cntRow?.cnt ?? 0) > 0) return 0;

  const history = await sql<{
    review_date: string;
    headline: string;
    insights_md: string;
    lessons_json: Array<{ tag?: string; title?: string; detail?: string; ruleUpdate?: string; rule_update?: string }>;
  }[]>`
    SELECT to_char(review_date, 'YYYY-MM-DD') AS review_date, headline, insights_md, lessons_json
    FROM stock_investment_reviews
    WHERE model_used <> 'deterministic-review-v1'
      -- Versioned reviews publish only the rules explicitly approved by the insights step.
      AND NOT (data_summary_json ? 'promptVersion')
    ORDER BY review_date ASC
    LIMIT 60
  `;
  if (history.length === 0) return 0;

  let total = 0;
  for (const rev of history) {
    const fromLessons = Array.isArray(rev.lessons_json) ? distillInsightsFromLessons(rev.lessons_json.filter((lesson) =>
      lesson.title !== "市场冰点期严守 L1 仓位阀门" && lesson.title !== "决策与结果分离复盘",
    )) : [];
    const items =
      fromLessons.length > 0
        ? fromLessons
        : rev.insights_md.trim()
          ? [
              {
                category: "复盘心得",
                title: rev.headline.trim().slice(0, 60) || `${rev.review_date} 复盘核心心得`,
                summary: rev.insights_md.trim().slice(0, 320),
                actionRule: rev.insights_md.trim().slice(0, 240),
                appliesTo: inferInsightAppliesTo("复盘心得", rev.insights_md),
                confidence: 0.7,
              },
            ]
          : [];
    const saved = await persistDistilledReviewInsights({ reviewDate: rev.review_date, insights: items });
    total += saved.length;
  }
  return total;
}

/**
 * 查询已沉淀的长期复盘心得库（默认按沉淀次数、置信度、最近强化日期倒序）。
 */
export async function listDistilledInsights(opts: {
  status?: "ACTIVE" | "ALL";
  appliesTo?: InsightAppliesTo[];
  limit?: number;
  autoBackfill?: boolean;
} = {}): Promise<DistilledInsightView[]> {
  if (opts.autoBackfill !== false) {
    await ensureDistilledInsightsBackfilled();
  }
  const limit = Math.max(1, Math.min(opts.limit !== undefined && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 20, 60));
  const statusFilter = opts.status === "ALL" ? null : "ACTIVE";
  const applies = opts.appliesTo && opts.appliesTo.length > 0 ? opts.appliesTo : null;

  const rows = await sql<InsightRow[]>`
    SELECT id, insight_key, category, title, summary, action_rule, applies_to, status,
           confidence, reinforce_count, applied_count,
           to_char(first_review_date, 'YYYY-MM-DD') AS first_review_date,
           to_char(last_review_date, 'YYYY-MM-DD') AS last_review_date,
           to_char(last_applied_date, 'YYYY-MM-DD') AS last_applied_date,
           source_dates_json, updated_at
    FROM stock_review_insights
    WHERE (${statusFilter}::text IS NULL OR status = ${statusFilter})
      AND (${applies}::text[] IS NULL OR applies_to = ANY(${applies}))
    ORDER BY reinforce_count DESC, confidence DESC, last_review_date DESC, id DESC
    LIMIT ${limit}
  `;

  return rows.map(mapInsightRow);
}

/**
 * 记录开放验证（交易计划生成/模拟验证）实际应用了哪些沉淀复盘心得（同日幂等，不重复计数）。
 */
export async function recordDistilledInsightsApplied(
  insightKeys: string[],
  businessDate: string,
): Promise<void> {
  const uniq = Array.from(new Set(insightKeys.map((k) => k.trim()).filter(Boolean)));
  if (uniq.length === 0) return;

  await sql`
    UPDATE stock_review_insights
    SET applied_count = CASE
          WHEN last_applied_date IS NULL OR last_applied_date < ${businessDate}::date THEN applied_count + 1
          ELSE GREATEST(applied_count, 1)
        END,
        last_applied_date = GREATEST(COALESCE(last_applied_date, ${businessDate}::date), ${businessDate}::date),
        updated_at = now()
    WHERE status = 'ACTIVE' AND insight_key = ANY(${uniq})
  `;
}

/** 按开放验证当前动作场景筛选最相关的沉淀复盘心得。 */
export function selectRelevantInsights(
  insights: DistilledInsightView[],
  stages: InsightAppliesTo[],
  limit = 6,
): DistilledInsightView[] {
  const stageSet = new Set<InsightAppliesTo>(["ALL", ...stages]);
  const matched = insights.filter((ins) => stageSet.has(ins.appliesTo));
  const pool = matched.length > 0 ? matched : insights;
  return pool.slice(0, limit);
}
