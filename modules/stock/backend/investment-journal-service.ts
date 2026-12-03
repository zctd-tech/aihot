import { z } from "zod";
import { config } from "@aihot/backend/config";
import { sql } from "@aihot/backend/db";
import { beijingDate } from "@aihot/contracts/time";
import { runStockChatJson } from "./llm.ts";
import { getTrackingDashboardData } from "./position-tracking-service.ts";
import { getQuantDashboardData, getTradingConsoleData } from "./quant-console-service.ts";
import {
  distillInsightsFromLessons,
  listDistilledInsights,
  persistDistilledReviewInsights,
  type DistilledInsightInput,
  type DistilledInsightView,
} from "./review-insights-service.ts";

export { listDistilledInsights, type DistilledInsightView } from "./review-insights-service.ts";

export const INVESTMENT_REVIEW_PROMPT_VERSION = "stock-investment-review-v3";

export interface DecisionLogInput {
  decisionKey: string;
  businessDate: string;
  decisionType: "PLAN_GENERATED" | "BUY_DECISION" | "SELL_DECISION" | "HOLD_DECISION" | "RISK_BLOCKED" | "EXECUTION_RESULT";
  planId?: string | null;
  clientOrderId?: string | null;
  instrument?: string | null;
  stockName?: string;
  sectorName?: string;
  action: string;
  modelUsed: string;
  jevDecision?: Record<string, unknown>;
  quantRank?: number | null;
  quantScore?: number | null;
  sentimentScore?: number | null;
  riskTemp?: number | null;
  evidence?: Record<string, unknown>;
  reasoningMd: string;
  riskVerdict?: string;
  executionResult?: Record<string, unknown>;
}

export interface InvestmentLesson {
  tag: string;
  title: string;
  detail: string;
  ruleUpdate: string;
}

const DailyReviewBodySchema = z.object({
  headline: z.string().min(6),
  daily_review_md: z.string().min(20),
  insights_md: z.string().min(20),
  decision_reflections: z.array(
    z.object({
      decision_key: z.string(),
      reflection: z.string(),
    }),
  ).default([]),
});

/** 归一化模型输出的置信度：支持小数、>0.95、百分制（如 98 / "95%"）并自动 clamp 到 [0.4, 0.95]。 */
export function normalizeInsightConfidence(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  let num: number;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string") {
    const cleaned = value.trim().replace(/%$/, "").trim();
    if (!cleaned) return undefined;
    num = Number(cleaned);
  } else {
    return undefined;
  }
  if (!Number.isFinite(num)) return undefined;
  if (num > 1) num = num / 100;
  return Number(Math.max(0.4, Math.min(0.95, num)).toFixed(4));
}

export const DailyReviewInsightsSchema = z.object({
  lessons: z.array(
    z.object({
      tag: z.string().min(1),
      title: z.string().min(2),
      detail: z.string().min(6),
      rule_update: z.string().default(""),
    }),
  ).default([]),
  distilled_insights: z.array(
    z.object({
      insight_key: z.string().optional(),
      category: z.string().min(1),
      title: z.string().min(2),
      summary: z.string().min(6),
      action_rule: z.string().min(4),
      applies_to: z.enum(["BUY", "SELL", "HOLD", "RISK", "ALL"]).default("ALL"),
      confidence: z
        .union([z.number(), z.string()])
        .nullable()
        .optional()
        .transform((v) => normalizeInsightConfidence(v)),
    }),
  ).default([]),
  next_day_focus: z.array(z.string()).default([]),
});

/** 幂等写入或更新单条投资决策档案，确保每一笔买/卖/持有/风控拦截都可追溯学习。 */
export async function recordDecisionLog(input: DecisionLogInput): Promise<void> {
  await sql`
    INSERT INTO stock_decision_logs (
      decision_key, business_date, decision_type, plan_id, client_order_id,
      instrument, stock_name, sector_name, action, model_used,
      jev_decision_json, quant_rank, quant_score, sentiment_score, risk_temp,
      evidence_json, reasoning_md, risk_verdict, execution_result_json, updated_at
    )
    VALUES (
      ${input.decisionKey}, ${input.businessDate}::date, ${input.decisionType},
      ${input.planId ?? null}, ${input.clientOrderId ?? null},
      ${input.instrument ?? null}, ${input.stockName ?? ""}, ${input.sectorName ?? ""},
      ${input.action}, ${input.modelUsed},
      ${sql.json((input.jevDecision ?? {}) as never)},
      ${input.quantRank ?? null}, ${input.quantScore ?? null},
      ${input.sentimentScore ?? null}, ${input.riskTemp ?? null},
      ${sql.json((input.evidence ?? {}) as never)},
      ${input.reasoningMd}, ${input.riskVerdict ?? "ALLOW"},
      ${sql.json((input.executionResult ?? {}) as never)}, now()
    )
    ON CONFLICT (decision_key) DO UPDATE SET
      client_order_id = COALESCE(EXCLUDED.client_order_id, stock_decision_logs.client_order_id),
      model_used = EXCLUDED.model_used,
      jev_decision_json = EXCLUDED.jev_decision_json,
      reasoning_md = EXCLUDED.reasoning_md,
      risk_verdict = EXCLUDED.risk_verdict,
      execution_result_json = CASE
        WHEN EXCLUDED.execution_result_json::text <> '{}' THEN EXCLUDED.execution_result_json
        ELSE stock_decision_logs.execution_result_json
      END,
      updated_at = now()
  `;
}

/** 将最新 FIFO 已实现成交结果回写到对应的决策学习档案中，自动标注 WIN/LOSS/NEUTRAL 与真实收益率。 */
export async function syncDecisionOutcomesFromLedger(): Promise<number> {
  const trades = await sql<{
    instrument: string;
    buy_date: string;
    sell_date: string;
    net_return: number;
    gross_profit: number;
    net_profit: number;
    buy_order_id: string;
    sell_order_id: string;
  }[]>`
    SELECT instrument, to_char(buy_date, 'YYYY-MM-DD') AS buy_date,
           to_char(sell_date, 'YYYY-MM-DD') AS sell_date,
           net_return, gross_profit, net_profit, buy_order_id, sell_order_id
    FROM stock_realized_trades
    ORDER BY sell_date DESC
    LIMIT 100
  `;
  let updated = 0;
  for (const t of trades) {
    const outcome = t.net_profit > 0 ? "WIN" : t.net_profit < 0 ? "LOSS" : "NEUTRAL";
    const res = await sql`
      UPDATE stock_decision_logs
      SET outcome_status = ${outcome},
          realized_return = ${t.net_return},
          updated_at = now()
      WHERE instrument = ${t.instrument}
        AND (business_date = ${t.buy_date}::date OR business_date = ${t.sell_date}::date)
        AND outcome_status = 'PENDING'
    `;
    updated += res.count;
  }
  return updated;
}

/**
 * 每日投资数据总结、复盘与投资心得生成（`stockReview` 能力，完整记账）。
 * 拆成两次模型调用：第一次出复盘正文，第二次基于正文沉淀教训与心得规则，避免单次长 JSON 超输出预算被截断。
 */
export async function generateDailyInvestmentReview(opts: {
  reviewDate?: string;
  attemptTag?: string;
} = {}) {
  const reviewDate = opts.reviewDate ?? beijingDate(Date.now());
  await syncDecisionOutcomesFromLedger();

  const [quant, trading, tracking, dayDecisions, dailyRows, prevReviews, existingInsights] = await Promise.all([
    getQuantDashboardData(),
    getTradingConsoleData(),
    getTrackingDashboardData().catch(() => ({
      holding: [],
      postSell: [],
      stats: { holdingCount: 0, postSellCount: 0, strongSellAlerts: 0, validatedExits: 0, missedExits: 0 },
    })),
    sql<{
      decision_key: string;
      decision_type: string;
      instrument: string | null;
      stock_name: string;
      sector_name: string;
      action: string;
      model_used: string;
      quant_rank: number | null;
      quant_score: number | null;
      sentiment_score: number | null;
      risk_temp: number | null;
      reasoning_md: string;
      risk_verdict: string;
      jev_decision_json: Record<string, unknown>;
      execution_result_json: Record<string, unknown>;
      outcome_status: string;
      realized_return: number | null;
    }[]>`
      SELECT decision_key, decision_type, instrument, stock_name, sector_name, action,
             model_used, quant_rank, quant_score, sentiment_score, risk_temp,
             reasoning_md, risk_verdict, jev_decision_json, execution_result_json,
             outcome_status, realized_return
      FROM stock_decision_logs
      WHERE business_date <= ${reviewDate}::date
      ORDER BY business_date DESC, created_at DESC
      LIMIT 30
    `,
    sql<{
      report_date: string;
      wind_direction: string;
      risk_appetite_score: number;
      xwlb_divergence_direction: string;
      xwlb_divergence_score: number;
      lead_paragraph: string;
    }[]>`
      SELECT to_char(report_date, 'YYYY-MM-DD') AS report_date, wind_direction,
             risk_appetite_score, xwlb_divergence_direction, xwlb_divergence_score, lead_paragraph
      FROM stock_daily_editions
      ORDER BY report_date DESC
      LIMIT 1
    `,
    sql<{ review_date: string; headline: string; lessons_json: InvestmentLesson[] }[]>`
      SELECT to_char(review_date, 'YYYY-MM-DD') AS review_date, headline, lessons_json
      FROM stock_investment_reviews
      WHERE review_date < ${reviewDate}::date
      ORDER BY review_date DESC
      LIMIT 3
    `,
    listDistilledInsights({ status: "ACTIVE", limit: 15 }).catch(() => [] as DistilledInsightView[]),
  ]);

  const dailyEd = dailyRows[0];
  const ensModel = quant.models.find((m) => m.modelId === "ENSEMBLE_FUSION");
  const dataSummary = {
    reviewDate,
    totalEquity: trading.account.totalEquity,
    initialCash: trading.account.initialCash,
    availableCash: trading.account.availableCash,
    marketValue: trading.account.marketValue,
    openPositionsCount: trading.positions.length,
    closedTrades: trading.realizedSummary.closedTrades,
    winRate: trading.realizedSummary.winRate,
    grossProfit: trading.realizedSummary.grossProfit,
    netProfit: trading.realizedSummary.netProfit,
    totalFees: trading.realizedSummary.totalFees,
    decisionCount: dayDecisions.length,
    riskBlocksCount: dayDecisions.filter((d) => d.risk_verdict === "BLOCK").length,
    riskAppetiteScore: dailyEd?.risk_appetite_score ?? 50,
    windDirection: dailyEd?.wind_direction ?? "结构轮动",
    xwlbDivergenceScore: dailyEd?.xwlb_divergence_score ?? 0,
    ensembleRankIc: Number(ensModel?.metrics?.rankIcMean ?? 0),
    top3Quant: quant.rankings.slice(0, 3).map((r) => `${r.stockName}(${r.code})#${r.rank}`),
  };

  let modelUsed = "deterministic-review-v1";
  let headline = `${reviewDate} 投资复盘：总权益 ¥${dataSummary.totalEquity.toFixed(2)}，记录 ${dayDecisions.length} 项决策`;
  let dailyReviewMd = "";
  let insightsMd = "";
  let decisionReflections: Array<{ decision_key: string; reflection: string }> = [];
  let lessons: InvestmentLesson[] = [];
  let distilledInputs: DistilledInsightInput[] = [];
  let nextDayFocus: string[] = [];

  if (config.modelCallsEnabled) {
    try {
      const res = await runStockChatJson({
        capability: "stockReview",
        purpose: "stock_daily_investment_review",
        subject: `investment_review:${reviewDate}`,
        promptVersion: `${INVESTMENT_REVIEW_PROMPT_VERSION}-body`,
        system:
          "你是资深 A 股量化交易员与投资复盘教练。请客观、犀利、不粉饰错误地复盘当日投资数据、长期跟踪标的（含持有中与卖后追踪验证）与全部决策，严格输出 JSON。",
        user: `请基于以下【当日投资数据、量化排名、持仓与卖后长期跟踪档案、全部投资决策档案与风控拦截】，撰写今日投资复盘正文，严格输出 JSON：
{
  "headline": "35字内核心复盘标题（点出市场温度、操作纪律与盈亏/风控焦点）",
  "daily_review_md": "结构化 Markdown 每日复盘（含：一、今日投资数据与仓位体检；二、持有中与已卖出标的长期跟踪复盘（结合板块、新闻联播与买卖后走势验证）；三、逐笔决策质量剖析与因子一致性检验）",
  "insights_md": "深度投资心得（200-450字，结合今日真实盘面、卖后验证与纪律执行，写给投资者复盘学习的干货认知）",
  "decision_reflections": [
    { "decision_key": "对应决策的 decision_key", "reflection": "针对该笔决策的简短复盘点评（40字内）" }
  ]
}

【当日投资数据汇总】
${JSON.stringify(dataSummary, null, 2)}

【当前持仓与成交】
${JSON.stringify({ positions: trading.positions, recentOrders: trading.orderAttempts.slice(0, 10), realizedTrades: trading.realizedTrades.slice(0, 10) }, null, 2)}

【买入后 & 卖出后长期跟踪档案（含板块/联播/投资洞察最新研判）】
${JSON.stringify(
  {
    stats: tracking.stats,
    holding: tracking.holding.map((w) => ({
      stock: `${w.stockName}(${w.code})`,
      sector: w.sectorName,
      entryDate: w.entryDate,
      entryPrice: w.entryPrice,
      lastPrice: w.lastPrice,
      sinceEntryPct: w.sinceEntryPct,
      trackingDays: w.trackingDays,
      stance: w.latestStance,
      signalScore: w.latestSignalScore,
      summary: w.latestSummary,
      actionSuggestion: w.notes[0]?.actionSuggestion ?? "",
      latestAnalysisSnippet: w.notes[0]?.analysisMd?.slice(0, 420) ?? "",
    })),
    postSell: tracking.postSell.map((w) => ({
      stock: `${w.stockName}(${w.code})`,
      sector: w.sectorName,
      exitDate: w.exitDate,
      exitPrice: w.exitPrice,
      lastPrice: w.lastPrice,
      sinceExitPct: w.sinceExitPct,
      trackingDays: w.trackingDays,
      stance: w.latestStance,
      signalScore: w.latestSignalScore,
      summary: w.latestSummary,
      actionSuggestion: w.notes[0]?.actionSuggestion ?? "",
      latestAnalysisSnippet: w.notes[0]?.analysisMd?.slice(0, 420) ?? "",
    })),
  },
  null,
  2,
)}

【近期投资决策档案】
${JSON.stringify(dayDecisions.slice(0, 15), null, 2)}

【股市日报大势参考】
${JSON.stringify(dailyEd ?? {}, null, 2)}`,
        schema: DailyReviewBodySchema,
        maxTokens: 8192,
        temperature: 0.25,
        attemptTag: opts.attemptTag,
      });

      modelUsed = res.model;
      headline = res.data.headline.trim();
      dailyReviewMd = res.data.daily_review_md.trim();
      insightsMd = res.data.insights_md.trim();
      decisionReflections = res.data.decision_reflections;

      for (const ref of decisionReflections) {
        if (!ref.decision_key || !ref.reflection) continue;
        await sql`
          UPDATE stock_decision_logs
          SET post_reflection = ${ref.reflection}, updated_at = now()
          WHERE decision_key = ${ref.decision_key}
        `;
      }
    } catch (err) {
      console.warn("[stock/journal] daily review body call fell back to deterministic summary:", err instanceof Error ? err.message : String(err));
    }

    if (dailyReviewMd) {
      try {
        const res = await runStockChatJson({
          capability: "stockReview",
          purpose: "stock_daily_investment_review",
          subject: `investment_review_insights:${reviewDate}`,
          promptVersion: `${INVESTMENT_REVIEW_PROMPT_VERSION}-insights`,
          system:
            "你是资深 A 股量化交易员与投资复盘教练。你刚刚已经完成了今日投资复盘的前半段正文，现在请直接承接你上一步的生成结果继续续写后半段（提炼可复用教训、沉淀长期复盘心得库、列出明日重点观察项），保持观点、数据与结论与前半段严格一致，不要重复输出前半段字段，严格输出 JSON。",
          user: `以下是你上一步刚刚生成的【今日复盘前半段结果】，请直接在此基础上续写后半段 JSON（lessons、distilled_insights、next_day_focus），将真正可落地到下一阶段开放验证（买点准入、卖点离场、持仓跟踪与仓位风控）的复盘心得沉淀进长期心得库，严格输出 JSON：
{
  "lessons": [
    {
      "tag": "仓位管理 | 情绪周期 | 风控纪律 | 量化因子 | 择时执行 | 长期跟踪",
      "title": "简短心得标题",
      "detail": "具体观察与原因剖析",
      "rule_update": "可沉淀为下一交易日规则或检查项的具体动作"
    }
  ],
  "distilled_insights": [
    {
      "insight_key": "可选：若本次复盘再次印证或修正了【已沉淀复盘心得库】里的某条心得，请原样填入其 insight_key 以完成强化沉淀；全新心得留空",
      "category": "买点纪律 | 卖点纪律 | 仓位管理 | 风控纪律 | 情绪周期 | 量化因子 | 长期跟踪",
      "title": "18字内精炼可复用心得标题",
      "summary": "60字内提炼的底层经验与适用场景",
      "action_rule": "60字内给「开放验证」AI 交易计划与准入裁决直接执行的硬规则或检查项",
      "applies_to": "BUY | SELL | HOLD | RISK | ALL",
      "confidence": 0.78
    }
  ],
  "next_day_focus": ["明日重点观察项1", "明日重点观察项2", "明日重点观察项3"]
}

【上一步已生成的今日复盘前半段（请承接此内容续写）】
${JSON.stringify({ headline, daily_review_md: dailyReviewMd, insights_md: insightsMd, decision_reflections: decisionReflections }, null, 2)}

【当日投资数据汇总】
${JSON.stringify(dataSummary, null, 2)}

【已沉淀的长期复盘心得库（请在此基础上强化、迭代或补充新心得，避免重复造词）】
${JSON.stringify(
  existingInsights.map((ins) => ({
    insight_key: ins.insightKey,
    category: ins.category,
    applies_to: ins.appliesTo,
    title: ins.title,
    summary: ins.summary,
    action_rule: ins.actionRule,
    reinforce_count: ins.reinforceCount,
    applied_count: ins.appliedCount,
    last_review_date: ins.lastReviewDate,
  })),
  null,
  2,
)}

【最近历史复盘（用于连续进化，避免重复废话）】
${JSON.stringify(prevReviews, null, 2)}`,
          schema: DailyReviewInsightsSchema,
          maxTokens: 6144,
          temperature: 0.25,
          attemptTag: opts.attemptTag,
        });

        if (res.model !== modelUsed) modelUsed = `${modelUsed} + ${res.model}`;
        lessons = res.data.lessons.slice(0, 5).map((l) => ({
          tag: l.tag,
          title: l.title,
          detail: l.detail,
          ruleUpdate: l.rule_update,
        }));
        distilledInputs = res.data.distilled_insights.slice(0, 5).map((d) => ({
          insightKey: d.insight_key,
          category: d.category,
          title: d.title,
          summary: d.summary,
          actionRule: d.action_rule,
          appliesTo: d.applies_to,
          confidence: d.confidence,
        }));
        nextDayFocus = res.data.next_day_focus.slice(0, 5);
      } catch (err) {
        console.warn("[stock/journal] daily review insights call fell back to deterministic lessons:", err instanceof Error ? err.message : String(err));
      }
    }
  }

  if (!dailyReviewMd) {
    dailyReviewMd = [
      `### 一、今日投资数据与仓位体检`,
      `- 总权益 **¥${dataSummary.totalEquity.toFixed(2)}**（初始 ¥${dataSummary.initialCash.toFixed(2)}），可用资金 ¥${dataSummary.availableCash.toFixed(2)}，当前持仓 ${dataSummary.openPositionsCount} 只。`,
      `- FIFO 闭环已实现净收益 **¥${dataSummary.netProfit.toFixed(2)}**（毛收益 ¥${dataSummary.grossProfit.toFixed(2)}，累计费用 ¥${dataSummary.totalFees.toFixed(2)}），胜率 ${(dataSummary.winRate * 100).toFixed(1)}%。`,
      `### 二、市场环境与决策记录`,
      `- 市场风险偏好温度 **${dataSummary.riskAppetiteScore}/100**（${dataSummary.windDirection}），联播偏离度 ${dataSummary.xwlbDivergenceScore}，量化融合模型样本外 RankIC = ${dataSummary.ensembleRankIc.toFixed(4)}。`,
      `- 本周期共记录 **${dayDecisions.length}** 条结构化投资决策（其中风控拦截 ${dataSummary.riskBlocksCount} 条），全部证据快照已永久留档供回溯学习。`,
    ].join("\n");
    insightsMd = `在风险温度 ${dataSummary.riskAppetiteScore}/100 的市场环境下，坚持「量化横截面排序 + Qwen Jev 概率决策 + 四层确定性风控」的解耦原则，比盲目追逐情绪波动更重要。低温度区主动控仓保护本金，待风险温度回升至 50 以上且政策×资金共振增强时再逐步放大敞口。`;
  }

  if (lessons.length === 0) {
    lessons = [
      {
        tag: "仓位管理",
        title: "市场冰点期严守 L1 仓位阀门",
        detail: `当前风险偏好温度 ${dataSummary.riskAppetiteScore}/100，确定性风控自动限制总敞口，避免弱势环境重仓挨打。`,
        ruleUpdate: "保持温度 <25 锁死 <=20% 仓位，绝不人工情绪化突破上限。",
      },
      {
        tag: "决策留痕",
        title: "决策与结果分离复盘",
        detail: "记录每一笔决策当时的量化排名、下行 CVaR、情感分数与风控结论，避免事后诸葛亮偏差。",
        ruleUpdate: "坚持每笔闭环卖出后对照原 Evidence 快照核查因子是否如期兑现。",
      },
    ];
  }

  if (nextDayFocus.length === 0) {
    nextDayFocus = [
      "观察大盘风险偏好温度是否脱离冰点区间并伴随涨停晋级率回升",
      "跟踪量化 Top5 候选在次日早盘/午后盘口的真实承接强度",
      "复核持仓股 T+1 排名变化与是否触发退仓保护线",
    ];
  }

  const [saved] = await sql`
    INSERT INTO stock_investment_reviews (
      review_date, model_used, headline, data_summary_json,
      daily_review_md, insights_md, lessons_json, next_day_focus_json,
      decision_count, updated_at
    )
    VALUES (
      ${reviewDate}::date, ${modelUsed}, ${headline}, ${sql.json(dataSummary as never)},
      ${dailyReviewMd}, ${insightsMd}, ${sql.json(lessons as never)},
      ${sql.json(nextDayFocus as never)}, ${dayDecisions.length}, now()
    )
    ON CONFLICT (review_date) DO UPDATE SET
      model_used = EXCLUDED.model_used,
      headline = EXCLUDED.headline,
      data_summary_json = EXCLUDED.data_summary_json,
      daily_review_md = EXCLUDED.daily_review_md,
      insights_md = EXCLUDED.insights_md,
      lessons_json = EXCLUDED.lessons_json,
      next_day_focus_json = EXCLUDED.next_day_focus_json,
      decision_count = EXCLUDED.decision_count,
      updated_at = now()
    RETURNING id, to_char(review_date, 'YYYY-MM-DD') AS review_date, model_used, headline,
              data_summary_json, daily_review_md, insights_md, lessons_json,
              next_day_focus_json, decision_count, created_at, updated_at
  `;

  // 将本次复盘心得沉淀进长期复盘心得库（若模型未单独输出 distilled_insights，则从 lessons 自动提炼）
  const insightsToPersist =
    distilledInputs.length > 0 ? distilledInputs : distillInsightsFromLessons(lessons);
  await persistDistilledReviewInsights({
    reviewDate,
    insights: insightsToPersist,
  });

  return saved!;
}

/** 开放只读查询：投资决策学习档案（支持代码/名称搜索、动作与结果筛选）。 */
export async function queryDecisionLogs(opts: {
  q?: string;
  action?: string;
  outcome?: string;
  date?: string;
  limit?: number;
} = {}) {
  const limit = Math.max(1, Math.min(opts.limit ?? 60, 200));
  const q = (opts.q ?? "").trim();
  const action = (opts.action ?? "").trim().toUpperCase();
  const outcome = (opts.outcome ?? "").trim().toUpperCase();
  const dateFilter = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date) ? opts.date : null;

  const rows = await sql<{
    id: string;
    decision_key: string;
    business_date: string;
    decision_type: string;
    plan_id: string | null;
    client_order_id: string | null;
    instrument: string | null;
    stock_name: string;
    sector_name: string;
    action: string;
    model_used: string;
    jev_decision_json: Record<string, unknown>;
    quant_rank: number | null;
    quant_score: number | null;
    sentiment_score: number | null;
    risk_temp: number | null;
    evidence_json: Record<string, unknown>;
    reasoning_md: string;
    risk_verdict: string;
    execution_result_json: Record<string, unknown>;
    outcome_status: string;
    realized_return: number | null;
    post_reflection: string | null;
    created_at: Date;
  }[]>`
    SELECT id, decision_key, to_char(business_date, 'YYYY-MM-DD') AS business_date,
           decision_type, plan_id, client_order_id, instrument, stock_name, sector_name,
           action, model_used, jev_decision_json, quant_rank, quant_score, sentiment_score,
           risk_temp, evidence_json, reasoning_md, risk_verdict, execution_result_json,
           outcome_status, realized_return, post_reflection, created_at
    FROM stock_decision_logs
    WHERE (${dateFilter}::date IS NULL OR business_date = ${dateFilter}::date)
      AND (${action} = '' OR action = ${action})
      AND (${outcome} = '' OR outcome_status = ${outcome})
      AND (${q} = '' OR stock_name ILIKE ${`%${q}%`} OR coalesce(instrument, '') ILIKE ${`%${q}%`} OR reasoning_md ILIKE ${`%${q}%`})
    ORDER BY business_date DESC, created_at DESC
    LIMIT ${limit}
  `;

  return rows.map((r) => ({
    id: Number(r.id),
    decisionKey: r.decision_key,
    businessDate: r.business_date,
    decisionType: r.decision_type,
    planId: r.plan_id,
    clientOrderId: r.client_order_id,
    instrument: r.instrument,
    code: r.instrument ? r.instrument.slice(2) : "",
    stockName: r.stock_name,
    sectorName: r.sector_name,
    action: r.action,
    modelUsed: r.model_used,
    jevDecision: r.jev_decision_json,
    quantRank: r.quant_rank,
    quantScore: r.quant_score,
    sentimentScore: r.sentiment_score,
    riskTemp: r.risk_temp,
    evidence: r.evidence_json,
    reasoningMd: r.reasoning_md,
    riskVerdict: r.risk_verdict,
    executionResult: r.execution_result_json,
    outcomeStatus: r.outcome_status,
    realizedReturn: r.realized_return,
    postReflection: r.post_reflection,
    createdAt: r.created_at.toISOString(),
  }));
}

/** 开放只读查询：复盘学习主页数据（每日复盘归档 + 指定/最新复盘详情 + 沉淀复盘心得库 + 决策统计与列表）。 */
export async function getInvestmentJournalPage(opts: { date?: string; q?: string; action?: string; outcome?: string } = {}) {
  const [archiveRows, statsRows, decisions, distilledInsights] = await Promise.all([
    sql<{
      review_date: string;
      headline: string;
      model_used: string;
      decision_count: number;
    }[]>`
      SELECT to_char(review_date, 'YYYY-MM-DD') AS review_date, headline, model_used, decision_count
      FROM stock_investment_reviews
      ORDER BY review_date DESC
      LIMIT 60
    `,
    sql<{
      total: string;
      wins: string;
      losses: string;
      blocked: string;
      buy_cnt: string;
      sell_cnt: string;
    }[]>`
      SELECT count(*)::text AS total,
             sum(CASE WHEN outcome_status = 'WIN' THEN 1 ELSE 0 END)::text AS wins,
             sum(CASE WHEN outcome_status = 'LOSS' THEN 1 ELSE 0 END)::text AS losses,
             sum(CASE WHEN risk_verdict = 'BLOCK' THEN 1 ELSE 0 END)::text AS blocked,
             sum(CASE WHEN action = 'BUY' THEN 1 ELSE 0 END)::text AS buy_cnt,
             sum(CASE WHEN action = 'SELL' THEN 1 ELSE 0 END)::text AS sell_cnt
      FROM stock_decision_logs
    `,
    queryDecisionLogs({ q: opts.q, action: opts.action, outcome: opts.outcome, date: opts.date, limit: 80 }),
    listDistilledInsights({ status: "ACTIVE", limit: 24 }),
  ]);

  const targetDate = opts.date && /^\d{4}-\d{2}-\d{2}$/.test(opts.date)
    ? opts.date
    : (archiveRows[0]?.review_date ?? null);

  const [activeReview] = targetDate
    ? await sql<{
        id: string;
        review_date: string;
        model_used: string;
        headline: string;
        data_summary_json: Record<string, unknown>;
        daily_review_md: string;
        insights_md: string;
        lessons_json: InvestmentLesson[];
        next_day_focus_json: string[];
        decision_count: number;
        updated_at: Date;
      }[]>`
        SELECT id, to_char(review_date, 'YYYY-MM-DD') AS review_date, model_used, headline,
               data_summary_json, daily_review_md, insights_md, lessons_json,
               next_day_focus_json, decision_count, updated_at
        FROM stock_investment_reviews
        WHERE review_date = ${targetDate}::date
        LIMIT 1
      `
    : [];

  const st = statsRows[0];
  return {
    today: beijingDate(Date.now()),
    archive: archiveRows.map((a) => ({
      reviewDate: a.review_date,
      headline: a.headline,
      modelUsed: a.model_used,
      decisionCount: a.decision_count,
    })),
    review: activeReview
      ? {
          id: Number(activeReview.id),
          reviewDate: activeReview.review_date,
          modelUsed: activeReview.model_used,
          headline: activeReview.headline,
          dataSummary: activeReview.data_summary_json,
          dailyReviewMd: activeReview.daily_review_md,
          insightsMd: activeReview.insights_md,
          lessons: Array.isArray(activeReview.lessons_json) ? activeReview.lessons_json : [],
          nextDayFocus: Array.isArray(activeReview.next_day_focus_json) ? activeReview.next_day_focus_json : [],
          decisionCount: activeReview.decision_count,
          updatedAt: activeReview.updated_at.toISOString(),
        }
      : null,
    decisionStats: {
      total: Number(st?.total ?? 0),
      wins: Number(st?.wins ?? 0),
      losses: Number(st?.losses ?? 0),
      blocked: Number(st?.blocked ?? 0),
      buyCount: Number(st?.buy_cnt ?? 0),
      sellCount: Number(st?.sell_cnt ?? 0),
    },
    distilledInsights,
    decisions,
  };
}
