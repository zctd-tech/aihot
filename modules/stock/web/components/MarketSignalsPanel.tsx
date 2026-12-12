import { useState } from "react";
import { Badge } from "@aihot/web/components/ui/Badge";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import type { MarketSignalsResponse, ResonanceLevel } from "../api";

function resonanceTone(level: ResonanceLevel): "hot" | "accent" | "amber" {
  if (level === "三振强共振") return "hot";
  if (level === "政策×资金") return "accent";
  return "amber";
}

export function MarketSignalsPanel({
  signals,
  activeSector = "",
  onSelectSector,
}: {
  signals: MarketSignalsResponse | null;
  activeSector?: string;
  onSelectSector?: (sectorName: string) => void;
}) {
  const [flowTab, setFlowTab] = useState<"industry" | "concept">("industry");
  if (!signals) return null;

  const { sentiment, hotThemes, leaders, industryFlows, conceptFlows, resonances = [] } = signals;
  const hasAny =
    sentiment.ztCount > 0 ||
    hotThemes.length > 0 ||
    industryFlows.length > 0 ||
    conceptFlows.length > 0;
  if (!hasAny) return null;

  const flows = flowTab === "industry" ? industryFlows.slice(0, 6) : conceptFlows.slice(0, 6);

  return (
    <section className="mb-4 rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
      {/* 顶部情绪温度条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-ui-body-lg font-semibold text-ink">盘面情绪与资金信号</h2>
          <Badge tone="neutral">{signals.date}</Badge>
          <span className="text-ui-caption text-ink-4">已联动近 7 天《新闻联播》板块与研报提及标的</span>
          {signals.degraded && <Badge tone="amber">部分源限流降级</Badge>}
        </div>
        <div className="flex flex-wrap items-center gap-3 font-mono text-ui-label">
          <span>
            <span className="text-ink-4">涨停 </span>
            <strong className="text-hot">{sentiment.ztCount}</strong>
          </span>
          <span>
            <span className="text-ink-4">跌停 </span>
            <strong className="text-ok">{sentiment.dtCount}</strong>
          </span>
          <span>
            <span className="text-ink-4">炸板率 </span>
            <strong className={sentiment.breakRate >= 35 ? "text-ok" : "text-ink"}>{sentiment.breakRate}%</strong>
          </span>
          {sentiment.maxHeight > 0 && (
            <span>
              <span className="text-ink-4">最高连板 </span>
              <strong className="text-hot">{sentiment.maxHeight}板</strong>
            </span>
          )}
          {sentiment.yztAvgPct !== null && (
            <span>
              <span className="text-ink-4">昨涨停溢价 </span>
              <strong className={sentiment.yztAvgPct >= 0 ? "text-hot" : "text-ok"}>
                {sentiment.yztAvgPct >= 0 ? "+" : ""}
                {sentiment.yztAvgPct.toFixed(2)}%
              </strong>
            </span>
          )}
        </div>
      </div>

      {/* 连板梯队 */}
      {sentiment.ladder.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-line-soft bg-bg-sunk px-4 py-2 text-ui-caption">
          <span className="font-medium text-ink-3">连板梯队</span>
          {sentiment.ladder.slice(0, 6).map((item) => (
            <Badge key={item.days} tone={item.days >= 3 ? "hot" : item.days === 2 ? "amber" : "neutral"}>
              {item.days}板 · {item.count}家
            </Badge>
          ))}
          {sentiment.promotionRate !== null && (
            <span className="ml-auto font-mono text-ink-4">昨涨停晋级率 {sentiment.promotionRate}%</span>
          )}
        </div>
      )}

      {/* 核心联动区：《新闻联播》政策 × 今日资金/涨停共振主线 */}
      {resonances.length > 0 && (
        <div className="border-b border-line-soft bg-accent-softer px-4 py-3.5">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-ui-body-sm font-semibold text-ink">《新闻联播》政策 × 今日盘面共振主线</span>
              <Badge tone="hot">{resonances.length} 个共振板块</Badge>
            </div>
            <span className="text-ui-caption text-ink-3">
              点板块名筛选研报标的，点「证据」查联播摘录
            </span>
          </div>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-2.5">
            {resonances.slice(0, 8).map((r) => {
              const selected = activeSector === r.name;
              return (
                <div
                  key={r.slug}
                  className={`flex flex-col justify-between rounded-tile border px-3.5 py-2.5 transition-colors ${
                    selected
                      ? "border-accent bg-accent-soft"
                      : "border-line bg-surface hover:border-line-strong"
                  }`}
                >
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <button
                        type="button"
                        onClick={() => onSelectSector?.(selected ? "" : r.name)}
                        aria-pressed={selected}
                        className="text-left text-ui-body font-semibold text-ink hover:text-accent"
                      >
                        {r.name}
                      </button>
                      <Badge tone={resonanceTone(r.level)}>{r.level}</Badge>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-ui-caption-lg text-ink-3">
                      <span>联播7d·{r.xwlb7dCount}次</span>
                      {r.mainNetYi !== null && (
                        <span className={r.mainNetYi >= 0 ? "font-semibold text-hot" : "text-ok"}>
                          主力{r.mainNetYi >= 0 ? "+" : ""}
                          {r.mainNetYi.toFixed(1)}亿
                        </span>
                      )}
                      {r.changePct !== null && (
                        <span className={r.changePct >= 0 ? "text-hot" : "text-ok"}>
                          {r.changePct >= 0 ? "+" : ""}
                          {r.changePct.toFixed(2)}%
                        </span>
                      )}
                      {r.hotStockCount > 0 && <span className="text-hot">强势{r.hotStockCount}只</span>}
                    </div>
                  </div>

                  <div className="mt-2 flex items-center justify-between gap-2 border-t border-line-soft pt-1.5 text-ui-caption">
                    {r.focusStocks.length > 0 ? (
                      <button
                        type="button"
                        onClick={() => onSelectSector?.(selected ? "" : r.name)}
                        className="truncate font-medium text-accent hover:text-accent-ink"
                      >
                        研报提及：{r.focusStocks.map((s) => s.name).join(" / ")}
                      </button>
                    ) : r.leader || r.hotSamples[0] ? (
                      <span className="truncate text-ink-4">领涨：{r.leader || r.hotSamples[0]}</span>
                    ) : (
                      <span className="text-ink-4">{r.xwlbTrend}</span>
                    )}
                    <IntentLink
                      to={`/stock/sectors?window=7d&slug=${encodeURIComponent(r.slug)}`}
                      className="shrink-0 font-medium text-ink-3 hover:text-accent"
                    >
                      证据 →
                    </IntentLink>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 两列：主力资金净流入 Top + 同花顺当日热点题材与连板龙头 */}
      <div className="grid grid-cols-1 divide-y divide-line-soft side:grid-cols-2 side:divide-x side:divide-y-0">
        {/* 左：东财板块主力净流入（自动关联新闻联播） */}
        <div className="p-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-ui-body-sm font-semibold text-ink-2">主力净流入 Top</span>
            <div className="inline-flex rounded-control border border-line bg-bg-sunk p-0.5">
              {([["industry", "行业"], ["concept", "概念"]] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setFlowTab(key)}
                  className={`rounded-mark px-2.5 py-0.5 text-ui-caption-lg font-medium ${
                    flowTab === key ? "bg-surface text-ink shadow-[var(--shadow-thumb)]" : "text-ink-3 hover:text-ink"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {flows.length === 0 ? (
            <p className="py-3 text-ui-label text-ink-4">暂无当日板块资金流数据</p>
          ) : (
            <div className="space-y-1.5">
              {flows.map((b) => {
                const up = b.changePct > 0;
                const down = b.changePct < 0;
                const netPositive = b.mainNetYi >= 0;
                return (
                  <div
                    key={`${flowTab}-${b.code}`}
                    className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-control bg-well px-3 py-2 text-ui-label"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {b.xwlbSlug ? (
                        <IntentLink
                          to={`/stock/sectors?window=7d&slug=${encodeURIComponent(b.xwlbSlug)}`}
                          className="truncate font-semibold text-ink hover:text-accent"
                        >
                          {b.name}
                        </IntentLink>
                      ) : (
                        <span className="truncate font-semibold text-ink">{b.name}</span>
                      )}
                      {(b.xwlb7dCount ?? 0) > 0 && b.xwlbSlug && (
                        <IntentLink to={`/stock/sectors?window=7d&slug=${encodeURIComponent(b.xwlbSlug)}`}>
                          <Badge tone="accent">联播7d·{b.xwlb7dCount}次</Badge>
                        </IntentLink>
                      )}
                      {b.leader && <span className="truncate text-ui-caption text-ink-4">领涨：{b.leader}</span>}
                    </div>
                    <div className="ml-auto flex shrink-0 items-center gap-2.5 font-mono">
                      <span className={netPositive ? "font-semibold text-hot" : "font-semibold text-ok"}>
                        {netPositive ? "+" : ""}
                        {b.mainNetYi.toFixed(2)}亿
                      </span>
                      <span className={`w-16 text-right ${up ? "text-hot" : down ? "text-ok" : "text-ink-4"}`}>
                        {up ? "+" : ""}
                        {b.changePct.toFixed(2)}%
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 右：同花顺题材归因 + 连板龙头（自动标注联播主线与重点关注） */}
        <div className="p-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <span className="text-ui-body-sm font-semibold text-ink-2">同花顺强势题材归因</span>
            <span className="text-ui-caption text-ink-4">带「联播」标签可点看政策证据</span>
          </div>
          {hotThemes.length > 0 && (
            <div className="mb-3 flex flex-wrap gap-1.5">
              {hotThemes.slice(0, 8).map((t) => {
                const label = `${t.theme} · ${t.count}${(t.xwlb7dCount ?? 0) > 0 ? ` · 联播${t.xwlb7dCount}次` : ""}`;
                const tone = (t.xwlb7dCount ?? 0) > 0 ? "hot" : t.count >= 5 ? "amber" : "neutral";
                return t.xwlbSlug ? (
                  <IntentLink key={t.theme} to={`/stock/sectors?window=7d&slug=${encodeURIComponent(t.xwlbSlug)}`}>
                    <Badge tone={tone}>{label}</Badge>
                  </IntentLink>
                ) : (
                  <Badge key={t.theme} tone={tone}>{label}</Badge>
                );
              })}
            </div>
          )}
          {leaders.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-ui-caption font-medium text-ink-3">高标与封单龙头</div>
              {leaders.slice(0, 4).map((l) => (
                <div
                  key={l.code}
                  className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-control bg-well px-3 py-2 text-ui-label"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-ink">{l.name}</span>
                    <span className="font-mono text-ui-caption text-ink-4">{l.code}</span>
                    <Badge tone={l.limitDays >= 3 ? "hot" : "amber"}>{l.limitDays}板</Badge>
                    {l.inFocusReport && <Badge tone="hot">研报提及</Badge>}
                    {(l.xwlb7dCount ?? 0) > 0 && l.xwlbSlug && (
                      <IntentLink to={`/stock/sectors?window=7d&slug=${encodeURIComponent(l.xwlbSlug)}`}>
                        <Badge tone="accent">联播·{l.xwlbSectorName}({l.xwlb7dCount})</Badge>
                      </IntentLink>
                    )}
                    {l.reason && <span className="truncate text-ui-caption text-ink-3">{l.reason}</span>}
                  </div>
                  <div className="shrink-0 font-mono text-ui-caption text-ink-3">
                    {l.sealFundYi > 0 ? `封${l.sealFundYi.toFixed(1)}亿` : l.firstSeal}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
