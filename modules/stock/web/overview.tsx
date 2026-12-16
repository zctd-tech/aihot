import { useEffect, useMemo, useRef, useState } from "react";
import { redirect, useLoaderData, useLocation, useNavigate, useSearchParams } from "react-router";
import { SITE } from "@aihot/site";
import { cachedPage, loadOr404, pagePathname } from "@aihot/web/lib/api.server";
import { pageMeta, siteLd } from "@aihot/web/lib/seo";
import { IconDoc } from "@aihot/web/components/icons";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { EmptyState, MoreLink } from "@aihot/web/components/ui/Page";
import {
  fetchStockFundamentalsClient,
  fetchStockQuotesClient,
  regenerateReportClient,
  reportQuery,
  SLOT_LABELS,
  type IndexQuoteView,
  type MacroRadarResponse,
  type MarketSignalsResponse,
  type OverviewResponse,
  type ReportSlot,
  type RiskRadarResponse,
  type SectorWindow,
  type StockFundamentalView,
  type StockQuoteView,
} from "./api";
import { FilterSelect, FilterToggle } from "./components/FilterControls";
import { InsightShortlist } from "./components/InsightShortlist";
import { IndicesBar } from "./components/IndicesBar";
import { MacroRiskBar } from "./components/MacroRiskBar";
import { MarketSignalsPanel } from "./components/MarketSignalsPanel";
import { StockCard } from "./components/StockCard";
import { useStockAdmin } from "./layout";

export const handle: Screen = { tab: "stock", name: "投资洞察" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  if (pagePathname(request) === "/") {
    const q = url.searchParams.get("q");
    if (q && q.trim()) throw redirect(`/all${url.search}`);
    if (url.searchParams.has("category") || url.searchParams.has("channel") || url.searchParams.has("tag")) {
      throw redirect(`/featured${url.search}`);
    }
  }
  const query = reportQuery(url.searchParams.get("date"), url.searchParams.get("slot"));
  const [overview, indices, signals, macro, riskRadar] = await Promise.all([
    loadOr404<OverviewResponse>(`/api/stock/overview${query ? `?${query}` : ""}`, { signal: request.signal }),
    loadOr404<{ items: IndexQuoteView[] }>("/api/stock/indices", { signal: request.signal }).catch(() => ({ items: [] })),
    loadOr404<MarketSignalsResponse>(`/api/stock/signals${query ? `?${query}` : ""}`, { signal: request.signal }).catch(() => null),
    loadOr404<MacroRadarResponse>("/api/stock/macro", { signal: request.signal }).catch(() => null),
    loadOr404<RiskRadarResponse>("/api/stock/risk-radar", { signal: request.signal }).catch(() => null),
  ]);
  const codes = (overview.report?.stocks ?? []).map((s) => s.code);
  const quotes = codes.length > 0
    ? await loadOr404<{ quotes: Record<string, StockQuoteView> }>(
        `/api/stock/quotes?codes=${encodeURIComponent(codes.join(","))}`,
        { signal: AbortSignal.any([request.signal, AbortSignal.timeout(2_500)]) },
      )
        .then((r) => r.quotes ?? {})
        .catch(() => ({} as Record<string, StockQuoteView>))
    : ({} as Record<string, StockQuoteView>);
  return cachedPage(30, { overview, indices: indices.items, signals, macro, riskRadar, quotes });
}

export function meta() {
  const tags = pageMeta({
    description: "先看 A 股优先研究名单，再核对联播原文、公司电报、板块资金和量化排名。",
    path: "/",
    jsonLd: siteLd(),
  });
  return [...tags, ...Object.entries(SITE.siteVerification).map(([name, content]) => ({ name, content }))];
}

const ALL_SLOTS: ReportSlot[] = ["pre", "mid", "post", "evening"];
const RANK_COLOR = ["text-rank-1", "text-rank-2", "text-rank-3"];

export default function StockOverviewPage() {
  const { overview, indices, signals, macro, riskRadar, quotes: initialQuotes } = useLoaderData<typeof loader>();
  const admin = useStockAdmin();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const [report, setReport] = useState(overview.report);
  const [quotes, setQuotes] = useState<Record<string, StockQuoteView>>(initialQuotes);
  const [fundamentals, setFundamentals] = useState<Record<string, StockFundamentalView>>({});
  const [sectorWin, setSectorWin] = useState<SectorWindow>("7d");
  const stocksPanel = useRef<HTMLDetailsElement>(null);
  const [fMarket, setFMarket] = useState("");
  const [fHorizon, setFHorizon] = useState("");
  const [fStrength, setFStrength] = useState("");
  const [fSignal, setFSignal] = useState("");
  const [fSector, setFSector] = useState("");
  const [fResonanceOnly, setFResonanceOnly] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    setReport(overview.report);
    setQuotes(initialQuotes);
    setErrMsg(null);
  }, [overview.report, overview.date, initialQuotes]);

  const stockCodesKey = useMemo(
    () => (report?.stocks ?? []).map((s) => s.code).join(","),
    [report?.stocks],
  );

  useEffect(() => {
    if (!stockCodesKey) return;
    let active = true;
    const codes = stockCodesKey.split(",");
    const refresh = async () => {
      const next = await fetchStockQuotesClient(codes);
      if (active && Object.keys(next).length > 0) setQuotes((prev) => ({ ...prev, ...next }));
    };
    if (codes.some((c) => !quotes[c])) void refresh();
    const timer = setInterval(() => { void refresh(); }, 20_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [stockCodesKey]);

  // 客户端按需异步拉取个股基本面（新浪财报三表 + 同花顺一致预期 EPS + CYQ 筹码分布），不阻塞首屏 SSR
  useEffect(() => {
    if (!stockCodesKey) return;
    let active = true;
    const codes = stockCodesKey.split(",").filter(Boolean).slice(0, 12);
    void fetchStockFundamentalsClient(codes).then((next) => {
      if (active && Object.keys(next).length > 0) {
        setFundamentals((prev) => ({ ...prev, ...next }));
      }
    });
    return () => {
      active = false;
    };
  }, [stockCodesKey]);

  const activeSlot: ReportSlot = report?.slot
    ?? ((searchParams.get("slot") as ReportSlot | null) || "evening");

  const filteredStocks = useMemo(() => {
    const list = report?.stocks ?? [];
    return list.filter((s) => {
      if (fMarket && s.market !== fMarket) return false;
      if (fHorizon && s.horizon !== fHorizon) return false;
      if (fStrength && s.strength !== fStrength) return false;
      if (fSignal && s.signal_source !== fSignal) return false;
      if (fSector && s.sector !== fSector) return false;
      if (fResonanceOnly) {
        const slug = signals?.sectorSlugByName?.[s.sector];
        const secSig = slug ? signals?.sectorSignalsBySlug?.[slug] : undefined;
        const stockHot = Boolean(signals?.hotStockReasonByCode?.[s.code]);
        const verified = Boolean(
          stockHot ||
          secSig?.resonanceLevel ||
          (secSig?.mainNetYi ?? 0) > 0.1 ||
          (secSig?.hotStockCount ?? 0) > 0,
        );
        if (!verified) return false;
      }
      return true;
    });
  }, [report?.stocks, fMarket, fHorizon, fStrength, fSignal, fSector, fResonanceOnly, signals]);

  const topSectors = overview.topSectors[sectorWin] ?? [];
  const maxCount = Math.max(...topSectors.map((s) => s.count), 1);

  const filtering = Boolean(fMarket || fHorizon || fStrength || fSignal || fSector || fResonanceOnly);

  const selectSector = (sector: string) => {
    setFSector(sector);
    if (stocksPanel.current) {
      stocksPanel.current.open = true;
      stocksPanel.current.querySelector("summary")?.focus({ preventScroll: true });
      stocksPanel.current.scrollIntoView({ block: "start" });
    }
  };

  const switchParams = (nextDate: string, nextSlot?: ReportSlot) => {
    const base = location.pathname === "/stock" ? "/stock" : "/";
    void navigate({ pathname: base, search: reportQuery(nextDate, nextSlot) });
  };

  const handleRegenerate = async () => {
    if (!admin.isAdmin || !admin.csrf || regenerating) return;
    setRegenerating(true);
    setErrMsg(null);
    try {
      const next = await regenerateReportClient(admin.csrf, {
        date: overview.date,
        slot: activeSlot,
        markets: fMarket ? [fMarket] : undefined,
        horizons: fHorizon ? [fHorizon] : undefined,
        strengths: fStrength ? [fStrength] : undefined,
      });
      setReport(next);
    } catch (error) {
      setErrMsg(error instanceof Error ? error.message : "重新生成失败，已保留原报告");
    } finally {
      setRegenerating(false);
    }
  };

  return (
    <div>
      <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 data-page-title="" className="text-ui-heading-lg font-semibold leading-[1.3] text-ink">A 股投资洞察</h1>
            <IntentLink
              to={{ pathname: "/stock/guide", search: reportQuery(searchParams.get("date"), searchParams.get("slot")) }}
              className="inline-flex h-9 items-center gap-1 rounded-full border border-accent/25 bg-accent-softer px-3 text-ui-caption-lg font-medium text-accent-ink transition-colors hover:border-accent/50 hover:bg-accent-soft lg:h-7 lg:px-2.5"
            >
              <IconDoc size={15} />
              使用指南
            </IntentLink>
          </div>
          <p className="mt-1 text-ui-label leading-relaxed text-ink-3 lg:text-ui-label-lg">
            盘前、午间、盘后、晚间更新 · 研究线索仅供核查
            <IntentLink to={searchParams.get("date") ? "/stock/events?date=" + overview.date : "/stock/events"}
              className="ml-2 inline-block font-medium text-accent-ink hover:underline">事件追踪 →</IntentLink>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {overview.availableDates.length > 0 && (
            <FilterSelect
              aria-label="选择日期"
              value={overview.date}
              onChange={(e) => switchParams(e.target.value)}
            >
              {overview.availableDates.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </FilterSelect>
          )}

          <div className="inline-flex max-w-full flex-wrap rounded-control border border-line bg-bg-sunk p-0.5">
            {ALL_SLOTS.map((slot) => {
              const has = overview.availableSlots.includes(slot);
              const active = activeSlot === slot;
              return (
                <button
                  key={slot}
                  type="button"
                  aria-pressed={active}
                  onClick={() => switchParams(overview.date, slot)}
                  className={`rounded-mark px-2.5 py-1 text-ui-label font-medium transition-colors ${
                    active
                      ? "bg-surface text-ink shadow-[var(--shadow-thumb)]"
                      : has
                        ? "text-ink-3 hover:text-ink"
                        : "text-ink-4 opacity-60 hover:opacity-100"
                  }`}
                >
                  {SLOT_LABELS[slot]}
                </button>
              );
            })}
          </div>

          {admin.isAdmin && (
            <button
              type="button"
              disabled={regenerating}
              onClick={() => { void handleRegenerate(); }}
              className="rounded-control bg-accent px-3.5 py-1.5 text-ui-label font-semibold text-accent-contrast transition-colors hover:bg-accent-ink disabled:opacity-50"
            >
              {regenerating ? "AI 生成中…" : report ? "按条件重新生成" : "立即生成本时段"}
            </button>
          )}
        </div>
      </header>

      {errMsg && (
        <div role="alert" className="mb-4 flex items-center justify-between gap-2 rounded-control border border-hot bg-hot-soft px-3.5 py-2.5 text-ui-label text-hot">
          <span>{errMsg}</span>
          <button type="button" onClick={() => setErrMsg(null)} className="text-ui-caption underline">关闭</button>
        </div>
      )}

      {report?.selection && <InsightShortlist key={report.updatedAt} selection={report.selection} />}

      <details open className="mb-4 rounded-card border border-line bg-surface px-4 sm:px-5">
        <summary className="cursor-pointer py-3.5 text-ui-body-sm font-semibold text-ink-2 hover:text-accent">
          最新市场行情{signals?.date && " · " + signals.date}
          <span className="ml-3 inline-block text-ui-label font-normal text-ink-3">指数、风险、资金和联播板块排行</span>
        </summary>
        <IndicesBar initial={indices} />
        <MacroRiskBar macro={macro} riskRadar={riskRadar} />
        <div className="grid grid-cols-1 items-start gap-x-4 side:grid-cols-[minmax(0,1.6fr)_minmax(280px,1fr)]">
          <MarketSignalsPanel signals={signals} activeSector={fSector} onSelectSector={selectSector} />
          <aside className="mb-4 min-w-0 rounded-card border border-line bg-surface">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4 py-3">
              <h2 className="text-ui-body-lg font-semibold text-ink">新闻联播板块排行</h2>
              <div className="inline-flex rounded-control border border-line bg-bg-sunk p-0.5">
                {(["7d", "30d", "1d"] as const).map((w) => (
                  <button
                    key={w}
                    type="button"
                    aria-pressed={sectorWin === w}
                    onClick={() => setSectorWin(w)}
                    className={`rounded-mark px-2.5 py-0.5 text-ui-caption-lg font-medium ${
                      sectorWin === w ? "bg-surface text-ink shadow-[var(--shadow-thumb)]" : "text-ink-3 hover:text-ink"
                    }`}
                  >
                    {w === "7d" ? "近7天" : w === "30d" ? "近30天" : "今日"}
                  </button>
                ))}
              </div>
            </div>

            {topSectors.length === 0 ? (
              <div className="p-5">
                <EmptyState title="暂无板块排行数据">等待《新闻联播》分析入库后自动更新。</EmptyState>
              </div>
            ) : (
              <div className="divide-y divide-line-soft">
                {topSectors.map((sec, idx) => {
                  const secSig = signals?.sectorSignalsBySlug?.[sec.slug];
                  return (
                    <button
                      key={sec.slug}
                      type="button"
                      onClick={() => { void navigate(`/stock/sectors?window=${sectorWin}&slug=${sec.slug}`); }}
                      className="grid w-full grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-2.5 px-4 py-3 text-left transition-colors hover:bg-bg-sunk"
                    >
                      <span className={`font-mono text-ui-body font-bold ${RANK_COLOR[idx] ?? "text-rank-rest"}`}>
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-ui-body-sm font-semibold text-ink">{sec.name}</span>
                          {secSig?.resonanceLevel && <Badge tone="hot">共振</Badge>}
                          {sec.topSubConcepts[0] && <Badge tone="neutral">{sec.topSubConcepts[0]}</Badge>}
                        </div>
                        {secSig && (secSig.mainNetYi !== null || secSig.hotStockCount > 0) && (
                          <div className="mt-0.5 flex items-center gap-2 font-mono text-ui-caption text-ink-3">
                            {secSig.mainNetYi !== null && (
                              <span className={secSig.mainNetYi >= 0 ? "text-hot" : "text-ok"}>
                                主力{secSig.mainNetYi >= 0 ? "+" : ""}
                                {secSig.mainNetYi.toFixed(1)}亿
                              </span>
                            )}
                            {secSig.hotStockCount > 0 && <span className="text-hot">强势{secSig.hotStockCount}只</span>}
                          </div>
                        )}
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-bg-muted">
                          <div className="h-full rounded-full bg-accent" style={{ width: `${Math.round((sec.count / maxCount) * 100)}%` }} />
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="font-mono text-ui-body-sm font-bold text-ink">{sec.count} 次</div>
                        <div className={`text-ui-caption ${sec.trend.startsWith("↑") || sec.trend.includes("新") ? "text-hot" : "text-ink-4"}`}>
                          {sec.trend}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-1 border-t border-line-soft px-4 py-2.5 text-ui-caption text-ink-4">
              <span>截至 {overview.topSectors.endDate}</span>
              <MoreLink to={`/stock/sectors?window=${sectorWin}`}>完整榜单与原文证据</MoreLink>
            </div>
          </aside>
        </div>
      </details>

      <section aria-label="时段研报" className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
        {report ? (
          <div className="px-4 py-4 sm:px-5">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h2 className="text-ui-body-lg font-semibold text-ink">时段研报</h2>
              <Badge tone={report.marketMood === "偏多" ? "hot" : report.marketMood === "偏空" ? "ok" : "amber"}>
                市场情绪：{report.marketMood || "震荡"}
              </Badge>
              <Badge tone="neutral">{report.date} · {SLOT_LABELS[report.slot]}</Badge>
              {report.generatedBy === "admin" && <Badge tone="accent">管理员条件重算</Badge>}
            </div>
            <p className="text-ui-body leading-relaxed text-ink-2">{report.summary}</p>
          </div>
        ) : (
          <EmptyState title="当前时段暂无已生成报告">
            系统会在工作日盘前 08:30、午间 12:00、盘后 15:30 及每晚《新闻联播》解析后自动生成融合报告。
          </EmptyState>
        )}

        {report && !report.stocks.length && (
          <p className="px-4 pb-4 text-ui-body-sm text-ink-3 sm:px-5">本期研报未点名个股。优先研究名单单独筛选。</p>
        )}
        {(Boolean(report?.stocks.length) || admin.isAdmin) && (
          <details ref={stocksPanel} open className="scroll-mt-14 border-t border-line-soft px-4 sm:px-5 lg:scroll-mt-4">
            <summary className="cursor-pointer py-3.5 text-ui-body-sm font-semibold text-ink-2 hover:text-accent">
              {report?.stocks.length ? `研报提及标的 · ${filtering ? filteredStocks.length + "/" : ""}${report.stocks.length} 只` : "研报生成条件"}
              <span className="ml-3 inline-block text-ui-label font-normal text-ink-3">{filtering ? "已筛选" : "筛选与个股解读"}</span>
            </summary>
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <FilterSelect aria-label="按市场筛选" value={fMarket} active={Boolean(fMarket)} onChange={(e) => setFMarket(e.target.value)}>
                <option value="">全部市场</option>
                <option value="主板">主板</option>
                <option value="创业板">创业板</option>
                <option value="科创板">科创板</option>
                <option value="北交所">北交所</option>
              </FilterSelect>
              <FilterSelect aria-label="按周期筛选" value={fHorizon} active={Boolean(fHorizon)} onChange={(e) => setFHorizon(e.target.value)}>
                <option value="">全部周期</option>
                <option value="短线">短线</option>
                <option value="中线">中线</option>
              </FilterSelect>
              <FilterSelect aria-label="按确定性筛选" value={fStrength} active={Boolean(fStrength)} onChange={(e) => setFStrength(e.target.value)}>
                <option value="">全部确定性</option>
                <option value="强">强</option>
                <option value="中">中</option>
                <option value="弱">弱</option>
              </FilterSelect>
              <FilterSelect aria-label="按驱动来源筛选" value={fSignal} active={Boolean(fSignal)} onChange={(e) => setFSignal(e.target.value)}>
                <option value="">全部驱动来源</option>
                <option value="双信号共振">双信号共振</option>
                <option value="新闻联播政策">新闻联播政策</option>
                <option value="财联社催化">财联社催化</option>
              </FilterSelect>
              <FilterToggle on={fResonanceOnly} onToggle={() => setFResonanceOnly((v) => !v)}>
                只看资金/盘面验证
              </FilterToggle>
              {fSector && (
                <button
                  type="button"
                  onClick={() => setFSector("")}
                  className="inline-flex h-9 shrink-0 items-center rounded-full border border-accent/40 bg-accent-soft px-3.5 text-ui-label font-medium text-accent transition-colors lg:h-8"
                >
                  板块：{fSector} ×
                </button>
              )}
              {filtering && (
                <button
                  type="button"
                  onClick={() => {
                    setFMarket("");
                    setFHorizon("");
                    setFStrength("");
                    setFSignal("");
                    setFSector("");
                    setFResonanceOnly(false);
                  }}
                  className="inline-flex h-9 shrink-0 items-center rounded-full px-2.5 text-ui-label font-medium text-accent transition-colors hover:text-accent-ink lg:h-8"
                >
                  重置筛选
                </button>
              )}
            </div>
            {!!report?.stocks.length && (
              <div className="space-y-3 pb-4">
                <p className="text-ui-caption text-ink-3">以下为模型解读 · 行情和风险为最新数据</p>
                {filteredStocks.length === 0 ? (
                  <EmptyState title="当前筛选条件下无匹配标的">可放宽市场、周期或确定性筛选条件。</EmptyState>
                ) : (
                  filteredStocks.map((st) => {
                    const slug = signals?.sectorSlugByName?.[st.sector] ?? null;
                    const secSig = slug ? signals?.sectorSignalsBySlug?.[slug] ?? null : null;
                    return (
                      <StockCard
                        key={st.code}
                        stock={st}
                        quote={quotes[st.code]}
                        sectorSlug={slug}
                        sectorSignal={secSig}
                        hotStockReason={signals?.hotStockReasonByCode?.[st.code] ?? null}
                        riskBadge={riskRadar?.riskByCode?.[st.code] ?? null}
                        fundamental={fundamentals[st.code] ?? null}
                      />
                    );
                  })
                )}
              </div>
            )}
          </details>
        )}
      </section>
    </div>
  );
}
