import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLoaderData, useLocation, useNavigate } from "react-router";
import { loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import { DecisionEvidenceDrawer } from "./components/DecisionEvidenceDrawer";
import { InlineMarkdown, MarkdownContent } from "./components/MarkdownContent";
import {
  fetchDecisionLogsClient,
  type DecisionLogView,
  type DistilledInsightView,
  type InsightAppliesToView,
  type InvestmentJournalResponse,
} from "./api";

const APPLIES_TO_META: Record<InsightAppliesToView, { label: string; tone: "ok" | "accent" | "amber" | "hot" | "neutral" }> = {
  BUY: { label: "买入准入", tone: "accent" },
  SELL: { label: "卖出离场", tone: "hot" },
  HOLD: { label: "持仓跟踪", tone: "ok" },
  RISK: { label: "仓位风控", tone: "amber" },
  ALL: { label: "全流程", tone: "neutral" },
};

export const handle: Screen = { tab: "stock", name: "投资心得" };

export async function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  const sp = new URLSearchParams();
  for (const key of ["date", "q", "action", "outcome"]) {
    const val = url.searchParams.get(key);
    if (val) sp.set(key, val);
  }
  const qs = sp.toString();
  const journal = await loadOr404<InvestmentJournalResponse>(
    `/api/stock/journal${qs ? `?${qs}` : ""}`,
    { signal: request.signal },
  );
  return { journal, initialDate: sp.get("date") ?? "", initialQuery: sp.get("q") ?? "",
    initialAction: sp.get("action") ?? "", initialOutcome: sp.get("outcome") ?? "" };
}

export function meta() {
  return pageMeta({
    title: "投资复盘、每日心得与全量决策学习档案",
    description: "每日自动汇总量化模拟盘投资数据、AI 深度复盘与投资心得，并永久留档全部买入、卖出、持有与风控拦截决策供查询学习。",
    path: "/stock/journal",
  });
}

function fmtMoney(v: unknown): string {
  if (v === null || v === undefined) return "--";
  const n = Number(v);
  if (!Number.isFinite(n)) return "--";
  return `¥${n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  const p = v * 100;
  return `${p >= 0 ? "+" : ""}${p.toFixed(2)}%`;
}

function MarkdownBlocks({ text }: { text: string }) {
  return <MarkdownContent text={text} density="comfortable" />;
}

export default function StockJournalPage() {
  const data = useLoaderData<typeof loader>();
  const { key } = useLocation();
  return <JournalContent key={key} {...data} />;
}

function JournalContent({ journal, initialDate, initialQuery, initialAction, initialOutcome }: Awaited<ReturnType<typeof loader>>) {
  const navigate = useNavigate();

  const [decisions, setDecisions] = useState<DecisionLogView[]>(journal.decisions);
  const [searchQ, setSearchQ] = useState(initialQuery);
  const [actionFilter, setActionFilter] = useState(initialAction);
  const [outcomeFilter, setOutcomeFilter] = useState(initialOutcome);
  const [filtering, setFiltering] = useState(false);
  const [filterError, setFilterError] = useState<string | null>(null);
  const filterRequest = useRef<AbortController | null>(null);
  useEffect(() => () => filterRequest.current?.abort(), []);
  const [drawerDecisionKey, setDrawerDecisionKey] = useState<string | null>(null);
  const [insightStageFilter, setInsightStageFilter] = useState<"" | InsightAppliesToView>("");
  const [showAllInsights, setShowAllInsights] = useState(false);

  const activeDecision = useMemo(
    () => (drawerDecisionKey ? decisions.find((d) => d.decisionKey === drawerDecisionKey) ?? null : null),
    [decisions, drawerDecisionKey],
  );

  const review = journal.review;
  const ds = (review?.dataSummary ?? {}) as Record<string, unknown>;
  const marketLabel = [
    typeof ds.windDirection === "string" && ds.windDirection,
    typeof ds.riskAppetiteScore === "number" && `风险温度 ${ds.riskAppetiteScore}/100`,
  ].filter(Boolean).join(" · ");
  const reviewMetrics = [
    { label: "总权益", value: ds.totalEquity == null ? null : fmtMoney(ds.totalEquity) },
    { label: "可用资金", value: ds.availableCash == null ? null : fmtMoney(ds.availableCash) },
    { label: "累计已实现净盈亏", value: ds.netProfit == null ? null : fmtMoney(ds.netProfit) },
    { label: "累计平仓胜率 / 笔数", value: Number(ds.closedTrades) > 0 && typeof ds.winRate === "number"
      ? `${(ds.winRate * 100).toFixed(1)}% · ${ds.closedTrades}` : null },
    { label: "融合模型排名相关性", value: typeof ds.ensembleRankIc === "number" ? ds.ensembleRankIc.toFixed(4) : null },
    { label: "留档决策 / 拦截", value: review ? `${review.decisionCount} / ${ds.riskBlocksCount ?? 0}` : null },
  ];
  const distilledInsights: DistilledInsightView[] = journal.distilledInsights ?? [];
  const filteredInsights = insightStageFilter
    ? distilledInsights.filter((ins) => ins.appliesTo === insightStageFilter || ins.appliesTo === "ALL")
    : distilledInsights;
  const visibleInsights = showAllInsights ? filteredInsights : filteredInsights.slice(0, 4);

  const applyFilter = async (next: { q?: string; action?: string; outcome?: string }) => {
    const q = next.q !== undefined ? next.q : searchQ;
    const action = next.action !== undefined ? next.action : actionFilter;
    const outcome = next.outcome !== undefined ? next.outcome : outcomeFilter;
    filterRequest.current?.abort();
    const request = new AbortController();
    filterRequest.current = request;
    setFiltering(true);
    setFilterError(null);
    setDrawerDecisionKey(null);
    try {
      const items = await fetchDecisionLogsClient({
        q: q || undefined,
        action: action || undefined,
        outcome: outcome || undefined,
        date: initialDate || undefined,
        limit: 100,
      }, request.signal);
      if (!request.signal.aborted) setDecisions(items);
    } catch {
      if (!request.signal.aborted) setFilterError("决策记录加载失败，请重试");
    } finally {
      if (!request.signal.aborted) setFiltering(false);
    }
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-ui-heading-lg font-semibold leading-[1.3] text-ink">投资复盘、心得与决策学习档案</h1>
            <Badge tone="ok">开放式验证 · 无需登录</Badge>
            {review && <Badge tone="accent">模型：{review.modelUsed}</Badge>}
          </div>
          <p className="mt-1.5 text-ui-label leading-relaxed text-ink-3 lg:text-ui-label-lg">
            每晚（21:40）由 AI 自动总结投资数据、剖析每笔决策对错并沉淀投资心得；二元准入裁决与冻结证据永久留档。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/stock/trading"
            className="rounded-control border border-line bg-surface px-3.5 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink"
          >
            前往开放验证台
          </Link>
        </div>
      </header>

      {/* 历史复盘日期归档条 */}
      {journal.archive.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-ui-caption text-ink-4">复盘归档：</span>
          <button
            type="button"
            onClick={() => navigate("/stock/journal")}
            className={`rounded-control border px-2.5 py-1 text-ui-caption-lg font-medium ${
              !initialDate ? "border-accent bg-accent text-accent-contrast" : "border-line bg-surface text-ink-2 hover:text-ink"
            }`}
          >
            最新全部
          </button>
          {journal.archive.slice(0, 14).map((a) => {
            const active = review?.reviewDate === a.reviewDate && Boolean(initialDate);
            return (
              <button
                key={a.reviewDate}
                type="button"
                onClick={() => navigate(`/stock/journal?date=${encodeURIComponent(a.reviewDate)}`)}
                className={`rounded-control border px-2.5 py-1 font-mono text-ui-caption-lg ${
                  active ? "border-accent bg-accent text-accent-contrast" : "border-line bg-surface text-ink-2 hover:text-ink"
                }`}
              >
                {a.reviewDate} ({a.decisionCount})
              </button>
            );
          })}
        </div>
      )}

      {/* 1. 每日投资复盘与投资心得 */}
      {!review ? (
        <EmptyState title="尚未生成每日投资复盘">
          每个交易日晚间（21:40）由 AI 自动汇总模拟盘账户、长期跟踪进展与全量决策记录，生成每日复盘与投资心得。
        </EmptyState>
      ) : (
        <section className="space-y-4">
          <div className="rounded-card border border-line bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft pb-3.5">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="accent">{review.reviewDate}</Badge>
                  {marketLabel && <span className="text-ui-caption-lg text-ink-4">{marketLabel}</span>}
                </div>
                <h2 className="mt-2 text-ui-heading font-bold leading-[1.35] text-ink">{review.headline}</h2>
              </div>
              <span className="font-mono text-ui-caption text-ink-4">
                更新于 {review.updatedAt.slice(0, 16).replace("T", " ")} UTC
              </span>
            </div>

            <dl className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
              {reviewMetrics.filter(({ value }) => value !== null).map(({ label, value }) => (
                <div key={label} className="rounded-control border border-line-soft p-3">
                  <dt className="text-ui-caption text-ink-4">{label}</dt>
                  <dd className="num mt-0.5 text-ui-body-lg font-bold text-ink">{value}</dd>
                </div>
              ))}
            </dl>

            {/* 复盘正文 + 投资心得 */}
            <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
              <div className="rounded-control border border-line-soft p-4.5">
                <h3 className="mb-2.5 text-ui-body-lg font-bold text-ink">每日复盘剖析</h3>
                <MarkdownBlocks text={review.dailyReviewMd} />
              </div>
              <div className="space-y-4">
                <div className="rounded-control border border-line-soft p-4.5">
                  <h3 className="mb-2.5 text-ui-body-lg font-bold text-ink">今日投资心得</h3>
                  <MarkdownBlocks text={review.insightsMd} />
                </div>
                {review.nextDayFocus.length > 0 && (
                  <div className="rounded-control border border-line-soft p-4.5">
                    <h3 className="mb-2.5 text-ui-body font-bold text-ink">下一交易日重点观察</h3>
                    <ul className="space-y-2 text-ui-body-sm leading-[1.7] text-ink-2">
                      {review.nextDayFocus.map((item, i) => (
                        <li key={i} className="flex gap-2">
                          <span className="font-mono font-bold text-accent">{i + 1}.</span>
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* 沉淀复盘心得卡片（跨日沉淀并自动注入开放验证） */}
                <div id="distilled-insights" className="rounded-control border border-line-soft p-4.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-ui-body font-bold text-ink">沉淀复盘心得</h3>
                      <Badge tone="ok">已接入开放验证 · {distilledInsights.length} 条</Badge>
                    </div>
                    <Link
                      to="/stock/trading"
                      className="text-ui-caption-lg font-medium text-accent hover:underline"
                    >
                      查看开放验证应用 →
                    </Link>
                  </div>
                  <p className="mt-1.5 text-ui-caption-lg leading-relaxed text-ink-4">
                    每日复盘提炼的高价值心得跨日去重、强化沉淀于此，在开放验证生成交易计划、AI 准入裁决与持仓跟踪时自动引用。
                  </p>

                  {distilledInsights.length > 0 && (
                    <div className="mt-3 flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          ["", "全部"],
                          ["BUY", "买入准入"],
                          ["SELL", "卖出离场"],
                          ["HOLD", "持仓跟踪"],
                          ["RISK", "仓位风控"],
                        ] as Array<["" | InsightAppliesToView, string]>
                      ).map(([code, label]) => {
                        const active = insightStageFilter === code;
                        return (
                          <button
                            key={code || "all"}
                            type="button"
                            onClick={() => {
                              setInsightStageFilter(code);
                              setShowAllInsights(false);
                            }}
                            className={`rounded-control border px-2.5 py-0.5 text-ui-caption font-medium transition-colors ${
                              active
                                ? "border-accent bg-accent text-accent-contrast"
                                : "border-line bg-surface text-ink-3 hover:text-ink"
                            }`}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {filteredInsights.length === 0 ? (
                    <p className="mt-3 text-ui-label text-ink-4">
                      {distilledInsights.length === 0
                        ? "完成每日复盘后，将自动提炼并沉淀可复用的复盘心得，供后续开放验证直接调用。"
                        : "当前维度下暂无沉淀心得，可切换「全部」查看。"}
                    </p>
                  ) : (
                    <div className="mt-3 space-y-2.5">
                      {visibleInsights.map((ins) => {
                        const stageMeta = APPLIES_TO_META[ins.appliesTo] ?? APPLIES_TO_META.ALL;
                        return (
                          <div key={ins.insightKey} className="rounded-control border border-line-soft bg-bg-sunk/60 p-3.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge tone="neutral">{ins.category}</Badge>
                                <Badge tone={stageMeta.tone}>{stageMeta.label}</Badge>
                                <span className="text-ui-body-sm font-semibold text-ink">{ins.title}</span>
                              </div>
                              <div className="flex items-center gap-2 font-mono text-ui-caption text-ink-4">
                                <span>沉淀 {ins.reinforceCount} 次</span>
                                {ins.appliedCount > 0 && (
                                  <span className="text-accent">验证已用 {ins.appliedCount} 次</span>
                                )}
                              </div>
                            </div>
                            <p className="mt-1.5 text-ui-label leading-[1.65] text-ink-2">{ins.summary}</p>
                            {ins.actionRule && ins.actionRule !== ins.summary && (
                              <p className="mt-1.5 text-ui-label leading-[1.65] text-accent">
                                开放验证执行规则：{ins.actionRule}
                              </p>
                            )}
                            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-ui-caption text-ink-4">
                              <span>首次 {ins.firstReviewDate}</span>
                              <span>最近强化 {ins.lastReviewDate}</span>
                              {ins.lastAppliedDate && <span>最近验证 {ins.lastAppliedDate}</span>}
                            </div>
                          </div>
                        );
                      })}
                      {filteredInsights.length > 4 && (
                        <button
                          type="button"
                          onClick={() => setShowAllInsights((prev) => !prev)}
                          className="w-full rounded-control border border-line bg-surface py-1.5 text-ui-caption-lg font-medium text-ink-2 hover:border-accent hover:text-ink"
                        >
                          {showAllInsights ? "收起部分心得" : `展开全部 ${filteredInsights.length} 条沉淀心得`}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* 当日提炼纪律卡片 */}
            {review.lessons.length > 0 && (
              <div className="mt-5">
                <h3 className="mb-2.5 text-ui-body font-bold text-ink">当日提炼纪律与系统进化项</h3>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {review.lessons.map((lesson, idx) => (
                    <div key={idx} className="rounded-control border border-line-soft p-4">
                      <div className="flex items-center gap-2">
                        <Badge tone="neutral">{lesson.tag}</Badge>
                        <span className="text-ui-body font-semibold text-ink">{lesson.title}</span>
                      </div>
                      <p className="mt-2 text-ui-body-sm leading-[1.7] text-ink-2">{lesson.detail}</p>
                      {lesson.ruleUpdate && (
                        <p className="mt-2 text-ui-label leading-[1.65] text-accent">规则固化：{lesson.ruleUpdate}</p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 2. 全量投资决策学习档案（可搜索、筛选、展开冻结证据与 Jev 概率分布） */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-ui-heading-sm font-semibold text-ink">全量投资决策学习档案</h2>
            <p className="mt-0.5 text-ui-caption-lg text-ink-4">
              {initialDate ? "当日" : "累计"} {journal.decisionStats.total} 条决策（成交买单 {journal.decisionStats.buyCount} · 成交卖单 {journal.decisionStats.sellCount} · 风控拦截 {journal.decisionStats.blocked} · 平仓净盈 {journal.decisionStats.wins} / 净亏 {journal.decisionStats.losses}）
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void applyFilter({ q: searchQ });
              }}
              placeholder="搜股票名 / 代码 / 理由..."
              className="rounded-control border border-line bg-surface px-3 py-1.5 text-ui-label text-ink outline-none focus:border-accent"
            />
            <select
              value={actionFilter}
              onChange={(e) => {
                setActionFilter(e.target.value);
                void applyFilter({ action: e.target.value });
              }}
              className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-ui-label text-ink"
            >
              <option value="">全部动作</option>
              <option value="BUY">BUY 买入</option>
              <option value="SELL">SELL 卖出</option>
              <option value="HOLD">HOLD 持有</option>
              <option value="RISK_BLOCKED">RISK_BLOCKED 拦截</option>
            </select>
            <select
              value={outcomeFilter}
              onChange={(e) => {
                setOutcomeFilter(e.target.value);
                void applyFilter({ outcome: e.target.value });
              }}
              className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-ui-label text-ink"
            >
              <option value="">全部结果</option>
              <option value="WIN">WIN 盈利</option>
              <option value="LOSS">LOSS 亏损</option>
              <option value="PENDING">PENDING 待兑现</option>
            </select>
            <button
              type="button"
              disabled={filtering}
              onClick={() => void applyFilter({})}
              className="rounded-control border border-line bg-surface px-3.5 py-1.5 text-ui-label font-medium text-ink hover:border-accent disabled:opacity-50"
            >
              {filtering ? "查询中..." : "查询"}
            </button>
          </div>
        </div>

        {filterError ? (
          <p role="alert" className="text-ui-label text-ink">{filterError}</p>
        ) : filtering ? (
          <p role="status" className="text-ui-label text-ink-3">正在加载决策记录…</p>
        ) : decisions.length === 0 ? (
          <EmptyState title="暂无符合条件的投资决策记录">
            在「开放验证」页面生成交易计划或执行模拟盘后，每一笔买/卖/持有/风控拦截决策都将自动永久记录于此。
          </EmptyState>
        ) : (
          <div className="space-y-3">
            {decisions.map((d) => {
              const selected = drawerDecisionKey === d.decisionKey;
              const jev = d.jevDecision ?? {};
              const probs = jev.probabilities ?? {};
              return (
                <div
                  key={d.decisionKey}
                  className={`rounded-card border bg-surface p-4.5 transition-colors ${
                    selected ? "border-accent ring-1 ring-accent/25" : "border-line"
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        tone={
                          d.action === "RISK_BLOCKED"
                            ? "hot"
                            : d.action === "BUY"
                              ? "accent"
                              : d.action === "SELL"
                                ? "amber"
                                : "neutral"
                        }
                      >
                        {d.action}
                      </Badge>
                      <span className="text-ui-body-lg font-[650] text-ink">{d.stockName || d.instrument || "组合级"}</span>
                      {d.code && <span className="font-mono text-ui-caption-lg text-ink-4">{d.code}</span>}
                      {d.sectorName && <span className="text-ui-caption-lg text-ink-4">· {d.sectorName}</span>}
                      <Badge
                        tone={
                          d.outcomeStatus === "WIN"
                            ? "ok"
                            : d.outcomeStatus === "LOSS"
                              ? "hot"
                              : "neutral"
                        }
                      >
                        {d.outcomeStatus}
                        {d.realizedReturn !== null ? ` (${fmtPct(d.realizedReturn)})` : ""}
                      </Badge>
                      <Badge tone={d.riskVerdict === "BLOCK" ? "hot" : d.riskVerdict === "CAP" ? "amber" : "ok"}>
                        风控：{d.riskVerdict}
                      </Badge>
                    </div>

                    <div className="flex items-center gap-2 text-ui-caption-lg text-ink-4">
                      <span className="font-mono">{d.businessDate}</span>
                      <span>·</span>
                      <span className="font-mono">{d.modelUsed}</span>
                      <button
                        type="button"
                        onClick={() => setDrawerDecisionKey(d.decisionKey)}
                        className={`rounded-control border px-3 py-1 text-ui-label font-medium transition-colors ${
                          selected
                            ? "border-accent bg-accent-softer text-accent-ink"
                            : "border-line bg-surface text-ink-2 hover:border-line-strong hover:text-ink"
                        }`}
                      >
                        查看冻结证据
                      </button>
                    </div>
                  </div>

                  {/* 量化与 AI 准入裁决关键指标条 */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-caption-lg text-ink-3">
                    {d.quantRank !== null && <span>融合排名 <strong className="num text-ink">#{d.quantRank}</strong></span>}
                    {d.quantScore !== null && <span>综合分 <strong className="num text-ink">{(d.quantScore * 100).toFixed(1)}</strong></span>}
                    {d.sentimentScore !== null && <span>点时情感 <strong className="num text-ink">{d.sentimentScore >= 0 ? "+" : ""}{d.sentimentScore.toFixed(2)}</strong></span>}
                    {d.riskTemp !== null && <span>风险温度 <strong className="num text-ink">{d.riskTemp}/100</strong></span>}
                    {jev.verdict && (
                      <span>
                        准入裁决 <strong className={jev.verdict === "是" ? "text-accent" : "text-warn"}>{jev.verdict}</strong>
                        {jev.yesProb !== undefined ? `（P(是)=${(Number(jev.yesProb) * 100).toFixed(0)}%，风险否决=${jev.riskVeto ? "是" : "否"}）` : ""}
                      </span>
                    )}
                    {!jev.verdict && jev.actionChoice && (
                      <span>
                        AI 判别 <strong className="text-accent">{jev.actionChoice}</strong>
                        {jev.convictionScore ? ` · 信心 ${jev.convictionScore}/5` : ""}
                        {jev.confidence !== undefined ? ` · 置信 ${(Number(jev.confidence) * 100).toFixed(0)}%` : ""}
                      </span>
                    )}
                    {!jev.verdict && probs.buy !== undefined && (
                      <span className="font-mono">
                        P(买/持/卖/过)=
                        {(Number(probs.buy ?? 0) * 100).toFixed(0)}/
                        {(Number(probs.hold ?? 0) * 100).toFixed(0)}/
                        {(Number(probs.sell ?? 0) * 100).toFixed(0)}/
                        {(Number(probs.skip ?? 0) * 100).toFixed(0)}%
                      </span>
                    )}
                  </div>

                  <MarkdownContent text={d.reasoningMd} density="compact" className="mt-2.5" />

                  {d.postReflection && (
                    <div className="mt-2.5 rounded-control border border-line-soft px-3.5 py-2 text-ui-label leading-[1.65] text-accent">
                      事后复盘点评：<InlineMarkdown text={d.postReflection} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <DecisionEvidenceDrawer
        open={Boolean(activeDecision)}
        decision={activeDecision}
        decisions={decisions}
        onSelectDecision={setDrawerDecisionKey}
        onClose={() => setDrawerDecisionKey(null)}
      />
    </div>
  );
}
