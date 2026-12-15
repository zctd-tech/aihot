import { useMemo, useState } from "react";
import { Link, useLoaderData, useRevalidator } from "react-router";
import { loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import { HelpTip } from "./components/HelpTip";
import { InlineMarkdown } from "./components/MarkdownContent";
import { SentimentWaveCard } from "./components/SentimentWaveCard";
import { TRACKING_STANCE_META, TrackingDrawer } from "./components/TrackingDrawer";
import {
  toggleKillSwitchClient,
  type AppliedReviewInsightView,
  type JevDecisionView,
  type SentimentWaveResponse,
  type TrackingWatchView,
  type TradingConsoleResponse,
} from "./api";
import { PaperFundsPanel, PlanFundsReview } from "./paper-funds";
import { useStockAdmin } from "./layout";

export const handle: Screen = { tab: "stock", name: "开放验证" };

export async function loader({ request }: { request: Request }) {
  const [trading, sentimentWave] = await Promise.all([
    loadOr404<TradingConsoleResponse>("/api/stock/trading", { signal: request.signal }),
    loadOr404<SentimentWaveResponse>("/api/stock/sentiment-wave", { signal: request.signal }).catch(() => null),
  ]);
  return { trading, sentimentWave };
}

export function meta() {
  return pageMeta({
    title: "开放式模拟验证台 · AI 强信号决策与长期跟踪分析",
    description: "无需登录的开放式 A 股模拟盘验证台：AI 强信号买卖门禁、买入与卖出后全维度长期跟踪分析（融合投资洞察、复盘、投资板块与新闻联播）、L1–L4 硬风控与 FIFO 净收益闭环。",
    path: "/stock/trading",
  });
}

function fmtMoney(v: number): string {
  return `¥${v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtSignedPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
}

function fmtBeijingDateTime(iso: string | null | undefined, fallbackDate?: string | null): string {
  if (iso) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) {
      const bj = new Date(ms + 8 * 3600_000);
      const y = bj.getUTCFullYear();
      const m = String(bj.getUTCMonth() + 1).padStart(2, "0");
      const d = String(bj.getUTCDate()).padStart(2, "0");
      const hh = String(bj.getUTCHours()).padStart(2, "0");
      const mm = String(bj.getUTCMinutes()).padStart(2, "0");
      const ss = String(bj.getUTCSeconds()).padStart(2, "0");
      return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
    }
  }
  return fallbackDate ?? "--";
}

const PLAN_STATUS_LABELS: Record<string, { label: string; tone: "ok" | "hot" | "amber" | "neutral" }> = {
  AUTO_APPROVED: { label: "AI 自动放行", tone: "ok" },
  APPROVED: { label: "已批准", tone: "ok" },
  EXECUTING: { label: "撮合执行中", tone: "amber" },
  COMPLETED: { label: "已执行完成", tone: "ok" },
  PENDING_REVIEW: { label: "待复核", tone: "amber" },
  REJECTED: { label: "已驳回", tone: "hot" },
};

const ACTION_LABELS: Record<string, string> = {
  BUY: "强信号买入",
  SELL: "强信号卖出",
  HOLD: "继续持有跟踪",
};

function TrackingWatchCard({
  watch,
  selected,
  onOpenDrawer,
}: {
  watch: TrackingWatchView;
  selected: boolean;
  onOpenDrawer: (instrument: string) => void;
}) {
  const stanceInfo = TRACKING_STANCE_META[watch.latestStance] ?? { label: watch.latestStance, tone: "neutral" as const };
  const isHolding = watch.status === "HOLDING";
  const latestNote = watch.notes[0] ?? null;

  return (
    <div
      className={`rounded-card border bg-surface p-4.5 transition-colors ${
        selected ? "border-accent ring-1 ring-accent/25" : "border-line"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line-soft pb-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-subheading-sm font-[650] text-ink">{watch.stockName || watch.code}</span>
            <span className="font-mono text-ui-caption-lg text-ink-4">{watch.code}</span>
            {watch.sectorName && <Badge tone="neutral">{watch.sectorName}</Badge>}
            <Badge tone={stanceInfo.tone}>{stanceInfo.label}</Badge>
            {watch.latestSignalScore !== null && (
              <span className="font-mono text-ui-caption-lg text-ink-3">信号强度 {Math.round(watch.latestSignalScore)}/100</span>
            )}
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-caption-lg text-ink-4">
            {(watch.entryTime || watch.entryDate) && (
              <span className="font-mono">
                买入 {fmtBeijingDateTime(watch.entryTime, watch.entryDate)} @ ¥{watch.entryPrice.toFixed(2)}
              </span>
            )}
            {(watch.exitTime || watch.exitDate) && watch.exitPrice !== null && (
              <span className="font-mono">
                卖出 {fmtBeijingDateTime(watch.exitTime, watch.exitDate)} @ ¥{watch.exitPrice.toFixed(2)}
              </span>
            )}
            <span>现价 ¥{watch.lastPrice > 0 ? watch.lastPrice.toFixed(2) : "--"}</span>
            {isHolding ? (
              <span className="font-semibold text-ink">
                买入至今 {fmtSignedPct(watch.sinceEntryPct)}
              </span>
            ) : (
              <span className="font-semibold text-ink">
                卖后至今 {fmtSignedPct(watch.sinceExitPct)}
              </span>
            )}
            <span>已跟踪 {watch.trackingDays} 次</span>
            {!isHolding && watch.trackUntilDate && <span>跟踪至 {watch.trackUntilDate}</span>}
          </div>
        </div>

        <button
          type="button"
          onClick={() => onOpenDrawer(watch.instrument)}
          className={`rounded-control border px-3 py-1 text-ui-label font-medium transition-colors ${
            selected
              ? "border-accent bg-accent-softer text-accent-ink"
              : "border-line bg-surface text-ink-2 hover:border-line-strong hover:text-ink"
          }`}
        >
          查看多维跟踪 ({watch.notes.length})
        </button>
      </div>

      {/* 最新跟踪摘要 */}
      <div className="mt-3 space-y-2">
        {watch.latestSummary && (
          <p className="text-ui-body-sm font-medium leading-[1.7] text-ink lg:text-ui-body">
            最新跟踪研判（{watch.lastTrackedDate ?? "--"}）：<InlineMarkdown text={watch.latestSummary} />
          </p>
        )}
        {isHolding && watch.entryThesis && (
          <p className="line-clamp-2 text-ui-label leading-[1.65] text-ink-3">
            <span className="font-medium text-ink-2">原买入逻辑：</span>
            <InlineMarkdown text={watch.entryThesis} />
          </p>
        )}
        {!isHolding && watch.exitThesis && (
          <p className="line-clamp-2 text-ui-label leading-[1.65] text-ink-3">
            <span className="font-medium text-ink-2">原卖出逻辑：</span>
            <InlineMarkdown text={watch.exitThesis} />
          </p>
        )}
        {latestNote?.actionSuggestion && (
          <div className="rounded-control bg-bg-sunk px-3 py-2 text-ui-label leading-[1.65] text-ink-2">
            <span className="font-semibold text-ink">AI 跟踪建议：</span>
            <InlineMarkdown text={latestNote.actionSuggestion} />
          </div>
        )}
      </div>
    </div>
  );
}

export default function StockTradingPage() {
  const { trading, sentimentWave } = useLoaderData<typeof loader>();
  const admin = useStockAdmin();
  const revalidator = useRevalidator();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [trackTab, setTrackTab] = useState<"holding" | "postSell">("holding");
  const [drawerInstrument, setDrawerInstrument] = useState<string | null>(null);
  const [showAllActiveInsights, setShowAllActiveInsights] = useState(false);

  const buyThreshold = trading.signalThresholds?.buy ?? 72;
  const sellThreshold = trading.signalThresholds?.sell ?? 72;
  const activeDistilledInsights = trading.distilledInsights ?? [];
  const tracking = trading.tracking ?? {
    holding: [],
    postSell: [],
    stats: { holdingCount: 0, postSellCount: 0, strongSellAlerts: 0, validatedExits: 0, missedExits: 0 },
  };
  const allWatches = useMemo(
    () => [...tracking.holding, ...tracking.postSell],
    [tracking.holding, tracking.postSell],
  );
  const activeWatch = useMemo(
    () => (drawerInstrument ? allWatches.find((w) => w.instrument === drawerInstrument) ?? null : null),
    [allWatches, drawerInstrument],
  );
  const drawerContext = useMemo(() => {
    if (!activeWatch) {
      return {
        position: null,
        orders: [] as TradingConsoleResponse["orderAttempts"],
        realizedTrades: [] as TradingConsoleResponse["realizedTrades"],
        riskEvents: [] as TradingConsoleResponse["riskEvents"],
        planEntries: [] as Array<{
          planId: string;
          businessDate: string;
          marketRegime: string;
          item: TradingConsoleResponse["plans"][number]["items"][number];
          jev?: JevDecisionView;
        }>,
      };
    }
    const inst = activeWatch.instrument;
    const planEntries: Array<{
      planId: string;
      businessDate: string;
      marketRegime: string;
      item: TradingConsoleResponse["plans"][number]["items"][number];
      jev?: JevDecisionView;
    }> = [];
    for (const plan of trading.plans) {
      const jevMap = (plan.riskAudit?.jevDecisions ?? {}) as Record<string, JevDecisionView>;
      for (const item of plan.items) {
        if (item.instrument === inst) {
          planEntries.push({
            planId: plan.planId,
            businessDate: plan.businessDate,
            marketRegime: plan.marketRegime,
            item,
            jev: jevMap[inst],
          });
        }
      }
    }
    return {
      position: trading.positions.find((p) => p.instrument === inst) ?? null,
      orders: trading.orderAttempts.filter((o) => o.instrument === inst),
      realizedTrades: trading.realizedTrades.filter((t) => t.instrument === inst),
      riskEvents: trading.riskEvents.filter((ev) => ev.instrument === inst),
      planEntries,
    };
  }, [activeWatch, trading.orderAttempts, trading.plans, trading.positions, trading.realizedTrades, trading.riskEvents]);

  const runOpenAction = async (key: string, fn: () => Promise<unknown>, okMsg: string) => {
    if (busy) return;
    setBusy(key);
    setNotice(null);
    setErrMsg(null);
    try {
      await fn();
      setNotice(okMsg);
      revalidator.revalidate();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(null);
    }
  };

  const runAdminAction = async (key: string, fn: () => Promise<unknown>, okMsg: string) => {
    if (!admin.isAdmin || !admin.csrf || busy) return;
    await runOpenAction(key, fn, okMsg);
  };

  const { account, realizedSummary } = trading;
  const shownWatches = trackTab === "holding" ? tracking.holding : tracking.postSell;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-ui-heading-lg font-semibold leading-[1.3] text-ink">开放式模拟验证台</h1>
            <Badge tone="ok">无需登录 · 开放验证</Badge>
            <span className="inline-flex items-center">
              <Badge tone="accent">AI 强信号全自动决策 · 人工不参与</Badge>
              <HelpTip
                title="AI 强信号门禁与全自动跟踪"
                term="Strong-Signal Gate + Long-Term Tracking"
                desc={`交易计划完全由 AI 自动决策：只有综合强度 ≥ ${buyThreshold} 分的强烈买入信号才开仓，≥ ${sellThreshold} 分的强烈卖出信号才离场，无强信号宁可空仓观望。买入后与卖出后均自动转入长期跟踪档案。`}
              />
            </span>
            {account.killSwitchActive && <Badge tone="hot">回撤熔断已激活</Badge>}
          </div>
          <p className="mt-1.5 text-ui-label leading-relaxed text-ink-3 lg:text-ui-label-lg">
            仅在检测到强烈买入/卖出信号（≥{buyThreshold}/{sellThreshold}分）时由 AI 自动决策执行，人工不干预；买入后与卖出后自动融合「投资洞察、股市复盘、投资板块、新闻联播」进行长期持续跟踪分析（交易日 11:35 / 21:40 自动更新）。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/stock/journal"
            className="rounded-control border border-line bg-surface px-3.5 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink"
          >
            投资心得与决策档案 →
          </Link>
          {admin.isAdmin && (
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() =>
                void runAdminAction(
                  "kill-switch",
                  () => toggleKillSwitchClient(admin.csrf!, !account.killSwitchActive, account.killSwitchActive ? "" : "管理员手动触发紧急锁仓"),
                  account.killSwitchActive ? "已解除账户熔断锁仓" : "已激活账户紧急熔断锁仓（阻断全部买入）",
                )
              }
              className="rounded-control border border-line bg-surface px-3.5 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink disabled:opacity-50"
            >
              {account.killSwitchActive ? "解除熔断锁" : "紧急熔断"}
            </button>
          )}
        </div>
      </header>

      {notice && (
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-label text-ink">{notice}</div>
      )}
      {errMsg && (
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-label text-warn">{errMsg}</div>
      )}

      {/* 1. 账户与 FIFO 闭环收益概览 */}
      <section className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <div className="rounded-card border border-line bg-surface p-4">
          <div className="text-ui-caption text-ink-4">总权益（初始 {fmtMoney(account.initialCash)}）</div>
          <div className="num mt-1 text-ui-heading font-bold text-ink">{fmtMoney(account.totalEquity)}</div>
        </div>
        <div className="rounded-card border border-line bg-surface p-4">
          <div className="text-ui-caption text-ink-4">可用资金</div>
          <div className="num mt-1 text-ui-heading font-bold text-ink">{fmtMoney(account.availableCash)}</div>
        </div>
        <div className="rounded-card border border-line bg-surface p-4">
          <div className="text-ui-caption text-ink-4">持仓市值（{trading.positions.length} 只）</div>
          <div className="num mt-1 text-ui-heading font-bold text-ink">{fmtMoney(account.marketValue)}</div>
        </div>
        <div className="rounded-card border border-line bg-surface p-4">
          <div className="flex items-center text-ui-caption text-ink-4">
            已实现毛 / 净收益
            <HelpTip
              title="先进先出闭环已实现收益"
              term="FIFO Realized P&L"
              desc="只统计模拟盘完成买入和卖出后的闭环盈亏。左侧为模拟毛收益，右侧为扣除佣金和印花税后的模拟净收益。"
            />
          </div>
          <div className="num mt-1 text-ui-body-lg font-bold text-ink">
            {fmtMoney(realizedSummary.grossProfit)} / {fmtMoney(realizedSummary.netProfit)}
          </div>
        </div>
        <div className="rounded-card border border-line bg-surface p-4">
          <div className="text-ui-caption text-ink-4">闭环胜率 / 笔数</div>
          <div className="num mt-1 text-ui-heading font-bold text-ink">
            {(realizedSummary.winRate * 100).toFixed(1)}% · {realizedSummary.closedTrades}
          </div>
        </div>
      </section>

      {trading.systemExecutionMode === "paper" && <PaperFundsPanel data={trading.fundsPreview} />}

      {/* 1.5 风浪越大 · 鱼越贵：全网舆情风暴独立卡片 */}
      <SentimentWaveCard initial={sentimentWave} />

      {/* 2. 买入 / 卖出长期跟踪分析档案 */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="flex items-center text-ui-heading-sm font-semibold text-ink">
              买入 / 卖出长期跟踪分析档案
              <HelpTip
                title="全周期多维长期跟踪"
                term="Holding & Post-Sell Tracking"
                desc="买入后自动建档，每天融合「投资洞察、历史复盘、所属投资板块资金流、新闻联播政策与量化排名」持续跟踪，验证原逻辑是否强化或证伪；卖出后同样继续追踪 30 天，检验是精准避险还是遗憾卖飞，反哺后续 AI 决策。"
              />
            </h2>
            {tracking.stats.strongSellAlerts > 0 && (
              <Badge tone="hot">{tracking.stats.strongSellAlerts} 只触发强卖出预警</Badge>
            )}
            {tracking.stats.validatedExits > 0 && (
              <Badge tone="ok">卖后验证有效 {tracking.stats.validatedExits}</Badge>
            )}
            {tracking.stats.missedExits > 0 && (
              <Badge tone="amber">卖飞反思 {tracking.stats.missedExits}</Badge>
            )}
          </div>

          <div className="inline-flex rounded-control border border-line bg-bg-sunk p-0.5 text-ui-label">
            <button
              type="button"
              onClick={() => setTrackTab("holding")}
              className={`rounded-control px-3 py-1 font-medium transition-colors ${
                trackTab === "holding" ? "bg-surface text-ink shadow-xs" : "text-ink-3 hover:text-ink"
              }`}
            >
              持有中跟踪 ({tracking.stats.holdingCount})
            </button>
            <button
              type="button"
              onClick={() => setTrackTab("postSell")}
              className={`rounded-control px-3 py-1 font-medium transition-colors ${
                trackTab === "postSell" ? "bg-surface text-ink shadow-xs" : "text-ink-3 hover:text-ink"
              }`}
            >
              卖后追踪复盘 ({tracking.stats.postSellCount})
            </button>
          </div>
        </div>

        {shownWatches.length === 0 ? (
          <EmptyState title={trackTab === "holding" ? "当前暂无持有中跟踪标的" : "当前暂无卖后追踪标的"}>
            {trackTab === "holding"
              ? "当 AI 检测到强烈买入信号并完成自动买入后，该股票将立即进入长期跟踪档案，结合投资洞察、复盘、板块与新闻联播持续分析。"
              : "当持仓触发强烈卖出信号并完成卖出后，系统不会丢弃该股，而是自动保留 30 天持续追踪卖后走势与板块/联播变化，用于验证决策质量。"}
          </EmptyState>
        ) : (
          <div className="space-y-3">
            {shownWatches.map((w) => (
              <TrackingWatchCard
                key={w.instrument}
                watch={w}
                selected={drawerInstrument === w.instrument}
                onOpenDrawer={setDrawerInstrument}
              />
            ))}
          </div>
        )}
      </section>

      {/* 3. AI 自动决策交易计划 */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center text-ui-heading-sm font-semibold text-ink">
            AI 自动决策交易计划（证据冻结 · 模拟盘自动放行）
            <HelpTip
              title="强信号门禁机制"
              term={`Buy ≥ ${buyThreshold} / Sell ≥ ${sellThreshold}`}
              desc="每次计划都会先冻结全量证据快照（SHA-256 哈希不可篡改），并综合量化排名、AI 准入概率、投资板块资金流、新闻联播催化与长期跟踪结论计算信号强度。不达标绝不硬买、绝不乱卖。"
            />
          </h2>
          <span className="text-ui-caption text-ink-4">每个交易日 21:40 自动生成 · 次日盘中动态择机买卖</span>
        </div>

        {/* 生效中的沉淀复盘心得（已自动注入开放验证） */}
        {activeDistilledInsights.length > 0 && (
          <div className="rounded-card border border-line bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="ok">复盘心得已接入验证</Badge>
                <span className="text-ui-body-sm font-semibold text-ink">
                  当前生效的沉淀复盘心得（{activeDistilledInsights.length} 条）
                </span>
              </div>
              <div className="flex items-center gap-3">
                {activeDistilledInsights.length > 3 && (
                  <button
                    type="button"
                    onClick={() => setShowAllActiveInsights((prev) => !prev)}
                    className="text-ui-caption-lg font-medium text-ink-3 hover:text-ink"
                  >
                    {showAllActiveInsights ? "收起" : `展开全部 ${activeDistilledInsights.length} 条`}
                  </button>
                )}
                <Link
                  to="/stock/journal#distilled-insights"
                  className="text-ui-caption-lg font-medium text-accent hover:underline"
                >
                  管理复盘心得库 →
                </Link>
              </div>
            </div>
            <div className="mt-2.5 grid grid-cols-1 gap-2 md:grid-cols-3">
              {(showAllActiveInsights ? activeDistilledInsights : activeDistilledInsights.slice(0, 3)).map((ins) => (
                <div key={ins.insightKey} className="rounded-control border border-line-soft bg-bg-sunk/60 px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="text-ui-label font-semibold text-ink">{ins.title}</span>
                    <span className="font-mono text-ui-caption text-ink-4">
                      沉淀 {ins.reinforceCount} 次{ins.appliedCount > 0 ? ` · 用 ${ins.appliedCount} 次` : ""}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-ui-caption-lg leading-[1.6] text-ink-3">{ins.actionRule}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {trading.plans.length === 0 ? (
          <EmptyState title="暂无交易计划">完成量化排名与晚间长期跟踪后，每个交易日 21:40 由 AI 自动评估强信号并生成次日计划，无需人工参与。</EmptyState>
        ) : (
          <div className="space-y-3">
            {trading.plans.slice(0, 5).map((plan) => {
              const modelUsed = typeof plan.riskAudit?.modelUsed === "string" ? plan.riskAudit.modelUsed : null;
              const jevMap = (plan.riskAudit?.jevDecisions ?? {}) as Record<string, JevDecisionView>;
              const appliedInsights = Array.isArray(plan.riskAudit?.appliedReviewInsights)
                ? (plan.riskAudit.appliedReviewInsights as AppliedReviewInsightView[])
                : [];
              const reviewInsightNote =
                typeof plan.riskAudit?.reviewInsightNote === "string" ? plan.riskAudit.reviewInsightNote : "";
              const stMeta = PLAN_STATUS_LABELS[plan.status] ?? { label: plan.status, tone: "neutral" as const };
              return (
                <div key={plan.planId} className="rounded-card border border-line bg-surface p-4.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft pb-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-ui-body-sm font-bold text-ink">{plan.planId}</span>
                      <Badge tone={stMeta.tone}>{stMeta.label}</Badge>
                      {modelUsed && <Badge tone="accent">{modelUsed}</Badge>}
                      <Badge tone="neutral">{plan.marketRegime} · 宏观仓位上限 {plan.maxExposurePct}%</Badge>
                      <span className="font-mono text-ui-caption text-ink-4">证据指纹 #{plan.evidenceHash}</span>
                    </div>
                    <span className="text-ui-caption text-ink-4">计划日 {plan.businessDate}{plan.targetExecutionDate ? ` → ${plan.targetExecutionDate} 执行` : ""}</span>
                  </div>

                  <p className="mt-3 text-ui-body-sm leading-[1.7] text-ink-2">{plan.summary}</p>
                  {plan.fundsReview && <PlanFundsReview review={plan.fundsReview} />}

                  {appliedInsights.length > 0 && (
                    <div className="mt-2.5 rounded-control border border-line-soft bg-bg-sunk/60 px-3.5 py-2.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge tone="ok">已引用沉淀复盘心得 ({appliedInsights.length})</Badge>
                        {appliedInsights.map((ins) => (
                          <span
                            key={ins.insightKey}
                            title={ins.actionRule}
                            className="rounded bg-surface px-2 py-0.5 text-ui-caption font-medium text-ink-2 border border-line-soft"
                          >
                            {ins.category} · {ins.title}
                          </span>
                        ))}
                      </div>
                      {reviewInsightNote && (
                        <p className="mt-1.5 text-ui-caption-lg leading-[1.6] text-ink-3">{reviewInsightNote}</p>
                      )}
                    </div>
                  )}

                  {plan.items.length === 0 ? (
                    <div className="mt-3 rounded-control border border-line-soft bg-bg-sunk px-3.5 py-2.5 text-ui-label leading-[1.65] text-ink-3">
                      本期未检测到达到强信号门槛（≥{buyThreshold}分）的买卖标的，AI 严格执行宁缺毋滥纪律，保持空仓观望或维持现有仓位跟踪。
                    </div>
                  ) : (
                    <div className="mt-3 overflow-x-auto">
                      <table className="w-full text-left text-ui-label">
                        <thead>
                          <tr className="border-b border-line text-ui-caption text-ink-4">
                            <th className="whitespace-nowrap py-2 pr-3 font-medium">动作 / 信号强度</th>
                            <th className="whitespace-nowrap py-2 px-3 font-medium">标的 / 排名</th>
                            <th className="whitespace-nowrap py-2 px-3 text-right font-medium">目标仓位</th>
                            <th className="whitespace-nowrap py-2 px-3 font-medium">限价带</th>
                            <th className="whitespace-nowrap py-2 pl-3 font-medium">AI 准入判别 · 依据与证伪</th>
                          </tr>
                        </thead>
                        <tbody>
                          {plan.items.map((it) => {
                            const jev = jevMap[it.instrument];
                            return (
                              <tr key={`${plan.planId}-${it.instrument}`} className="border-b border-line-soft last:border-0">
                                <td className="whitespace-nowrap py-2.5 pr-3 align-top">
                                  <div className="flex flex-col items-start gap-1">
                                    <Badge tone={it.riskBlocked ? "hot" : it.action === "BUY" ? "accent" : it.action === "SELL" ? "hot" : "neutral"}>
                                      {it.riskBlocked ? "风控拦截" : ACTION_LABELS[it.action] ?? it.action}
                                    </Badge>
                                    {it.signalScore !== null && it.signalScore !== undefined && (
                                      <span className="font-mono text-ui-caption text-ink-3">强度 {Math.round(it.signalScore)}/100</span>
                                    )}
                                  </div>
                                </td>
                                <td className="whitespace-nowrap py-2.5 px-3 align-top">
                                  <div className="text-ui-body-sm font-semibold text-ink">{it.stockName}</div>
                                  <div className="font-mono text-ui-caption text-ink-4">
                                    {it.code} {it.rank ? `· #${it.rank}` : ""}
                                  </div>
                                </td>
                                <td className="num whitespace-nowrap py-2.5 px-3 text-right align-top font-semibold text-ink">{it.targetWeightPct}%</td>
                                <td className="min-w-[160px] py-2.5 px-3 align-top text-ui-caption-lg leading-[1.6] text-ink-3">{it.priceBand}</td>
                                <td className="min-w-[280px] py-2.5 pl-3 align-top text-ui-label leading-[1.65] text-ink-2">
                                  {jev?.verdict && (
                                    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                                      <Badge tone={jev.verdict === "是" ? "ok" : "hot"}>
                                        准入裁决：{jev.verdict}
                                      </Badge>
                                      {jev.yesProb !== undefined && (
                                        <span className="font-mono text-ui-caption text-ink-3">
                                          通过概率={(Number(jev.yesProb) * 100).toFixed(0)}% · 风险否决={jev.riskVeto ? "是" : "否"}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                  {Array.isArray(it.signalReasons) && it.signalReasons.length > 0 && (
                                    <div className="mb-1.5 flex flex-wrap gap-1">
                                      {it.signalReasons.slice(0, 4).map((rs, idx) => (
                                        <span key={idx} className="rounded bg-bg-sunk px-2 py-0.5 text-ui-caption text-ink-3">
                                          {rs}
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                  <div>{it.rationale}</div>
                                  <div className="mt-1 text-ui-caption-lg text-ink-4">证伪：{it.invalidationRule}</div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 4. 当前持仓与四层风控事件 */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-card border border-line bg-surface p-4.5">
          <h2 className="mb-3 text-ui-heading-sm font-semibold text-ink">当前模拟持仓（T+1 锁仓约束）</h2>
          {trading.positions.length === 0 ? (
            <p className="text-ui-label text-ink-4">当前空仓，等待 AI 检测到强烈买入信号后自动建仓</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-ui-label">
                <thead>
                  <tr className="border-b border-line text-ui-caption text-ink-4">
                    <th className="py-2 pr-2 font-medium">标的</th>
                    <th className="py-2 px-2 text-right font-medium">持仓/可卖</th>
                    <th className="py-2 px-2 text-right font-medium">均价/现价</th>
                    <th className="py-2 pl-2 text-right font-medium">浮盈(不计绩效)</th>
                  </tr>
                </thead>
                <tbody>
                  {trading.positions.map((p) => (
                    <tr key={p.instrument} className="border-b border-line-soft last:border-0">
                      <td className="py-2.5 pr-2">
                        <div className="text-ui-body-sm font-semibold text-ink">{p.stockName}</div>
                        <div className="font-mono text-ui-caption text-ink-4">
                          {p.code} · 买入 {fmtBeijingDateTime(p.buyTime, p.buyDate)}
                        </div>
                      </td>
                      <td className="num py-2.5 px-2 text-right text-ink">
                        {p.quantity} / {p.availableQuantity}
                      </td>
                      <td className="num py-2.5 px-2 text-right text-ink-2">
                        {p.avgCost.toFixed(2)} / {p.lastPrice.toFixed(2)}
                      </td>
                      <td className="num py-2.5 pl-2 text-right font-semibold text-ink">
                        {p.unrealizedPct >= 0 ? "+" : ""}
                        {p.unrealizedPct.toFixed(2)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="rounded-card border border-line bg-surface p-4.5">
          <h2 className="mb-3 text-ui-heading-sm font-semibold text-ink">L1–L4 四层风控审计日志</h2>
          {trading.riskEvents.length === 0 ? (
            <p className="text-ui-label text-ink-4">暂无风控触发记录（全部规则通过）</p>
          ) : (
            <div className="max-h-[240px] space-y-2 overflow-y-auto">
              {trading.riskEvents.slice(0, 12).map((ev) => (
                <div key={ev.id} className="rounded-control border border-line-soft px-3.5 py-2.5 text-ui-label">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Badge tone={ev.action === "BLOCK" ? "hot" : "amber"}>{ev.layer} · {ev.action}</Badge>
                      <span className="font-mono text-ui-caption text-ink-4">{ev.ruleCode}</span>
                    </div>
                    <span className="font-mono text-ui-caption text-ink-4">{ev.businessDate}</span>
                  </div>
                  <p className="mt-1.5 text-ui-label leading-[1.6] text-ink-2">{ev.message}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 5. 可审计委托状态机流水 & FIFO 已实现交易账本 */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-card border border-line bg-surface p-4.5">
          <h2 className="mb-3 text-ui-heading-sm font-semibold text-ink">可审计委托尝试流水（防重复幂等）</h2>
          {trading.orderAttempts.length === 0 ? (
            <p className="text-ui-label text-ink-4">暂无委托记录</p>
          ) : (
            <div className="max-h-[260px] overflow-auto">
              <table className="w-full text-left text-ui-label">
                <thead>
                  <tr className="border-b border-line text-ui-caption text-ink-4">
                    <th className="py-2 pr-2 font-medium">标的 / 方向</th>
                    <th className="py-2 px-2 text-right font-medium">均价 × 股数</th>
                    <th className="py-2 px-2 font-medium">档位阶段</th>
                    <th className="py-2 pl-2 text-right font-medium">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {trading.orderAttempts.map((o) => (
                    <tr key={o.clientOrderId} className="border-b border-line-soft last:border-0">
                      <td className="py-2 pr-2">
                        <div className="font-medium text-ink">
                          {o.side === "BUY" ? "买入" : o.side === "SELL" ? "卖出" : o.side} · {o.stockName} ({o.code})
                        </div>
                        <div className="font-mono text-ui-caption text-ink-3">
                          {fmtBeijingDateTime(o.status === "FILLED" ? (o.updatedAt ?? o.createdAt) : o.createdAt, o.businessDate)}
                        </div>
                        <div className="font-mono text-ui-caption text-ink-4">{o.clientOrderId}</div>
                      </td>
                      <td className="num py-2 px-2 text-right text-ink">
                        {(o.averageFillPrice || o.price).toFixed(2)} × {o.filledQuantity || o.quantity}
                      </td>
                      <td className="py-2 px-2 text-ui-caption text-ink-3">
                        {o.urgencyStage} / {o.priceLevel}
                      </td>
                      <td className="py-2 pl-2 text-right">
                        <Badge tone={o.status === "FILLED" ? "ok" : o.status === "REJECTED" ? "hot" : o.status === "PENDING" ? "amber" : "neutral"}>
                          {o.status === "FILLED" ? "已成交" : o.status === "REJECTED" ? "已拒绝" : o.status === "PENDING" ? "挂单等待" : o.status}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="rounded-card border border-line bg-surface p-4.5">
          <h2 className="mb-3 text-ui-heading-sm font-semibold text-ink">先进先出（FIFO）成交闭环净收益账本</h2>
          {trading.realizedTrades.length === 0 ? (
            <p className="text-ui-label text-ink-4">尚无已完成买入→卖出配对的闭环交易（卖出后自动结算并转入卖后 30 天跟踪）</p>
          ) : (
            <div className="max-h-[260px] overflow-auto">
              <table className="w-full text-left text-ui-label">
                <thead>
                  <tr className="border-b border-line text-ui-caption text-ink-4">
                    <th className="py-2 pr-2 font-medium">标的 / 持仓期</th>
                    <th className="py-2 px-2 text-right font-medium">买 → 卖</th>
                    <th className="py-2 px-2 text-right font-medium">毛收益</th>
                    <th className="py-2 pl-2 text-right font-medium">净收益</th>
                  </tr>
                </thead>
                <tbody>
                  {trading.realizedTrades.map((t) => (
                    <tr key={t.trade_key} className="border-b border-line-soft last:border-0">
                      <td className="py-2 pr-2">
                        <div className="font-medium text-ink">{t.stock_name}</div>
                        <div className="font-mono text-ui-caption text-ink-4">
                          买 {fmtBeijingDateTime(t.buy_time, t.buy_date)} → 卖 {fmtBeijingDateTime(t.sell_time, t.sell_date)} ({t.holding_days}天)
                        </div>
                      </td>
                      <td className="num py-2 px-2 text-right text-ink-2">
                        {t.buy_price.toFixed(2)} → {t.sell_price.toFixed(2)}
                      </td>
                      <td className="num py-2 px-2 text-right text-ink">{fmtMoney(t.gross_profit)}</td>
                      <td className="num py-2 pl-2 text-right font-semibold text-ink">{fmtMoney(t.net_profit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
      <TrackingDrawer
        open={Boolean(activeWatch)}
        watch={activeWatch}
        watches={shownWatches.length > 0 ? shownWatches : allWatches}
        onSelectWatch={setDrawerInstrument}
        onClose={() => setDrawerInstrument(null)}
        position={drawerContext.position}
        orders={drawerContext.orders}
        realizedTrades={drawerContext.realizedTrades}
        riskEvents={drawerContext.riskEvents}
        planEntries={drawerContext.planEntries}
      />
    </div>
  );
}
