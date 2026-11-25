import { useState } from "react";
import { useLoaderData, useRevalidator } from "react-router";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import {
  runQuantPipelineClient,
  type BacktestRunView,
  type QuantDashboardResponse,
} from "./api";
import { useStockAdmin } from "./layout";

export const handle: Screen = { tab: "stock", name: "量化回测" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const quant = await loadOr404<QuantDashboardResponse>("/api/stock/quant", { signal: request.signal });
  return cachedPage(30, { quant });
}

export function meta() {
  return pageMeta({
    title: "A 股量化融合与策略回测",
    description: "LightGBM × XGBoost × PyTorch Ranking-LSTM 横截面排名、点时情感快照、T+1 组合回测与 AIHOT 研报实证验真。",
    path: "/stock/quant",
  });
}

function fmtPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  const pct = v * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(digits)}%`;
}

function EquitySparkline({ curve }: { curve: BacktestRunView["equityCurve"] }) {
  if (!curve || curve.length < 2) {
    return <div className="py-4 text-center text-ui-caption text-ink-4">暂无净值曲线点</div>;
  }
  const gross = curve.map((p) => Number(p.realizedGrossEquity ?? p.equity ?? 0));
  const net = curve.map((p) => Number(p.realizedNetEquity ?? p.equity ?? 0));
  const all = [...gross, ...net];
  const min = Math.min(...all);
  const max = Math.max(...all);
  const span = Math.max(max - min, 1);
  const w = 520;
  const h = 110;
  const pad = 8;

  const toPoints = (vals: number[]) =>
    vals
      .map((v, i) => {
        const x = pad + (i / Math.max(vals.length - 1, 1)) * (w - pad * 2);
        const y = h - pad - ((v - min) / span) * (h - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");

  return (
    <div className="mt-3">
      <svg viewBox={`0 0 ${w} ${h}`} className="h-[110px] w-full overflow-visible">
        <polyline fill="none" stroke="currentColor" strokeWidth="2" className="text-accent" points={toPoints(gross)} />
        <polyline fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 3" className="text-ink-3" points={toPoints(net)} />
      </svg>
      <div className="mt-1 flex items-center justify-between text-ui-caption-sm text-ink-4">
        <span>{curve[0]?.date}</span>
        <span>实线：研究毛净值 · 虚线：含佣金印花税净值</span>
        <span>{curve[curve.length - 1]?.date}</span>
      </div>
    </div>
  );
}

export default function StockQuantPage() {
  const { quant } = useLoaderData<typeof loader>();
  const admin = useStockAdmin();
  const revalidator = useRevalidator();
  const [runningMode, setRunningMode] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const quantBacktests = quant.backtests.filter((b) => b.sourceKind === "QUANT_MODEL");
  const aihotAudit = quant.backtests.find((b) => b.sourceKind === "AIHOT_REPORT") ?? null;
  const latestEval = quant.evaluations[0] ?? null;

  const triggerPipeline = async (mode: "daily-pipeline" | "train-rank" | "sentiment", forceTrain = false) => {
    if (!admin.isAdmin || !admin.csrf || runningMode) return;
    setRunningMode(mode);
    setNotice(null);
    setErrMsg(null);
    try {
      await runQuantPipelineClient(admin.csrf, { mode, forceTrain });
      setNotice(`任务 ${mode} 执行完成，页面已刷新最新数据`);
      revalidator.revalidate();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : "任务执行失败");
    } finally {
      setRunningMode(null);
    }
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-ui-title-3 font-bold tracking-[-0.02em] text-ink">量化融合与策略回测</h1>
            <Badge tone="accent">LightGBM × XGBoost × Ranking-LSTM</Badge>
            {latestEval && (
              <Badge tone={latestEval.decision === "KEEP" ? "ok" : latestEval.decision === "RETRAIN" ? "hot" : "neutral"}>
                模型健康：{latestEval.decision}
              </Badge>
            )}
          </div>
          <p className="mt-1.5 text-ui-caption text-ink-3">
            基于多源复权行情湖、点时无泄漏情感快照（temporal-news-v2）与 T+1 隔离切分；
            {quant.predictionDate
              ? ` 最新预测特征日 ${quant.predictionDate} → 执行日 ${quant.executionDate ?? "--"}`
              : " 等待首次量化流水线运行"}
          </p>
        </div>

        {admin.isAdmin && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={Boolean(runningMode)}
              onClick={() => void triggerPipeline("sentiment")}
              className="rounded-control border border-line bg-surface px-3 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink disabled:opacity-50"
            >
              {runningMode === "sentiment" ? "打分中..." : "刷新情感快照"}
            </button>
            <button
              type="button"
              disabled={Boolean(runningMode)}
              onClick={() => void triggerPipeline("daily-pipeline", true)}
              className="rounded-control bg-accent px-3.5 py-1.5 text-ui-label font-medium text-accent-contrast disabled:opacity-50"
            >
              {runningMode === "daily-pipeline" ? "训练与排名中..." : "运行全量量化流水线"}
            </button>
          </div>
        )}
      </header>

      {notice && (
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-caption text-ink">{notice}</div>
      )}
      {errMsg && (
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-caption text-warn">{errMsg}</div>
      )}

      {/* 1. 模型矩阵与连续权重 */}
      <section>
        <h2 className="mb-3 text-ui-heading font-semibold text-ink">模型矩阵与滚动权重分配</h2>
        {quant.models.length === 0 ? (
          <EmptyState title="尚未注册模型制品">管理员点击上方「运行全量量化流水线」即可拉取行情并完成三模型训练与融合。</EmptyState>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
            {quant.models.map((m) => {
              const rankIc = Number(m.metrics?.rankIcMean ?? 0);
              const top5 = Number(m.metrics?.top5ExcessMean ?? 0);
              const device = m.metrics?.device ? String(m.metrics.device) : null;
              return (
                <div key={m.modelId} className="rounded-card border border-line bg-surface p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-ui-label font-bold text-ink">{m.modelId}</span>
                    <Badge tone={m.roleMode === "ACTIVE" ? "accent" : "neutral"}>{m.roleMode}</Badge>
                  </div>
                  <p className="mt-1 text-ui-caption-sm text-ink-4">
                    {m.algorithm} · {m.featureSet}
                    {device ? ` · ${device.toUpperCase()}` : ""}
                  </p>
                  <div className="mt-3 grid grid-cols-3 gap-2 border-t border-line-soft pt-3">
                    <div>
                      <div className="text-ui-caption-sm text-ink-4">融合权重</div>
                      <div className="num text-ui-body font-bold text-ink">{(m.ensembleWeight * 100).toFixed(0)}%</div>
                    </div>
                    <div>
                      <div className="text-ui-caption-sm text-ink-4">RankIC</div>
                      <div className="num text-ui-body font-bold text-ink">{rankIc.toFixed(4)}</div>
                    </div>
                    <div>
                      <div className="text-ui-caption-sm text-ink-4">Top5超额</div>
                      <div className="num text-ui-body font-bold text-ink">{fmtPct(top5, 2)}</div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. T+1 组合回测对比 + AIHOT 历史研报实证验真 */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-card border border-line bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-ui-heading font-semibold text-ink">T+1 组合回测实证（毛/净双口径）</h2>
            <span className="text-ui-caption-sm text-ink-4">样本外测试区间</span>
          </div>
          {quantBacktests.length === 0 ? (
            <p className="mt-3 text-ui-caption text-ink-4">暂无回测记录</p>
          ) : (
            <div className="mt-3 space-y-4">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-ui-caption">
                  <thead>
                    <tr className="border-b border-line text-ink-4">
                      <th className="py-1.5 pr-2 font-medium">策略配置</th>
                      <th className="py-1.5 px-2 text-right font-medium">毛收益</th>
                      <th className="py-1.5 px-2 text-right font-medium">净收益</th>
                      <th className="py-1.5 px-2 text-right font-medium">最大回撤</th>
                      <th className="py-1.5 pl-2 text-right font-medium">胜率/笔数</th>
                    </tr>
                  </thead>
                  <tbody>
                    {quantBacktests.slice(0, 4).map((bt) => (
                      <tr key={bt.backtestId} className="border-b border-line-soft last:border-0">
                        <td className="py-2 pr-2 font-medium text-ink">
                          <div>{bt.strategyName}</div>
                          <div className="text-ui-caption-sm text-ink-4">
                            {bt.testStart ?? "--"} ~ {bt.testEnd ?? "--"} · 均持 {bt.avgHoldingDays}d
                          </div>
                        </td>
                        <td className="num py-2 px-2 text-right font-semibold text-ink">{fmtPct(bt.grossReturn)}</td>
                        <td className="num py-2 px-2 text-right text-ink-2">{fmtPct(bt.netReturn)}</td>
                        <td className="num py-2 px-2 text-right text-ink-3">-{(bt.maxDrawdown * 100).toFixed(2)}%</td>
                        <td className="num py-2 pl-2 text-right text-ink-2">
                          {(bt.winRate * 100).toFixed(1)}% / {bt.closedTrades}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <EquitySparkline curve={quantBacktests[0]!.equityCurve} />
            </div>
          )}
        </div>

        <div className="rounded-card border border-line bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-ui-heading font-semibold text-ink">AIHOT 历史时段研报选股实证验真</h2>
            <Badge tone="neutral">客观 T+1 VWAP 口径</Badge>
          </div>
          {!aihotAudit ? (
            <p className="mt-3 text-ui-caption text-ink-4">运行量化流水线后自动回测历史 stock_reports 推荐标的</p>
          ) : (
            <div className="mt-3 space-y-3">
              <div className="grid grid-cols-3 gap-3 rounded-control border border-line-soft p-3">
                <div>
                  <div className="text-ui-caption-sm text-ink-4">追踪/已兑现标的</div>
                  <div className="num text-ui-heading font-bold text-ink">
                    {String(aihotAudit.summary?.totalPicksTracked ?? 0)} / {aihotAudit.closedTrades}
                  </div>
                </div>
                <div>
                  <div className="text-ui-caption-sm text-ink-4">T+1 实证胜率</div>
                  <div className="num text-ui-heading font-bold text-ink">{(aihotAudit.winRate * 100).toFixed(1)}%</div>
                </div>
                <div>
                  <div className="text-ui-caption-sm text-ink-4">次日均超额</div>
                  <div className="num text-ui-heading font-bold text-ink">
                    {fmtPct(Number(aihotAudit.summary?.avgT1Return ?? 0))}
                  </div>
                </div>
              </div>

              {Array.isArray(aihotAudit.summary?.picks) && (aihotAudit.summary.picks as Array<Record<string, unknown>>).length > 0 && (
                <div className="max-h-[210px] overflow-y-auto">
                  <table className="w-full text-left text-ui-caption">
                    <thead>
                      <tr className="border-b border-line text-ink-4">
                        <th className="py-1 pr-2 font-medium">日期/标的</th>
                        <th className="py-1 px-2 font-medium">信号源</th>
                        <th className="py-1 pl-2 text-right font-medium">T+1 实测</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(aihotAudit.summary.picks as Array<Record<string, unknown>>).slice(0, 12).map((p, idx) => (
                        <tr key={`${p.reportDate}-${p.instrument}-${idx}`} className="border-b border-line-soft last:border-0">
                          <td className="py-1.5 pr-2 text-ink">
                            <span className="font-medium">{String(p.name)}</span>
                            <span className="ml-1.5 font-mono text-ui-caption-sm text-ink-4">{String(p.reportDate)}</span>
                          </td>
                          <td className="py-1.5 px-2 text-ink-3">{String(p.signalSource || "--")}</td>
                          <td className="num py-1.5 pl-2 text-right font-medium text-ink">
                            {p.status === "REALIZED" ? fmtPct(Number(p.t1Return)) : "待 T+1 兑现"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* 3. 横截面融合排名 Top 30 */}
      <section className="rounded-card border border-line bg-surface p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-ui-heading font-semibold text-ink">横截面融合排名 Top 30（ENSEMBLE_FUSION）</h2>
          <span className="text-ui-caption-sm text-ink-4">
            综合分 = 72% 融合百分位 + 15% 上涨概率 + 13% 下行风险安全分位
          </span>
        </div>
        {quant.rankings.length === 0 ? (
          <p className="text-ui-caption text-ink-4">暂无排名数据</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-ui-caption">
              <thead>
                <tr className="border-b border-line text-ink-4">
                  <th className="py-2 pr-2 font-medium">#</th>
                  <th className="py-2 px-2 font-medium">标的 / 板块</th>
                  <th className="py-2 px-2 text-right font-medium">综合分</th>
                  <th className="py-2 px-2 text-right font-medium">LGB / XGB / LSTM</th>
                  <th className="py-2 px-2 text-right font-medium">预期超额</th>
                  <th className="py-2 px-2 text-right font-medium">10%下行CVaR</th>
                  <th className="py-2 px-2 text-right font-medium">点时情感</th>
                  <th className="py-2 pl-2 text-right font-medium">L2风控标记</th>
                </tr>
              </thead>
              <tbody>
                {quant.rankings.map((r) => {
                  const lgbPct = Number(r.meta?.lgbPct ?? 0) * 100;
                  const xgbPct = Number(r.meta?.xgbPct ?? 0) * 100;
                  const lstmPct = Number(r.meta?.lstmPct ?? 0) * 100;
                  const veto = Boolean(r.meta?.riskOnlyVeto);
                  const isSt = Boolean(r.meta?.isSt);
                  return (
                    <tr key={r.instrument} className="border-b border-line-soft last:border-0">
                      <td className="num py-2 pr-2 font-bold text-ink">{r.rank}</td>
                      <td className="py-2 px-2">
                        <span className="font-semibold text-ink">{r.stockName}</span>
                        <span className="ml-1.5 font-mono text-ui-caption-sm text-ink-4">{r.code}</span>
                        {r.sectorName && <span className="ml-2 text-ui-caption-sm text-ink-4">{r.sectorName}</span>}
                      </td>
                      <td className="num py-2 px-2 text-right font-bold text-accent">{(r.score * 100).toFixed(1)}</td>
                      <td className="num py-2 px-2 text-right font-mono text-ui-caption-sm text-ink-3">
                        {lgbPct.toFixed(0)} / {xgbPct.toFixed(0)} / {lstmPct.toFixed(0)}
                      </td>
                      <td className="num py-2 px-2 text-right text-ink">{fmtPct(r.expectedReturn)}</td>
                      <td className="num py-2 px-2 text-right text-ink-3">{fmtPct(r.downsideQuantile)}</td>
                      <td className="num py-2 px-2 text-right text-ink-2">
                        {r.sentimentScore >= 0 ? "+" : ""}
                        {r.sentimentScore.toFixed(2)}
                      </td>
                      <td className="py-2 pl-2 text-right">
                        {veto ? (
                          <Badge tone="hot">RISK_ONLY 否决</Badge>
                        ) : isSt ? (
                          <Badge tone="amber">ST 剔除</Badge>
                        ) : (
                          <Badge tone="ok">通过</Badge>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 4. 情感影子监控与 DAG 调度任务状态 */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-card border border-line bg-surface p-4">
          <h2 className="mb-3 text-ui-heading font-semibold text-ink">双层情感模型（Active vs Shadow）与 RISK_ONLY 拦截</h2>
          <div className="space-y-2">
            {quant.sentiment.models.map((sm) => (
              <div key={sm.modelId} className="flex items-center justify-between rounded-control border border-line-soft px-3 py-2 text-ui-caption">
                <div>
                  <span className="font-mono font-semibold text-ink">{sm.modelId}</span>
                  <span className="ml-2 text-ui-caption-sm text-ink-4">已评分 {sm.totalScored} 条</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="num text-ink-3">均值 {sm.avgScore.toFixed(3)} · 置信 {(sm.avgConf * 100).toFixed(0)}%</span>
                  <Badge tone={sm.roleMode === "ACTIVE" ? "accent" : "neutral"}>{sm.roleMode}</Badge>
                </div>
              </div>
            ))}
          </div>
          {quant.sentiment.riskOnlyAlerts.length > 0 && (
            <div className="mt-3 space-y-1.5 border-t border-line-soft pt-3">
              <div className="text-ui-caption-sm font-semibold text-ink-3">近期 RISK_ONLY 高危负面事件（直接进 L2 否决）</div>
              {quant.sentiment.riskOnlyAlerts.slice(0, 5).map((a) => (
                <div key={a.id} className="text-ui-caption-sm text-ink-2">
                  <span className="font-mono text-ink-4">{a.publishedAt.slice(5, 16).replace("T", " ")}</span> · {a.title}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-card border border-line bg-surface p-4">
          <h2 className="mb-3 text-ui-heading font-semibold text-ink">近期量化 DAG 幂等任务流水</h2>
          {quant.recentTasks.length === 0 ? (
            <p className="text-ui-caption text-ink-4">暂无任务运行记录</p>
          ) : (
            <div className="space-y-1.5">
              {quant.recentTasks.slice(0, 8).map((t) => (
                <div key={t.businessKey} className="flex items-center justify-between rounded-control border border-line-soft px-3 py-1.5 text-ui-caption">
                  <div className="min-w-0 truncate">
                    <span className="font-mono font-medium text-ink">{t.taskType}</span>
                    <span className="ml-2 text-ui-caption-sm text-ink-4">{t.businessDate}</span>
                  </div>
                  <Badge tone={t.status === "SUCCESS" ? "ok" : t.status === "FAILED" ? "hot" : "neutral"}>
                    {t.status}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
