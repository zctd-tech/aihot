import { useState } from "react";
import { Link, useLoaderData, useNavigate, useRevalidator } from "react-router";
import { loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import {
  fetchDecisionLogsClient,
  openGenerateReviewClient,
  type DecisionLogView,
  type InvestmentJournalResponse,
} from "./api";

export const handle: Screen = { tab: "stock", name: "复盘学习" };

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
  return { journal, initialDate: url.searchParams.get("date") ?? "" };
}

export function meta() {
  return pageMeta({
    title: "投资复盘、每日心得与全量决策学习档案",
    description: "每日自动汇总量化模拟盘投资数据、Qwen 深度复盘与投资心得，并永久留档全部买入、卖出、持有与风控拦截决策供查询学习。",
    path: "/stock/journal",
  });
}

function fmtMoney(v: unknown): string {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n)) return "--";
  return `¥${n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  const p = v * 100;
  return `${p >= 0 ? "+" : ""}${p.toFixed(2)}%`;
}

function MarkdownBlocks({ text }: { text: string }) {
  const lines = text.split("\n").map((l) => l.trimEnd());
  return (
    <div className="space-y-2 text-ui-caption leading-relaxed text-ink-2">
      {lines.map((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed) return null;
        if (trimmed.startsWith("### ")) {
          return (
            <h4 key={idx} className="pt-2 text-ui-label font-semibold text-ink">
              {trimmed.slice(4)}
            </h4>
          );
        }
        if (trimmed.startsWith("## ")) {
          return (
            <h3 key={idx} className="pt-2 text-ui-body font-bold text-ink">
              {trimmed.slice(3)}
            </h3>
          );
        }
        if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
          return (
            <div key={idx} className="flex gap-2 pl-1">
              <span className="text-accent">•</span>
              <span>{trimmed.slice(2).replace(/\*\*(.*?)\*\*/g, "$1")}</span>
            </div>
          );
        }
        return <p key={idx}>{trimmed.replace(/\*\*(.*?)\*\*/g, "$1")}</p>;
      })}
    </div>
  );
}

export default function StockJournalPage() {
  const { journal, initialDate } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const revalidator = useRevalidator();

  const [generating, setGenerating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const [decisions, setDecisions] = useState<DecisionLogView[]>(journal.decisions);
  const [searchQ, setSearchQ] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [outcomeFilter, setOutcomeFilter] = useState("");
  const [filtering, setFiltering] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const review = journal.review;
  const ds = (review?.dataSummary ?? {}) as Record<string, unknown>;

  const handleGenerateReview = async () => {
    if (generating) return;
    setGenerating(true);
    setNotice(null);
    setErrMsg(null);
    try {
      await openGenerateReviewClient(initialDate || undefined);
      setNotice("已完成当日投资数据汇总、Qwen 每日复盘与投资心得提炼");
      revalidator.revalidate();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : "复盘生成失败");
    } finally {
      setGenerating(false);
    }
  };

  const applyFilter = async (next: { q?: string; action?: string; outcome?: string }) => {
    const q = next.q !== undefined ? next.q : searchQ;
    const action = next.action !== undefined ? next.action : actionFilter;
    const outcome = next.outcome !== undefined ? next.outcome : outcomeFilter;
    setFiltering(true);
    try {
      const items = await fetchDecisionLogsClient({
        q: q || undefined,
        action: action || undefined,
        outcome: outcome || undefined,
        date: initialDate || undefined,
        limit: 100,
      });
      setDecisions(items);
    } finally {
      setFiltering(false);
    }
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-ui-title-3 font-bold tracking-[-0.02em] text-ink">投资复盘、心得与决策学习档案</h1>
            <Badge tone="ok">开放式验证 · 无需登录</Badge>
            {review && <Badge tone="accent">模型：{review.modelUsed}</Badge>}
          </div>
          <p className="mt-1.5 text-ui-caption text-ink-3">
            每日收盘后（15:45）与晚间计划后（21:40）由 DeepSeek 自动总结投资数据、剖析每笔决策对错并沉淀投资心得；Qwen Jev 的「是/否」二元裁决与冻结证据永久留档。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/stock/trading"
            className="rounded-control border border-line bg-surface px-3 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink"
          >
            前往开放验证台
          </Link>
          <button
            type="button"
            disabled={generating}
            onClick={() => void handleGenerateReview()}
            className="rounded-control bg-accent px-3.5 py-1.5 text-ui-label font-medium text-accent-contrast disabled:opacity-50"
          >
            {generating ? "DeepSeek 复盘生成中..." : "立即生成 / 刷新今日复盘"}
          </button>
        </div>
      </header>

      {notice && (
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-caption text-ink">{notice}</div>
      )}
      {errMsg && (
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-caption text-warn">{errMsg}</div>
      )}

      {/* 历史复盘日期归档条 */}
      {journal.archive.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-ui-caption-sm text-ink-4">复盘归档：</span>
          <button
            type="button"
            onClick={() => navigate("/stock/journal")}
            className={`rounded-control border px-2.5 py-1 text-ui-caption-sm font-medium ${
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
                className={`rounded-control border px-2.5 py-1 font-mono text-ui-caption-sm ${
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
          点击右上角「立即生成 / 刷新今日复盘」，系统将基于当前模拟盘账户、量化排名与全量决策记录，调用 Qwen 生成首份每日复盘与投资心得。
        </EmptyState>
      ) : (
        <section className="space-y-4">
          <div className="rounded-card border border-line bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft pb-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone="accent">{review.reviewDate}</Badge>
                  <span className="text-ui-caption-sm text-ink-4">
                    风向：{String(ds.windDirection ?? "--")} · 风险温度 {String(ds.riskAppetiteScore ?? "--")}/100
                  </span>
                </div>
                <h2 className="mt-1.5 text-ui-heading font-bold text-ink">{review.headline}</h2>
              </div>
              <span className="font-mono text-ui-caption-sm text-ink-4">
                更新于 {review.updatedAt.slice(0, 16).replace("T", " ")} UTC
              </span>
            </div>

            {/* 每日投资数据 KPI */}
            <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-6">
              <div className="rounded-control border border-line-soft p-3">
                <div className="text-ui-caption-sm text-ink-4">总权益</div>
                <div className="num mt-0.5 text-ui-body font-bold text-ink">{fmtMoney(ds.totalEquity)}</div>
              </div>
              <div className="rounded-control border border-line-soft p-3">
                <div className="text-ui-caption-sm text-ink-4">可用资金</div>
                <div className="num mt-0.5 text-ui-body font-bold text-ink">{fmtMoney(ds.availableCash)}</div>
              </div>
              <div className="rounded-control border border-line-soft p-3">
                <div className="text-ui-caption-sm text-ink-4">FIFO 已实现净收益</div>
                <div className="num mt-0.5 text-ui-body font-bold text-ink">{fmtMoney(ds.netProfit)}</div>
              </div>
              <div className="rounded-control border border-line-soft p-3">
                <div className="text-ui-caption-sm text-ink-4">闭环胜率 / 笔数</div>
                <div className="num mt-0.5 text-ui-body font-bold text-ink">
                  {(Number(ds.winRate ?? 0) * 100).toFixed(1)}% · {String(ds.closedTrades ?? 0)}
                </div>
              </div>
              <div className="rounded-control border border-line-soft p-3">
                <div className="text-ui-caption-sm text-ink-4">量化融合 RankIC</div>
                <div className="num mt-0.5 text-ui-body font-bold text-accent">
                  {Number(ds.ensembleRankIc ?? 0).toFixed(4)}
                </div>
              </div>
              <div className="rounded-control border border-line-soft p-3">
                <div className="text-ui-caption-sm text-ink-4">留档决策 / 拦截</div>
                <div className="num mt-0.5 text-ui-body font-bold text-ink">
                  {review.decisionCount} / {String(ds.riskBlocksCount ?? 0)}
                </div>
              </div>
            </div>

            {/* 复盘正文 + 投资心得 */}
            <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
              <div className="rounded-control border border-line-soft p-4">
                <h3 className="mb-2 text-ui-label font-bold text-ink">每日复盘剖析</h3>
                <MarkdownBlocks text={review.dailyReviewMd} />
              </div>
              <div className="space-y-4">
                <div className="rounded-control border border-line-soft p-4">
                  <h3 className="mb-2 text-ui-label font-bold text-ink">今日投资心得</h3>
                  <MarkdownBlocks text={review.insightsMd} />
                </div>
                {review.nextDayFocus.length > 0 && (
                  <div className="rounded-control border border-line-soft p-4">
                    <h3 className="mb-2 text-ui-label font-bold text-ink">下一交易日重点观察</h3>
                    <ul className="space-y-1.5 text-ui-caption text-ink-2">
                      {review.nextDayFocus.map((item, i) => (
                        <li key={i} className="flex gap-2">
                          <span className="font-mono font-bold text-accent">{i + 1}.</span>
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>

            {/* 可沉淀投资纪律卡片 */}
            {review.lessons.length > 0 && (
              <div className="mt-5">
                <h3 className="mb-2.5 text-ui-label font-bold text-ink">沉淀纪律与系统进化项</h3>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {review.lessons.map((lesson, idx) => (
                    <div key={idx} className="rounded-control border border-line-soft p-3.5">
                      <div className="flex items-center gap-2">
                        <Badge tone="neutral">{lesson.tag}</Badge>
                        <span className="text-ui-label font-semibold text-ink">{lesson.title}</span>
                      </div>
                      <p className="mt-1.5 text-ui-caption-sm text-ink-2">{lesson.detail}</p>
                      {lesson.ruleUpdate && (
                        <p className="mt-1.5 text-ui-caption-sm text-accent">规则固化：{lesson.ruleUpdate}</p>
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
            <h2 className="text-ui-heading font-semibold text-ink">全量投资决策学习档案</h2>
            <p className="text-ui-caption-sm text-ink-4">
              累计 {journal.decisionStats.total} 条决策（买入 {journal.decisionStats.buyCount} · 卖出 {journal.decisionStats.sellCount} · 风控拦截 {journal.decisionStats.blocked} · 已验真胜 {journal.decisionStats.wins} / 负 {journal.decisionStats.losses}）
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
              className="rounded-control border border-line bg-surface px-3 py-1.5 text-ui-caption text-ink outline-none focus:border-accent"
            />
            <select
              value={actionFilter}
              onChange={(e) => {
                setActionFilter(e.target.value);
                void applyFilter({ action: e.target.value });
              }}
              className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-ui-caption text-ink"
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
              className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-ui-caption text-ink"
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
              className="rounded-control border border-line bg-surface px-3 py-1.5 text-ui-caption font-medium text-ink hover:border-accent disabled:opacity-50"
            >
              {filtering ? "查询中..." : "查询"}
            </button>
          </div>
        </div>

        {decisions.length === 0 ? (
          <EmptyState title="暂无符合条件的投资决策记录">
            在「开放验证」页面生成交易计划或执行模拟盘后，每一笔买/卖/持有/风控拦截决策都将自动永久记录于此。
          </EmptyState>
        ) : (
          <div className="space-y-2.5">
            {decisions.map((d) => {
              const expanded = expandedKey === d.decisionKey;
              const jev = d.jevDecision ?? {};
              const probs = jev.probabilities ?? {};
              return (
                <div key={d.decisionKey} className="rounded-card border border-line bg-surface p-4">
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
                      <span className="text-ui-body font-bold text-ink">{d.stockName || d.instrument || "组合级"}</span>
                      {d.code && <span className="font-mono text-ui-caption-sm text-ink-4">{d.code}</span>}
                      {d.sectorName && <span className="text-ui-caption-sm text-ink-4">· {d.sectorName}</span>}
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

                    <div className="flex items-center gap-2 text-ui-caption-sm text-ink-4">
                      <span className="font-mono">{d.businessDate}</span>
                      <span>·</span>
                      <span className="font-mono">{d.modelUsed}</span>
                      <button
                        type="button"
                        onClick={() => setExpandedKey(expanded ? null : d.decisionKey)}
                        className="rounded-control border border-line px-2 py-0.5 text-ink-2 hover:text-ink"
                      >
                        {expanded ? "收起证据" : "查看冻结证据"}
                      </button>
                    </div>
                  </div>

                  {/* 量化与 Qwen Jev 关键指标条 */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-caption-sm text-ink-3">
                    {d.quantRank !== null && <span>融合排名 <strong className="num text-ink">#{d.quantRank}</strong></span>}
                    {d.quantScore !== null && <span>综合分 <strong className="num text-ink">{(d.quantScore * 100).toFixed(1)}</strong></span>}
                    {d.sentimentScore !== null && <span>点时情感 <strong className="num text-ink">{d.sentimentScore >= 0 ? "+" : ""}{d.sentimentScore.toFixed(2)}</strong></span>}
                    {d.riskTemp !== null && <span>风险温度 <strong className="num text-ink">{d.riskTemp}/100</strong></span>}
                    {jev.verdict && (
                      <span>
                        Jev 是/否 <strong className={jev.verdict === "是" ? "text-accent" : "text-warn"}>{jev.verdict}</strong>
                        {jev.yesProb !== undefined ? `（P(是)=${(Number(jev.yesProb) * 100).toFixed(0)}%，风险否决=${jev.riskVeto ? "是" : "否"}）` : ""}
                      </span>
                    )}
                    {!jev.verdict && jev.actionChoice && (
                      <span>
                        Jev 判别 <strong className="text-accent">{jev.actionChoice}</strong>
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

                  <p className="mt-2 whitespace-pre-line text-ui-caption text-ink-2">{d.reasoningMd}</p>

                  {d.postReflection && (
                    <div className="mt-2 rounded-control border border-line-soft px-3 py-1.5 text-ui-caption-sm text-accent">
                      事后复盘点评：{d.postReflection}
                    </div>
                  )}

                  {expanded && (
                    <div className="mt-3 grid grid-cols-1 gap-3 border-t border-line-soft pt-3 lg:grid-cols-2">
                      <div>
                        <div className="mb-1 text-ui-caption-sm font-semibold text-ink-3">冻结证据快照（Evidence Snapshot）</div>
                        <pre className="max-h-[220px] overflow-auto rounded-control border border-line-soft p-2.5 font-mono text-[11px] text-ink-3">
                          {JSON.stringify(d.evidence, null, 2)}
                        </pre>
                      </div>
                      <div>
                        <div className="mb-1 text-ui-caption-sm font-semibold text-ink-3">Qwen Jev 决策结构 & 执行回执</div>
                        <pre className="max-h-[220px] overflow-auto rounded-control border border-line-soft p-2.5 font-mono text-[11px] text-ink-3">
                          {JSON.stringify({ jevDecision: d.jevDecision, executionResult: d.executionResult }, null, 2)}
                        </pre>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
