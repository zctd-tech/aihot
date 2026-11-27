import { useMemo, useState } from "react";
import { Badge } from "@aihot/web/components/ui/Badge";
import { HelpTip } from "./HelpTip";
import {
  fetchSentimentWaveClient,
  type FishTierView,
  type SentimentWaveResponse,
} from "../api";

function tierTone(tier: FishTierView): "hot" | "amber" | "neutral" {
  if (tier === "深海大鱼") return "hot";
  if (tier === "浪尖肥鱼") return "amber";
  return "neutral";
}

function fmtHeat(heat: number | null): string | null {
  if (heat === null || !Number.isFinite(heat) || heat <= 0) return null;
  if (heat >= 10_000) return `${(heat / 10_000).toFixed(1)}万`;
  return String(Math.round(heat));
}

function fmtUpdatedHm(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const bj = new Date(ms + 8 * 3600_000);
  const hh = String(bj.getUTCHours()).padStart(2, "0");
  const mm = String(bj.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function SentimentWaveCard({ initial }: { initial: SentimentWaveResponse | null }) {
  const [data, setData] = useState<SentimentWaveResponse | null>(initial);
  const [tab, setTab] = useState<"fish" | "qa">("fish");
  const [dualOnly, setDualOnly] = useState(false);
  const [avoidReef, setAvoidReef] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const filteredStocks = useMemo(() => {
    const list = data?.stocks ?? [];
    return list.filter((s) => {
      if (dualOnly && !s.dualListResonance) return false;
      if (avoidReef && s.reefWarnings.length > 0) return false;
      return true;
    });
  }, [data?.stocks, dualOnly, avoidReef]);

  const visibleStocks = showAll ? filteredStocks : filteredStocks.slice(0, 8);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const next = await fetchSentimentWaveClient();
      if (next) setData(next);
    } finally {
      setRefreshing(false);
    }
  };

  const summary = data?.summary;

  return (
    <section className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
      {/* 卡片顶栏：风浪越大，鱼越贵 */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line-soft px-4.5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="flex items-center text-ui-heading-sm font-semibold text-ink">
              风浪越大 · 鱼越贵
              <HelpTip
                title="舆情风浪指数（0–100）"
                term="Wave Index = 热度45 + 飙升20 + 波幅20 + 催化15"
                desc="主打「舆情越沸腾、博弈越充分，潜在弹性与超额溢价越高」：融合同花顺热榜、东财人气榜双榜共振（45分）、排名蹿升动能（20分）、盘面换手与振幅烈度（20分）以及龙虎榜/24h电报/深沪互动回复催化（15分）。同时交叉排雷雷达标注暗礁警示，避免只看热度踩坑。"
              />
            </h2>
            <Badge tone="hot">全网舆情风暴雷达</Badge>
            {data?.degraded && <Badge tone="amber">部分源降级</Badge>}
            {data?.updatedAt && (
              <span className="font-mono text-ui-caption text-ink-4">更新 {fmtUpdatedHm(data.updatedAt)}</span>
            )}
          </div>
          <p className="mt-1 text-ui-label leading-relaxed text-ink-3">
            舆情越大、市场分歧与关注度越集中，潜在溢价与鱼身越贵 · 实时融合同花顺热榜 × 东财人气榜 × 深沪互动易/e互动 × 24h 电报
          </p>
        </div>

        <button
          type="button"
          disabled={refreshing}
          onClick={() => { void handleRefresh(); }}
          className="shrink-0 rounded-control border border-line bg-surface px-3 py-1.5 text-ui-label font-medium text-ink-2 transition-colors hover:text-ink disabled:opacity-50"
        >
          {refreshing ? "刷新舆情…" : "刷新舆情"}
        </button>
      </div>

      {/* 顶部风暴概览 KPI + 最沸腾风口概念 */}
      {summary && (
        <div className="border-b border-line-soft bg-bg-sunk px-4.5 py-3">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="rounded-control border border-line-soft bg-surface px-3 py-2">
              <div className="text-ui-caption text-ink-4">双榜共振标的</div>
              <div className="num mt-0.5 text-ui-body-lg font-bold text-hot">{summary.dualResonanceCount} 只</div>
            </div>
            <div className="rounded-control border border-line-soft bg-surface px-3 py-2">
              <div className="text-ui-caption text-ink-4">深海大鱼（≥76分）</div>
              <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">{summary.deepSeaCount} 只</div>
            </div>
            <div className="rounded-control border border-line-soft bg-surface px-3 py-2">
              <div className="text-ui-caption text-ink-4">全网最高风浪分</div>
              <div className="num mt-0.5 text-ui-body-lg font-bold text-accent">{summary.maxWaveScore} / 100</div>
            </div>
            <div className="rounded-control border border-line-soft bg-surface px-3 py-2">
              <div className="text-ui-caption text-ink-4">龙虎榜重叠 / 互动实锤</div>
              <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">
                {summary.lhbOverlapCount} 只 / {summary.interactionCount} 条
              </div>
            </div>
          </div>

          {summary.hottestConcepts.length > 0 && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-ui-caption">
              <span className="font-medium text-ink-3">风暴核心题材</span>
              {summary.hottestConcepts.map((c) => (
                <Badge key={c.name} tone={c.count >= 3 ? "hot" : "neutral"}>
                  {c.name} · {c.count}
                </Badge>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 切换与筛选控制 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4.5 py-2.5">
        <div className="inline-flex rounded-control border border-line bg-bg-sunk p-0.5 text-ui-label">
          <button
            type="button"
            onClick={() => setTab("fish")}
            className={`rounded-control px-3 py-1 font-medium transition-colors ${
              tab === "fish" ? "bg-surface text-ink shadow-xs" : "text-ink-3 hover:text-ink"
            }`}
          >
            风浪鱼榜 ({filteredStocks.length})
          </button>
          <button
            type="button"
            onClick={() => setTab("qa")}
            className={`rounded-control px-3 py-1 font-medium transition-colors ${
              tab === "qa" ? "bg-surface text-ink shadow-xs" : "text-ink-3 hover:text-ink"
            }`}
          >
            深沪互动实锤 ({data?.interactions.length ?? 0})
          </button>
        </div>

        {tab === "fish" && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setDualOnly((v) => !v)}
              className={`rounded-full border px-2.5 py-0.5 text-ui-caption-lg font-medium transition-colors ${
                dualOnly
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-line bg-bg-sunk text-ink-3 hover:text-ink"
              }`}
            >
              仅看双榜共振
            </button>
            <button
              type="button"
              onClick={() => setAvoidReef((v) => !v)}
              className={`rounded-full border px-2.5 py-0.5 text-ui-caption-lg font-medium transition-colors ${
                avoidReef
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-line bg-bg-sunk text-ink-3 hover:text-ink"
              }`}
            >
              避开暗礁警示
            </button>
          </div>
        )}
      </div>

      {/* 主内容区 */}
      <div className="p-4.5">
        {!data || (tab === "fish" && visibleStocks.length === 0) ? (
          <p className="py-4 text-center text-ui-label text-ink-4">
            {!data ? "正在拉取全网舆情风暴数据，请稍后点击「刷新舆情」。" : "当前筛选条件下暂无符合标的，可放宽过滤开关。"}
          </p>
        ) : tab === "fish" ? (
          <div className="space-y-2.5">
            {visibleStocks.map((st, idx) => {
              const up = (st.changePct ?? 0) > 0;
              const down = (st.changePct ?? 0) < 0;
              const heatLabel = fmtHeat(st.thsHeat);
              return (
                <article
                  key={st.code}
                  className="rounded-tile border border-line bg-surface-2 px-3.5 py-3 transition-colors hover:border-line-strong"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-ui-body-sm font-bold text-ink-4">#{idx + 1}</span>
                        <span className="text-ui-body-lg font-[650] text-ink">{st.name}</span>
                        <span className="font-mono text-ui-caption-lg text-ink-4">{st.code}</span>
                        <Badge tone={tierTone(st.fishTier)}>{st.fishTier}</Badge>
                        {st.dualListResonance && <Badge tone="accent">双榜共振</Badge>}
                        {st.thsTag && <Badge tone="amber">{st.thsTag}</Badge>}
                        {st.quantRank !== null && (
                          <Badge tone="ok">量化 #{st.quantRank}</Badge>
                        )}
                      </div>

                      {/* 风浪指数进度条 + 双榜明细 */}
                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-caption-lg">
                        <div className="flex items-center gap-2">
                          <span className="text-ink-4">风浪分</span>
                          <div className="h-1.5 w-24 overflow-hidden rounded-full bg-bg-muted">
                            <div
                              className={`h-full rounded-full ${st.waveScore >= 76 ? "bg-hot" : st.waveScore >= 58 ? "bg-accent" : "bg-ink-3"}`}
                              style={{ width: `${st.waveScore}%` }}
                            />
                          </div>
                          <strong className="font-mono text-ink">{st.waveScore}</strong>
                        </div>
                        {st.thsRank !== null && (
                          <span className="font-mono text-ink-3">
                            同花顺 #{st.thsRank}
                            {heatLabel ? `(${heatLabel})` : ""}
                            {st.thsRankChg !== null && st.thsRankChg > 0 ? (
                              <span className="ml-0.5 text-hot">↑{st.thsRankChg}</span>
                            ) : null}
                          </span>
                        )}
                        {st.emRank !== null && (
                          <span className="font-mono text-ink-3">
                            东财 #{st.emRank}
                            {st.emRankChg !== null && st.emRankChg > 0 ? (
                              <span className="ml-0.5 text-hot">↑{st.emRankChg}</span>
                            ) : null}
                          </span>
                        )}
                        {st.lhbNetBuyWan !== null && (
                          <span className={`font-mono font-semibold ${st.lhbNetBuyWan >= 0 ? "text-hot" : "text-ok"}`}>
                            龙虎榜 {st.lhbNetBuyWan >= 0 ? "+" : ""}{(st.lhbNetBuyWan / 10000).toFixed(2)}亿
                          </span>
                        )}
                        {st.telegraphHits24h > 0 && (
                          <span className="text-accent">24h电报 {st.telegraphHits24h} 次</span>
                        )}
                        {st.hasInteractionReply && (
                          <span className="text-ok">互动实锤</span>
                        )}
                      </div>
                    </div>

                    {/* 右侧实时盘面与波幅 */}
                    <div className="shrink-0 text-right font-mono">
                      {st.price !== null ? (
                        <>
                          <div className="flex items-baseline justify-end gap-1.5">
                            <span className="text-ui-body-lg font-semibold text-ink">¥{st.price.toFixed(2)}</span>
                            <span className={`text-ui-body-sm font-semibold ${up ? "text-hot" : down ? "text-ok" : "text-ink-3"}`}>
                              {up ? "+" : ""}{(st.changePct ?? 0).toFixed(2)}%
                            </span>
                          </div>
                          <div className="mt-0.5 text-ui-caption text-ink-4">
                            {st.turnoverPct !== null && st.turnoverPct > 0 ? `换手 ${st.turnoverPct.toFixed(1)}%` : ""}
                            {st.amplitudePct !== null && st.amplitudePct > 0 ? ` · 振幅 ${st.amplitudePct.toFixed(1)}%` : ""}
                          </div>
                        </>
                      ) : (
                        <span className="text-ui-caption text-ink-4">--</span>
                      )}
                    </div>
                  </div>

                  {/* 概念标签 + 鱼价依据 + 暗礁排雷 */}
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-line-soft pt-2 text-ui-caption">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {st.concepts.map((cp) => (
                        <span key={cp} className="rounded bg-bg-sunk px-2 py-0.5 text-ink-3">
                          {cp}
                        </span>
                      ))}
                      <span className="text-ink-4">{st.valueReason}</span>
                    </div>
                    {st.reefWarnings.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1">
                        {st.reefWarnings.map((w) => (
                          <Badge key={w} tone="hot">⚠ 暗礁：{w}</Badge>
                        ))}
                      </div>
                    )}
                  </div>
                </article>
              );
            })}

            {filteredStocks.length > 8 && (
              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={() => setShowAll((v) => !v)}
                  className="rounded-control border border-line bg-surface px-4 py-1.5 text-ui-label font-medium text-ink-2 hover:text-ink"
                >
                  {showAll ? "收起至 Top 8" : `展开全部 ${filteredStocks.length} 只高风浪标的`}
                </button>
              </div>
            )}
          </div>
        ) : data.interactions.length === 0 ? (
          <p className="py-4 text-center text-ui-label text-ink-4">暂无最新深沪互动问答记录</p>
        ) : (
          <div className="space-y-2.5">
            {data.interactions.map((qa) => (
              <article key={qa.id} className="rounded-tile border border-line bg-surface-2 px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-ui-body font-semibold text-ink">{qa.name}</span>
                    <span className="font-mono text-ui-caption-lg text-ink-4">{qa.code}</span>
                    <Badge tone={qa.platform === "深市互动易" ? "accent" : "neutral"}>{qa.platform}</Badge>
                    {qa.inHotList && <Badge tone="hot">热榜风暴中</Badge>}
                  </div>
                  <span className="font-mono text-ui-caption text-ink-4">{qa.time}</span>
                </div>
                <p className="mt-1.5 text-ui-label leading-[1.6] text-ink-3">
                  <span className="font-semibold text-ink-2">问：</span>
                  {qa.question}
                </p>
                <p className="mt-1 rounded-control bg-well px-3 py-2 text-ui-label leading-[1.65] text-ink">
                  <span className="font-semibold text-accent">董秘回复：</span>
                  {qa.answer}
                </p>
              </article>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
