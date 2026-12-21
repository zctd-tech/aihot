import { useEffect, useMemo, useState } from "react";
import { isoWeekLabel, isoWeekRange } from "@aihot/contracts/time";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { Badge } from "@aihot/web/components/ui/Badge";
import { PillTabs } from "@aihot/web/components/ui/Tabs";
import { IconChevronRight } from "@aihot/web/components/icons";
import { weekdayShort } from "@aihot/web/lib/format";
import type {
  DivergenceDirection,
  PredictionStatus,
  SectorDivergenceStatus,
  StockReviewKind,
  ThemeStage,
  WindDirection,
} from "../api";

const pad = (n: number) => String(n).padStart(2, "0");

export const STOCK_REVIEW_KINDS: StockReviewKind[] = ["daily", "weekly", "monthly"];
export const STOCK_REVIEW_KIND_LABELS: Record<StockReviewKind, string> = {
  daily: "日报",
  weekly: "周报",
  monthly: "月报",
};
export const STOCK_REVIEW_KIND_PATHS: Record<StockReviewKind, string> = {
  daily: "/stock/daily",
  weekly: "/stock/weekly",
  monthly: "/stock/monthly",
};

export interface StockReviewArchiveEntry {
  key: string;
  to: string;
  issueNumber: number;
  title: string;
  windDirection: WindDirection;
  riskAppetiteScore: number;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
  periodStart?: string;
  periodEnd?: string;
  coveredDays?: number;
}

export interface TrendChartItem {
  key: string;
  label: string;
  to: string;
  issueNumber: number;
  windDirection: WindDirection;
  xwlbDivergenceDirection: DivergenceDirection;
  xwlbDivergenceScore: number;
}

export function windTone(dir: WindDirection): "hot" | "amber" | "ok" | "accent" | "neutral" {
  if (dir === "进攻偏多") return "hot";
  if (dir === "结构轮动") return "accent";
  if (dir === "震荡整理") return "amber";
  if (dir === "防御偏空") return "ok";
  return "ok";
}

export function divergenceTone(dir: DivergenceDirection | SectorDivergenceStatus): "hot" | "amber" | "ok" | "accent" | "neutral" {
  if (dir === "正向共振" || dir === "正向超预期") return "hot";
  if (dir === "结构分化") return "amber";
  if (dir === "反向背离" || dir === "负向共振") return "ok";
  return "neutral";
}

export function predictionTone(status: PredictionStatus): "hot" | "amber" | "ok" | "accent" | "neutral" {
  if (status === "已兑现") return "hot";
  if (status === "部分兑现") return "accent";
  if (status === "证伪") return "ok";
  return "amber";
}

export function stageTone(stage: ThemeStage): "hot" | "amber" | "ok" | "accent" | "neutral" {
  if (stage === "加速") return "hot";
  if (stage === "新启动") return "accent";
  if (stage === "延续") return "amber";
  if (stage === "分歧") return "neutral";
  return "ok";
}

export function formatSigned(n: number): string {
  return `${n > 0 ? "+" : ""}${n}`;
}

/** 日报 / 周报 / 月报胶囊切换（对标 AI 日报 KindSwitch）。 */
export function StockReviewKindSwitch({
  kind,
  phone = false,
  layoutId = phone ? "stock-review-kind-phone" : "stock-review-kind",
}: {
  kind: StockReviewKind;
  phone?: boolean;
  layoutId?: string;
}) {
  return (
    <PillTabs
      fill={!phone}
      size={phone ? "xs" : "md"}
      layoutId={layoutId}
      label="切换股市复盘日报、周报、月报"
      active={kind}
      items={STOCK_REVIEW_KINDS.map((k) => ({
        key: k,
        label: STOCK_REVIEW_KIND_LABELS[k],
        to: STOCK_REVIEW_KIND_PATHS[k],
        resetScroll: phone,
        prefetchOnPress: true,
      }))}
    />
  );
}

/** 报眼右侧的出刊点阵（对标 AI 日报 IssueDots：日报按月历 7 列，周报按年周 13 列，月报按年月 6 列）。 */
export function PeriodIssueDots({
  kind,
  currentKey,
  index,
  className = "",
}: {
  kind: StockReviewKind;
  currentKey: string;
  index: StockReviewArchiveEntry[];
  className?: string;
}) {
  const grid = useMemo(() => {
    const byKey = new Map(index.map((e) => [e.key, e]));
    const year = currentKey.slice(0, 4);

    if (kind === "daily") {
      const month = Number(currentKey.slice(5, 7));
      const days = new Date(Date.UTC(Number(year), month, 0)).getUTCDate();
      const lead = (new Date(Date.UTC(Number(year), month - 1, 1)).getUTCDay() + 6) % 7;
      const cells: Array<{ key: string | null; item?: StockReviewArchiveEntry; state: "pad" | "current" | "issue" | "none"; title: string }> = [];
      for (let i = 0; i < lead; i++) cells.push({ key: null, state: "pad", title: "" });
      let count = 0;
      for (let d = 1; d <= days; d++) {
        const k = `${year}-${pad(month)}-${pad(d)}`;
        const found = byKey.get(k);
        if (k === currentKey || found) count += 1;
        cells.push({
          key: k,
          item: found,
          state: k === currentKey ? "current" : found ? "issue" : "none",
          title: found
            ? `${k} · 第 ${found.issueNumber} 期 · ${found.windDirection} · 联播${formatSigned(found.xwlbDivergenceScore)}`
            : `${k} · 未出刊`,
        });
      }
      return {
        label: `${month} 月`,
        note: `本月 ${count} 期`,
        columns: 7,
        heads: ["一", "二", "三", "四", "五", "六", "日"] as string[] | null,
        cells,
      };
    }

    if (kind === "weekly") {
      const weeks = Number(isoWeekLabel(`${year}-12-28`).slice(6));
      let count = 0;
      const cells = Array.from({ length: weeks }, (_, i) => {
        const k = `${year}-W${pad(i + 1)}`;
        const found = byKey.get(k);
        if (k === currentKey || found) count += 1;
        const range = isoWeekRange(k);
        const span = range ? `（${range.start.slice(5).replace("-", ".")}—${range.end.slice(5).replace("-", ".")}）` : "";
        return {
          key: k,
          item: found,
          state: (k === currentKey ? "current" : found ? "issue" : "none") as "pad" | "current" | "issue" | "none",
          title: found
            ? `第 ${i + 1} 周${span} · 第 ${found.issueNumber} 期 · ${found.windDirection} · 联播${formatSigned(found.xwlbDivergenceScore)}`
            : `第 ${i + 1} 周${span} · 未出刊`,
        };
      });
      return { label: `${year} 年`, note: `全年 ${count} 期`, columns: 13, heads: null, cells };
    }

    let count = 0;
    const cells = Array.from({ length: 12 }, (_, i) => {
      const k = `${year}-${pad(i + 1)}`;
      const found = byKey.get(k);
      if (k === currentKey || found) count += 1;
      return {
        key: k,
        item: found,
        state: (k === currentKey ? "current" : found ? "issue" : "none") as "pad" | "current" | "issue" | "none",
        title: found
          ? `${i + 1} 月 · 第 ${found.issueNumber} 期 · ${found.windDirection} · 联播${formatSigned(found.xwlbDivergenceScore)}`
          : `${i + 1} 月 · 未出刊`,
      };
    });
    return { label: `${year} 年`, note: `全年 ${count} 期`, columns: 6, heads: null, cells };
  }, [kind, currentKey, index]);

  const cellH = grid.columns >= 12 ? "h-3.5" : "h-4";

  return (
    <div className={className}>
      <div className="flex items-baseline justify-between text-ui-caption-sm text-ink-4">
        <span className="font-semibold tracking-[0.2em] text-ink-2">{grid.label}</span>
        <span className="num">{grid.note}</span>
      </div>
      {grid.heads && (
        <div className="mt-2 grid grid-cols-7 text-center text-ui-micro-7 leading-none text-ink-4">
          {grid.heads.map((w) => (
            <span key={w}>{w}</span>
          ))}
        </div>
      )}
      <div
        className={`grid ${grid.heads ? "mt-1.5 gap-y-1.5" : "mt-2.5 gap-y-1.5"}`}
        style={{ gridTemplateColumns: `repeat(${grid.columns}, minmax(0, 1fr))` }}
      >
        {grid.cells.map((cell, idx) => {
          if (cell.state === "pad") return <span key={`pad-${idx}`} className={cellH} />;
          const dot = (
            <span className={`flex ${cellH} items-center justify-center`}>
              {cell.state === "current" ? (
                <span className="relative flex size-3 items-center justify-center rounded-full border border-accent/50">
                  <span className="size-1.5 rounded-full bg-accent" />
                </span>
              ) : cell.state === "issue" ? (
                <span className="size-1.5 rounded-full bg-ink transition-transform group-hover:scale-150" />
              ) : (
                <span className="size-1 rounded-full bg-line-strong" />
              )}
            </span>
          );
          if (cell.state === "issue" && cell.item) {
            return (
              <IntentLink key={cell.key ?? idx} to={cell.item.to} title={cell.title} className="group block">
                {dot}
              </IntentLink>
            );
          }
          return (
            <span key={cell.key ?? idx} title={cell.title}>
              {dot}
            </span>
          );
        })}
      </div>
    </div>
  );
}

function archiveMark(kind: StockReviewKind, e: StockReviewArchiveEntry): { big: string; small: string | null } {
  if (kind === "daily") return { big: e.key.slice(8, 10), small: weekdayShort(e.key) };
  if (kind === "weekly") {
    const start = e.periodStart ?? isoWeekRange(e.key)?.start ?? "";
    const small = start ? `${Number(start.slice(5, 7))}.${Number(start.slice(8, 10))} 起` : null;
    return { big: e.key.slice(5), small };
  }
  return { big: e.key.slice(5, 7), small: "月" };
}

/** 左侧往期股市复盘归档栏（对标 AI 日报 ReportArchive：顶部日报/周报/月报切换 + 分组折叠 + 风向与联播偏离值）。 */
export function StockReviewArchiveSidebar({
  kind,
  index,
  current,
}: {
  kind: StockReviewKind;
  index: StockReviewArchiveEntry[];
  current: string | null;
}) {
  const groups = useMemo(() => {
    const out: Array<{ id: string; label: string; entries: StockReviewArchiveEntry[] }> = [];
    for (const e of index) {
      let id = e.key.slice(0, 7);
      let label = `${e.key.slice(0, 4)} 年 ${Number(e.key.slice(5, 7))} 月`;
      if (kind === "weekly") {
        const start = e.periodStart ?? isoWeekRange(e.key)?.start ?? e.key;
        id = start.slice(0, 7);
        label = `${id.slice(0, 4)} 年 ${Number(id.slice(5, 7))} 月`;
      } else if (kind === "monthly") {
        id = e.key.slice(0, 4);
        label = `${id} 年`;
      }
      const last = out[out.length - 1];
      if (last && last.id === id) last.entries.push(e);
      else out.push({ id, label, entries: [e] });
    }
    return out;
  }, [kind, index]);

  const openId = groups.find((g) => g.entries.some((e) => e.key === current))?.id ?? groups[0]?.id;

  return (
    <aside className="sticky top-0 hidden h-dvh w-[280px] shrink-0 flex-col border-r border-line bg-[color-mix(in_srgb,var(--sidebar)_50%,var(--surface))] pl-5 pr-3 side:flex dark:bg-[color-mix(in_srgb,var(--sidebar)_50%,var(--bg))]">
      <div className="pb-4 pt-7">
        <StockReviewKindSwitch kind={kind} />
      </div>
      <div className="border-b border-line-strong pb-2.5 pl-1">
        <div className="text-ui-caption font-semibold tracking-[0.28em] text-ink">
          往期股市复盘 · {STOCK_REVIEW_KIND_LABELS[kind]}
        </div>
        <div className="mt-1 text-ui-caption text-ink-4">共 {index.length} 期 · 含风向与联播偏离度</div>
      </div>
      <nav aria-label={`股市复盘${STOCK_REVIEW_KIND_LABELS[kind]}历史`} className="scrollbar-thin -mr-3 flex-1 overflow-y-auto pb-6 pr-3">
        {groups.length === 0 ? (
          <p className="px-1 py-4 text-ui-caption text-ink-4">暂无已出刊{STOCK_REVIEW_KIND_LABELS[kind]}</p>
        ) : (
          groups.map((g) => (
            <ArchiveGroup key={`${kind}-${g.id}`} kind={kind} group={g} current={current} initiallyOpen={g.id === openId} />
          ))
        )}
      </nav>
    </aside>
  );
}

function ArchiveGroup({
  kind,
  group,
  current,
  initiallyOpen,
}: {
  kind: StockReviewKind;
  group: { id: string; label: string; entries: StockReviewArchiveEntry[] };
  current: string | null;
  initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  useEffect(() => setOpen(initiallyOpen), [initiallyOpen]);

  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="disclosure group/month border-b border-line">
      <summary className="flex h-11 cursor-pointer items-center gap-1.5 pl-1 pr-1.5 text-ui-label text-ink transition-colors hover:text-accent">
        <IconChevronRight size={14} className="text-ink-4 transition-transform duration-200 group-open/month:rotate-90" />
        <span className="flex-1 font-semibold">{group.label}</span>
        <span className="num text-ui-caption-md text-ink-4">{group.entries.length}</span>
      </summary>
      <ul className="space-y-0.5 pb-3">
        {group.entries.map((e) => {
          const on = e.key === current;
          const divPos = e.xwlbDivergenceScore > 10;
          const divNeg = e.xwlbDivergenceScore < -10;
          const mark = archiveMark(kind, e);
          return (
            <li key={e.key}>
              <IntentLink
                to={e.to}
                aria-current={on ? "page" : undefined}
                title={e.title}
                className={`group flex gap-2.5 rounded-tile py-2.5 pl-2 pr-2 transition-colors ${
                  on ? "bg-accent-soft" : "hover:bg-bg-sunk"
                }`}
              >
                <span className="flex w-9 shrink-0 flex-col items-center pt-0.5">
                  <span className={`num text-ui-heading-md font-black leading-none tracking-[-0.03em] ${on ? "text-accent" : "text-ink"}`}>
                    {mark.big}
                  </span>
                  {mark.small && (
                    <span className="mt-1 whitespace-nowrap text-ui-micro-7 leading-none text-ink-4">
                      {mark.small}
                    </span>
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`line-clamp-2 block text-ui-caption-lg leading-[18px] transition-colors ${on ? "font-semibold text-ink" : "text-ink-2 group-hover:text-ink"}`}>
                    {e.title}
                  </span>
                  <span className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-ui-micro-8">
                    <span className="text-ink-4">{e.windDirection}</span>
                    <span className={divPos ? "text-hot" : divNeg ? "text-ok" : "text-amber-ink"}>
                      联播 {formatSigned(e.xwlbDivergenceScore)}
                    </span>
                  </span>
                </span>
              </IntentLink>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

/** 0–100 股市风险偏好温度刻度条 */
export function RiskAppetiteGauge({
  score,
  direction,
  capitalStyle,
}: {
  score: number;
  direction: WindDirection;
  capitalStyle: string;
}) {
  const clamped = Math.max(0, Math.min(100, score));
  const fillClass = clamped >= 65 ? "bg-hot" : clamped >= 45 ? "bg-amber" : "bg-ok";
  return (
    <div className="rounded-panel border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={windTone(direction)}>股市风向：{direction}</Badge>
          {capitalStyle && <Badge tone="neutral">风格：{capitalStyle}</Badge>}
        </div>
        <div className="font-mono text-ui-label text-ink-3">
          风险偏好温度 <strong className="text-ui-heading-sm font-black text-ink">{clamped}</strong>
          <span className="text-ink-4"> / 100</span>
        </div>
      </div>

      <div className="mt-3.5">
        <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-bg-muted">
          <div className={`h-full rounded-full transition-all duration-500 ${fillClass}`} style={{ width: `${clamped}%` }} />
          <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-line-strong" aria-hidden="true" />
        </div>
        <div className="mt-1.5 flex justify-between font-mono text-ui-caption-sm text-ink-4">
          <span>0 冰点</span>
          <span>30 防御</span>
          <span>50 震荡</span>
          <span>70 轮动</span>
          <span>100 进攻</span>
        </div>
      </div>
    </div>
  );
}

/** -100 ~ +100 联播偏离度双极刻度条 */
export function DivergenceBipolarBar({
  score,
  direction,
  xwlbMood,
  marketMood,
}: {
  score: number;
  direction: DivergenceDirection;
  xwlbMood: string;
  marketMood: string;
}) {
  const clamped = Math.max(-100, Math.min(100, score));
  const absPct = Math.abs(clamped) / 2;
  const isPos = clamped > 0;
  const isNeg = clamped < 0;

  return (
    <div className="rounded-panel border border-line bg-surface p-4 sm:p-5">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto_1fr] sm:items-center">
        <div className="rounded-control bg-well px-3.5 py-2.5">
          <div className="text-ui-caption text-ink-4">《新闻联播》政策定调</div>
          <div className="mt-0.5 text-ui-body-lg font-bold text-ink">{xwlbMood || "震荡"}</div>
        </div>

        <div className="flex flex-col items-center justify-center px-2 text-center">
          <Badge tone={divergenceTone(direction)}>{direction}</Badge>
          <div className={`num mt-1.5 text-ui-title-4 font-black leading-none tracking-[-0.03em] ${isPos ? "text-hot" : isNeg ? "text-ok" : "text-amber-ink"}`}>
            {formatSigned(clamped)}
          </div>
          <div className="mt-1 text-ui-caption text-ink-4">
            {isPos ? "正向同频 / 超预期" : isNeg ? "反向背离 / 资金分歧" : "结构分化"}
          </div>
        </div>

        <div className="rounded-control bg-well px-3.5 py-2.5 sm:text-right">
          <div className="text-ui-caption text-ink-4">A 股实盘响应定调</div>
          <div className="mt-0.5 text-ui-body-lg font-bold text-ink">{marketMood || "震荡"}</div>
        </div>
      </div>

      <div className="mt-4">
        <div className="relative h-3 w-full overflow-hidden rounded-full bg-bg-muted">
          <div className="absolute inset-y-0 left-1/2 z-10 w-0.5 -translate-x-1/2 bg-ink-3" aria-hidden="true" />
          {isNeg && (
            <div
              className="absolute inset-y-0 rounded-l-full bg-ok transition-all duration-500"
              style={{ right: "50%", width: `${absPct}%` }}
            />
          )}
          {isPos && (
            <div
              className="absolute inset-y-0 rounded-r-full bg-hot transition-all duration-500"
              style={{ left: "50%", width: `${absPct}%` }}
            />
          )}
        </div>
        <div className="mt-1.5 flex justify-between font-mono text-ui-caption-sm text-ink-4">
          <span className="text-ok">-100 深度反向背离</span>
          <span>0 结构分化</span>
          <span className="text-hot">+100 高度正向共振</span>
        </div>
      </div>
    </div>
  );
}

/** 联播偏离度走势迷你双极柱状图（支持日报、周报、月报点击直达对应期数）。 */
export function DivergenceTrendChart({
  trend,
  currentKey,
  heading,
}: {
  trend: TrendChartItem[];
  currentKey: string;
  heading?: string;
}) {
  if (trend.length === 0) return null;
  return (
    <div className="rounded-panel border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-label font-semibold text-ink-2">
          {heading ?? `近 ${trend.length} 期「联播偏离度」连续走势`}
        </span>
        <span className="text-ui-caption text-ink-4">
          上方红柱 = 正向共振 · 下方绿柱 = 反向背离 · 点击直达对应期数
        </span>
      </div>
      <div className="mt-3 grid gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.max(trend.length, 5)}, minmax(0, 1fr))` }}>
        {trend.map((item) => {
          const on = item.key === currentKey;
          const score = Math.max(-100, Math.min(100, item.xwlbDivergenceScore));
          const posH = score > 0 ? Math.max(8, Math.round((score / 100) * 40)) : 0;
          const negH = score < 0 ? Math.max(8, Math.round((Math.abs(score) / 100) * 40)) : 0;
          return (
            <IntentLink
              key={item.key}
              to={item.to}
              title={`${item.key} 第${item.issueNumber}期 · ${item.xwlbDivergenceDirection} (${formatSigned(score)}) · ${item.windDirection}`}
              className={`group flex flex-col items-center rounded-control px-1 py-1.5 transition-colors ${
                on ? "bg-accent-soft ring-1 ring-accent/40" : "hover:bg-bg-sunk"
              }`}
            >
              <span className={`num text-ui-micro-8 font-semibold ${score > 0 ? "text-hot" : score < 0 ? "text-ok" : "text-ink-4"}`}>
                {formatSigned(score)}
              </span>
              <div className="mt-1 flex h-10 w-full items-end justify-center">
                {posH > 0 && (
                  <span
                    className={`w-3.5 rounded-t-mark ${on ? "bg-hot" : "bg-hot/70 group-hover:bg-hot"}`}
                    style={{ height: `${posH}px` }}
                  />
                )}
              </div>
              <div className="h-px w-full bg-line-strong" />
              <div className="flex h-10 w-full items-start justify-center">
                {negH > 0 && (
                  <span
                    className={`w-3.5 rounded-b-mark ${on ? "bg-ok" : "bg-ok/70 group-hover:bg-ok"}`}
                    style={{ height: `${negH}px` }}
                  />
                )}
              </div>
              <span className={`num mt-1 text-ui-micro-8 ${on ? "font-bold text-accent" : "text-ink-4"}`}>
                {item.label}
              </span>
            </IntentLink>
          );
        })}
      </div>
    </div>
  );
}
