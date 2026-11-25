import { useMemo, useState } from "react";
import { IntentLink } from "@aihot/web/components/ui/IntentLink";
import { Badge } from "@aihot/web/components/ui/Badge";
import { IconChevronRight } from "@aihot/web/components/icons";
import { weekdayShort } from "@aihot/web/lib/format";
import type {
  DailyEditionNavView,
  DivergenceDirection,
  PredictionStatus,
  SectorDivergenceStatus,
  ThemeStage,
  WindDirection,
} from "../api";

const pad = (n: number) => String(n).padStart(2, "0");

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

/** 报眼右侧的月历出刊点阵（对标 AI 日报 IssueDots，纯 SVG 实现，零闪烁且支持暗色主题）。 */
export function DailyMonthDots({
  currentDate,
  index,
  className = "",
}: {
  currentDate: string;
  index: DailyEditionNavView[];
  className?: string;
}) {
  const { monthLabel, cells, count } = useMemo(() => {
    const year = Number(currentDate.slice(0, 4));
    const month = Number(currentDate.slice(5, 7));
    const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const lead = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
    const byDate = new Map(index.map((e) => [e.date, e]));
    const items: Array<{ key: string | null; item?: DailyEditionNavView; state: "pad" | "current" | "issue" | "none" }> = [];
    for (let i = 0; i < lead; i++) items.push({ key: null, state: "pad" });
    let c = 0;
    for (let d = 1; d <= days; d++) {
      const k = `${year}-${pad(month)}-${pad(d)}`;
      const found = byDate.get(k);
      if (k === currentDate || found) c += 1;
      items.push({
        key: k,
        item: found,
        state: k === currentDate ? "current" : found ? "issue" : "none",
      });
    }
    return { monthLabel: `${month} 月`, cells: items, count: c };
  }, [currentDate, index]);

  return (
    <div className={className}>
      <div className="flex items-baseline justify-between text-ui-caption-sm text-ink-4">
        <span className="font-semibold tracking-[0.2em] text-ink-2">{monthLabel}</span>
        <span className="num">本月 {count} 期</span>
      </div>
      <div className="mt-2 grid grid-cols-7 text-center text-ui-micro-7 leading-none text-ink-4">
        {["一", "二", "三", "四", "五", "六", "日"].map((w) => (
          <span key={w}>{w}</span>
        ))}
      </div>
      <div className="mt-1.5 grid grid-cols-7 gap-y-1.5">
        {cells.map((cell, idx) => {
          if (cell.state === "pad") return <span key={`pad-${idx}`} className="h-4" />;
          const title = cell.item
            ? `${cell.key} · 第 ${cell.item.issueNumber} 期 · ${cell.item.windDirection} · 联播${formatSigned(cell.item.xwlbDivergenceScore)}`
            : `${cell.key} · 未出刊`;
          const dot = (
            <span className="flex h-4 items-center justify-center">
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
          if (cell.state === "issue" && cell.key) {
            return (
              <IntentLink key={cell.key} to={`/stock/daily/${cell.key}`} title={title} className="group block">
                {dot}
              </IntentLink>
            );
          }
          return (
            <span key={cell.key ?? idx} title={title}>
              {dot}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** 左侧往期股市日报归档栏（对标 AI 日报 ReportArchive，按月折叠 + 显示每期风向与联播偏离值）。 */
export function DailyArchiveSidebar({
  index,
  current,
}: {
  index: DailyEditionNavView[];
  current: string | null;
}) {
  const groups = useMemo(() => {
    const out: Array<{ id: string; label: string; entries: DailyEditionNavView[] }> = [];
    for (const e of index) {
      const id = e.date.slice(0, 7);
      const last = out[out.length - 1];
      if (last && last.id === id) last.entries.push(e);
      else out.push({ id, label: `${e.date.slice(0, 4)} 年 ${Number(e.date.slice(5, 7))} 月`, entries: [e] });
    }
    return out;
  }, [index]);

  const openId = groups.find((g) => g.entries.some((e) => e.date === current))?.id ?? groups[0]?.id;

  return (
    <aside className="sticky top-0 hidden h-dvh w-[268px] shrink-0 flex-col border-r border-line bg-[color-mix(in_srgb,var(--sidebar)_50%,var(--surface))] pl-4 pr-3 side:flex dark:bg-[color-mix(in_srgb,var(--sidebar)_50%,var(--bg))]">
      <div className="border-b border-line-strong pb-2.5 pt-7 pl-1">
        <div className="text-ui-caption-md font-semibold tracking-[0.28em] text-ink">往期股市日报</div>
        <div className="mt-1 text-ui-caption-sm text-ink-4">共 {index.length} 期 · 含风向与联播偏离度</div>
      </div>
      <nav aria-label="股市日报历史" className="scrollbar-thin -mr-3 flex-1 overflow-y-auto pb-6 pr-3">
        {groups.map((g) => (
          <ArchiveMonthGroup key={g.id} group={g} current={current} initiallyOpen={g.id === openId} />
        ))}
      </nav>
    </aside>
  );
}

function ArchiveMonthGroup({
  group,
  current,
  initiallyOpen,
}: {
  group: { id: string; label: string; entries: DailyEditionNavView[] };
  current: string | null;
  initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="disclosure group/month border-b border-line">
      <summary className="flex h-11 cursor-pointer items-center gap-1.5 pl-1 pr-1.5 text-ui-label text-ink transition-colors hover:text-accent">
        <IconChevronRight size={14} className="text-ink-4 transition-transform duration-200 group-open/month:rotate-90" />
        <span className="flex-1 font-semibold">{group.label}</span>
        <span className="num text-ui-caption-md text-ink-4">{group.entries.length}</span>
      </summary>
      <ul className="space-y-0.5 pb-3">
        {group.entries.map((e) => {
          const on = e.date === current;
          const divPos = e.xwlbDivergenceScore > 10;
          const divNeg = e.xwlbDivergenceScore < -10;
          return (
            <li key={e.date}>
              <IntentLink
                to={`/stock/daily/${e.date}`}
                aria-current={on ? "page" : undefined}
                title={e.title}
                className={`group flex gap-2.5 rounded-tile py-2.5 pl-2 pr-2 transition-colors ${
                  on ? "bg-accent-soft" : "hover:bg-bg-sunk"
                }`}
              >
                <span className="flex w-8 shrink-0 flex-col items-center pt-0.5">
                  <span className={`num text-ui-heading-md font-black leading-none tracking-[-0.03em] ${on ? "text-accent" : "text-ink"}`}>
                    {e.date.slice(8, 10)}
                  </span>
                  <span className="mt-1 whitespace-nowrap text-ui-micro-7 leading-none text-ink-4">
                    {weekdayShort(e.date)}
                  </span>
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
        <div className="font-mono text-ui-caption text-ink-3">
          风险偏好温度 <strong className="text-ui-heading-sm font-black text-ink">{clamped}</strong>
          <span className="text-ink-4"> / 100</span>
        </div>
      </div>

      <div className="mt-3.5">
        <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-bg-muted">
          <div className={`h-full rounded-full transition-all duration-500 ${fillClass}`} style={{ width: `${clamped}%` }} />
          <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-line-strong" aria-hidden="true" />
        </div>
        <div className="mt-1.5 flex justify-between font-mono text-ui-micro-8 text-ink-4">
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
  const absPct = Math.abs(clamped) / 2; // 占半轴百分比（最大 50%）
  const isPos = clamped > 0;
  const isNeg = clamped < 0;

  return (
    <div className="rounded-panel border border-line bg-surface p-4 sm:p-5">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto_1fr] sm:items-center">
        <div className="rounded-control bg-well px-3.5 py-2.5">
          <div className="text-ui-caption-sm text-ink-4">《新闻联播》政策定调</div>
          <div className="mt-0.5 text-ui-body-lg font-bold text-ink">{xwlbMood || "震荡"}</div>
        </div>

        <div className="flex flex-col items-center justify-center px-2 text-center">
          <Badge tone={divergenceTone(direction)}>{direction}</Badge>
          <div className={`num mt-1.5 text-ui-title-4 font-black leading-none tracking-[-0.03em] ${isPos ? "text-hot" : isNeg ? "text-ok" : "text-amber-ink"}`}>
            {formatSigned(clamped)}
          </div>
          <div className="mt-1 text-ui-micro-8 text-ink-4">
            {isPos ? "正向同频 / 超预期" : isNeg ? "反向背离 / 资金分歧" : "结构分化"}
          </div>
        </div>

        <div className="rounded-control bg-well px-3.5 py-2.5 sm:text-right">
          <div className="text-ui-caption-sm text-ink-4">A 股实盘响应定调</div>
          <div className="mt-0.5 text-ui-body-lg font-bold text-ink">{marketMood || "震荡"}</div>
        </div>
      </div>

      {/* 双极进度条：中轴 0，向左延伸代表反向背离，向右延伸代表正向共振 */}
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
        <div className="mt-1.5 flex justify-between font-mono text-ui-micro-8 text-ink-4">
          <span className="text-ok">-100 深度反向背离</span>
          <span>0 结构分化</span>
          <span className="text-hot">+100 高度正向共振</span>
        </div>
      </div>
    </div>
  );
}

/** 近 14 期联播偏离度走势迷你双极柱状图（点击柱子切换历史期数）。 */
export function DivergenceTrendChart({
  trend,
  currentDate,
}: {
  trend: DailyEditionNavView[];
  currentDate: string;
}) {
  if (trend.length === 0) return null;
  return (
    <div className="rounded-panel border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-caption font-semibold text-ink-2">近 {trend.length} 期「联播偏离度」连续走势</span>
        <span className="text-ui-caption-sm text-ink-4">
          上方红柱 = 正向共振 · 下方绿柱 = 反向背离 · 点击直达对应期数
        </span>
      </div>
      <div className="mt-3 grid gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.max(trend.length, 5)}, minmax(0, 1fr))` }}>
        {trend.map((item) => {
          const on = item.date === currentDate;
          const score = Math.max(-100, Math.min(100, item.xwlbDivergenceScore));
          const posH = score > 0 ? Math.max(8, Math.round((score / 100) * 40)) : 0;
          const negH = score < 0 ? Math.max(8, Math.round((Math.abs(score) / 100) * 40)) : 0;
          return (
            <IntentLink
              key={item.date}
              to={`/stock/daily/${item.date}`}
              title={`${item.date} 第${item.issueNumber}期 · ${item.xwlbDivergenceDirection} (${formatSigned(score)}) · ${item.windDirection}`}
              className={`group flex flex-col items-center rounded-control px-1 py-1.5 transition-colors ${
                on ? "bg-accent-soft ring-1 ring-accent/40" : "hover:bg-bg-sunk"
              }`}
            >
              <span className={`num text-ui-micro-8 font-semibold ${score > 0 ? "text-hot" : score < 0 ? "text-ok" : "text-ink-4"}`}>
                {formatSigned(score)}
              </span>
              {/* 上半轴：正向 */}
              <div className="mt-1 flex h-10 w-full items-end justify-center">
                {posH > 0 && (
                  <span
                    className={`w-3.5 rounded-t-sm ${on ? "bg-hot" : "bg-hot/70 group-hover:bg-hot"}`}
                    style={{ height: `${posH}px` }}
                  />
                )}
              </div>
              <div className="h-px w-full bg-line-strong" />
              {/* 下半轴：反向 */}
              <div className="flex h-10 w-full items-start justify-center">
                {negH > 0 && (
                  <span
                    className={`w-3.5 rounded-b-sm ${on ? "bg-ok" : "bg-ok/70 group-hover:bg-ok"}`}
                    style={{ height: `${negH}px` }}
                  />
                )}
              </div>
              <span className={`num mt-1 text-ui-micro-8 ${on ? "font-bold text-accent" : "text-ink-4"}`}>
                {item.date.slice(5)}
              </span>
            </IntentLink>
          );
        })}
      </div>
    </div>
  );
}
