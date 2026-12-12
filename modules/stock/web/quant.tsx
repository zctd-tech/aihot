import { useStockAdmin } from "./layout";
import { useState } from "react";
import { useLoaderData, useNavigate } from "react-router";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import { HelpTip } from "./components/HelpTip";
import {
  openRunQuantClient,
  SLOT_LABELS,
  type ReportSlot,
  type BacktestRunView,
  type QuantDashboardResponse,
} from "./api";

export const handle: Screen = { tab: "stock", name: "量化回测" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const { searchParams } = new URL(request.url);
  const quant = await loadOr404<QuantDashboardResponse>("/api/stock/quant", { signal: request.signal });
  return cachedPage(searchParams.has("rev") ? 0 : 30, { quant });
}

export function meta() {
  return pageMeta({
    title: "A 股量化融合与策略回测",
    description: "三模型融合选股、点时新闻情绪快照、T+1 组合回测与历史时段研报验证。",
    path: "/stock/quant",
  });
}

function fmtPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  const pct = v * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(digits)}%`;
}

// ── 英文术语 → 中文名称与大白话说明映射 ──────────────────────────────────────

interface ModelInfo {
  label: string;
  term: string;
  desc: string;
  guide?: string;
}

const MODEL_META: Record<string, ModelInfo> = {
  ENSEMBLE_FUSION: {
    label: "多模型综合融合",
    term: "ENSEMBLE_FUSION",
    desc: "把下面三个不同思路的选股模型按近期表现动态加权汇总，相当于“三人投票表决”，通常比单个模型更稳。",
    guide: "最终每日选股榜和模拟盘都以这个综合融合结果为准。",
  },
  L1_daily_LightGBM: {
    label: "日线量价模型",
    term: "LightGBM",
    desc: "轻量级梯度提升决策树模型，专门从日 K 线涨跌、成交量、换手率和估值等海量表格特征中快速捕捉选股规律。",
    guide: "反应快、擅长抓中短期量价异动。",
  },
  L2_multimodal_XGBoost: {
    label: "多模态融合模型",
    term: "XGBoost",
    desc: "经典增强决策树模型，把日线量价、5 分钟盘中走势和新闻情绪混合建模，抗噪和防过拟合能力更强。",
    guide: "风格相对均衡，适合过滤单一指标的假信号。",
  },
  L2_seq_RankingLSTM: {
    label: "时序走势模型",
    term: "Ranking-LSTM",
    desc: "基于深度学习的序列神经网络，像人工盯盘看 K 线形态一样连续读取最近 20 个交易日的走势，专门做强弱排序。",
    guide: "擅长识别连续趋势和形态延续，与树模型形成互补。",
  },
};

const ALGORITHM_LABELS: Record<string, string> = {
  ContinuousRankEnsemble: "连续排名加权融合",
  LightGBM: "轻量梯度树",
  XGBoost: "极限梯度树",
  "PyTorch-RankingLSTM": "深度时序排序网络",
};

const FEATURE_LABELS: Record<string, string> = {
  "LGB+XGB+RankingLSTM+NewsV2": "三模型得分 + 新闻情绪",
  "Alpha158+Valuation+Minute5+NewsV2": "日线量价 + 估值 + 5分钟线 + 新闻情绪",
  "Seq20x38D+NewsV2": "近20日走势序列 + 新闻情绪",
};

const DEVICE_LABELS: Record<string, string> = {
  mps: "Apple GPU 加速",
  cuda: "NVIDIA GPU 加速",
  cpu: "CPU 计算",
};

const ROLE_MODE_LABELS: Record<string, { label: string; desc: string }> = {
  ACTIVE: {
    label: "生效中",
    desc: "正在正式参与每日选股打分或情绪计算的主力模型。",
  },
  SHADOW: {
    label: "影子对照",
    desc: "只在后台同步打分做对比测试，暂不直接影响实盘/模拟盘决策，表现明显更优时才会转正。",
  },
  ARCHIVE: {
    label: "已归档",
    desc: "历史版本模型，已停用，仅保留记录用于追溯对比。",
  },
};

const EVAL_DECISION_META: Record<string, { label: string; desc: string; tone: "ok" | "hot" | "neutral" }> = {
  KEEP: {
    label: "健康保持",
    desc: "模型近期的选股排序准确度和收益表现稳定，继续沿用当前版本，无需重训。",
    tone: "ok",
  },
  RETRAIN: {
    label: "建议重训",
    desc: "模型近期预测准确度出现衰减，系统已标记需要用最新行情重新训练更新参数。",
    tone: "hot",
  },
  WARMUP: {
    label: "预热观察中",
    desc: "模型刚上线或累计实盘验证天数还不够多，正处于观察期，待样本充足后会自动给出健康结论。",
    tone: "neutral",
  },
};

const SENTIMENT_MODEL_META: Record<string, { label: string; desc: string }> = {
  "fin-lexicon-calibrated-v1": {
    label: "金融词典校准模型 v1",
    desc: "基于 A 股专业金融情感词典与概率校准构建的主力打分器，速度快、可解释性强，负责日常新闻/公告情绪打分。",
  },
  "mengzi-shadow-calibrated-v1": {
    label: "孟子语义对照模型 v1",
    desc: "基于中文财经语义理解模型构建的影子挑战者，在后台同步打分，用于长期对比检验是否能超越主力词典模型。",
  },
};

const TASK_TYPE_LABELS: Record<string, string> = {
  COLLECT_MARKET: "拉取复权行情数据",
  SENTIMENT_SNAPSHOT: "生成新闻情绪快照",
  TRAIN_AND_RANK: "模型训练与选股排名",
  EXEC_BUY: "模拟盘买入撮合",
  EXEC_SELL: "模拟盘卖出撮合",
  DAILY_PIPELINE: "全量日频量化流水线",
};

const TASK_STATUS_LABELS: Record<string, string> = {
  SUCCESS: "成功",
  FAILED: "失败",
  RUNNING: "运行中",
  WAITING_DATA: "等待行情数据",
  PENDING: "排队中",
  SKIPPED: "已跳过",
};

const PIPELINE_MODE_LABELS: Record<string, string> = {
  "daily-pipeline": "全量量化流水线",
  "train-rank": "模型训练与排名",
  sentiment: "刷新情绪快照",
};

const SIGNAL_SOURCE_LABELS: Record<string, string> = {
  MORNING_REPORT: "早盘研报",
  MIDDAY_REPORT: "午盘研报",
  EVENING_REPORT: "晚盘研报",
  XWLB_REPORT: "新闻联播",
  AIHOT_REPORT: "AIHOT 研报",
  DAILY_PAPER: "股市复盘",
};

function formatStrategyName(name: string): string {
  return name.replace(/Rank(\d+)退出/g, "跌出前$1名退出");
}

function getModelInfo(modelId: string): ModelInfo {
  return (
    MODEL_META[modelId] ?? {
      label: modelId,
      term: modelId,
      desc: "系统注册的量化选股模型，用于参与横截面打分与策略回测。",
    }
  );
}

function EquitySparkline({ curve, markToMarket = false }: { curve: BacktestRunView["equityCurve"]; markToMarket?: boolean }) {
  if (!curve || curve.length < 2) {
    return <div className="py-4 text-center text-ui-caption text-ink-4">暂无净值曲线点</div>;
  }
  const gross = curve.map((p) => Number((markToMarket ? p.grossEquity : p.realizedGrossEquity) ?? p.equity ?? 0));
  const net = curve.map((p) => Number((markToMarket ? p.equity : p.realizedNetEquity) ?? p.equity ?? 0));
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
      <div className="mt-1 flex items-center justify-between text-ui-caption text-ink-4">
        <span>{curve[0]?.date}</span>
        <span>实线：毛净值（未扣税费） · 虚线：净净值（含佣金印花税）</span>
        <span>{curve[curve.length - 1]?.date}</span>
      </div>
    </div>
  );
}

export default function StockQuantPage() {
  const { quant } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const admin = useStockAdmin();
  const [runningMode, setRunningMode] = useState<string | null>(null);
  const [showAllRanks, setShowAllRanks] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const quantBacktests = quant.backtests.filter((b) => b.sourceKind === "QUANT_MODEL");
  const aihotAudit = quant.backtests.find((b) => b.sourceKind === "AIHOT_REPORT") ?? null;
  const latestEval = quant.evaluations[0] ?? null;
  const evalMeta = latestEval
    ? EVAL_DECISION_META[latestEval.decision] ?? {
        label: latestEval.decision,
        desc: "系统自动生成的模型健康度评估结论。",
        tone: "neutral" as const,
      }
    : null;

  const triggerPipeline = async (mode: "daily-pipeline" | "train-rank" | "sentiment", forceTrain = false) => {
    if (runningMode || !admin.isAdmin || !admin.csrf) return;
    setRunningMode(mode);
    setNotice(null);
    setErrMsg(null);
    try {
      await openRunQuantClient(admin.csrf, { mode, forceTrain });
      setNotice(`「${PIPELINE_MODE_LABELS[mode] ?? mode}」执行完成，页面已刷新最新数据`);
      void navigate(`/stock/quant?rev=${Date.now()}`, { replace: true });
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
            <h1 className="text-ui-heading-lg font-semibold leading-[1.3] text-ink">量化融合与策略回测</h1>
            <Badge tone="ok">开放式验证 · 无需登录</Badge>
            <span className="inline-flex items-center">
              <Badge tone="accent">三模型融合引擎</Badge>
              <HelpTip
                title="三模型融合引擎"
                term="LightGBM × XGBoost × Ranking-LSTM"
                desc="同时运行 3 种思路互补的 AI 选股模型（日线量价树、多模态融合树、20日走势神经网络），再把它们的打分动态加权合并，减少单一模型看走眼的风险。"
              />
            </span>
            {evalMeta && latestEval && (
              <span className="inline-flex items-center">
                <Badge tone={evalMeta.tone}>模型健康：{evalMeta.label}</Badge>
                <HelpTip
                  title={`模型健康状态：${evalMeta.label}`}
                  term={latestEval.decision}
                  desc={evalMeta.desc}
                  guide="预热观察中 = 样本还在积累；健康保持 = 表现稳定；建议重训 = 准确度下滑，需要重新训练。"
                />
              </span>
            )}
          </div>
          <p className="mt-1.5 text-ui-label leading-relaxed text-ink-3 lg:text-ui-label-lg">
            基于多源复权行情、点时新闻情绪快照
            <HelpTip
              title="点时新闻情绪快照"
              term="Point-in-Time Sentiment"
              desc="计算某一天选股特征时，严格只使用那一刻之前已经发布的新闻与公告，绝不偷看未来消息，避免回测成绩虚高。"
            />
            与 T+1 严格隔离回测
            <HelpTip
              title="T+1 严格隔离回测"
              term="T+1 Isolation"
              desc="完全按 A 股交易规则模拟：当天收盘算完信号，最早只能次日买入，且买入当天不可卖出，杜绝“当天收盘价直接买进”的理想化失真。"
            />
            ；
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
              className="rounded-control border border-line bg-surface px-3.5 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink disabled:opacity-50"
            >
              {runningMode === "sentiment" ? "打分中..." : "刷新情绪快照"}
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
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-label text-ink">{notice}</div>
      )}
      {errMsg && (
        <div className="rounded-card border border-line bg-surface px-4 py-2.5 text-ui-label text-warn">{errMsg}</div>
      )}

      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="min-w-0 rounded-card border border-line bg-surface p-4.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center text-ui-heading-sm font-semibold text-ink">
              T+1 组合回测
              <HelpTip
                title="T+1 组合回测（毛/净双口径）"
                term="Gross / Net Backtest"
                desc="用历史行情完整模拟一遍买卖过程，同时展示不扣费（毛收益）和扣除券商佣金+卖出印花税（净收益）两套账，避免高频换手把利润全交了手续费。"
              />
            </h2>
            <span className="flex items-center text-ui-caption text-ink-4">
              样本外测试区间
              <HelpTip
                title="样本外测试区间"
                term="Out-of-Sample"
                desc="模型训练时完全没见过的“未来时间段”，就像考场真题而不是平时做过的练习册，用来防止模型死记硬背（过拟合）。"
              />
            </span>
          </div>
          {quantBacktests.length === 0 ? (
            <p className="mt-3 text-ui-label text-ink-4">暂无回测记录</p>
          ) : (
            <div className="mt-3 space-y-4">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-ui-label">
                  <thead>
                    <tr className="border-b border-line text-ui-caption text-ink-4">
                      <th className="py-2 pr-2 font-medium">策略配置</th>
                      <th className="py-2 px-2 text-right font-medium">
                        毛收益
                        <HelpTip
                          title="毛收益"
                          term="Gross Return"
                          desc="不扣除交易佣金、过户费和印花税的策略收益率，用来评估模型本身的选股眼光。"
                        />
                      </th>
                      <th className="py-2 px-2 text-right font-medium">
                        净收益
                        <HelpTip
                          title="净收益"
                          term="Net Return"
                          desc="扣除真实 A 股交易成本（双边佣金 + 卖出印花税 + 滑点）后的实际到手收益率。"
                          guide="如果毛收益高但净收益低，说明换手太频繁，手续费吃掉了利润。"
                        />
                      </th>
                      <th className="py-2 px-2 text-right font-medium">
                        最大回撤
                        <HelpTip
                          title="最大回撤"
                          term="Max Drawdown"
                          desc="在测试期间，资金从历史最高点跌到后续最低点的最大幅度，衡量“最倒霉时最多会浮亏多少”。"
                          guide="绝对值越小说明走势越平稳、拿得住。"
                        />
                      </th>
                      <th className="py-2 pl-2 text-right font-medium">
                        胜率/笔数
                        <HelpTip
                          title="胜率 / 平仓笔数"
                          term="Win Rate / Closed Trades"
                          desc="赚钱的交易占全部已卖出交易的比例，斜杠后面是总计完成了多少笔完整买卖。"
                        />
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {quantBacktests.slice(0, 4).map((bt) => (
                      <tr key={bt.backtestId} className="border-b border-line-soft last:border-0">
                        <td className="py-2.5 pr-2 font-medium text-ink">
                          <div>{formatStrategyName(bt.strategyName)}</div>
                          <div className="text-ui-caption text-ink-4">
                            {bt.testStart ?? "--"} ~ {bt.testEnd ?? "--"} · 均持 {bt.avgHoldingDays} 天
                          </div>
                        </td>
                        <td className="num py-2.5 px-2 text-right font-semibold text-ink">{fmtPct(bt.grossReturn)}</td>
                        <td className="num py-2.5 px-2 text-right text-ink-2">{fmtPct(bt.netReturn)}</td>
                        <td className="num py-2.5 px-2 text-right text-ink-3">-{(bt.maxDrawdown * 100).toFixed(2)}%</td>
                        <td className="num py-2.5 pl-2 text-right text-ink-2">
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

        <div className="min-w-0 rounded-card border border-line bg-surface p-4.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center text-ui-heading-sm font-semibold text-ink">
              时段研报回测
              <HelpTip
                title="时段研报回测"
                term="Report Audit"
                desc="按研报日期和时段，核对当时提及的个股在后续交易日的表现。"
              />
            </h2>
            <span className="inline-flex items-center">
              <Badge tone="neutral">开收盘价回测</Badge>
              <HelpTip
                title="开收盘价回测口径"
                term="T+1 Open/Close"
                desc="研报发布后第一个交易日收盘模拟买入，下一交易日起按首个可成交开盘价退出，计入滑点。等待退出期间逐日估值。"
              />
            </span>
          </div>
          {!aihotAudit ? (
            <p className="mt-3 text-ui-label text-ink-4">运行量化流水线后自动回测历史研报推荐标的</p>
          ) : (
            <div className="mt-3 space-y-3">
              <div className="grid grid-cols-3 gap-3 rounded-control border border-line-soft p-3">
                <div>
                  <div className="text-ui-caption text-ink-4">追踪/已兑现标的</div>
                  <div className="num mt-0.5 text-ui-heading font-bold text-ink">
                    {String(aihotAudit.summary?.totalPicksTracked ?? 0)} / {aihotAudit.closedTrades}
                  </div>
                </div>
                <div>
                  <div className="flex items-center text-ui-caption text-ink-4">
                    已退出样本胜率
                    <HelpTip
                      title="已退出样本胜率"
                      term="T+1 Win Rate"
                      desc="已完成模拟退出的推荐样本中，实现正收益的占比。"
                    />
                  </div>
                  <div className="num mt-0.5 text-ui-heading font-bold text-ink">{(aihotAudit.winRate * 100).toFixed(1)}%</div>
                </div>
                <div>
                  <div className="flex items-center text-ui-caption text-ink-4">
                    已退出样本均收益
                    <HelpTip
                      title="已退出样本平均收益"
                      term="Avg T+1 Return"
                      desc="按实际模拟退出价计算平均收益。停牌或封死跌停时顺延退出。"
                    />
                  </div>
                  <div className="num mt-0.5 text-ui-heading font-bold text-ink">
                    {fmtPct(Number(aihotAudit.summary?.avgT1Return ?? 0))}
                  </div>
                </div>
              </div>

              {aihotAudit.equityCurve.length > 0 && (
                <div className="rounded-control border border-line-soft p-3">
                  <div className="text-ui-caption text-ink-4">组合最大回撤</div>
                  <div className="num mt-0.5 text-ui-heading font-bold text-ink">{(aihotAudit.maxDrawdown * 100).toFixed(1)}%</div>
                  <EquitySparkline curve={aihotAudit.equityCurve} markToMarket />
                </div>
              )}

              {Array.isArray(aihotAudit.summary?.picks) && (aihotAudit.summary.picks as Array<Record<string, unknown>>).length > 0 && (
                <div className="max-h-[210px] overflow-y-auto">
                  <table className="w-full text-left text-ui-label">
                    <thead>
                      <tr className="border-b border-line text-ui-caption text-ink-4">
                        <th className="py-1.5 pr-2 font-medium">日期/标的</th>
                        <th className="py-1.5 px-2 font-medium">信号来源</th>
                        <th className="py-1.5 pl-2 text-right font-medium">退出收益</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(aihotAudit.summary.picks as Array<Record<string, unknown>>).slice(0, 12).map((p, idx) => {
                        const slot = SLOT_LABELS[p.slot as ReportSlot];
                        const rawSource = String(p.signalSource || "");
                        const sourceLabel = SIGNAL_SOURCE_LABELS[rawSource] ?? (rawSource || "--");
                        return (
                          <tr key={`${p.reportDate}-${p.instrument}-${idx}`} className="border-b border-line-soft last:border-0">
                            <td className="py-2 pr-2 text-ink">
                              <span className="font-medium">{String(p.name)}</span>
                              <span className="ml-1.5 font-mono text-ui-caption text-ink-4">{String(p.reportDate)}{slot && " · " + slot}</span>
                            </td>
                            <td className="py-2 px-2 text-ink-3">{sourceLabel}</td>
                            <td className="num py-2 pl-2 text-right font-medium text-ink">
                              {p.status === "REALIZED" ? fmtPct(Number(p.t1Return)) : "持仓待退出"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      <section className="min-w-0 rounded-card border border-line bg-surface p-4.5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center text-ui-heading-sm font-semibold text-ink">
            每日综合选股榜
            <HelpTip
              title="每日横截面综合选股榜"
              term="Cross-Sectional ENSEMBLE_FUSION Top 30"
              desc="把全市场所有候选股票放在同一天横向打分排队，挑出综合实力排在前 30 名的标的。"
              guide="排名越靠前，说明三大模型和风控综合评估越看好。"
            />
          </h2>
          <span className="text-ui-caption text-ink-4">
            综合分 = 72% 融合排名分 + 15% 上涨概率 + 13% 抗跌安全度
          </span>
        </div>
        {quant.rankings.length === 0 ? (
          <p className="text-ui-label text-ink-4">暂无排名数据</p>
        ) : (
          <div className="overflow-x-auto">
            <table id="stock-rankings" className="w-full text-left text-ui-label">
              <thead>
                <tr className="border-b border-line text-ui-caption text-ink-4">
                  <th className="py-2 pr-2 font-medium">#</th>
                  <th className="py-2 px-2 font-medium">标的 / 板块</th>
                  <th className="py-2 px-2 text-right font-medium">
                    综合分
                    <HelpTip
                      title="综合分（0 ~ 100）"
                      term="Composite Score"
                      desc="由 72% 三模型融合排名分位 + 15% 次日上涨概率 + 13% 下行抗跌安全度加权计算而成。"
                      guide="分数越高越靠前，通常 80 分以上属于当日强信号梯队。"
                    />
                  </th>
                  <th className="py-2 px-2 text-right font-medium">
                    三模型分位
                    <HelpTip
                      title="三模型各自排名分位"
                      term="LGB / XGB / LSTM Percentile"
                      desc="依次对应「日线量价模型 / 多模态模型 / 时序走势模型」对该股的百分位打分（0 ~ 100）。"
                      guide="例如 92 表示该模型认为它强于全市场 92% 的股票；三个数字都高说明三大模型达成共识。"
                    />
                  </th>
                  <th className="py-2 px-2 text-right font-medium">
                    预期超额
                    <HelpTip
                      title="预期超额收益"
                      term="Expected Excess Return"
                      desc="模型预估该股在未来短期内跑赢全市场平均水平的幅度（并非保证收益）。"
                    />
                  </th>
                  <th className="py-2 px-2 text-right font-medium">
                    极端跌幅风险
                    <HelpTip
                      title="10% 极端跌幅风险"
                      term="10% Downside Quantile"
                      desc="预测收益分布的 10% 分位数，反映偏弱情景下的收益水平。"
                      guide="通常为负数，例如 -3.5% 比 -8.0% 更抗跌；绝对值越小越安全。"
                    />
                  </th>
                  <th className="py-2 px-2 text-right font-medium">
                    新闻情绪
                    <HelpTip
                      title="点时新闻情绪分"
                      term="Point-in-Time Sentiment"
                      desc="汇总近期公告和快讯，按时间衰减。缺少个股直连新闻时，板块情绪按 0.6 折算。分值范围为 -1 到 +1。"
                      guide="正数代表偏利好，0 附近为中性，负数代表偏利空。"
                    />
                  </th>
                  <th className="py-2 pl-2 text-right font-medium">
                    风控体检
                    <HelpTip
                      title="L2 确定性风控体检"
                      term="L2 Risk Gate"
                      desc="在买入前执行的硬性排雷规则：凡是 ST 退市风险股，或近 72 小时触发高危负面公告（立案、造假、暴雷等），一律一票否决。"
                      guide="只有显示「通过」的股票才允许进入后续模拟盘交易计划。"
                    />
                  </th>
                </tr>
              </thead>
              <tbody>
                {(showAllRanks ? quant.rankings : quant.rankings.slice(0, 5)).map((r) => {
                  const lgbPct = Number(r.meta?.lgbPct ?? 0) * 100;
                  const xgbPct = Number(r.meta?.xgbPct ?? 0) * 100;
                  const lstmPct = Number(r.meta?.lstmPct ?? 0) * 100;
                  const veto = Boolean(r.meta?.riskOnlyVeto);
                  const isSt = Boolean(r.meta?.isSt);
                  return (
                    <tr key={r.instrument} className="border-b border-line-soft last:border-0">
                      <td className="num py-2.5 pr-2 font-bold text-ink">{r.rank}</td>
                      <td className="py-2.5 px-2">
                        <span className="text-ui-body-sm font-semibold text-ink">{r.stockName}</span>
                        <span className="ml-1.5 font-mono text-ui-caption text-ink-4">{r.code}</span>
                        {r.sectorName && <span className="ml-2 text-ui-caption text-ink-4">{r.sectorName}</span>}
                      </td>
                      <td className="num py-2.5 px-2 text-right text-ui-body-sm font-bold text-accent">{(r.score * 100).toFixed(1)}</td>
                      <td className="num py-2.5 px-2 text-right font-mono text-ui-caption text-ink-3" title="日线量价 / 多模态 / 时序走势">
                        {lgbPct.toFixed(0)} / {xgbPct.toFixed(0)} / {lstmPct.toFixed(0)}
                      </td>
                      <td className="num py-2.5 px-2 text-right text-ink">{fmtPct(r.expectedReturn)}</td>
                      <td className="num py-2.5 px-2 text-right text-ink-3">{fmtPct(r.downsideQuantile)}</td>
                      <td className="num py-2.5 px-2 text-right text-ink-2">
                        {r.sentimentScore >= 0 ? "+" : ""}
                        {r.sentimentScore.toFixed(2)}
                      </td>
                      <td className="py-2.5 pl-2 text-right">
                        {veto ? (
                          <Badge tone="hot" title="近 72 小时命中高危负面事件（RISK_ONLY），已被风控一票否决">
                            高危否决
                          </Badge>
                        ) : isSt ? (
                          <Badge tone="amber" title="ST / *ST 风险警示股，自动剔除">
                            ST 剔除
                          </Badge>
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
        {quant.rankings.length > 5 && (
          <button
            type="button"
            aria-expanded={showAllRanks}
            aria-controls="stock-rankings"
            onClick={() => setShowAllRanks(value => !value)}
            className="mt-2 min-h-11 w-full border-t border-line-soft text-ui-label-lg font-medium text-accent-ink hover:underline"
          >
            {showAllRanks ? "只看前 5 名" : `查看全部 ${quant.rankings.length} 名`}
          </button>
        )}
      </section>

      <details open className="rounded-card border border-line bg-surface px-4">
        <summary className="cursor-pointer py-4 text-ui-body-sm font-semibold text-ink-2 hover:text-accent">
          模型权重、新闻情绪与任务记录
          {quant.sentiment.riskOnlyAlerts.length > 0 && (
            <span className="ml-2 text-hot">高危拦截 {quant.sentiment.riskOnlyAlerts.length} 条</span>
          )}
        </summary>
        <section>
          <h2 className="mb-3 flex items-center text-ui-heading-sm font-semibold text-ink">
            模型矩阵与滚动权重分配
            <HelpTip
              title="模型矩阵与滚动权重"
              term="Model Ensemble & Rolling Weights"
              desc="系统会定期检验每个子模型近期选股准不准，表现越好的模型在最终综合打分里占的权重越高。"
            />
          </h2>
          {quant.models.length === 0 ? (
            <EmptyState title="尚未注册模型制品">点击上方「运行全量量化流水线」即可拉取行情并完成三模型训练与融合。</EmptyState>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
              {quant.models.map((m) => {
                const info = getModelInfo(m.modelId);
                const rankIc = Number(m.metrics?.rankIcMean ?? 0);
                const top5 = Number(m.metrics?.top5ExcessMean ?? 0);
                const deviceRaw = m.metrics?.device ? String(m.metrics.device).toLowerCase() : null;
                const deviceLabel = deviceRaw ? DEVICE_LABELS[deviceRaw] ?? deviceRaw.toUpperCase() : null;
                const algoLabel = ALGORITHM_LABELS[m.algorithm] ?? m.algorithm;
                const featLabel = FEATURE_LABELS[m.featureSet] ?? m.featureSet;
                const roleInfo = ROLE_MODE_LABELS[m.roleMode] ?? { label: m.roleMode, desc: "模型当前运行模式。" };
                return (
                  <div key={m.modelId} className="rounded-card border border-line bg-surface p-4">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center text-ui-body font-bold text-ink">
                        <span className="truncate">{info.label}</span>
                        <HelpTip title={info.label} term={info.term} desc={info.desc} guide={info.guide} />
                      </span>
                      <Badge tone={m.roleMode === "ACTIVE" ? "accent" : "neutral"} title={roleInfo.desc}>
                        {roleInfo.label}
                      </Badge>
                    </div>
                    <p className="mt-1 text-ui-caption text-ink-4">
                      {algoLabel} · {featLabel}
                      {deviceLabel ? ` · ${deviceLabel}` : ""}
                    </p>
                    <div className="mt-3 grid grid-cols-3 gap-2 border-t border-line-soft pt-3">
                      <div>
                        <div className="flex items-center text-ui-caption text-ink-4">
                          融合权重
                          <HelpTip
                            title="融合权重"
                            term="Ensemble Weight"
                            desc="该模型在最终综合选股分里占的话语权比例，由历史表现滚动计算得出。"
                            guide="占比越高，说明该模型近期越受系统信赖。"
                          />
                        </div>
                        <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">{(m.ensembleWeight * 100).toFixed(0)}%</div>
                      </div>
                      <div>
                        <div className="flex items-center text-ui-caption text-ink-4">
                          排序准确度
                          <HelpTip
                            title="排序准确度"
                            term="RankIC"
                            desc="衡量模型预测的股票排名与次日真实涨跌排名有多一致（范围 -1 到 +1）。"
                            guide="A 股日频选股中，> 0.03 就算有效，> 0.05 非常优秀，越接近 0 说明越接近瞎猜。"
                          />
                        </div>
                        <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">{rankIc.toFixed(4)}</div>
                      </div>
                      <div>
                        <div className="flex items-center text-ui-caption text-ink-4">
                          前5超额
                          <HelpTip
                            title="前 5 名超额收益"
                            term="Top5 Excess Return"
                            desc="每天买入模型最看好的前 5 只股票，平均比全市场平均水平多赚多少百分点。"
                            guide="正数越大说明头部选股赚钱效应越强，负数表示跑输平均水平。"
                          />
                        </div>
                        <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">{fmtPct(top5, 2)}</div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
        <section className="my-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="min-w-0 rounded-card border border-line bg-surface p-4.5">
            <h2 className="mb-3 flex items-center text-ui-heading-sm font-semibold text-ink">
              双层新闻情绪模型与高危拦截
              <HelpTip
                title="双层情绪模型与高危拦截"
                term="Active vs Shadow & RISK_ONLY"
                desc="主力模型（生效中）负责给新闻打分，影子模型在后台同步打分做赛马对比；同时把立案、造假、退市等致命利空（RISK_ONLY）单独隔离，绝不被普通利好新闻冲淡，直接触发风控拦截。"
              />
            </h2>
            <div className="space-y-2">
              {quant.sentiment.models.map((sm) => {
                const smMeta = SENTIMENT_MODEL_META[sm.modelId] ?? {
                  label: sm.modelId,
                  desc: "新闻与公告情绪打分模型。",
                };
                const roleInfo = ROLE_MODE_LABELS[sm.roleMode] ?? { label: sm.roleMode, desc: "模型运行模式。" };
                return (
                  <div key={sm.modelId} className="flex items-center justify-between gap-2 rounded-control border border-line-soft px-3.5 py-2.5 text-ui-label">
                    <div className="min-w-0">
                      <span className="inline-flex items-center font-semibold text-ink">
                        {smMeta.label}
                        <HelpTip title={smMeta.label} term={sm.modelId} desc={smMeta.desc} />
                      </span>
                      <span className="ml-2 text-ui-caption text-ink-4">已评分 {sm.totalScored} 条</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="num text-ink-3">均值 {sm.avgScore.toFixed(3)} · 置信 {(sm.avgConf * 100).toFixed(0)}%</span>
                      <Badge tone={sm.roleMode === "ACTIVE" ? "accent" : "neutral"} title={roleInfo.desc}>
                        {roleInfo.label}
                      </Badge>
                    </div>
                  </div>
                );
              })}
            </div>
            {quant.sentiment.riskOnlyAlerts.length > 0 && (
              <div className="mt-3.5 space-y-1.5 border-t border-line-soft pt-3">
                <div className="flex items-center text-ui-caption font-semibold text-ink-3">
                  近期高危负面事件（触发风控一票否决）
                  <HelpTip
                    title="高危负面事件隔离"
                    term="RISK_ONLY"
                    desc="一旦命中证监会立案、财务造假、债务违约、退市风险等重大雷区，相关股票会被直接移出买入候选名单。"
                  />
                </div>
                {quant.sentiment.riskOnlyAlerts.slice(0, 5).map((a) => (
                  <div key={a.id} className="text-ui-label leading-[1.6] text-ink-2">
                    <span className="font-mono text-ui-caption text-ink-4">{a.publishedAt.slice(5, 16).replace("T", " ")}</span> · {a.title}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="min-w-0 rounded-card border border-line bg-surface p-4.5">
            <h2 className="mb-3 flex items-center text-ui-heading-sm font-semibold text-ink">
              近期量化自动任务记录
              <HelpTip
                title="量化自动调度任务"
                term="DAG Idempotent Tasks"
                desc="系统按「拉取行情 → 计算新闻情绪 → 模型训练排名 → 模拟盘撮合」的固定先后顺序自动执行；具备防重复（幂等）机制，同一天重跑也不会产生重复脏数据。"
              />
            </h2>
            {quant.recentTasks.length === 0 ? (
              <p className="text-ui-label text-ink-4">暂无任务运行记录</p>
            ) : (
              <div className="space-y-1.5">
                {quant.recentTasks.slice(0, 8).map((t) => (
                  <div key={t.businessKey} className="flex items-center justify-between rounded-control border border-line-soft px-3.5 py-2 text-ui-label">
                    <div className="min-w-0 truncate">
                      <span className="font-medium text-ink">{TASK_TYPE_LABELS[t.taskType] ?? t.taskType}</span>
                      <span className="ml-2 text-ui-caption text-ink-4">{t.businessDate}</span>
                    </div>
                    <Badge tone={t.status === "SUCCESS" ? "ok" : t.status === "FAILED" ? "hot" : "neutral"}>
                      {TASK_STATUS_LABELS[t.status] ?? t.status}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      </details>
    </div>
  );
}
