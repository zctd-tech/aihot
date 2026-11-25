import { useEffect, useState } from "react";
import { useLoaderData, useNavigate } from "react-router";
import { SITE } from "@aihot/site";
import { beijingStamp } from "@aihot/contracts/time";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState } from "@aihot/web/components/ui/Page";
import type { MarketSignalsResponse, SectorDetailResponse, SectorsRankingResponse, SectorWindow } from "./api";

export const handle: Screen = { tab: "stock", name: "投资板块" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  const rawWin = url.searchParams.get("window");
  const win: SectorWindow = rawWin === "30d" || rawWin === "1d" ? rawWin : "7d";
  const [ranking, signals] = await Promise.all([
    loadOr404<SectorsRankingResponse>(`/api/stock/sectors?window=${win}`, { signal: request.signal }),
    loadOr404<MarketSignalsResponse>("/api/stock/signals", { signal: request.signal }).catch(() => null),
  ]);
  const requestedSlug = url.searchParams.get("slug");
  const activeSlug = requestedSlug && ranking.items.some((i) => i.slug === requestedSlug)
    ? requestedSlug
    : ranking.items[0]?.slug ?? null;
  const detail = activeSlug
    ? await loadOr404<SectorDetailResponse>(`/api/stock/sectors/${encodeURIComponent(activeSlug)}?window=${win}`, { signal: request.signal }).catch(() => null)
    : null;
  return cachedPage(60, { ranking, detail, activeSlug, signals });
}

export function meta() {
  return pageMeta({
    title: `投资板块 · 新闻联播提及排行 · ${SITE.name}`,
    description: "按央视《新闻联播》近 7 天、近 30 天及当日提及次数排序的 A 股细分投资板块排行榜与原文溯源证据。",
    path: "/stock/sectors",
  });
}

const RANK_COLOR = ["text-rank-1", "text-rank-2", "text-rank-3"];

export default function StockSectorsPage() {
  const { ranking, detail: initialDetail, activeSlug: initialSlug, signals } = useLoaderData<typeof loader>();
  const navigate = useNavigate();

  const [selectedSlug, setSelectedSlug] = useState<string | null>(initialSlug);
  const [detail, setDetail] = useState<SectorDetailResponse | null>(initialDetail);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [groupFilter, setGroupFilter] = useState<"all" | "同花顺行业" | "同花顺概念">("all");
  const [onlyResonance, setOnlyResonance] = useState(false);

  useEffect(() => {
    setSelectedSlug(initialSlug);
    setDetail(initialDetail);
  }, [initialSlug, initialDetail]);

  const resonanceCount = ranking.items.filter((i) => {
    const sig = signals?.sectorSignalsBySlug?.[i.slug];
    return Boolean(sig?.resonanceLevel || (sig?.mainNetYi ?? 0) > 0.15 || (sig?.hotStockCount ?? 0) > 0);
  }).length;

  const filteredItems = ranking.items.filter((i) => {
    if (groupFilter !== "all" && i.categoryGroup !== groupFilter) return false;
    if (onlyResonance) {
      const sig = signals?.sectorSignalsBySlug?.[i.slug];
      if (!sig?.resonanceLevel && (sig?.mainNetYi ?? 0) <= 0.15 && (sig?.hotStockCount ?? 0) === 0) {
        return false;
      }
    }
    return true;
  });
  const maxCount = Math.max(...filteredItems.map((x) => x.count), 1);

  const switchWindow = (win: SectorWindow) => {
    const qs = new URLSearchParams({ window: win });
    if (selectedSlug) qs.set("slug", selectedSlug);
    void navigate(`/stock/sectors?${qs.toString()}`);
  };

  const selectSector = async (slug: string) => {
    setSelectedSlug(slug);
    setLoadingDetail(true);
    try {
      const res = await fetch(`/api/stock/sectors/${encodeURIComponent(slug)}?window=${ranking.window}`);
      if (res.ok) setDetail((await res.json()) as SectorDetailResponse);
    } finally {
      setLoadingDetail(false);
    }
  };

  const winLabel = ranking.window === "7d" ? "近 7 天" : ranking.window === "30d" ? "近 30 天" : "今日";

  return (
    <div>
      <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-ui-heading-lg font-semibold leading-tight text-ink">投资板块 · 新闻联播提及排行</h1>
          <p className="mt-0.5 text-ui-caption-lg text-ink-3">
            基于同花顺官方全量行业（90）与概念（361）板块严格归口计数 · 点击任一板块下钻查看原文摘录、关联电报与标的
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {resonanceCount > 0 && (
            <button
              type="button"
              onClick={() => setOnlyResonance((v) => !v)}
              className={`rounded-control border px-2.5 py-1 text-ui-caption font-medium transition-colors ${
                onlyResonance
                  ? "border-accent bg-accent-soft text-accent"
                  : "border-line bg-surface text-ink-3 hover:text-ink"
              }`}
            >
              今日资金/涨停共振 ({resonanceCount})
            </button>
          )}
          <div className="inline-flex rounded-control border border-line bg-bg-sunk p-0.5">
            {([["all", "全部"], ["同花顺行业", "行业"], ["同花顺概念", "概念"]] as const).map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                onClick={() => setGroupFilter(val)}
                className={`rounded-mark px-2.5 py-1 text-ui-caption font-medium ${
                  groupFilter === val ? "bg-surface text-ink shadow-[var(--shadow-thumb)]" : "text-ink-3 hover:text-ink"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>

          <div className="inline-flex rounded-control border border-line bg-bg-sunk p-0.5">
            {(["7d", "30d", "1d"] as const).map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => switchWindow(w)}
                className={`rounded-mark px-3 py-1 text-ui-caption font-medium ${
                  ranking.window === w ? "bg-surface text-ink shadow-[var(--shadow-thumb)]" : "text-ink-3 hover:text-ink"
                }`}
              >
                {w === "7d" ? "近 7 天" : w === "30d" ? "近 30 天" : "今日"}
              </button>
            ))}
          </div>
        </div>
      </header>

      {ranking.items.length === 0 ? (
        <div className="rounded-card border border-line bg-surface p-8 shadow-[var(--shadow-card)]">
          <EmptyState title="当前时间窗口暂无板块提及记录">
            每晚《新闻联播》自动分析完成后会实时更新近 7 天 / 近 30 天与当日排行。
          </EmptyState>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 side:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          {/* 左：板块提及次数排行榜 */}
          <section className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4 py-3">
              <div className="flex items-center gap-2">
                <h2 className="text-ui-body-sm-plus font-semibold text-ink">板块提及次数排名</h2>
                <Badge tone="neutral">{filteredItems.length} 个上榜</Badge>
              </div>
              <span className="text-ui-caption-sm text-ink-4">
                区间：{ranking.startDate} 至 {ranking.endDate}
              </span>
            </div>

            <div className="divide-y divide-line-soft">
              {filteredItems.map((sec, idx) => {
                const active = sec.slug === selectedSlug;
                const secSig = signals?.sectorSignalsBySlug?.[sec.slug];
                const liveFlow = secSig && secSig.mainNetYi !== null
                  ? { changePct: secSig.changePct ?? 0, mainNetYi: secSig.mainNetYi }
                  : signals?.boardFlowIndex?.[sec.name];
                return (
                  <button
                    key={sec.slug}
                    type="button"
                    onClick={() => { void selectSector(sec.slug); }}
                    className={`grid w-full grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 text-left transition-colors ${
                      active ? "bg-accent-soft" : "hover:bg-bg-sunk"
                    }`}
                  >
                    <span className={`text-center font-mono text-ui-body-sm font-bold ${RANK_COLOR[idx] ?? "text-rank-rest"}`}>
                      {idx + 1}
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-ui-body-sm font-semibold text-ink">{sec.name}</span>
                        {sec.code && <span className="font-mono text-ui-caption-sm text-ink-4">{sec.code}</span>}
                        <Badge tone={sec.categoryGroup === "同花顺行业" ? "amber" : "neutral"}>
                          {sec.categoryGroup === "同花顺行业" ? "行业" : "概念"}
                        </Badge>
                        {secSig?.resonanceLevel && (
                          <Badge tone={secSig.resonanceLevel === "三振强共振" ? "hot" : "accent"}>
                            {secSig.resonanceLevel}
                          </Badge>
                        )}
                        {liveFlow && (
                          <span className={`font-mono text-ui-caption-sm font-semibold ${liveFlow.changePct >= 0 ? "text-hot" : "text-ok"}`}>
                            {liveFlow.changePct >= 0 ? "+" : ""}{liveFlow.changePct.toFixed(2)}%
                            {" · "}
                            主力{liveFlow.mainNetYi >= 0 ? "+" : ""}{liveFlow.mainNetYi.toFixed(1)}亿
                          </span>
                        )}
                        {(secSig?.hotStockCount ?? 0) > 0 && (
                          <Badge tone="hot">强势{secSig!.hotStockCount}只</Badge>
                        )}
                        {sec.topSubConcepts.slice(0, 2).map((sub) => (
                          <Badge key={sub} tone="accent">{sub}</Badge>
                        ))}
                      </div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-bg-muted">
                        <div className="h-full rounded-full bg-accent" style={{ width: `${Math.round((sec.count / maxCount) * 100)}%` }} />
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-mono text-ui-body-sm font-bold text-ink">{sec.count} 次</div>
                      <div className={`text-ui-caption-sm ${sec.trend.startsWith("↑") || sec.trend.includes("新") ? "text-hot" : "text-ink-4"}`}>
                        {sec.trend} · {sec.daysCovered}天
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* 右：板块原文摘录证据 + 关联电报 + 关联个股 */}
          <aside className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)] side:sticky side:top-6">
            {!detail ? (
              <div className="p-8">
                <EmptyState title="点击左侧板块查看溯源证据" />
              </div>
            ) : (
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4 py-3">
                  <div>
                    <h2 className="text-ui-body-sm-plus font-semibold text-ink">{detail.sector.name}</h2>
                    {detail.sector.scopeHint && (
                      <p className="text-ui-caption-sm text-ink-4">{detail.sector.scopeHint}</p>
                    )}
                  </div>
                  <Badge tone="accent">{winLabel} {detail.mentionCount} 次</Badge>
                </div>

                <div className={`space-y-4 p-4 ${loadingDetail ? "opacity-60" : ""}`}>
                  {(() => {
                    const liveSig = detail.liveSignal ?? signals?.sectorSignalsBySlug?.[detail.sector.slug] ?? null;
                    if (!liveSig || (liveSig.mainNetYi === null && liveSig.hotStockCount === 0)) return null;
                    return (
                      <div className="rounded-control border border-line bg-accent-softer p-3">
                        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-ui-caption font-semibold text-ink">今日盘面与主力资金验证</span>
                          {liveSig.resonanceLevel && (
                            <Badge tone={liveSig.resonanceLevel === "三振强共振" ? "hot" : "accent"}>
                              {liveSig.resonanceLevel}
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-ui-caption text-ink-2">
                          {liveSig.changePct !== null && (
                            <span>
                              今日涨跌{" "}
                              <strong className={liveSig.changePct >= 0 ? "text-hot" : "text-ok"}>
                                {liveSig.changePct >= 0 ? "+" : ""}
                                {liveSig.changePct.toFixed(2)}%
                              </strong>
                            </span>
                          )}
                          {liveSig.mainNetYi !== null && (
                            <span>
                              主力净流入{" "}
                              <strong className={liveSig.mainNetYi >= 0 ? "text-hot" : "text-ok"}>
                                {liveSig.mainNetYi >= 0 ? "+" : ""}
                                {liveSig.mainNetYi.toFixed(2)}亿
                              </strong>
                            </span>
                          )}
                          {liveSig.leader && <span>领涨：{liveSig.leader}</span>}
                          {liveSig.hotStockCount > 0 && (
                            <span>
                              涨停/强势命中 <strong className="text-hot">{liveSig.hotStockCount}只</strong>
                            </span>
                          )}
                        </div>
                        {liveSig.hotSamples.length > 0 && (
                          <div className="mt-1.5 text-ui-caption-sm text-ink-3">
                            盘面代表股：{liveSig.hotSamples.join("、")}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {detail.subConcepts.length > 0 && (
                    <div>
                      <div className="mb-1.5 text-ui-caption font-semibold text-ink-3">窗口内高频细分概念</div>
                      <div className="flex flex-wrap gap-1.5">
                        {detail.subConcepts.map((sub) => <Badge key={sub} tone="accent">{sub}</Badge>)}
                      </div>
                    </div>
                  )}

                  <div>
                    <div className="mb-2 text-ui-caption font-semibold text-ink-3">
                      《新闻联播》原文摘录证据（{detail.evidences.length} 条）
                    </div>
                    <div className="space-y-2">
                      {detail.evidences.map((ev) => (
                        <div key={ev.id} className="rounded-control border border-line-soft bg-well p-2.5">
                          <div className="mb-1 flex flex-wrap items-center gap-1.5">
                            <Badge tone="neutral">{ev.date}</Badge>
                            <Badge tone={ev.direction === "利好" ? "hot" : ev.direction === "承压" ? "ok" : "neutral"}>{ev.direction}</Badge>
                            {ev.sourceUrl ? (
                              <a href={ev.sourceUrl} target="_blank" rel="noreferrer" className="text-ui-caption-lg font-semibold text-ink hover:text-accent">
                                {ev.title}
                              </a>
                            ) : (
                              <span className="text-ui-caption-lg font-semibold text-ink">{ev.title}</span>
                            )}
                          </div>
                          <p className="text-ui-caption-lg text-ink-2">“{ev.excerpt}”</p>
                        </div>
                      ))}
                    </div>
                  </div>

                  {detail.relatedTelegraphs.length > 0 && (
                    <div>
                      <div className="mb-2 text-ui-caption font-semibold text-ink-3">近 7 天关联财联社电报</div>
                      <div className="space-y-2">
                        {detail.relatedTelegraphs.slice(0, 4).map((t) => (
                          <div key={t.id} className="rounded-control border border-line-soft px-3 py-2 text-ui-caption-lg text-ink-2">
                            <div className="mb-0.5 flex items-center gap-1.5">
                              <Badge tone={t.level === "A" ? "hot" : t.level === "B" ? "amber" : "neutral"}>{t.level}级</Badge>
                              <span className="font-mono text-ui-caption-sm text-ink-4">{beijingStamp(t.ctime * 1000)}</span>
                            </div>
                            <div>{t.title || t.content.slice(0, 90)}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {detail.relatedStocks.length > 0 && (
                    <div>
                      <div className="mb-2 text-ui-caption font-semibold text-ink-3">近期关联推荐标的</div>
                      <div className="flex flex-wrap gap-1.5">
                        {detail.relatedStocks.map((st) => (
                          <Badge key={st.code} tone="ok">{st.name}（{st.code}）</Badge>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
