import { useEffect, useMemo, useState } from "react";
import { Link, useLoaderData, useNavigate } from "react-router";
import { beijingWeekday, isoWeekRange } from "@aihot/contracts/time";
import { SITE } from "@aihot/site";
import { Wordmark } from "@aihot/site/brand/Logo.tsx";
import { cachedPage, loadOr404, pagePathname } from "@aihot/web/lib/api.server";
import { monthDay } from "@aihot/web/lib/format";
import { pageMeta } from "@aihot/web/lib/seo";
import { BarButton, PhoneBar } from "@aihot/web/components/shell/PhoneBar";
import type { Screen } from "@aihot/web/components/shell/screens";
import { IconArrowLeft, IconArrowRight, IconList } from "@aihot/web/components/icons";
import { Badge } from "@aihot/web/components/ui/Badge";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { Kicker } from "@aihot/web/components/ui/Kicker";
import { OutlineSheet, type OutlineEntry } from "@aihot/web/components/ui/OutlineSheet";
import { EmptyState, MoreLink } from "@aihot/web/components/ui/Page";
import { Halftone } from "@aihot/web/features/report/Halftone";
import {
  fetchStockQuotesClient,
  regenerateDailyEditionClient,
  regeneratePeriodEditionClient,
  SLOT_LABELS,
  type DailyEditionContentView,
  type DailyEditionPageResponse,
  type DailyHorizonStrategyView,
  type DailyMarketSnapshotView,
  type DivergenceDirection,
  type PeriodCoveredDailyView,
  type PeriodEditionPageResponse,
  type PeriodMarketSnapshotView,
  type StockPickView,
  type StockQuoteView,
  type StockReviewKind,
  type WindDirection,
} from "./api";
import {
  DivergenceBipolarBar,
  DivergenceTrendChart,
  divergenceTone,
  formatSigned,
  PeriodIssueDots,
  predictionTone,
  RiskAppetiteGauge,
  stageTone,
  STOCK_REVIEW_KIND_LABELS,
  STOCK_REVIEW_KIND_PATHS,
  StockReviewArchiveSidebar,
  StockReviewKindSwitch,
  type StockReviewArchiveEntry,
  type TrendChartItem,
  windTone,
} from "./components/DailyPaperWidgets";
import { StockCard } from "./components/StockCard";
import { useStockAdmin } from "./layout";

export const handle: Screen = { tab: "stock-review", name: "复盘" };
export { pageHeaders as headers } from "@aihot/web/lib/api.server";

function kindFromPathname(pathname: string): StockReviewKind {
  if (pathname === "/stock/weekly" || pathname.startsWith("/stock/weekly/")) return "weekly";
  if (pathname === "/stock/monthly" || pathname.startsWith("/stock/monthly/")) return "monthly";
  return "daily";
}

interface UnifiedStockReviewEdition {
  kind: StockReviewKind;
  key: string;
  issueNumber: number;
  title: string;
  leadParagraph: string;
  windDirection: WindDirection;
  riskAppetiteScore: number;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
  prevKey: string | null;
  nextKey: string | null;
  periodStart?: string;
  periodEnd?: string;
  coveredDays?: number;
  dailySnapshot?: DailyMarketSnapshotView;
  periodSnapshot?: PeriodMarketSnapshotView;
  content: DailyEditionContentView;
}

interface UnifiedLoaderPayload {
  kind: StockReviewKind;
  today: string;
  defaultGenerateKey: string;
  edition: UnifiedStockReviewEdition | null;
  index: StockReviewArchiveEntry[];
  trend: TrendChartItem[];
  coveredDailies: PeriodCoveredDailyView[];
  relatedStocks: StockPickView[];
  quotes: Record<string, StockQuoteView>;
}

export async function loader({ request, params }: { request: Request; params: { date?: string; key?: string } }) {
  const { searchParams } = new URL(request.url);
  const kind = kindFromPathname(pagePathname(request));

  let payload: Omit<UnifiedLoaderPayload, "quotes">;

  if (kind === "daily") {
    const dateParam = params.date || searchParams.get("date");
    const apiPath = dateParam ? `/api/stock/daily/${encodeURIComponent(dateParam)}` : "/api/stock/daily";
    const page = await loadOr404<DailyEditionPageResponse>(apiPath, { signal: request.signal });
    payload = {
      kind: "daily",
      today: page.today,
      defaultGenerateKey: page.today,
      edition: page.edition
        ? {
            kind: "daily",
            key: page.edition.date,
            issueNumber: page.edition.issueNumber,
            title: page.edition.title,
            leadParagraph: page.edition.leadParagraph,
            windDirection: page.edition.windDirection,
            riskAppetiteScore: page.edition.riskAppetiteScore,
            xwlbDivergenceDirection: page.edition.xwlbDivergenceDirection,
            xwlbDivergenceScore: page.edition.xwlbDivergenceScore,
            prevKey: page.edition.prevDate,
            nextKey: page.edition.nextDate,
            dailySnapshot: page.edition.marketSnapshot,
            content: page.edition.content,
          }
        : null,
      index: page.index.map((i) => ({
        key: i.date,
        to: `/stock/daily/${i.date}`,
        issueNumber: i.issueNumber,
        title: i.title,
        windDirection: i.windDirection,
        riskAppetiteScore: i.riskAppetiteScore,
        xwlbDivergenceDirection: i.xwlbDivergenceDirection,
        xwlbDivergenceScore: i.xwlbDivergenceScore,
      })),
      trend: page.trend.map((i) => ({
        key: i.date,
        label: i.date.slice(5),
        to: `/stock/daily/${i.date}`,
        issueNumber: i.issueNumber,
        windDirection: i.windDirection,
        xwlbDivergenceDirection: i.xwlbDivergenceDirection,
        xwlbDivergenceScore: i.xwlbDivergenceScore,
      })),
      coveredDailies: [],
      relatedStocks: page.relatedStocks ?? [],
    };
  } else {
    const keyParam = params.key || searchParams.get("key");
    const apiPath = keyParam
      ? `/api/stock/${kind}/${encodeURIComponent(keyParam)}`
      : `/api/stock/${kind}`;
    const page = await loadOr404<PeriodEditionPageResponse>(apiPath, { signal: request.signal });
    payload = {
      kind,
      today: page.today,
      defaultGenerateKey: page.currentPeriodKey,
      edition: page.edition
        ? {
            kind,
            key: page.edition.key,
            issueNumber: page.edition.issueNumber,
            title: page.edition.title,
            leadParagraph: page.edition.leadParagraph,
            windDirection: page.edition.windDirection,
            riskAppetiteScore: page.edition.riskAppetiteScore,
            xwlbDivergenceDirection: page.edition.xwlbDivergenceDirection,
            xwlbDivergenceScore: page.edition.xwlbDivergenceScore,
            prevKey: page.edition.prevKey,
            nextKey: page.edition.nextKey,
            periodStart: page.edition.periodStart,
            periodEnd: page.edition.periodEnd,
            coveredDays: page.edition.coveredDays,
            periodSnapshot: page.edition.marketSnapshot,
            content: page.edition.content,
          }
        : null,
      index: page.index.map((i) => ({
        key: i.key,
        to: `/stock/${kind}/${i.key}`,
        issueNumber: i.issueNumber,
        title: i.title,
        windDirection: i.windDirection,
        riskAppetiteScore: i.riskAppetiteScore,
        xwlbDivergenceDirection: i.xwlbDivergenceDirection,
        xwlbDivergenceScore: i.xwlbDivergenceScore,
        periodStart: i.periodStart,
        periodEnd: i.periodEnd,
        coveredDays: i.coveredDays,
      })),
      trend: page.trend ?? [],
      coveredDailies: page.coveredDailies ?? [],
      relatedStocks: page.relatedStocks ?? [],
    };
  }

  const codes = payload.relatedStocks.slice(0, 6).map((s) => s.code);
  const quotes = codes.length > 0
    ? await loadOr404<{ quotes: Record<string, StockQuoteView> }>(
        `/api/stock/quotes?codes=${encodeURIComponent(codes.join(","))}`,
        { signal: request.signal },
      )
        .then((r) => r.quotes ?? {})
        .catch(() => ({} as Record<string, StockQuoteView>))
    : ({} as Record<string, StockQuoteView>);

  return cachedPage(searchParams.has("rev") ? 0 : 60, { ...payload, quotes });
}

export function meta({ loaderData }: { loaderData?: UnifiedLoaderPayload }) {
  const kind = loaderData?.kind ?? "daily";
  const kindCn = STOCK_REVIEW_KIND_LABELS[kind];
  const ed = loaderData?.edition;
  return pageMeta({
    title: ed ? `股市复盘${kindCn} ${ed.key} · ${ed.title}` : `股市复盘 · ${kindCn}`,
    description: ed
      ? ed.leadParagraph.slice(0, 140)
      : "A 股股市复盘（日报 / 周报 / 月报）：跨日脉络关联、股市风向、联播偏离度量化归因与短中长三周期策略推演。",
    path: ed ? `${STOCK_REVIEW_KIND_PATHS[kind]}/${ed.key}` : STOCK_REVIEW_KIND_PATHS[kind],
  });
}

const pad = (n: number) => String(n).padStart(2, "0");

function formatEditionTopDate(kind: StockReviewKind, key: string, periodStart?: string, periodEnd?: string): string {
  if (kind === "daily") {
    return `${key.slice(0, 4)} 年 ${Number(key.slice(5, 7))} 月 ${Number(key.slice(8, 10))} 日 · ${beijingWeekday(key)}`;
  }
  if (kind === "weekly") {
    const week = isoWeekRange(key);
    if (!week) return key;
    const r = periodStart && periodEnd ? { start: periodStart, end: periodEnd } : week;
    const span = r ? ` · ${r.start.slice(5).replace("-", ".")} — ${r.end.slice(5).replace("-", ".")}` : "";
    return `${key.slice(0, 4)} 年第 ${Number(key.slice(6))} 周${span}`;
  }
  return `${key.slice(0, 4)} 年 ${Number(key.slice(5, 7))} 月`;
}

function formatDateEye(kind: StockReviewKind, key: string, periodStart?: string, periodEnd?: string): { figure: string; top: string; bottom: string } {
  if (kind === "daily") {
    return {
      figure: key.slice(8, 10),
      top: `${key.slice(0, 4)} 年 ${Number(key.slice(5, 7))} 月`,
      bottom: beijingWeekday(key),
    };
  }
  if (kind === "weekly") {
    const week = isoWeekRange(key);
    if (!week) return { figure: key, top: "", bottom: "" };
    const r = periodStart && periodEnd ? { start: periodStart, end: periodEnd } : week;
    return {
      figure: key.slice(5),
      top: `${key.slice(0, 4)} 年第 ${Number(key.slice(6))} 周`,
      bottom: r ? `${r.start.slice(5).replace("-", ".")} — ${r.end.slice(5).replace("-", ".")}` : "",
    };
  }
  return {
    figure: key.slice(5, 7),
    top: `${key.slice(0, 4)} 年`,
    bottom: `${Number(key.slice(5, 7))} 月`,
  };
}

function formatChipLabel(kind: StockReviewKind, key: string, today: string): string {
  if (kind === "daily") return key === today ? "今日" : monthDay(key);
  if (kind === "weekly") return `第${Number(key.slice(6))}周`;
  return `${Number(key.slice(5, 7))}月`;
}

function formatNeighborLabel(kind: StockReviewKind, key: string, dir: "prev" | "next"): string {
  const prefix = dir === "prev" ? "前一期" : "后一期";
  if (kind === "daily") return `${prefix} · ${monthDay(key)}`;
  if (kind === "weekly") return `${prefix} · 第 ${Number(key.slice(6))} 周`;
  return `${prefix} · ${Number(key.slice(5, 7))} 月`;
}

function SectionBlock({
  id,
  no,
  label,
  kicker,
  children,
}: {
  id: string;
  no: number;
  label: string;
  kicker?: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-t`} className="scroll-mt-[calc(var(--bar-h)+1.5rem)] pt-10 @[880px]:pt-14">
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line-strong pb-3">
        <div className="flex items-baseline gap-3 @[880px]:gap-4">
          <span className="num text-ui-title-2 font-black leading-none tracking-[-0.03em] text-accent @[880px]:text-ui-title-5">
            {pad(no)}
          </span>
          <h2 id={`${id}-t`} className="min-w-0 text-ui-heading-lg font-black leading-[1.25] tracking-[-0.02em] text-ink @[880px]:text-ui-title-4">
            {label}
          </h2>
        </div>
        {kicker && <span className="text-ui-caption text-ink-4">{kicker}</span>}
      </header>
      {children}
    </section>
  );
}

function HorizonCard({
  badge,
  tone,
  data,
}: {
  badge: string;
  tone: "hot" | "accent" | "amber";
  data: DailyHorizonStrategyView;
}) {
  return (
    <article className="flex flex-col rounded-panel border border-line bg-surface p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <Badge tone={tone}>{badge}</Badge>
        <span className="text-ui-caption text-ink-4">{data.window}</span>
      </div>
      <h3 className="mt-3 text-ui-subheading-sm font-bold leading-snug text-ink">{data.stance}</h3>
      <p className="mt-2 text-ui-body leading-[1.8] text-ink-2">{data.summary}</p>

      {data.drivers.length > 0 && (
        <div className="mt-3.5 border-t border-line-soft pt-3">
          <div className="text-ui-caption font-semibold text-ink-3">核心变量</div>
          <ul className="mt-1.5 space-y-1.5 text-ui-body-sm leading-[1.65] text-ink-2">
            {data.drivers.map((d, i) => (
              <li key={i} className="flex gap-2">
                <span className="mt-[9px] size-1 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                <span>{d}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {data.focusSectors.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {data.focusSectors.map((sec) => (
            <Badge key={sec} tone="neutral">{sec}</Badge>
          ))}
        </div>
      )}

      <div className="mt-auto space-y-2 pt-4 text-ui-label leading-[1.65]">
        {data.tactics && (
          <div className="rounded-control bg-well px-3 py-2 text-ink-2">
            <span className="font-semibold text-ink">策略节奏：</span>
            {data.tactics}
          </div>
        )}
        {data.invalidation && (
          <div className="px-1 text-ink-4">
            <span className="font-medium text-ink-3">证伪/风控：</span>
            {data.invalidation}
          </div>
        )}
      </div>
    </article>
  );
}

const EDITION_CADENCE: Record<StockReviewKind, string> = {
  daily: "收盘与联播后出刊",
  weekly: "每周六 09:00 出刊",
  monthly: "每月 1 日 09:30 出刊",
};

const EDITION_ENGLISH: Record<StockReviewKind, string> = {
  daily: "A-SHARE DAILY REVIEW · 联播与实盘双核对照",
  weekly: "A-SHARE WEEKLY REVIEW · 每周复盘与风格演进",
  monthly: "A-SHARE MONTHLY REVIEW · 月度主线与格局盘点",
};

const EMPTY_DESC: Record<StockReviewKind, string> = {
  daily: "系统会在每个交易日晚间《新闻联播》解析完成后自动出刊完整版《股市复盘 · 日报》。",
  weekly: "系统会在每周六上午 09:00 基于本周全部复盘日报与联播主线自动汇总出刊《股市复盘 · 周报》。",
  monthly: "系统会在每月 1 日上午 09:30 基于上月全部复盘日报与板块演变自动汇总出刊《股市复盘 · 月报》。",
};

export default function StockReviewPage() {
  const data = useLoaderData<typeof loader>();
  const { kind, today, defaultGenerateKey, index, trend, coveredDailies, relatedStocks, quotes: initialQuotes } = data;
  const admin = useStockAdmin();
  const navigate = useNavigate();

  const edition = data.edition;
  const [quotes, setQuotes] = useState<Record<string, StockQuoteView>>(initialQuotes);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    setQuotes(initialQuotes);
    setErrMsg(null);
  }, [data.edition, kind, initialQuotes]);

  const stockCodesKey = useMemo(
    () => relatedStocks.slice(0, 6).map((s) => s.code).join(","),
    [relatedStocks],
  );

  useEffect(() => {
    if (!stockCodesKey) return;
    let active = true;
    const codes = stockCodesKey.split(",");
    void fetchStockQuotesClient(codes).then((next) => {
      if (active && Object.keys(next).length > 0) setQuotes((prev) => ({ ...prev, ...next }));
    });
    return () => { active = false; };
  }, [stockCodesKey]);

  const dailyDatesSet = useMemo(() => {
    if (kind === "daily") return new Set(index.map((e) => e.key));
    return new Set(coveredDailies.map((d) => d.date));
  }, [kind, index, coveredDailies]);

  const kindCn = STOCK_REVIEW_KIND_LABELS[kind];
  const isPeriod = kind !== "daily";

  const outline: OutlineEntry[] = useMemo(() => {
    if (!edition) return [];
    return [
      { id: "report-start", text: "头版导语", level: 2, mark: "" },
      { id: "s-crossday", text: isPeriod ? "周期脉络与预判验证" : "跨日关联与脉络追踪", level: 2, mark: "01" },
      { id: "s-wind", text: "股市风向与盘面剖析", level: 2, mark: "02" },
      { id: "s-divergence", text: "新闻联播偏离度分析", level: 2, mark: "03" },
      { id: "s-horizons", text: "短 · 中 · 长三周期策略", level: 2, mark: "04" },
      { id: "s-events", text: "核心要闻与重点标的", level: 2, mark: "05" },
    ];
  }, [edition, isPeriod]);

  const handleRegenerate = async (targetKey: string) => {
    if (!admin.isAdmin || !admin.csrf || regenerating) return;
    setRegenerating(true);
    setErrMsg(null);
    try {
      if (kind === "daily") {
        const next = await regenerateDailyEditionClient(admin.csrf, { date: targetKey });
        void navigate(`/stock/daily/${next.date}?rev=${Date.now()}`, { replace: true });
      } else {
        const next = await regeneratePeriodEditionClient(admin.csrf, kind, { key: targetKey });
        void navigate(`/stock/${kind}/${next.key}?rev=${Date.now()}`, { replace: true });
      }
    } catch (error) {
      setErrMsg(error instanceof Error ? error.message : `生成股市复盘${kindCn}失败`);
    } finally {
      setRegenerating(false);
    }
  };

  const recentChips = index.slice(0, 5);
  const prevNav = edition?.prevKey ? index.find((i) => i.key === edition.prevKey) : null;
  const nextNav = edition?.nextKey ? index.find((i) => i.key === edition.nextKey) : null;
  const eye = edition ? formatDateEye(kind, edition.key, edition.periodStart, edition.periodEnd) : null;
  const readingMinutes = edition?.dailySnapshot?.readingMinutes ?? edition?.periodSnapshot?.readingMinutes ?? 4;

  return (
    <div className="report-shell lg:-mx-5 lg:-mt-6 lg:flex lg:min-h-[calc(100dvh-120px)] wide:-mx-7">
      <StockReviewArchiveSidebar kind={kind} index={index} current={edition?.key ?? null} />

      <div className="min-w-0 flex-1 pb-6 lg:flex lg:flex-col lg:items-center lg:px-10 lg:pb-12 lg:pt-8">
        {/* 手机顶栏：观澜 logo + 日报/周报/月报切换 + 本期目录 */}
        <PhoneBar
          leading={
            <Link to="/" aria-label={`${SITE.name} 首页`} className="flex h-11 items-center pl-2.5 pr-1.5 text-ink">
              <Wordmark size={18} />
            </Link>
          }
          center={<StockReviewKindSwitch kind={kind} phone />}
          actions={
            outline.length > 0 && (
              <BarButton label="本期目录" onClick={() => setOutlineOpen(true)}>
                <IconList size={21} />
              </BarButton>
            )
          }
        />

        {/* 窄桌面（lg ~ side）顶栏：日报/周报/月报切换 + 本期目录 */}
        <div className="mb-3 hidden w-full max-w-[1160px] items-center justify-between gap-4 lg:flex side:hidden">
          <StockReviewKindSwitch kind={kind} phone layoutId="stock-review-kind-narrow" />
          {outline.length > 0 && (
            <button
              type="button"
              onClick={() => setOutlineOpen(true)}
              className="inline-flex h-9 items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3 text-ui-label font-medium text-ink-3 transition-colors hover:bg-bg-sunk hover:text-ink"
            >
              <IconList size={16} /> 本期目录
            </button>
          )}
        </div>

        {/* 窄屏近期期数快捷切换条 */}
        {recentChips.length > 0 && (
          <nav
            aria-label={`近期股市复盘${kindCn}`}
            className="scrollbar-none mb-3 flex w-full max-w-[1160px] gap-1.5 overflow-x-auto pb-1 pt-1 side:hidden"
          >
            {recentChips.map((item) => {
              const on = item.key === edition?.key;
              return (
                <IntentLink
                  key={item.key}
                  to={item.to}
                  aria-current={on ? "page" : undefined}
                  className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-ui-caption-lg transition-colors ${
                    on
                      ? "border-ink bg-ink font-semibold text-bg"
                      : "border-line-strong bg-surface text-ink-2 hover:text-ink"
                  }`}
                >
                  <span>{formatChipLabel(kind, item.key, today)}</span>
                  <span className={`font-mono text-ui-micro-8 ${on ? "opacity-80" : item.xwlbDivergenceScore >= 0 ? "text-hot" : "text-ok"}`}>
                    {formatSigned(item.xwlbDivergenceScore)}
                  </span>
                </IntentLink>
              );
            })}
          </nav>
        )}

        {outline.length > 0 && (
          <OutlineSheet title="本期目录" open={outlineOpen} onClose={() => setOutlineOpen(false)} outline={outline} />
        )}

        <div className="w-full lg:max-w-[1160px]">
          {errMsg && (
            <div role="alert" className="mb-4 flex items-center justify-between gap-2 rounded-control border border-hot bg-hot-soft px-3.5 py-2.5 text-ui-caption-lg text-hot">
              <span>{errMsg}</span>
              <button type="button" onClick={() => setErrMsg(null)} className="text-ui-caption underline">关闭</button>
            </div>
          )}

          {!edition ? (
            <div className="rounded-card border border-line bg-surface p-8 text-center">
              <EmptyState title={`暂未出刊《股市复盘 · ${kindCn}》`}>
                {EMPTY_DESC[kind]}
              </EmptyState>
              {admin.isAdmin && (
                <button
                  type="button"
                  disabled={regenerating}
                  onClick={() => { void handleRegenerate(defaultGenerateKey); }}
                  className="mt-4 rounded-control bg-accent px-4 py-2 text-ui-label font-semibold text-accent-contrast transition-colors hover:bg-accent-ink disabled:opacity-50"
                >
                  {regenerating ? "AI 撰稿中…" : `立即生成 ${defaultGenerateKey} 首期${kindCn}`}
                </button>
              )}
            </div>
          ) : (
            <article className="@container [overflow-wrap:anywhere]">
              {/* ── 报头与报眼（对标 AI 日报 Masthead） ── */}
              <header className="pt-2 lg:pt-0">
                <div className="flex flex-wrap items-center justify-between gap-2 text-ui-caption text-ink-4">
                  <span className="num">
                    {formatEditionTopDate(kind, edition.key, edition.periodStart, edition.periodEnd)}
                  </span>
                  <span className="hidden tracking-[0.28em] @[640px]:inline">跨日脉络 · 股市风向 · 联播偏离 · 三周期推演</span>
                  <div className="flex items-center gap-2.5">
                    <span>{EDITION_CADENCE[kind]}</span>
                    {admin.isAdmin && (
                      <button
                        type="button"
                        disabled={regenerating}
                        onClick={() => { void handleRegenerate(edition.key); }}
                        className="rounded-control bg-accent px-2.5 py-1 text-ui-caption-sm font-semibold text-accent-contrast transition-colors hover:bg-accent-ink disabled:opacity-50"
                      >
                        {regenerating ? "重算中…" : "重新生成本期"}
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex items-stretch justify-between gap-5 py-6 @[880px]:gap-10 @[880px]:py-8">
                  <div className="flex min-w-0 flex-col justify-center">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h1
                        id="report-start"
                        data-page-title=""
                        className="scroll-mt-[calc(var(--bar-h)+1.5rem)] flex items-baseline gap-1 font-black tracking-[-0.04em] text-ui-display-4 leading-none @[520px]:text-ui-display-6 @[880px]:text-ui-display-8"
                      >
                        <span className="text-accent">股市</span>
                        <span className="text-ink">复盘</span>
                      </h1>
                      <span className="inline-flex items-center rounded-full border border-accent/30 bg-accent-soft px-3 py-1 text-ui-label font-bold tracking-[0.16em] text-accent">
                        {kindCn}
                      </span>
                    </div>
                    <p className="mt-3 text-ui-caption-md tracking-[0.28em] text-ink-4 @[880px]:mt-4 @[880px]:text-ui-caption-lg">
                      {EDITION_ENGLISH[kind]}
                    </p>
                  </div>

                  {/* 报眼 */}
                  {eye && (
                    <div className="flex shrink-0 items-stretch well rounded-panel">
                      <div className="flex w-[112px] flex-col items-center justify-center px-2 py-3 text-center @[880px]:w-[150px] @[880px]:py-4">
                        <span className="text-ui-caption-sm tracking-[0.2em] text-ink-4">第 {edition.issueNumber} 期</span>
                        <Halftone
                          seed={`stock-${kind}-${edition.key}`}
                          className="num mt-2 whitespace-nowrap text-ui-display-5 font-black leading-[0.95] tracking-[-0.04em] text-ink @[880px]:text-ui-display-9"
                        >
                          {eye.figure}
                        </Halftone>
                        <span className="mt-2 text-ui-caption-md text-ink-2">{eye.top}</span>
                        {eye.bottom && <span className="text-ui-caption-md text-ink-4">{eye.bottom}</span>}
                      </div>
                      <PeriodIssueDots
                        kind={kind}
                        currentKey={edition.key}
                        index={index}
                        className="hidden w-[184px] border-l border-line px-4 py-3.5 @[760px]:block @[880px]:w-[210px]"
                      />
                    </div>
                  )}
                </div>

                {/* 核心指标数据带 */}
                <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2 border-y border-line-strong py-3">
                  {kind === "daily" && edition.dailySnapshot && (
                    <>
                      {edition.dailySnapshot.indices.slice(0, 3).map((idx) => (
                        <span key={idx.key} className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
                          <span className="text-ui-caption text-ink-4">{idx.short}</span>
                          <span className="num text-ui-body-lg font-bold text-ink">{idx.value}</span>
                          <span className={`num text-ui-caption font-semibold ${idx.change > 0 ? "text-hot" : idx.change < 0 ? "text-ok" : "text-ink-4"}`}>
                            {idx.change > 0 ? "+" : ""}{idx.change.toFixed(2)}%
                          </span>
                        </span>
                      ))}
                      {edition.dailySnapshot.sentiment && (
                        <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap text-ui-caption">
                          <span className="text-ink-4">涨停/跌停</span>
                          <strong className="num text-ui-body font-bold text-hot">{edition.dailySnapshot.sentiment.ztCount}</strong>
                          <span className="text-ink-4">/</span>
                          <strong className="num text-ui-body font-bold text-ok">{edition.dailySnapshot.sentiment.dtCount}</strong>
                        </span>
                      )}
                    </>
                  )}

                  {isPeriod && edition.periodSnapshot && (
                    <>
                      <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap text-ui-caption">
                        <span className="text-ink-4">涵盖复盘</span>
                        <strong className="num text-ui-body-lg font-bold text-ink">{edition.periodSnapshot.coveredDays}</strong>
                        <span className="text-ink-4">个交易日</span>
                      </span>
                      {edition.periodSnapshot.avgZtCount !== null && (
                        <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap text-ui-caption">
                          <span className="text-ink-4">日均涨停/跌停</span>
                          <strong className="num text-ui-body font-bold text-hot">{edition.periodSnapshot.avgZtCount}</strong>
                          <span className="text-ink-4">/</span>
                          <strong className="num text-ui-body font-bold text-ok">{edition.periodSnapshot.avgDtCount ?? 0}</strong>
                        </span>
                      )}
                    </>
                  )}

                  <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap text-ui-caption">
                    <span className="text-ink-4">风向</span>
                    <strong className="text-ui-body-sm font-bold text-ink">{edition.windDirection}</strong>
                    <span className="num text-ink-4">({edition.riskAppetiteScore})</span>
                  </span>
                  <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap text-ui-caption">
                    <span className="text-ink-4">联播偏离</span>
                    <strong className={`num text-ui-body font-black ${edition.xwlbDivergenceScore > 0 ? "text-hot" : edition.xwlbDivergenceScore < 0 ? "text-ok" : "text-amber-ink"}`}>
                      {edition.xwlbDivergenceDirection} {formatSigned(edition.xwlbDivergenceScore)}
                    </strong>
                  </span>
                  <span className="ml-auto whitespace-nowrap text-ui-caption text-ink-4">
                    约 {readingMinutes} 分钟读完
                  </span>
                </div>
              </header>

              {/* ── 头版（FrontPage） ── */}
              <section aria-label="头版" className="grid border-b border-line @[880px]:grid-cols-[minmax(0,1fr)_310px] @[1040px]:grid-cols-[minmax(0,1fr)_350px]">
                <div className="flex min-w-0 flex-col py-7 @[880px]:border-r @[880px]:border-line @[880px]:py-10 @[880px]:pr-10">
                  <div className="flex flex-wrap items-center gap-2">
                    <Kicker>头版定调</Kicker>
                    <Badge tone={windTone(edition.windDirection)}>风向：{edition.windDirection}</Badge>
                    <Badge tone={divergenceTone(edition.xwlbDivergenceDirection)}>
                      联播：{edition.xwlbDivergenceDirection} ({formatSigned(edition.xwlbDivergenceScore)})
                    </Badge>
                  </div>
                  <h2 className="mt-4 text-ui-title-5 font-black leading-[1.28] tracking-[-0.03em] text-ink [text-wrap:balance] @[520px]:text-ui-display-3 @[1040px]:text-ui-display-5 @[1040px]:leading-[1.22]">
                    {edition.title}
                  </h2>
                  {edition.content.subtitle && (
                    <p className="mt-3 text-ui-body-plus font-medium text-accent">
                      {edition.content.subtitle}
                    </p>
                  )}
                  <p className="mt-5 text-ui-body-xl leading-[1.9] text-ink-2 @[560px]:text-justify @[880px]:text-ui-subheading">
                    {edition.leadParagraph}
                  </p>

                  {edition.content.styleVerdict && (edition.content.styleVerdict.headline || edition.content.styleVerdict.taboo) && (
                    <div className="mt-5 grid grid-cols-1 gap-2.5 rounded-panel border border-line-strong bg-surface p-3.5 @[640px]:grid-cols-2">
                      {edition.content.styleVerdict.headline && (
                        <div className="flex items-start gap-2.5">
                          <Badge tone="accent" className="mt-0.5 shrink-0">风格定调</Badge>
                          <span className="text-ui-body-sm font-semibold leading-[1.6] text-ink">
                            {edition.content.styleVerdict.headline}
                          </span>
                        </div>
                      )}
                      {edition.content.styleVerdict.taboo && (
                        <div className="flex items-start gap-2.5">
                          <Badge tone="ok" className="mt-0.5 shrink-0">操作禁忌</Badge>
                          <span className="text-ui-body-sm font-semibold leading-[1.6] text-ok">
                            {edition.content.styleVerdict.taboo}
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {edition.content.xwlbDivergence.summary && (
                    <div className="mt-6 rounded-panel border border-line bg-well px-4 py-3.5 text-ui-body leading-[1.75] text-ink-2">
                      <span className="mr-2 font-semibold text-accent">联播对照一句话</span>
                      {edition.content.xwlbDivergence.summary}
                    </div>
                  )}
                </div>

                {/* 右栏：本期看点 + 本期版面 */}
                <aside className="min-w-0 border-t border-line py-7 @[880px]:border-t-0 @[880px]:py-10 @[880px]:pl-8">
                  {edition.content.highlights.length > 0 && (
                    <>
                      <Kicker>{kind === "daily" ? "今日看点" : kind === "weekly" ? "本周看点" : "本月看点"}</Kicker>
                      <ol className="mt-2">
                        {edition.content.highlights.map((h, i) => (
                          <li key={i}>
                            <a
                              href={`#${h.anchor || "s-wind"}`}
                              className="group flex gap-3.5 border-b border-line py-4"
                            >
                              <span className="num w-6 shrink-0 text-ui-title-2 font-black leading-[0.95] tracking-[-0.03em] text-accent">
                                {i + 1}
                              </span>
                              <span className="min-w-0">
                                <span className="flex flex-wrap items-center gap-1.5">
                                  <Badge tone="neutral">{h.tag}</Badge>
                                </span>
                                <span className="mt-1.5 block text-ui-body font-bold leading-[1.5] text-ink transition-colors group-hover:text-accent">
                                  {h.title}
                                </span>
                                {h.summary && (
                                  <span className="mt-1 block text-ui-label leading-[1.65] text-ink-3">
                                    {h.summary}
                                  </span>
                                )}
                              </span>
                            </a>
                          </li>
                        ))}
                      </ol>
                    </>
                  )}

                  <nav aria-label="本期版面" className="mt-7">
                    <Kicker>本期版面</Kicker>
                    <ol className="mt-3">
                      {[
                        { id: "s-crossday", label: isPeriod ? "周期脉络与预判验证" : "跨日关联与脉络追踪", note: `${edition.content.crossDay.themeTrajectories.length} 主线` },
                        { id: "s-wind", label: "股市风向与盘面剖析", note: edition.windDirection },
                        { id: "s-divergence", label: "新闻联播偏离度分析", note: formatSigned(edition.xwlbDivergenceScore) },
                        { id: "s-horizons", label: "短 · 中 · 长三周期策略", note: "3 周期" },
                        { id: "s-events", label: "核心要闻与重点标的", note: `${edition.content.keyEvents.length} 要闻` },
                      ].map((p, i) => (
                        <li key={p.id}>
                          <a href={`#${p.id}`} className="group flex items-baseline gap-2 py-1.5 text-ui-label-lg">
                            <span className="num w-7 shrink-0 text-ui-body-sm font-bold text-ink">{pad(i + 1)}</span>
                            <span className="min-w-0 flex-1 truncate text-ink-2 transition-colors group-hover:text-accent">{p.label}</span>
                            <span className="num shrink-0 text-ui-caption text-ink-4">{p.note}</span>
                          </a>
                        </li>
                      ))}
                    </ol>
                  </nav>
                </aside>
              </section>

              {/* ── 01 版：跨日/周期脉络与预判验证 ── */}
              <SectionBlock
                id="s-crossday"
                no={1}
                label={isPeriod ? "周期脉络与预判验证" : "跨日关联与脉络追踪"}
                kicker={
                  isPeriod && edition.periodStart && edition.periodEnd
                    ? `覆盖 ${edition.periodStart} ~ ${edition.periodEnd} 共 ${coveredDailies.length} 期日报`
                    : edition.content.crossDay.prevDate
                      ? `衔接 ${edition.content.crossDay.prevDate} 及近 7 日主线`
                      : "初始脉络基线"
                }
              >
                {edition.content.crossDay.summary && (
                  <p className="border-b border-line py-5 text-ui-body-plus leading-[1.9] text-ink-2 @[560px]:text-justify">
                    <span className="mr-2 font-semibold text-accent">{isPeriod ? "周期总述" : "跨日总述"}</span>
                    {edition.content.crossDay.summary}
                  </p>
                )}

                {isPeriod && coveredDailies.length > 0 && (
                  <div className="mt-5 rounded-panel border border-line bg-surface p-4">
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <Kicker>本期涵盖逐日复盘（点击直达当日完整日报）</Kicker>
                      <span className="num text-ui-caption text-ink-4">{coveredDailies.length} 期</span>
                    </div>
                    <div className="grid grid-cols-1 gap-2.5 @[680px]:grid-cols-2 @[1040px]:grid-cols-3">
                      {coveredDailies.map((d) => (
                        <IntentLink
                          key={d.date}
                          to={`/stock/daily/${d.date}`}
                          className="group rounded-tile border border-line-soft bg-well p-3 transition-colors hover:border-line-strong"
                        >
                          <div className="flex items-center justify-between gap-2 text-ui-caption">
                            <span className="num font-semibold text-ink">{d.date}</span>
                            <span className="flex items-center gap-1.5 font-mono">
                              <span className="text-ink-4">{d.windDirection}</span>
                              <span className={d.xwlbDivergenceScore > 0 ? "text-hot" : d.xwlbDivergenceScore < 0 ? "text-ok" : "text-amber-ink"}>
                                {formatSigned(d.xwlbDivergenceScore)}
                              </span>
                            </span>
                          </div>
                          <p className="mt-1.5 line-clamp-2 text-ui-label font-medium leading-[1.55] text-ink-2 transition-colors group-hover:text-accent">
                            {d.title}
                          </p>
                        </IntentLink>
                      ))}
                    </div>
                  </div>
                )}

                <div className="mt-6 grid grid-cols-1 gap-6 @[880px]:grid-cols-2">
                  <div>
                    <div className="mb-3 flex items-center justify-between">
                      <Kicker>前期预判复盘验证</Kicker>
                      <span className="text-ui-caption text-ink-4">对照历史复盘检验逻辑闭环</span>
                    </div>
                    {edition.content.crossDay.prevChecks.length === 0 ? (
                      <p className="rounded-panel border border-line bg-surface p-4 text-ui-body-sm text-ink-4">
                        暂无更早期预判记录，下期起将自动回溯验证本期研判。
                      </p>
                    ) : (
                      <div className="space-y-3">
                        {edition.content.crossDay.prevChecks.map((chk, idx) => (
                          <div key={idx} className="rounded-panel border border-line bg-surface p-4">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              {dailyDatesSet.has(chk.date) ? (
                                <IntentLink to={`/stock/daily/${chk.date}`} className="font-mono text-ui-caption-lg font-semibold text-accent hover:text-accent-ink">
                                  回看 {chk.date} 日报 ↗
                                </IntentLink>
                              ) : (
                                <span className="font-mono text-ui-caption-lg text-ink-3">{chk.date} 前情</span>
                              )}
                              <Badge tone={predictionTone(chk.status)}>{chk.status}</Badge>
                            </div>
                            <div className="mt-2.5 text-ui-body leading-[1.7] text-ink">
                              <span className="font-semibold text-ink-3">原预判：</span>
                              {chk.prediction}
                            </div>
                            <div className="mt-1.5 text-ui-body leading-[1.7] text-ink-2">
                              <span className="font-semibold text-ink-3">{isPeriod ? "后续实况：" : "今日实况："}</span>
                              {chk.actual}
                            </div>
                            {chk.comment && (
                              <div className="mt-2 border-t border-line-soft pt-2 text-ui-label leading-[1.65] text-ink-3">
                                复盘启示：{chk.comment}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <div className="mb-3 flex items-center justify-between">
                      <Kicker>核心主线演进轨迹</Kicker>
                      <span className="text-ui-caption text-ink-4">新启动 → 加速 → 分歧 → 退潮</span>
                    </div>
                    <div className="space-y-3">
                      {edition.content.crossDay.themeTrajectories.map((tr, idx) => (
                        <div key={idx} className="rounded-panel border border-line bg-surface p-4">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              {tr.sectorSlug ? (
                                <IntentLink
                                  to={`/stock/sectors?window=7d&slug=${encodeURIComponent(tr.sectorSlug)}`}
                                  className="text-ui-body-lg font-bold text-ink hover:text-accent"
                                >
                                  {tr.theme} ↗
                                </IntentLink>
                              ) : (
                                <span className="text-ui-body-lg font-bold text-ink">{tr.theme}</span>
                              )}
                              <Badge tone={stageTone(tr.stage)}>{tr.stage}</Badge>
                            </div>
                            <span className="num text-ui-caption-lg text-ink-4">持续 {tr.streakDays} 日</span>
                          </div>
                          <p className="mt-2 text-ui-body leading-[1.75] text-ink-2">{tr.evolution}</p>
                          {tr.linkedDates.length > 0 && (
                            <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-ui-caption">
                              <span className="text-ink-4">关联日期：</span>
                              {tr.linkedDates.map((d) =>
                                dailyDatesSet.has(d) ? (
                                  <IntentLink
                                    key={d}
                                    to={`/stock/daily/${d}`}
                                    className="rounded-mark bg-accent-soft px-1.5 py-0.5 font-mono text-accent hover:text-accent-ink"
                                  >
                                    {d.slice(5)}
                                  </IntentLink>
                                ) : (
                                  <span key={d} className="rounded-mark bg-well px-1.5 py-0.5 font-mono text-ink-4">
                                    {d.slice(5)}
                                  </span>
                                ),
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </SectionBlock>

              {/* ── 02 版：股市风向与盘面深度剖析 ── */}
              <SectionBlock
                id="s-wind"
                no={2}
                label="股市风向与盘面剖析"
                kicker={`资金风格：${edition.content.marketWind.capitalStyle || "结构轮动"}`}
              >
                <div className="mt-6 space-y-5">
                  <RiskAppetiteGauge
                    score={edition.riskAppetiteScore}
                    direction={edition.windDirection}
                    capitalStyle={edition.content.marketWind.capitalStyle}
                  />

                  {kind === "daily" && edition.content.marketWind.intradayEvolution.length > 0 && (
                    <div className="rounded-panel border border-line bg-surface p-4">
                      <div className="mb-3 flex items-center justify-between">
                        <span className="text-ui-label font-semibold text-ink-2">日内 4 时段情绪与主线演变</span>
                        <MoreLink to={`/stock?date=${edition.key}`}>查看完整时段筛选</MoreLink>
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 @[680px]:grid-cols-2 @[1040px]:grid-cols-4">
                        {edition.content.marketWind.intradayEvolution.map((pt) => (
                          <IntentLink
                            key={pt.slot}
                            to={`/stock?date=${edition.key}&slot=${pt.slot}`}
                            className="rounded-tile border border-line-soft bg-well p-3 transition-colors hover:border-line-strong"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-ui-label font-semibold text-ink-3">{SLOT_LABELS[pt.slot]}</span>
                              <Badge tone={pt.mood === "偏多" ? "hot" : pt.mood === "偏空" ? "ok" : "amber"}>
                                {pt.mood}
                              </Badge>
                            </div>
                            <p className="mt-2 line-clamp-3 text-ui-label leading-[1.65] text-ink-2">{pt.summary}</p>
                          </IntentLink>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-6 @[880px]:grid-cols-[minmax(0,1.45fr)_minmax(280px,1fr)]">
                    <div className="space-y-4">
                      {edition.content.marketWind.summary && (
                        <p className="text-ui-subheading-sm font-bold leading-snug text-ink">
                          {edition.content.marketWind.summary}
                        </p>
                      )}
                      {edition.content.marketWind.analysis
                        .split(/\n+/)
                        .map((para) => para.trim())
                        .filter(Boolean)
                        .map((para, i) => (
                          <p key={i} className="text-ui-body leading-[1.9] text-ink-2 @[560px]:text-justify">
                            {para}
                          </p>
                        ))}
                    </div>

                    <div className="space-y-4">
                      {edition.content.marketWind.capitalDrivers.length > 0 && (
                        <div className="rounded-panel border border-line bg-surface p-4">
                          <Kicker>主力资金核心动向</Kicker>
                          <ul className="mt-2.5 space-y-2 text-ui-body leading-[1.75] text-ink-2">
                            {edition.content.marketWind.capitalDrivers.map((d, i) => (
                              <li key={i} className="flex gap-2">
                                <span className="mt-[10px] size-1.5 shrink-0 rounded-full bg-hot" aria-hidden="true" />
                                <span>{d}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {edition.content.marketWind.riskAlerts.length > 0 && (
                        <div className="rounded-panel border border-line bg-surface p-4">
                          <Kicker>盘面风险提示</Kicker>
                          <ul className="mt-2.5 space-y-2 text-ui-body leading-[1.75] text-ink-2">
                            {edition.content.marketWind.riskAlerts.map((r, i) => (
                              <li key={i} className="flex gap-2">
                                <span className="mt-[10px] size-1.5 shrink-0 rounded-full bg-ok" aria-hidden="true" />
                                <span>{r}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  </div>

                  {edition.content.marketWind.shortTermMicro && (
                    <div className="rounded-panel border border-line bg-surface p-4 @[640px]:p-5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Kicker>短线微观生态与题材层级</Kicker>
                        {kind === "daily" && edition.dailySnapshot?.sentiment?.ladder && edition.dailySnapshot.sentiment.ladder.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            {edition.dailySnapshot.sentiment.ladder.slice(0, 5).map((l) => (
                              <Badge key={l.days} tone={l.days >= 4 ? "hot" : "neutral"}>
                                {l.days}板 · {l.count}家
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="mt-3 grid grid-cols-1 gap-4 @[760px]:grid-cols-2">
                        {edition.content.marketWind.shortTermMicro.ladderSummary && (
                          <div className="rounded-tile border border-line-soft bg-well p-3.5">
                            <div className="text-ui-caption font-semibold text-ink-3">梯队高度与卡位博弈</div>
                            <p className="mt-1.5 text-ui-body-sm leading-[1.75] text-ink-2">
                              {edition.content.marketWind.shortTermMicro.ladderSummary}
                            </p>
                          </div>
                        )}
                        {edition.content.marketWind.shortTermMicro.mainVsBranch && (
                          <div className="rounded-tile border border-line-soft bg-well p-3.5">
                            <div className="text-ui-caption font-semibold text-ink-3">主线 vs 伴生支线定性</div>
                            <p className="mt-1.5 text-ui-body-sm leading-[1.75] text-ink-2">
                              {edition.content.marketWind.shortTermMicro.mainVsBranch}
                            </p>
                          </div>
                        )}
                      </div>

                      {edition.content.marketWind.shortTermMicro.highTargets.length > 0 && (
                        <div className="mt-4 grid grid-cols-1 gap-2.5 @[680px]:grid-cols-2 @[1040px]:grid-cols-3">
                          {edition.content.marketWind.shortTermMicro.highTargets.map((t, i) => (
                            <div key={`${t.name}-${i}`} className="rounded-tile border border-line-soft bg-well px-3.5 py-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-ui-body-sm font-bold text-ink">
                                  {t.name}
                                  {t.code ? <span className="ml-1 font-mono text-ui-caption font-normal text-ink-4">{t.code}</span> : null}
                                </span>
                                {t.status && <Badge tone="amber">{t.status}</Badge>}
                              </div>
                              {t.note && <p className="mt-1 text-ui-caption leading-[1.6] text-ink-3">{t.note}</p>}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </SectionBlock>

              {/* ── 03 版：新闻联播偏离度分析 ── */}
              <SectionBlock
                id="s-divergence"
                no={3}
                label="新闻联播偏离度分析"
                kicker={`正向共振 vs 反向背离 · 量化得分 ${formatSigned(edition.xwlbDivergenceScore)}`}
              >
                <div className="mt-6 space-y-5">
                  <DivergenceBipolarBar
                    score={edition.xwlbDivergenceScore}
                    direction={edition.xwlbDivergenceDirection}
                    xwlbMood={edition.content.xwlbDivergence.xwlbMood}
                    marketMood={edition.content.xwlbDivergence.marketMood}
                  />

                  <DivergenceTrendChart trend={trend} currentKey={edition.key} />

                  <div className="grid grid-cols-1 gap-4 @[760px]:grid-cols-2">
                    <div className="rounded-panel border border-line bg-surface p-5">
                      <Kicker>偏离度深度归因</Kicker>
                      <p className="mt-3 text-ui-body leading-[1.85] text-ink-2 @[560px]:text-justify">
                        {edition.content.xwlbDivergence.attribution}
                      </p>
                    </div>
                    <div className="rounded-panel border border-line bg-surface p-5">
                      <Kicker>预期差与交易启示</Kicker>
                      <p className="mt-3 text-ui-body leading-[1.85] text-ink-2 @[560px]:text-justify">
                        {edition.content.xwlbDivergence.expectationGap}
                      </p>
                      <div className="mt-4 border-t border-line-soft pt-3">
                        <MoreLink to={kind === "daily" ? `/stock/xwlb?date=${edition.key}` : "/stock/xwlb"}>
                          查看《新闻联播》逐条原文与板块映射
                        </MoreLink>
                      </div>
                    </div>
                  </div>

                  {edition.content.xwlbDivergence.sectorMatrix.length > 0 && (
                    <div className="overflow-hidden rounded-panel border border-line bg-surface">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line-soft px-4 py-3">
                        <span className="text-ui-body font-semibold text-ink">联播主线 × 实盘响应对照矩阵</span>
                        <span className="text-ui-caption text-ink-4">点击板块直达新闻联播原文证据与热度追踪</span>
                      </div>
                      <div className="divide-y divide-line-soft">
                        {edition.content.xwlbDivergence.sectorMatrix.map((row) => (
                          <div
                            key={row.sector}
                            className="grid grid-cols-1 gap-2 px-4 py-3.5 @[760px]:grid-cols-[140px_190px_190px_100px_minmax(0,1fr)] @[760px]:items-center"
                          >
                            <div className="text-ui-body font-semibold text-ink">
                              {row.sectorSlug ? (
                                <IntentLink
                                  to={`/stock/sectors?window=${kind === "monthly" ? "30d" : "7d"}&slug=${encodeURIComponent(row.sectorSlug)}`}
                                  className="hover:text-accent"
                                >
                                  {row.sector} ↗
                                </IntentLink>
                              ) : (
                                row.sector
                              )}
                            </div>
                            <div className="text-ui-body-sm text-ink-3">{row.xwlbSignal}</div>
                            <div className="font-mono text-ui-body-sm">
                              {row.changePct !== null ? (
                                <span className={row.changePct >= 0 ? "text-hot" : "text-ok"}>
                                  {row.changePct >= 0 ? "+" : ""}{row.changePct.toFixed(2)}%
                                </span>
                              ) : null}
                              {row.changePct !== null && row.mainNetYi !== null ? <span className="text-ink-4"> · </span> : null}
                              {row.mainNetYi !== null ? (
                                <span className={row.mainNetYi >= 0 ? "font-semibold text-hot" : "text-ok"}>
                                  主力{row.mainNetYi >= 0 ? "+" : ""}{row.mainNetYi.toFixed(2)}亿
                                </span>
                              ) : row.changePct === null ? (
                                <span className="text-ink-4">{row.marketAction}</span>
                              ) : null}
                            </div>
                            <div>
                              <Badge tone={divergenceTone(row.status)}>{row.status}</Badge>
                            </div>
                            <div className="text-ui-body-sm leading-[1.65] text-ink-2">{row.reason}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </SectionBlock>

              {/* ── 04 版：短 · 中 · 长三周期策略推演 ── */}
              <SectionBlock
                id="s-horizons"
                no={4}
                label="短 · 中 · 长三周期策略推演"
                kicker="情绪博弈 · 景气验证 · 宏观格局"
              >
                <div className="mt-6 grid grid-cols-1 gap-4 @[900px]:grid-cols-3">
                  <HorizonCard badge="短期 · 战术博弈" tone="hot" data={edition.content.horizons.shortTerm} />
                  <HorizonCard badge="中期 · 景气配置" tone="accent" data={edition.content.horizons.mediumTerm} />
                  <HorizonCard badge="长期 · 产业格局" tone="amber" data={edition.content.horizons.longTerm} />
                </div>
              </SectionBlock>

              {/* ── 05 版：核心要闻与重点标的 ── */}
              <SectionBlock
                id="s-events"
                no={5}
                label="核心要闻与重点标的"
                kicker={`收录 ${edition.content.keyEvents.length} 条关键催化 · ${relatedStocks.length} 只重点标的`}
              >
                {edition.content.keyEvents.length > 0 && (
                  <div className="mt-4 grid grid-cols-1 border-b border-line @[760px]:grid-cols-2">
                    {edition.content.keyEvents.map((ev, idx) => (
                      <article
                        key={idx}
                        className={`flex flex-col border-b border-line py-5 ${
                          idx % 2 === 0
                            ? "@[760px]:pr-8"
                            : "@[760px]:border-l @[760px]:border-line @[760px]:pl-8"
                        }`}
                      >
                        <div className="flex flex-wrap items-center gap-2 text-ui-caption text-ink-3">
                          <Badge tone={ev.level === "A" ? "hot" : "amber"}>{ev.level} 级</Badge>
                          {ev.time && <span className="num text-ink-4">{ev.time}</span>}
                          {ev.followUpDate && (
                            dailyDatesSet.has(ev.followUpDate) ? (
                              <IntentLink to={`/stock/daily/${ev.followUpDate}`}>
                                <Badge tone="accent">跟进 {monthDay(ev.followUpDate)} ↗</Badge>
                              </IntentLink>
                            ) : (
                              <Badge tone="accent">跟进 {monthDay(ev.followUpDate)}</Badge>
                            )
                          )}
                        </div>
                        <h3 className="mt-2.5 text-ui-heading-md font-bold leading-[1.45] tracking-[-0.01em] text-ink @[880px]:text-ui-heading">{ev.title}</h3>
                        <p className="mt-2 text-ui-body leading-[1.85] text-ink-2">{ev.impact}</p>
                        {ev.sectors.length > 0 && (
                          <div className="mt-3 flex flex-wrap gap-1.5">
                            {ev.sectors.map((s) => (
                              <Badge key={s} tone="neutral">{s}</Badge>
                            ))}
                          </div>
                        )}
                      </article>
                    ))}
                  </div>
                )}

                {relatedStocks.length > 0 && (
                  <div className="mt-6">
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <Kicker>{isPeriod ? "本期高频重点关注标的（实时行情联动）" : "当日重点关注标的（实时行情联动）"}</Kicker>
                      <MoreLink to={kind === "daily" ? `/stock?date=${edition.key}` : "/stock"}>
                        进入投资洞察筛选全部标的
                      </MoreLink>
                    </div>
                    <div className="grid grid-cols-1 gap-3 @[880px]:grid-cols-2">
                      {relatedStocks.slice(0, 6).map((st) => (
                        <StockCard key={st.code} stock={st} quote={quotes[st.code]} />
                      ))}
                    </div>
                  </div>
                )}
              </SectionBlock>

              {/* ── 前后期导航 ── */}
              <nav aria-label={`前后股市复盘${kindCn}`} className="mt-14 grid grid-cols-2 border-y border-line-strong">
                {edition.prevKey ? (
                  <IntentLink to={`${STOCK_REVIEW_KIND_PATHS[kind]}/${edition.prevKey}`} className="group flex min-w-0 flex-col py-6 pr-5 @[880px]:pr-10">
                    <span className="inline-flex items-center gap-1 text-ui-caption text-ink-4">
                      <IconArrowLeft size={13} /> {formatNeighborLabel(kind, edition.prevKey, "prev")}
                    </span>
                    <span className="mt-2 line-clamp-2 text-ui-body-lg font-bold leading-snug text-ink transition-colors group-hover:text-accent">
                      {prevNav?.title ?? `股市复盘${kindCn} · ${edition.prevKey}`}
                    </span>
                  </IntentLink>
                ) : (
                  <span />
                )}
                {edition.nextKey ? (
                  <IntentLink to={`${STOCK_REVIEW_KIND_PATHS[kind]}/${edition.nextKey}`} className="group flex min-w-0 flex-col items-end border-l border-line py-6 pl-5 text-right @[880px]:pl-10">
                    <span className="inline-flex items-center gap-1 text-ui-caption text-ink-4">
                      {formatNeighborLabel(kind, edition.nextKey, "next")} <IconArrowRight size={13} />
                    </span>
                    <span className="mt-2 line-clamp-2 text-ui-body-lg font-bold leading-snug text-ink transition-colors group-hover:text-accent">
                      {nextNav?.title ?? `股市复盘${kindCn} · ${edition.nextKey}`}
                    </span>
                  </IntentLink>
                ) : (
                  <span className="border-l border-line" />
                )}
              </nav>

              <footer className="py-8 text-center">
                <div className="text-ui-label font-semibold tracking-[0.6em] text-ink-4">（本期完）</div>
                <p className="mt-2.5 text-ui-caption text-ink-4">
                  股市复盘 · {kindCn} 第 {edition.issueNumber} 期 · 依据实盘指数、主力资金、财联社电报与央视《新闻联播》自动量化对照生成
                </p>
              </footer>
            </article>
          )}
        </div>
      </div>
    </div>
  );
}
