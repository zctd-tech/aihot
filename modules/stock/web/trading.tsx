import { useState } from "react";
import { Link, useLoaderData, useRevalidator } from "react-router";
import { loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import {
  openExecutePlanClient,
  openGeneratePlanClient,
  openGenerateReviewClient,
  reviewTradePlanClient,
  toggleKillSwitchClient,
  type JevDecisionView,
  type TradingConsoleResponse,
} from "./api";
import { useStockAdmin } from "./layout";

export const handle: Screen = { tab: "stock", name: "开放验证" };

export async function loader({ request }: { request: Request }) {
  const trading = await loadOr404<TradingConsoleResponse>("/api/stock/trading", { signal: request.signal });
  return { trading };
}

export function meta() {
  return pageMeta({
    title: "开放式模拟验证台 · Qwen Jev 投资决策与可审计执行",
    description: "无需登录的开放式 A 股模拟盘验证台：Qwen Jev 结构化决策、L1–L4 四层确定性风控门禁、实时五档模拟撮合与 FIFO 已实现净收益闭环。",
    path: "/stock/trading",
  });
}

function fmtMoney(v: number): string {
  return `¥${v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export default function StockTradingPage() {
  const { trading } = useLoaderData<typeof loader>();
  const admin = useStockAdmin();
  const revalidator = useRevalidator();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const isPaperMode = trading.systemExecutionMode.toLowerCase() === "paper";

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

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-ui-title-3 font-bold tracking-[-0.02em] text-ink">开放式模拟验证台</h1>
            <Badge tone="ok">无需登录 · 开放验证</Badge>
            <Badge tone="accent">Qwen Jev（是/否裁决）+ DeepSeek（策略与复盘）</Badge>
            {account.killSwitchActive && <Badge tone="hot">回撤熔断已激活</Badge>}
          </div>
          <p className="mt-1.5 text-ui-caption text-ink-3">
            Qwen Jev 仅负责标的「是/否」二元准入与风险否决，仓位、限价、分析依据与每日复盘由 DeepSeek 完成；全程受 L1–L4 硬风控与 T+1 五档实盘行情约束，自动写入学习档案。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/stock/journal"
            className="rounded-control border border-line bg-surface px-3 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink"
          >
            每日复盘与决策档案 →
          </Link>
          {isPaperMode && (
            <>
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() =>
                  void runOpenAction(
                    "gen-review",
                    () => openGenerateReviewClient(),
                    "已用 DeepSeek 总结当日投资数据并生成每日复盘与投资心得（可在「复盘学习」查看）",
                  )
                }
                className="rounded-control border border-line bg-surface px-3 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink disabled:opacity-50"
              >
                {busy === "gen-review" ? "复盘中..." : "生成今日复盘心得"}
              </button>
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() =>
                  void runOpenAction(
                    "gen-plan",
                    () => openGeneratePlanClient(),
                    "已完成 Qwen Jev 是/否裁决 + DeepSeek 交易计划生成（AUTO_APPROVED），全部决策已写入学习档案",
                  )
                }
                className="rounded-control bg-accent px-3.5 py-1.5 text-ui-label font-medium text-accent-contrast disabled:opacity-50"
              >
                {busy === "gen-plan" ? "裁决与规划中..." : "生成今日交易计划"}
              </button>
            </>
          )}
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
              className="rounded-control border border-line bg-surface px-3 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink disabled:opacity-50"
            >
              {account.killSwitchActive ? "解除熔断锁" : "紧急熔断"}
            </button>
          )}
        </div>
      </header>

      {notice && (
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-caption text-ink">{notice}</div>
      )}
      {errMsg && (
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-caption text-warn">{errMsg}</div>
      )}

      {/* 1. 账户与 FIFO 闭环收益概览 */}
      <section className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <div className="rounded-card border border-line bg-surface p-3.5">
          <div className="text-ui-caption-sm text-ink-4">总权益（初始 {fmtMoney(account.initialCash)}）</div>
          <div className="num mt-1 text-ui-heading font-bold text-ink">{fmtMoney(account.totalEquity)}</div>
        </div>
        <div className="rounded-card border border-line bg-surface p-3.5">
          <div className="text-ui-caption-sm text-ink-4">可用资金</div>
          <div className="num mt-1 text-ui-heading font-bold text-ink">{fmtMoney(account.availableCash)}</div>
        </div>
        <div className="rounded-card border border-line bg-surface p-3.5">
          <div className="text-ui-caption-sm text-ink-4">持仓市值（{trading.positions.length} 只）</div>
          <div className="num mt-1 text-ui-heading font-bold text-ink">{fmtMoney(account.marketValue)}</div>
        </div>
        <div className="rounded-card border border-line bg-surface p-3.5">
          <div className="text-ui-caption-sm text-ink-4">FIFO 已实现毛 / 净收益</div>
          <div className="num mt-1 text-ui-body font-bold text-ink">
            {fmtMoney(realizedSummary.grossProfit)} / {fmtMoney(realizedSummary.netProfit)}
          </div>
        </div>
        <div className="rounded-card border border-line bg-surface p-3.5">
          <div className="text-ui-caption-sm text-ink-4">闭环胜率 / 笔数</div>
          <div className="num mt-1 text-ui-heading font-bold text-ink">
            {(realizedSummary.winRate * 100).toFixed(1)}% · {realizedSummary.closedTrades}
          </div>
        </div>
      </section>

      {/* 2. Qwen Jev 证据冻结型交易计划 */}
      <section className="space-y-3">
        <h2 className="text-ui-heading font-semibold text-ink">Qwen Jev 证据冻结型交易计划（模拟盘自动放行）</h2>
        {trading.plans.length === 0 ? (
          <EmptyState title="暂无交易计划">完成量化排名后，每日 21:40 自动生成次日交易计划并自动放行，也可直接点击上方按钮触发。</EmptyState>
        ) : (
          <div className="space-y-3">
            {trading.plans.slice(0, 5).map((plan) => {
              const modelUsed = typeof plan.riskAudit?.modelUsed === "string" ? plan.riskAudit.modelUsed : null;
              const jevMap = (plan.riskAudit?.jevDecisions ?? {}) as Record<string, JevDecisionView>;
              const runnable = plan.status === "AUTO_APPROVED" || plan.status === "APPROVED";
              return (
              <div key={plan.planId} className="rounded-card border border-line bg-surface p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft pb-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-ui-label font-bold text-ink">{plan.planId}</span>
                    <Badge tone={runnable || plan.status === "COMPLETED" ? "ok" : plan.status === "REJECTED" ? "hot" : "amber"}>
                      {plan.status}
                    </Badge>
                    {modelUsed && <Badge tone="accent">{modelUsed}</Badge>}
                    <Badge tone="neutral">{plan.marketRegime} · L1 上限 {plan.maxExposurePct}%</Badge>
                    <span className="font-mono text-ui-caption-sm text-ink-4">Evidence #{plan.evidenceHash}</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {admin.isAdmin && plan.status === "PENDING_REVIEW" && (
                      <>
                        <button
                          type="button"
                          disabled={Boolean(busy)}
                          onClick={() =>
                            void runAdminAction(
                              `approve:${plan.planId}`,
                              () => reviewTradePlanClient(admin.csrf!, plan.planId, "APPROVED", "管理员审批通过"),
                              `计划 ${plan.planId} 已批准`,
                            )
                          }
                          className="rounded-control bg-accent px-2.5 py-1 text-ui-caption font-medium text-accent-contrast disabled:opacity-50"
                        >
                          批准计划
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busy)}
                          onClick={() =>
                            void runAdminAction(
                              `reject:${plan.planId}`,
                              () => reviewTradePlanClient(admin.csrf!, plan.planId, "REJECTED", "管理员驳回"),
                              `计划 ${plan.planId} 已驳回`,
                            )
                          }
                          className="rounded-control border border-line px-2.5 py-1 text-ui-caption text-ink-2 hover:text-ink disabled:opacity-50"
                        >
                          驳回
                        </button>
                      </>
                    )}
                    {isPaperMode && runnable && (
                      <>
                        <button
                          type="button"
                          disabled={Boolean(busy)}
                          onClick={() =>
                            void runOpenAction(
                              `exec-buy:${plan.planId}`,
                              () => openExecutePlanClient(plan.planId, "BUY"),
                              `计划 ${plan.planId} 模拟买入窗口已执行，执行回执已写入决策学习档案`,
                            )
                          }
                          className="rounded-control bg-accent px-2.5 py-1 text-ui-caption font-medium text-accent-contrast disabled:opacity-50"
                        >
                          {busy === `exec-buy:${plan.planId}` ? "买入撮合中..." : "执行模拟买入窗"}
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busy)}
                          onClick={() =>
                            void runOpenAction(
                              `exec-sell:${plan.planId}`,
                              () => openExecutePlanClient(plan.planId, "SELL"),
                              `计划 ${plan.planId} 模拟卖出窗口已执行，FIFO 结算结果已回写学习档案`,
                            )
                          }
                          className="rounded-control border border-line px-2.5 py-1 text-ui-caption text-ink-2 hover:text-ink disabled:opacity-50"
                        >
                          {busy === `exec-sell:${plan.planId}` ? "卖出撮合中..." : "执行模拟卖出窗"}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <p className="mt-2.5 text-ui-caption text-ink-2">{plan.summary}</p>

                {plan.items.length > 0 && (
                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full text-left text-ui-caption">
                      <thead>
                        <tr className="border-b border-line text-ink-4">
                          <th className="py-1.5 pr-2 font-medium">动作</th>
                          <th className="py-1.5 px-2 font-medium">标的 / 排名</th>
                          <th className="py-1.5 px-2 text-right font-medium">目标仓位</th>
                          <th className="py-1.5 px-2 font-medium">限价带</th>
                          <th className="py-1.5 pl-2 font-medium">Qwen Jev 判别 · 依据与证伪</th>
                        </tr>
                      </thead>
                      <tbody>
                        {plan.items.map((it) => {
                          const jev = jevMap[it.instrument];
                          return (
                          <tr key={`${plan.planId}-${it.instrument}`} className="border-b border-line-soft last:border-0">
                            <td className="py-2 pr-2">
                              <Badge tone={it.riskBlocked ? "hot" : it.action === "BUY" ? "accent" : "neutral"}>
                                {it.riskBlocked ? "风控拦截" : it.action}
                              </Badge>
                            </td>
                            <td className="py-2 px-2">
                              <div className="font-semibold text-ink">{it.stockName}</div>
                              <div className="font-mono text-ui-caption-sm text-ink-4">
                                {it.code} {it.rank ? `· #${it.rank}` : ""}
                              </div>
                            </td>
                            <td className="num py-2 px-2 text-right font-semibold text-ink">{it.targetWeightPct}%</td>
                            <td className="py-2 px-2 text-ui-caption-sm text-ink-3">{it.priceBand}</td>
                            <td className="py-2 pl-2 text-ui-caption-sm text-ink-2">
                              {jev?.verdict && (
                                <div className="mb-1 flex flex-wrap items-center gap-1.5">
                                  <Badge tone={jev.verdict === "是" ? "ok" : "hot"}>
                                    Jev 是/否：{jev.verdict}
                                  </Badge>
                                  {jev.yesProb !== undefined && (
                                    <span className="font-mono text-ui-caption-sm text-ink-3">
                                      P(是)={(Number(jev.yesProb) * 100).toFixed(0)}% · 风险否决={jev.riskVeto ? "是" : "否"}
                                    </span>
                                  )}
                                </div>
                              )}
                              {!jev?.verdict && jev?.actionChoice && (
                                <div className="mb-1 flex flex-wrap items-center gap-1.5 text-accent">
                                  <span className="font-mono font-semibold">
                                    Jev={jev.actionChoice} · 信心 {jev.convictionScore ?? "-"}/5 · 置信 {jev.confidence !== undefined ? `${(Number(jev.confidence) * 100).toFixed(0)}%` : "-"}
                                  </span>
                                </div>
                              )}
                              <div>{it.rationale}</div>
                              <div className="mt-0.5 text-ink-4">证伪：{it.invalidationRule}</div>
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

      {/* 3. 当前持仓与四层风控事件 */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-card border border-line bg-surface p-4">
          <h2 className="mb-3 text-ui-heading font-semibold text-ink">当前模拟持仓（T+1 锁仓约束）</h2>
          {trading.positions.length === 0 ? (
            <p className="text-ui-caption text-ink-4">当前空仓，等待批准计划执行</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-ui-caption">
                <thead>
                  <tr className="border-b border-line text-ink-4">
                    <th className="py-1.5 pr-2 font-medium">标的</th>
                    <th className="py-1.5 px-2 text-right font-medium">持仓/可卖</th>
                    <th className="py-1.5 px-2 text-right font-medium">均价/现价</th>
                    <th className="py-1.5 pl-2 text-right font-medium">浮盈(不计绩效)</th>
                  </tr>
                </thead>
                <tbody>
                  {trading.positions.map((p) => (
                    <tr key={p.instrument} className="border-b border-line-soft last:border-0">
                      <td className="py-2 pr-2">
                        <div className="font-semibold text-ink">{p.stockName}</div>
                        <div className="font-mono text-ui-caption-sm text-ink-4">{p.code} · {p.buyDate}</div>
                      </td>
                      <td className="num py-2 px-2 text-right text-ink">
                        {p.quantity} / {p.availableQuantity}
                      </td>
                      <td className="num py-2 px-2 text-right text-ink-2">
                        {p.avgCost.toFixed(2)} / {p.lastPrice.toFixed(2)}
                      </td>
                      <td className="num py-2 pl-2 text-right font-semibold text-ink">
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

        <div className="rounded-card border border-line bg-surface p-4">
          <h2 className="mb-3 text-ui-heading font-semibold text-ink">L1–L4 四层风控审计日志</h2>
          {trading.riskEvents.length === 0 ? (
            <p className="text-ui-caption text-ink-4">暂无风控触发记录（全部规则通过）</p>
          ) : (
            <div className="max-h-[240px] space-y-2 overflow-y-auto">
              {trading.riskEvents.slice(0, 12).map((ev) => (
                <div key={ev.id} className="rounded-control border border-line-soft px-3 py-2 text-ui-caption">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Badge tone={ev.action === "BLOCK" ? "hot" : "amber"}>{ev.layer} · {ev.action}</Badge>
                      <span className="font-mono text-ui-caption-sm text-ink-4">{ev.ruleCode}</span>
                    </div>
                    <span className="font-mono text-ui-caption-sm text-ink-4">{ev.businessDate}</span>
                  </div>
                  <p className="mt-1 text-ui-caption-sm text-ink-2">{ev.message}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* 4. 可审计委托状态机流水 & FIFO 已实现交易账本 */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-card border border-line bg-surface p-4">
          <h2 className="mb-3 text-ui-heading font-semibold text-ink">可审计委托尝试流水（clientOrderId 幂等）</h2>
          {trading.orderAttempts.length === 0 ? (
            <p className="text-ui-caption text-ink-4">暂无委托记录</p>
          ) : (
            <div className="max-h-[260px] overflow-auto">
              <table className="w-full text-left text-ui-caption">
                <thead>
                  <tr className="border-b border-line text-ink-4">
                    <th className="py-1.5 pr-2 font-medium">标的 / 方向</th>
                    <th className="py-1.5 px-2 text-right font-medium">均价 × 股数</th>
                    <th className="py-1.5 px-2 font-medium">档位阶段</th>
                    <th className="py-1.5 pl-2 text-right font-medium">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {trading.orderAttempts.map((o) => (
                    <tr key={o.clientOrderId} className="border-b border-line-soft last:border-0">
                      <td className="py-1.5 pr-2">
                        <div className="font-medium text-ink">
                          {o.side} · {o.stockName} ({o.code})
                        </div>
                        <div className="font-mono text-ui-caption-sm text-ink-4">{o.clientOrderId}</div>
                      </td>
                      <td className="num py-1.5 px-2 text-right text-ink">
                        {(o.averageFillPrice || o.price).toFixed(2)} × {o.filledQuantity || o.quantity}
                      </td>
                      <td className="py-1.5 px-2 text-ui-caption-sm text-ink-3">
                        {o.urgencyStage} / {o.priceLevel}
                      </td>
                      <td className="py-1.5 pl-2 text-right">
                        <Badge tone={o.status === "FILLED" ? "ok" : o.status === "REJECTED" ? "hot" : "neutral"}>
                          {o.status}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="rounded-card border border-line bg-surface p-4">
          <h2 className="mb-3 text-ui-heading font-semibold text-ink">FIFO 成交闭环净收益账本</h2>
          {trading.realizedTrades.length === 0 ? (
            <p className="text-ui-caption text-ink-4">尚无已完成买入→卖出配对的闭环交易（T+1 卖出后自动结算）</p>
          ) : (
            <div className="max-h-[260px] overflow-auto">
              <table className="w-full text-left text-ui-caption">
                <thead>
                  <tr className="border-b border-line text-ink-4">
                    <th className="py-1.5 pr-2 font-medium">标的 / 持仓期</th>
                    <th className="py-1.5 px-2 text-right font-medium">买 → 卖</th>
                    <th className="py-1.5 px-2 text-right font-medium">毛收益</th>
                    <th className="py-1.5 pl-2 text-right font-medium">净收益</th>
                  </tr>
                </thead>
                <tbody>
                  {trading.realizedTrades.map((t) => (
                    <tr key={t.trade_key} className="border-b border-line-soft last:border-0">
                      <td className="py-1.5 pr-2">
                        <div className="font-medium text-ink">{t.stock_name}</div>
                        <div className="font-mono text-ui-caption-sm text-ink-4">
                          {t.buy_date} → {t.sell_date} ({t.holding_days}d)
                        </div>
                      </td>
                      <td className="num py-1.5 px-2 text-right text-ink-2">
                        {t.buy_price.toFixed(2)} → {t.sell_price.toFixed(2)}
                      </td>
                      <td className="num py-1.5 px-2 text-right text-ink">{fmtMoney(t.gross_profit)}</td>
                      <td className="num py-1.5 pl-2 text-right font-semibold text-ink">{fmtMoney(t.net_profit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
