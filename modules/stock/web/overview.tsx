import { useEffect, useMemo, useState } from "react";
import { useLoaderData, useNavigate, useSearchParams } from "react-router";
import { SITE } from "@aihot/site";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Badge } from "@aihot/web/components/ui/Badge";
import { EmptyState, MoreLink } from "@aihot/web/components/ui/Page";
import {
  fetchStockQuotesClient,
  regenerateReportClient,
  SLOT_LABELS,
  type IndexQuoteView,
  type MarketSignalsResponse,
  type OverviewResponse,
  type ReportSlot,
  type SectorWindow,
  type StockQuoteView,
} from "./api";
import { IndicesBar } from "./components/IndicesBar";
import { MarketSignalsPanel } from "./components/MarketSignalsPanel";
import { StockCard } from "./components/StockCard";
import { useStockAdmin } from "./layout";

export const handle: Screen = { tab: "stock", name: "投资洞察" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

export async function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  const date = url.searchParams.get("date");
  const slot = url.searchParams.get("slot");
  const qs = new URLSearchParams();
  if (date) qs.set("date", date);
  if (slot) qs.set("slot", slot);
  const query = qs.toString();
  const [overview, indices, signals] = await Promise.all([
    loadOr404<OverviewResponse>(`/api/stock/overview${query ? `?${query}` : ""}`, { signal: request.signal }),
    loadOr404<{ items: IndexQuoteView[] }>("/api/stock/indices", { signal: request.signal }).catch(() => ({ items: [] })),
    loadOr404<MarketSignalsResponse>(`/api/stock/signals${query ? `?${query}` : ""}`, { signal: request.signal }).catch(() => null),
  ]);
  const codes = (overview.report?.stocks ?? []).map((s) => s.code);
  const quotes = codes.length > 0
    ? await loadOr404<{ quotes: Record<string, StockQuoteView> }>(
        `/api/stock/quotes?codes=${encodeURIComponent(codes.join(","))}`,
        { signal: request.signal },
      )
        .then((r) => r.quotes ?? {})
        .catch(() => ({} as Record<string, StockQuoteView>))
    : ({} as Record<string, StockQuoteView>);
  return cachedPage(30, { overview, indices: indices.items, signals, quotes });
}

export function meta() {
  return pageMeta({
    title: `A 股投资洞察 · ${SITE.name}`,
    description: "融合每日《新闻联播》政策主线与财联社实时电报的双信号 A 股投资洞察、细分板块排行与个股关注清单。",
    path: "/stock",
  });
}

const ALL_SLOTS: ReportSlot[] = ["pre", "mid", "post", "evening"];
const RANK_COLOR = ["text-rank-1", "text-rank-2", "text-rank-3"];

export default function StockOverviewPage() {
  const { overview, indices, signals, quotes: initialQuotes } = useLoaderData<typeof loader>();
  const admin = useStockAdmin();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const [report, setReport] = useState(overview.report);
  const [quotes, setQuotes] = useState<Record<string, StockQuoteView>>(initialQuotes);
  const [sectorWin, setSectorWin] = useState<SectorWindow>("7d");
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

  const switchParams = (nextDate: string, nextSlot?: ReportSlot) => {
    const qs = new URLSearchParams();
    if (nextDate) qs.set("date", nextDate);
    if (nextSlot) qs.set("slot", nextSlot);
    void navigate(`/stock?${qs.toString()}`);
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
      <IndicesBar initial={indices} />

      <header className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-ui-heading-lg font-semibold leading-tight text-ink">A 股投资洞察</h1>
          <p className="mt-0.5 text-ui-caption-lg text-ink-3">
            融合《新闻联播》政策主线与财联社实时电报 · 每日 4 时段自动生成
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {overview.availableDates.length > 0 && (
            <select
              aria-label="选择日期"
              value={overview.date}
              onChange={(e) => switchParams(e.target.value)}
              className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-ui-caption text-ink"
            >
              {overview.availableDates.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>
          )}

          <div className="inline-flex rounded-control border border-line bg-bg-sunk p-0.5">
            {ALL_SLOTS.map((slot) => {
              const has = overview.availableSlots.includes(slot);
              const active = activeSlot === slot;
              return (
                <button
                  key={slot}
                  type="button"
                  onClick={() => switchParams(overview.date, slot)}
                  className={`rounded-mark px-2.5 py-1 text-ui-caption font-medium transition-colors ${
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
              className="rounded-control bg-accent px-3 py-1.5 text-ui-caption font-semibold text-accent-contrast transition-colors hover:bg-accent-ink disabled:opacity-50"
            >
              {regenerating ? "AI 生成中…" : report ? "按条件重新生成" : "立即生成本时段"}
            </button>
          )}
        </div>
      </header>

      {errMsg && (
        <div role="alert" className="mb-4 flex items-center justify-between gap-2 rounded-control border border-hot bg-hot-soft px-3.5 py-2.5 text-ui-caption-lg text-hot">
          <span>{errMsg}</span>
          <button type="button" onClick={() => setErrMsg(null)} className="text-ui-caption underline">关闭</button>
        </div>
      )}

      {/* 盘面情绪与主力资金信号面板（联动新闻联播与重点关注） */}
      <MarketSignalsPanel
        signals={signals}
        activeSector={fSector}
        onSelectSector={(sec) => setFSector(sec)}
      />

      {/* 核心主线摘要卡 */}
      {report && (
        <section className="mb-4 rounded-card border border-line bg-surface px-4 py-3.5 shadow-[var(--shadow-card)]">
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <Badge tone={report.marketMood === "偏多" ? "hot" : report.marketMood === "偏空" ? "ok" : "amber"}>
              市场情绪：{report.marketMood || "震荡"}
            </Badge>
            <Badge tone="neutral">{report.date} · {SLOT_LABELS[report.slot]}</Badge>
            {report.generatedBy === "admin" && <Badge tone="accent">管理员条件重算</Badge>}
          </div>
          <p className="text-ui-body-plus font-semibold leading-snug text-ink">{report.summary}</p>
        </section>
      )}

      {/* 多维本地筛选（零模型调用） */}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <select aria-label="按市场筛选" value={fMarket} onChange={(e) => setFMarket(e.target.value)} className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-ui-caption text-ink">
          <option value="">全部市场</option>
          <option value="主板">主板</option>
          <option value="创业板">创业板</option>
          <option value="科创板">科创板</option>
          <option value="北交所">北交所</option>
        </select>
        <select aria-label="按周期筛选" value={fHorizon} onChange={(e) => setFHorizon(e.target.value)} className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-ui-caption text-ink">
          <option value="">全部周期</option>
          <option value="短线">短线</option>
          <option value="中线">中线</option>
        </select>
        <select aria-label="按确定性筛选" value={fStrength} onChange={(e) => setFStrength(e.target.value)} className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-ui-caption text-ink">
          <option value="">全部确定性</option>
          <option value="强">强</option>
          <option value="中">中</option>
          <option value="弱">弱</option>
        </select>
        <select aria-label="按驱动来源筛选" value={fSignal} onChange={(e) => setFSignal(e.target.value)} className="rounded-control border border-line bg-surface px-2.5 py-1.5 text-ui-caption text-ink">
          <option value="">全部驱动来源</option>
          <option value="双信号共振">双信号共振</option>
          <option value="新闻联播政策">新闻联播政策</option>
          <option value="财联社催化">财联社催化</option>
        </select>
        <button
          type="button"
          onClick={() => setFResonanceOnly((v) => !v)}
          className={`rounded-control border px-2.5 py-1.5 text-ui-caption font-medium transition-colors ${
            fResonanceOnly
              ? "border-accent bg-accent-soft text-accent"
              : "border-line bg-surface text-ink-3 hover:text-ink"
          }`}
        >
          只看资金/盘面验证
        </button>
        {fSector && (
          <button
            type="button"
            onClick={() => setFSector("")}
            className="rounded-control border border-accent bg-accent-soft px-2.5 py-1.5 text-ui-caption font-medium text-accent"
          >
            板块：{fSector} ×
          </button>
        )}
        {(fMarket || fHorizon || fStrength || fSignal || fSector || fResonanceOnly) && (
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
            className="text-ui-caption text-accent hover:text-accent-ink"
          >
            重置筛选
          </button>
        )}
      </div>

      {/* 主栏：个股推荐 + 侧栏：新闻联播板块热度 Top5 */}
      <div className="grid grid-cols-1 items-start gap-4 side:grid-cols-[minmax(0,1.6fr)_minmax(280px,1fr)]">
        <section className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4 py-3">
            <div className="flex items-center gap-2">
              <h2 className="text-ui-body-sm-plus font-semibold text-ink">重点关注标的</h2>
              <Badge tone="neutral">{filteredStocks.length} 只</Badge>
            </div>
            <span className="text-ui-caption-sm text-ink-4">6 位代码前缀已校验 · 筛选不触发模型调用</span>
          </div>
          <div className="space-y-2.5 p-3.5">
            {!report ? (
              <EmptyState title="当前时段暂无已生成报告">
                系统会在工作日盘前 08:30、午间 12:00、盘后 15:30 及每晚《新闻联播》解析后自动生成融合报告。
              </EmptyState>
            ) : filteredStocks.length === 0 ? (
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
                  />
                );
              })
            )}
          </div>
        </section>

        <aside className="rounded-card border border-line bg-surface shadow-[var(--shadow-card)]">
          <div className="flex items-center justify-between gap-2 border-b border-line-soft px-4 py-3">
            <h2 className="text-ui-body-sm-plus font-semibold text-ink">新闻联播板块排行</h2>
            <div className="inline-flex rounded-control border border-line bg-bg-sunk p-0.5">
              {(["7d", "30d", "1d"] as const).map((w) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => setSectorWin(w)}
                  className={`rounded-mark px-2 py-0.5 text-ui-caption-sm font-medium ${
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
                    className="grid w-full grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-bg-sunk"
                  >
                    <span className={`font-mono text-ui-body-sm font-bold ${RANK_COLOR[idx] ?? "text-rank-rest"}`}>
                      {idx + 1}
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-ui-label font-semibold text-ink">{sec.name}</span>
                        {secSig?.resonanceLevel && <Badge tone="hot">共振</Badge>}
                        {sec.topSubConcepts[0] && <Badge tone="neutral">{sec.topSubConcepts[0]}</Badge>}
                      </div>
                      {secSig && (secSig.mainNetYi !== null || secSig.hotStockCount > 0) && (
                        <div className="mt-0.5 flex items-center gap-2 font-mono text-ui-caption-sm text-ink-3">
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
                      <div className="font-mono text-ui-label font-bold text-ink">{sec.count} 次</div>
                      <div className={`text-ui-caption-sm ${sec.trend.startsWith("↑") || sec.trend.includes("新") ? "text-hot" : "text-ink-4"}`}>
                        {sec.trend}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex items-center justify-between border-t border-line-soft px-4 py-2.5 text-ui-caption-sm text-ink-4">
            <span>截至 {overview.topSectors.endDate}</span>
            <MoreLink to={`/stock/sectors?window=${sectorWin}`}>完整榜单与原文证据</MoreLink>
          </div>
        </aside>
      </div>
    </div>
  );
}
