import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Badge } from "@aihot/web/components/ui/Badge";
import { Presence } from "@aihot/web/components/ui/Presence";
import { useModal } from "@aihot/web/components/ui/modal";
import { IconChevronDown, IconChevronLeft, IconChevronRight, IconClose } from "@aihot/web/components/icons";
import { InlineMarkdown, MarkdownContent } from "./MarkdownContent";
import type {
  JevDecisionView,
  TradePlanItemView,
  TrackingNoteView,
  TrackingWatchView,
  TradingConsoleResponse,
} from "../api";

export const TRACKING_STANCE_META: Record<
  TrackingNoteView["stance"],
  { label: string; tone: "ok" | "accent" | "amber" | "hot" | "neutral" }
> = {
  STRONG_HOLD: { label: "逻辑强化 · 坚定持有", tone: "ok" },
  WATCH: { label: "持续观察 · 逻辑未变", tone: "neutral" },
  WARN_EXIT: { label: "警惕转弱 · 关注离场", tone: "amber" },
  STRONG_SELL: { label: "触发强卖出信号", tone: "hot" },
  POST_SELL_VALIDATED: { label: "卖后验证 · 避险/止盈有效", tone: "ok" },
  POST_SELL_MISSED: { label: "卖后反思 · 存在卖飞", tone: "amber" },
  POST_SELL_TRACKING: { label: "卖后持续跟踪中", tone: "neutral" },
};

function fmtMoney(v: number): string {
  return `¥${v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtSignedPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
}

function fmtSignedNum(v: number | null | undefined, digits = 2, suffix = ""): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "--";
  return `${v >= 0 ? "+" : ""}${v.toFixed(digits)}${suffix}`;
}

function pctToneClass(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return "text-ink";
  return v > 0 ? "text-hot" : "text-ok";
}

function fmtBeijingDateTime(iso: string | null | undefined, fallbackDate?: string | null): string {
  if (iso) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) {
      const bj = new Date(ms + 8 * 3600_000);
      const y = bj.getUTCFullYear();
      const m = String(bj.getUTCMonth() + 1).padStart(2, "0");
      const d = String(bj.getUTCDate()).padStart(2, "0");
      const hh = String(bj.getUTCHours()).padStart(2, "0");
      const mm = String(bj.getUTCMinutes()).padStart(2, "0");
      const ss = String(bj.getUTCSeconds()).padStart(2, "0");
      return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
    }
  }
  return fallbackDate ?? "--";
}

function fmtBeijingHm(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const bj = new Date(ms + 8 * 3600_000);
  const hh = String(bj.getUTCHours()).padStart(2, "0");
  const mm = String(bj.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function fmtCtimeBeijing(ctime: number | null | undefined): string | null {
  if (typeof ctime !== "number" || !Number.isFinite(ctime) || ctime <= 0) return null;
  const bj = new Date(ctime * 1000 + 8 * 3600_000);
  const m = String(bj.getUTCMonth() + 1).padStart(2, "0");
  const d = String(bj.getUTCDate()).padStart(2, "0");
  const hh = String(bj.getUTCHours()).padStart(2, "0");
  const mm = String(bj.getUTCMinutes()).padStart(2, "0");
  return `${m}-${d} ${hh}:${mm}`;
}

interface ParsedFlow {
  name?: string;
  changePct?: number;
  mainNetYi?: number;
  leader?: string;
}

interface ParsedResonance {
  level?: string;
  score?: number;
  xwlb7dCount?: number;
  xwlbTrend?: string;
}

interface ParsedSectorContext {
  sectorName?: string;
  industryFlow?: ParsedFlow | null;
  conceptFlow?: ParsedFlow | null;
  policyCapitalResonance?: ParsedResonance | null;
  marketHotThemes?: string[];
}

interface ParsedXwlbContext {
  latestDays?: Array<{ date?: string; mood?: string; summary?: string }>;
  sectorMentions?: Array<{ date?: string; sector?: string; direction?: string; excerpt?: string }>;
  divergenceDirection?: string;
  divergenceScore?: number;
}

interface ParsedQuantRow {
  date?: string;
  rank?: number;
  score?: number;
  expectedReturnPct?: number;
  downsideQ10Pct?: number;
  sentimentScore?: number;
  riskOnlyVeto?: boolean;
  isSt?: boolean;
}

interface ParsedInsightContext {
  quantHistory?: ParsedQuantRow[];
  latestDaily?: {
    date?: string;
    title?: string;
    windDirection?: string;
    riskAppetiteScore?: number;
    lead?: string;
  } | null;
  reportHits?: Array<{ date?: string; slot?: string; matchType?: string; summary?: string }>;
  recentReviews?: Array<{
    date?: string;
    headline?: string;
    lessons?: Array<{ tag?: string; title?: string; detail?: string; ruleUpdate?: string; rule_update?: string }>;
    nextDayFocus?: string[];
  }>;
  pastDecisions?: Array<{
    date?: string;
    action?: string;
    rank?: number | null;
    verdict?: string;
    outcome?: string;
    realizedReturn?: number | null;
    reflection?: string | null;
    reasoning?: string;
  }>;
  telegraphs?: Array<{ ctime?: number; level?: string; title?: string; aiSummary?: string | null }>;
  riskOnlyCount?: number;
  riskOnlyTitles?: string[];
}

const SLOT_TEXT: Record<string, string> = {
  pre: "盘前",
  mid: "午间",
  post: "盘后",
  evening: "晚间",
};

function TrackingNoteTimelineCard({
  note,
  index,
}: {
  note: TrackingNoteView;
  index: number;
}) {
  const [showEvidence, setShowEvidence] = useState(index === 0);
  const stance = TRACKING_STANCE_META[note.stance] ?? { label: note.stance, tone: "neutral" as const };

  const sec = (note.sectorContext ?? {}) as ParsedSectorContext;
  const xwlb = (note.xwlbContext ?? {}) as ParsedXwlbContext;
  const ins = (note.insightContext ?? {}) as ParsedInsightContext;

  const quantHistory = Array.isArray(ins.quantHistory) ? ins.quantHistory : [];
  const xwlbMentions = Array.isArray(xwlb.sectorMentions) ? xwlb.sectorMentions : [];
  const xwlbDays = Array.isArray(xwlb.latestDays) ? xwlb.latestDays : [];
  const reportHits = Array.isArray(ins.reportHits) ? ins.reportHits : [];
  const telegraphs = Array.isArray(ins.telegraphs) ? ins.telegraphs : [];
  const pastDecisions = Array.isArray(ins.pastDecisions) ? ins.pastDecisions : [];
  const recentReviews = Array.isArray(ins.recentReviews) ? ins.recentReviews : [];
  const riskTitles = Array.isArray(ins.riskOnlyTitles) ? ins.riskOnlyTitles : [];
  const hotThemes = Array.isArray(sec.marketHotThemes) ? sec.marketHotThemes : [];
  const daily = ins.latestDaily ?? null;
  const indFlow = sec.industryFlow ?? null;
  const conFlow = sec.conceptFlow ?? null;
  const reso = sec.policyCapitalResonance ?? null;

  const pctValue = note.phase === "HOLDING" ? note.pnlSinceEntryPct : note.changeSinceExitPct;
  const updatedHm = fmtBeijingHm(note.updatedAt);

  return (
    <article
      id={`track-note-${note.id}`}
      className="rounded-card border border-line bg-surface p-4 shadow-[var(--shadow-card)]"
    >
      {/* 期次头部元数据 */}
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line-soft pb-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-ui-body-sm font-bold text-ink">
              {note.trackDate}
              {updatedHm ? ` ${updatedHm}` : ""}
            </span>
            {index === 0 && <Badge tone="accent">最新一期</Badge>}
            <Badge tone={stance.tone}>{stance.label}</Badge>
            <span className="font-mono text-ui-caption-lg text-ink-3">
              信号强度 <strong className="text-ink">{Math.round(note.signalStrength)}</strong>/100
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-ui-caption-lg text-ink-4">
            <span>快照价 ¥{note.priceSnapshot.toFixed(2)}</span>
            <span className={`font-semibold ${pctToneClass(pctValue)}`}>
              {note.phase === "HOLDING" ? "持仓盈亏 " : "卖后涨跌 "}
              {fmtSignedPct(pctValue)}
            </span>
            {note.quantRank !== null && <span>量化 #{note.quantRank}</span>}
            {note.quantScore !== null && <span>融合分 {(note.quantScore * 100).toFixed(1)}</span>}
            {note.sentimentScore !== null && (
              <span>情感 {fmtSignedNum(note.sentimentScore, 2)}</span>
            )}
            {note.modelUsed && <span className="text-ink-4">· {note.modelUsed}</span>}
          </div>
        </div>
      </div>

      {/* 四维关键锚点速览条 */}
      <div className="mt-3 flex flex-wrap items-center gap-1.5 text-ui-caption text-ink-3">
        {indFlow?.name && (
          <span className="rounded-mark bg-bg-sunk px-2 py-0.5 font-mono">
            行业：{indFlow.name} {fmtSignedPct(indFlow.changePct)} / 主力 {fmtSignedNum(indFlow.mainNetYi, 2, "亿")}
          </span>
        )}
        {reso?.level && (
          <span className="rounded-mark bg-accent-softer px-2 py-0.5 font-medium text-accent-ink">
            {reso.level}
            {typeof reso.score === "number" ? ` · ${reso.score}分` : ""}
          </span>
        )}
        <span className="rounded-mark bg-bg-sunk px-2 py-0.5">联播提及 {xwlbMentions.length} 条</span>
        <span className="rounded-mark bg-bg-sunk px-2 py-0.5">研报命中 {reportHits.length} 次</span>
        <span className="rounded-mark bg-bg-sunk px-2 py-0.5">关联电报 {telegraphs.length} 条</span>
        {daily?.riskAppetiteScore !== undefined && (
          <span className="rounded-mark bg-bg-sunk px-2 py-0.5">
            大盘温度 {daily.riskAppetiteScore}/100{daily.windDirection ? ` · ${daily.windDirection}` : ""}
          </span>
        )}
        {riskTitles.length > 0 && (
          <span className="rounded-mark bg-hot-soft px-2 py-0.5 font-semibold text-hot">
            高危告警 {riskTitles.length} 条
          </span>
        )}
      </div>

      {/* 深度跟踪复盘正文 */}
      <div className="mt-3.5 rounded-tile border border-line-soft bg-surface-2 px-4 py-3.5">
        <MarkdownContent text={note.analysisMd} density="comfortable" />
      </div>

      {/* 操作预案与结论 */}
      {note.actionSuggestion && (
        <div className="mt-3 rounded-control border border-accent/25 bg-accent-softer px-3.5 py-2.5 text-ui-label leading-[1.7] text-ink">
          <span className="font-semibold text-accent-ink">操作预案与结论：</span>
          <InlineMarkdown text={note.actionSuggestion} />
        </div>
      )}

      {/* 可折叠：四维情报证据复盘面板 */}
      <div className="mt-3.5 border-t border-line-soft pt-3.5">
        <button
          type="button"
          onClick={() => setShowEvidence((v) => !v)}
          className="flex w-full items-center justify-between rounded-control px-1.5 py-1.5 text-left text-ui-body-sm font-semibold text-ink-2 transition-colors hover:bg-bg-sunk hover:text-ink"
        >
          <span>
            四维情报证据复盘（量化轨迹 · 板块资金 · 新闻联播 · 洞察电报与决策链）
          </span>
          <IconChevronDown
            size={16}
            className={`shrink-0 text-ink-4 transition-transform duration-200 ${showEvidence ? "rotate-180" : ""}`}
          />
        </button>

        {showEvidence && (
          <div className="mt-3 space-y-3">
            {/* 高危负面风控预警（若有则置顶醒目提示） */}
            {riskTitles.length > 0 && (
              <div className="rounded-control border border-hot/30 bg-hot-soft px-3.5 py-3">
                <div className="text-ui-body-sm font-semibold text-hot">高危负面事件排雷（RISK_ONLY）</div>
                <ul className="mt-1.5 space-y-1 text-ui-body-sm leading-[1.7] text-ink">
                  {riskTitles.map((t, i) => (
                    <li key={i} className="flex gap-1.5">
                      <span className="text-hot">•</span>
                      <span>{t}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* 1. 量化因子多日轨迹 */}
            <div className="rounded-control border border-line-soft p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h5 className="text-ui-body-sm font-semibold text-ink">一、量化因子多日轨迹</h5>
                <span className="text-ui-label text-ink-4">
                  {quantHistory.length > 0 ? `近 ${quantHistory.length} 期融合模型记录` : "单期快照"}
                </span>
              </div>
              {quantHistory.length > 0 ? (
                <div className="mt-2.5 overflow-x-auto">
                  <table className="w-full text-left font-mono text-ui-label">
                    <thead>
                      <tr className="border-b border-line-soft text-ui-caption-lg text-ink-4">
                        <th className="py-2 pr-2 font-medium">预测日</th>
                        <th className="py-2 px-2 text-right font-medium">排名</th>
                        <th className="py-2 px-2 text-right font-medium">融合分</th>
                        <th className="py-2 px-2 text-right font-medium">预期收益</th>
                        <th className="py-2 px-2 text-right font-medium">下行Q10</th>
                        <th className="py-2 pl-2 text-right font-medium">点时情感</th>
                      </tr>
                    </thead>
                    <tbody>
                      {quantHistory.map((q, i) => (
                        <tr key={`${q.date ?? i}-${i}`} className="border-b border-line-soft last:border-0 text-ink-2">
                          <td className="py-2 pr-2 text-ink">{q.date ?? "--"}</td>
                          <td className="py-2 px-2 text-right font-semibold text-ink">
                            {typeof q.rank === "number" ? `#${q.rank}` : "--"}
                          </td>
                          <td className="py-2 px-2 text-right">
                            {typeof q.score === "number" ? q.score.toFixed(1) : "--"}
                          </td>
                          <td className={`py-2 px-2 text-right ${pctToneClass(q.expectedReturnPct)}`}>
                            {fmtSignedPct(q.expectedReturnPct)}
                          </td>
                          <td className="py-2 px-2 text-right text-ink-3">
                            {fmtSignedPct(q.downsideQ10Pct)}
                          </td>
                          <td className="py-2 pl-2 text-right">
                            {fmtSignedNum(q.sentimentScore, 2)}
                            {q.riskOnlyVeto && <span className="ml-1 text-hot">[风险否决]</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="mt-2.5 flex flex-wrap gap-3 font-mono text-ui-body-sm text-ink-3">
                  <span>排名：{note.quantRank !== null ? `#${note.quantRank}` : "榜外"}</span>
                  <span>融合分：{note.quantScore !== null ? (note.quantScore * 100).toFixed(1) : "--"}</span>
                  <span>情感分：{fmtSignedNum(note.sentimentScore, 2)}</span>
                </div>
              )}
            </div>

            {/* 2. 所属板块与主力资金共振 */}
            <div className="rounded-control border border-line-soft p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h5 className="text-ui-body-sm font-semibold text-ink">二、所属板块与资金共振</h5>
                {sec.sectorName && <span className="text-ui-label text-ink-4">归属板块：{sec.sectorName}</span>}
              </div>
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="rounded-mark bg-bg-sunk px-3.5 py-2.5 text-ui-body-sm">
                  <div className="text-ui-label text-ink-4">行业板块资金流</div>
                  {indFlow?.name ? (
                    <div className="mt-1 space-y-1">
                      <div className="font-medium text-ink">
                        {indFlow.name}{" "}
                        <span className={`font-mono ${pctToneClass(indFlow.changePct)}`}>
                          {fmtSignedPct(indFlow.changePct)}
                        </span>
                      </div>
                      <div className="font-mono text-ui-label text-ink-3">
                        主力净流{" "}
                        <strong className={pctToneClass(indFlow.mainNetYi)}>
                          {fmtSignedNum(indFlow.mainNetYi, 2, "亿")}
                        </strong>
                        {indFlow.leader ? ` · 领涨 ${indFlow.leader}` : ""}
                      </div>
                    </div>
                  ) : (
                    <div className="mt-1 text-ui-label text-ink-4">暂无匹配的行业资金快照</div>
                  )}
                </div>

                <div className="rounded-mark bg-bg-sunk px-3.5 py-2.5 text-ui-body-sm">
                  <div className="text-ui-label text-ink-4">概念板块 / 政策×资金共振</div>
                  {conFlow?.name ? (
                    <div className="mt-1 space-y-1">
                      <div className="font-medium text-ink">
                        {conFlow.name}{" "}
                        <span className={`font-mono ${pctToneClass(conFlow.changePct)}`}>
                          {fmtSignedPct(conFlow.changePct)}
                        </span>
                      </div>
                      <div className="font-mono text-ui-label text-ink-3">
                        主力净流{" "}
                        <strong className={pctToneClass(conFlow.mainNetYi)}>
                          {fmtSignedNum(conFlow.mainNetYi, 2, "亿")}
                        </strong>
                        {conFlow.leader ? ` · 领涨 ${conFlow.leader}` : ""}
                      </div>
                    </div>
                  ) : reso?.level ? (
                    <div className="mt-1 space-y-1">
                      <div className="font-medium text-accent-ink">
                        {reso.level}（评分 {reso.score ?? "--"}）
                      </div>
                      <div className="text-ui-label text-ink-3">
                        近 7 日联播 {reso.xwlb7dCount ?? 0} 次 · 趋势 {reso.xwlbTrend ?? "--"}
                      </div>
                    </div>
                  ) : (
                    <div className="mt-1 text-ui-label text-ink-4">暂无独立概念流或强共振信号</div>
                  )}
                </div>
              </div>
              {conFlow?.name && reso?.level && (
                <div className="mt-2.5 rounded-mark bg-accent-softer px-3.5 py-2 text-ui-label text-accent-ink">
                  政策×资金共振：<strong>{reso.level}</strong>（{reso.score ?? "--"}分 · 近7日联播 {reso.xwlb7dCount ?? 0} 次 · 趋势 {reso.xwlbTrend ?? "--"}）
                </div>
              )}
              {hotThemes.length > 0 && (
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-ui-label text-ink-3">
                  <span className="text-ink-4">当日主线热点：</span>
                  {hotThemes.map((t, i) => (
                    <span key={i} className="rounded-mark border border-line-soft px-2 py-0.5">
                      {t}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* 3. 新闻联播政策脉络 */}
            <div className="rounded-control border border-line-soft p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h5 className="text-ui-body-sm font-semibold text-ink">三、新闻联播政策脉络</h5>
                <span className="font-mono text-ui-label text-ink-4">
                  联播偏离度：{xwlb.divergenceDirection ?? "结构分化"} ({xwlb.divergenceScore ?? 0})
                </span>
              </div>
              {xwlbMentions.length > 0 ? (
                <div className="mt-2.5 space-y-2">
                  {xwlbMentions.map((m, i) => (
                    <div key={i} className="rounded-mark bg-bg-sunk px-3.5 py-2.5 text-ui-body-sm leading-[1.7]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-ui-label text-ink-4">{m.date ?? "--"}</span>
                        {m.sector && <Badge tone="neutral">{m.sector}</Badge>}
                        {m.direction && (
                          <Badge tone={m.direction.includes("利好") ? "hot" : m.direction.includes("利空") ? "ok" : "neutral"}>
                            {m.direction}
                          </Badge>
                        )}
                      </div>
                      {m.excerpt && <p className="mt-1.5 text-ink-2">{m.excerpt}</p>}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-2.5 text-ui-body-sm text-ink-4">近 10 日新闻联播暂无该板块/个股直接政策提及。</p>
              )}

              {xwlbDays.length > 0 && (
                <div className="mt-3 space-y-1.5 border-t border-line-soft pt-2.5">
                  <div className="text-ui-label font-medium text-ink-4">近期联播宏观基调</div>
                  {xwlbDays.slice(0, 2).map((d, i) => (
                    <div key={i} className="text-ui-label leading-[1.7] text-ink-3">
                      <span className="font-mono text-ink-4">{d.date}</span>
                      {d.mood && <span className="mx-1.5 font-medium text-ink-2">[{d.mood}]</span>}
                      <span>{d.summary}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 4. 投资洞察、研报、电报与决策复盘对照 */}
            <div className="rounded-control border border-line-soft p-3.5 space-y-3">
              <h5 className="text-ui-body-sm font-semibold text-ink">四、投资洞察、关联电报与历史决策对照</h5>

              {daily && (
                <div className="rounded-mark bg-bg-sunk px-3.5 py-2.5 text-ui-body-sm leading-[1.7]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-ui-label text-ink-4">股市日报 {daily.date}</span>
                    {daily.windDirection && <Badge tone="accent">{daily.windDirection}</Badge>}
                    {daily.riskAppetiteScore !== undefined && (
                      <span className="font-mono text-ui-label text-ink-3">
                        风险温度 {daily.riskAppetiteScore}/100
                      </span>
                    )}
                  </div>
                  {daily.title && <div className="mt-1.5 font-medium text-ink">{daily.title}</div>}
                  {daily.lead && <p className="mt-1 text-ui-label leading-[1.7] text-ink-3">{daily.lead}</p>}
                </div>
              )}

              {reportHits.length > 0 && (
                <div className="space-y-2">
                  <div className="text-ui-label font-medium text-ink-4">近期 AI 研报命中（{reportHits.length}）</div>
                  {reportHits.map((r, i) => (
                    <div key={i} className="rounded-mark border border-line-soft px-3.5 py-2.5 text-ui-body-sm leading-[1.7]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-ui-label text-ink-4">
                          {r.date} {r.slot ? SLOT_TEXT[r.slot] ?? r.slot : ""}
                        </span>
                        {r.matchType && <Badge tone="accent">{r.matchType}</Badge>}
                      </div>
                      {r.summary && <p className="mt-1.5 text-ink-2">{r.summary}</p>}
                    </div>
                  ))}
                </div>
              )}

              {telegraphs.length > 0 && (
                <div className="space-y-2">
                  <div className="text-ui-label font-medium text-ink-4">近 72 小时关联财联社电报（{telegraphs.length}）</div>
                  {telegraphs.map((t, i) => {
                    const ts = fmtCtimeBeijing(t.ctime);
                    return (
                      <div key={i} className="rounded-mark border border-line-soft px-3.5 py-2.5 text-ui-body-sm leading-[1.7]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={t.level === "A" ? "hot" : t.level === "B" ? "amber" : "neutral"}>
                            {t.level ?? "C"}级电报
                          </Badge>
                          {ts && <span className="font-mono text-ui-label text-ink-4">{ts}</span>}
                        </div>
                        {t.title && <div className="mt-1.5 text-ink">{t.title}</div>}
                        {t.aiSummary && <p className="mt-1 text-ui-label leading-[1.7] text-ink-3">AI 摘要：{t.aiSummary}</p>}
                      </div>
                    );
                  })}
                </div>
              )}

              {pastDecisions.length > 0 && (
                <div className="space-y-2">
                  <div className="text-ui-label font-medium text-ink-4">本股历史决策链（{pastDecisions.length}）</div>
                  {pastDecisions.map((d, i) => (
                    <div key={i} className="rounded-mark border border-line-soft px-3.5 py-2.5 text-ui-body-sm leading-[1.7]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-ui-label text-ink-4">{d.date}</span>
                        <Badge tone={d.action === "BUY" ? "accent" : d.action === "SELL" ? "amber" : "neutral"}>
                          {d.action ?? "--"}
                        </Badge>
                        {d.rank !== null && d.rank !== undefined && (
                          <span className="font-mono text-ui-label text-ink-3">量化 #{d.rank}</span>
                        )}
                        {d.verdict && <span className="text-ui-label text-ink-4">风控 {d.verdict}</span>}
                        {d.outcome && (
                          <Badge tone={d.outcome === "WIN" ? "ok" : d.outcome === "LOSS" ? "hot" : "neutral"}>
                            {d.outcome}
                            {typeof d.realizedReturn === "number" ? ` ${fmtSignedPct(d.realizedReturn * 100)}` : ""}
                          </Badge>
                        )}
                      </div>
                      {d.reasoning && <p className="mt-1.5 text-ui-label leading-[1.7] text-ink-3">{d.reasoning}</p>}
                      {d.reflection && <p className="mt-1 text-ui-label leading-[1.7] text-accent-ink">事后复盘：{d.reflection}</p>}
                    </div>
                  ))}
                </div>
              )}

              {recentReviews.length > 0 && (
                <div className="space-y-2">
                  <div className="text-ui-label font-medium text-ink-4">近期每日复盘纪律对照</div>
                  {recentReviews.slice(0, 2).map((rv, i) => (
                    <div key={i} className="rounded-mark bg-bg-sunk px-3.5 py-2.5 text-ui-label leading-[1.7] text-ink-3">
                      <div className="text-ui-body-sm font-medium text-ink-2">
                        <span className="mr-1.5 font-mono text-ui-label text-ink-4">{rv.date}</span>
                        {rv.headline}
                      </div>
                      {Array.isArray(rv.lessons) && rv.lessons.length > 0 && (
                        <ul className="mt-1.5 space-y-1">
                          {rv.lessons.slice(0, 2).map((ls, j) => (
                            <li key={j}>
                              • <strong className="text-ink-2">{ls.title}</strong>
                              {(ls.ruleUpdate || ls.rule_update) ? `：${ls.ruleUpdate || ls.rule_update}` : ""}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {!daily && reportHits.length === 0 && telegraphs.length === 0 && pastDecisions.length === 0 && recentReviews.length === 0 && (
                <p className="text-ui-body-sm text-ink-4">该期暂无额外日报/电报/历史复盘快照。</p>
              )}
            </div>
          </div>
        )}
      </div>
    </article>
  );
}

export interface TrackingDrawerProps {
  open: boolean;
  watch: TrackingWatchView | null;
  watches: TrackingWatchView[];
  onSelectWatch: (instrument: string) => void;
  onClose: () => void;
  position?: TradingConsoleResponse["positions"][number] | null;
  orders: TradingConsoleResponse["orderAttempts"];
  realizedTrades: TradingConsoleResponse["realizedTrades"];
  riskEvents: TradingConsoleResponse["riskEvents"];
  planEntries: Array<{
    planId: string;
    businessDate: string;
    marketRegime: string;
    item: TradePlanItemView;
    jev?: JevDecisionView;
  }>;
}

export function TrackingDrawer({
  open,
  watch,
  watches,
  onSelectWatch,
  onClose,
  position,
  orders,
  realizedTrades,
  riskEvents,
  planEntries,
}: TrackingDrawerProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const lastWatchRef = useRef<TrackingWatchView | null>(null);
  if (watch) lastWatchRef.current = watch;
  const shown = watch ?? lastWatchRef.current;

  useModal({ open, panel: panelRef, onClose });

  useEffect(() => {
    if (open && bodyRef.current) {
      bodyRef.current.scrollTo({ top: 0 });
    }
  }, [open, watch?.instrument]);

  if (typeof document === "undefined" || !shown) return null;

  const isHolding = shown.status === "HOLDING";
  const stanceInfo = TRACKING_STANCE_META[shown.latestStance] ?? {
    label: shown.latestStance,
    tone: "neutral" as const,
  };
  const latestNote = shown.notes[0] ?? null;
  const latestPlanEntry = planEntries[0] ?? null;
  const currentIdx = watches.findIndex((w) => w.instrument === shown.instrument);
  const canSwitch = watches.length > 1 && currentIdx >= 0;

  const goRelative = (delta: number) => {
    if (!canSwitch) return;
    const nextIdx = (currentIdx + delta + watches.length) % watches.length;
    const target = watches[nextIdx];
    if (target) onSelectWatch(target.instrument);
  };

  const primaryPct = isHolding ? shown.sinceEntryPct : shown.sinceExitPct;
  const signalScore = shown.latestSignalScore !== null ? Math.round(shown.latestSignalScore) : null;

  return createPortal(
    <Presence show={open} enter="anim-fade-in" exit="anim-fade-out" duration={220}>
      <div className="fixed inset-0 z-[70] flex justify-end">
        <button
          type="button"
          aria-label="关闭多维跟踪抽屉"
          tabIndex={-1}
          onClick={onClose}
          className="absolute inset-0 cursor-default bg-[rgba(8,14,15,0.42)] backdrop-blur-[2px]"
        />

        <aside
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className="drawer-panel anim-drawer-in relative flex h-full w-full max-w-[740px] flex-col border-l border-line bg-bg shadow-[-16px_0_48px_rgba(0,0,0,0.18)] outline-none"
        >
          {/* 顶部吸顶栏 */}
          <header className="shrink-0 border-b border-line bg-surface px-5 py-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 id={titleId} className="text-ui-heading-sm font-bold leading-snug text-ink">
                    {shown.stockName || shown.code}
                  </h2>
                  <span className="font-mono text-ui-label text-ink-4">{shown.code}</span>
                  {shown.sectorName && <Badge tone="neutral">{shown.sectorName}</Badge>}
                  <Badge tone={isHolding ? "accent" : "neutral"}>
                    {isHolding ? "持有中跟踪" : "卖后追踪复盘"}
                  </Badge>
                  <Badge tone={stanceInfo.tone}>{stanceInfo.label}</Badge>
                </div>
                <p className="mt-1 text-ui-caption-lg text-ink-4">
                  多维长期跟踪与复盘档案 · 已跟踪 {shown.trackingDays} 次（留档 {shown.notes.length} 期）
                  {!isHolding && shown.trackUntilDate ? ` · 追踪窗口至 ${shown.trackUntilDate}` : ""}
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {canSwitch && (
                  <div className="inline-flex items-center rounded-control border border-line bg-bg-sunk p-0.5">
                    <button
                      type="button"
                      aria-label="上一只跟踪标的"
                      onClick={() => goRelative(-1)}
                      className="grid size-7 place-items-center rounded-mark text-ink-3 transition-colors hover:bg-surface hover:text-ink"
                    >
                      <IconChevronLeft size={15} />
                    </button>
                    <span className="px-1.5 font-mono text-ui-caption text-ink-3">
                      {currentIdx + 1}/{watches.length}
                    </span>
                    <button
                      type="button"
                      aria-label="下一只跟踪标的"
                      onClick={() => goRelative(1)}
                      className="grid size-7 place-items-center rounded-mark text-ink-3 transition-colors hover:bg-surface hover:text-ink"
                    >
                      <IconChevronRight size={15} />
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  aria-label="关闭"
                  onClick={onClose}
                  className="grid size-9 place-items-center rounded-full text-ink-3 transition-colors hover:bg-bg-sunk hover:text-ink"
                >
                  <IconClose size={17} strokeWidth={2} />
                </button>
              </div>
            </div>
          </header>

          {/* 抽屉主滚动内容区 */}
          <div
            ref={bodyRef}
            className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-5 py-5 pb-[max(24px,env(safe-area-inset-bottom))]"
          >
            {/* 1. 核心绩效与持仓快照 */}
            <section className="space-y-2.5">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-control border border-line bg-surface p-3">
                  <div className="text-ui-caption text-ink-4">买入均价</div>
                  <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">
                    {shown.entryPrice > 0 ? `¥${shown.entryPrice.toFixed(2)}` : "--"}
                  </div>
                  <div className="mt-0.5 font-mono text-ui-caption-sm text-ink-4">
                    {fmtBeijingDateTime(shown.entryTime, shown.entryDate)}
                  </div>
                </div>

                {!isHolding && shown.exitPrice !== null ? (
                  <div className="rounded-control border border-line bg-surface p-3">
                    <div className="text-ui-caption text-ink-4">卖出均价</div>
                    <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">
                      ¥{shown.exitPrice.toFixed(2)}
                    </div>
                    <div className="mt-0.5 font-mono text-ui-caption-sm text-ink-4">
                      {fmtBeijingDateTime(shown.exitTime, shown.exitDate)}
                    </div>
                  </div>
                ) : (
                  <div className="rounded-control border border-line bg-surface p-3">
                    <div className="text-ui-caption text-ink-4">最新价格</div>
                    <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">
                      {shown.lastPrice > 0 ? `¥${shown.lastPrice.toFixed(2)}` : "--"}
                    </div>
                    <div className="mt-0.5 font-mono text-ui-caption-sm text-ink-4">
                      最近跟踪 {shown.lastTrackedDate ?? "--"}
                    </div>
                  </div>
                )}

                <div className="rounded-control border border-line bg-surface p-3">
                  <div className="text-ui-caption text-ink-4">
                    {isHolding ? "买入至今盈亏" : "卖后至今涨跌"}
                  </div>
                  <div className={`num mt-0.5 text-ui-body-lg font-bold ${pctToneClass(primaryPct)}`}>
                    {fmtSignedPct(primaryPct)}
                  </div>
                  <div className="mt-0.5 font-mono text-ui-caption-sm text-ink-4">
                    {!isHolding
                      ? `现价 ¥${shown.lastPrice > 0 ? shown.lastPrice.toFixed(2) : "--"}`
                      : shown.entrySignalScore !== null
                        ? `建仓信号 ${Math.round(shown.entrySignalScore)}/100`
                        : "模拟盘持仓"}
                  </div>
                </div>

                <div className="rounded-control border border-line bg-surface p-3">
                  <div className="text-ui-caption text-ink-4">最新信号强度</div>
                  <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">
                    {signalScore !== null ? `${signalScore}/100` : "--"}
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-bg-sunk">
                    <div
                      className={`h-full rounded-full ${
                        shown.latestStance === "STRONG_SELL"
                          ? "bg-hot"
                          : shown.latestStance === "WARN_EXIT" || shown.latestStance === "POST_SELL_MISSED"
                            ? "bg-amber"
                            : "bg-accent"
                      }`}
                      style={{ width: `${Math.max(0, Math.min(100, signalScore ?? 0))}%` }}
                    />
                  </div>
                </div>
              </div>

              {position && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-control border border-line-soft bg-surface px-3.5 py-2 font-mono text-ui-caption-lg text-ink-3">
                  <span>
                    当前持仓 <strong className="text-ink">{position.quantity}</strong> 股（可卖{" "}
                    <strong className="text-ink">{position.availableQuantity}</strong>）
                  </span>
                  <span>
                    持仓市值 <strong className="text-ink">{fmtMoney(position.marketValue)}</strong>
                  </span>
                  <span>
                    持仓成本 <strong className="text-ink">¥{position.avgCost.toFixed(2)}</strong>
                  </span>
                  {position.planId && <span className="text-ink-4">计划 {position.planId}</span>}
                </div>
              )}
            </section>

            {/* 2. 最新研判总览 */}
            {(shown.latestSummary || latestNote?.actionSuggestion) && (
              <section className="rounded-card border border-accent/25 bg-surface p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-ui-body font-bold text-ink">最新跟踪总览与执行纪律</h3>
                  <span className="font-mono text-ui-caption text-ink-4">
                    {shown.lastTrackedDate ?? "--"}
                    {latestNote?.modelUsed ? ` · ${latestNote.modelUsed}` : ""}
                  </span>
                </div>
                {shown.latestSummary && (
                  <p className="mt-2 text-ui-body-sm-plus font-medium leading-[1.75] text-ink">
                    <InlineMarkdown text={shown.latestSummary} />
                  </p>
                )}
                {latestNote?.actionSuggestion && (
                  <div className="mt-2.5 rounded-control bg-accent-softer px-3 py-2 text-ui-label leading-[1.65] text-ink">
                    <span className="font-semibold text-accent-ink">AI 跟踪建议：</span>
                    <InlineMarkdown text={latestNote.actionSuggestion} />
                  </div>
                )}
              </section>
            )}

            {/* 3. 原始买入 / 卖出逻辑与证伪底线（完整无截断） */}
            <section className="rounded-card border border-line bg-surface p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-ui-body font-bold text-ink">原始建仓 / 离场逻辑与证伪底线</h3>
                {latestPlanEntry && (
                  <span className="font-mono text-ui-caption text-ink-4">
                    {latestPlanEntry.planId} · {latestPlanEntry.marketRegime}
                  </span>
                )}
              </div>

              {shown.entryThesis && (
                <div className="rounded-control bg-bg-sunk px-3.5 py-3">
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-ui-caption font-semibold text-ink-3">
                    <span>原买入逻辑（完整记录）</span>
                    {shown.entrySignalScore !== null && (
                      <span className="font-mono text-ink-4">信号强度 {Math.round(shown.entrySignalScore)}/100</span>
                    )}
                  </div>
                  <MarkdownContent text={shown.entryThesis} density="compact" />
                </div>
              )}

              {shown.exitThesis && (
                <div className="rounded-control bg-bg-sunk px-3.5 py-3">
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-ui-caption font-semibold text-ink-3">
                    <span>原卖出逻辑（完整记录）</span>
                    {shown.exitSignalScore !== null && (
                      <span className="font-mono text-ink-4">卖出信号 {Math.round(shown.exitSignalScore)}/100</span>
                    )}
                  </div>
                  <MarkdownContent text={shown.exitThesis} density="compact" />
                </div>
              )}

              {latestPlanEntry && (
                <div className="space-y-2 border-t border-line-soft pt-3 text-ui-label">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={latestPlanEntry.item.action === "BUY" ? "accent" : latestPlanEntry.item.action === "SELL" ? "hot" : "neutral"}>
                      计划动作：{latestPlanEntry.item.action}
                    </Badge>
                    <span className="font-mono text-ui-caption text-ink-3">
                      目标仓位 {latestPlanEntry.item.targetWeightPct}% · 限价带 {latestPlanEntry.item.priceBand}
                    </span>
                    {latestPlanEntry.jev?.verdict && (
                      <Badge tone={latestPlanEntry.jev.verdict === "是" ? "ok" : "hot"}>
                        准入裁决：{latestPlanEntry.jev.verdict}
                        {latestPlanEntry.jev.yesProb !== undefined
                          ? ` (${(Number(latestPlanEntry.jev.yesProb) * 100).toFixed(0)}%)`
                          : ""}
                      </Badge>
                    )}
                  </div>

                  {Array.isArray(latestPlanEntry.item.signalReasons) && latestPlanEntry.item.signalReasons.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {latestPlanEntry.item.signalReasons.map((rs, i) => (
                        <span key={i} className="rounded-mark border border-line-soft bg-surface-2 px-2 py-0.5 text-ui-caption text-ink-3">
                          {rs}
                        </span>
                      ))}
                    </div>
                  )}

                  {latestPlanEntry.item.invalidationRule && (
                    <div className="rounded-mark border border-amber/30 bg-amber-soft px-3 py-2 text-ui-caption-lg leading-[1.6] text-ink">
                      <span className="font-semibold text-amber-ink">原定证伪条件：</span>
                      {latestPlanEntry.item.invalidationRule}
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* 4. 多期跟踪演化总表（≥2 期时显示） */}
            {shown.notes.length >= 2 && (
              <section className="rounded-card border border-line bg-surface p-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-ui-body font-bold text-ink">多期跟踪演化对比</h3>
                  <span className="text-ui-caption text-ink-4">点击期次可快速定位下方详情</span>
                </div>
                <div className="mt-2.5 overflow-x-auto">
                  <table className="w-full text-left text-ui-caption">
                    <thead>
                      <tr className="border-b border-line-soft text-ink-4">
                        <th className="py-1.5 pr-2 font-medium">跟踪日期</th>
                        <th className="py-1.5 px-2 text-right font-medium">快照价</th>
                        <th className="py-1.5 px-2 text-right font-medium">盈亏/卖后</th>
                        <th className="py-1.5 px-2 text-right font-medium">量化排名</th>
                        <th className="py-1.5 px-2 text-right font-medium">信号强度</th>
                        <th className="py-1.5 pl-2 font-medium">研判立场</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.notes.map((n) => {
                        const st = TRACKING_STANCE_META[n.stance] ?? { label: n.stance, tone: "neutral" as const };
                        const chg = n.phase === "HOLDING" ? n.pnlSinceEntryPct : n.changeSinceExitPct;
                        return (
                          <tr
                            key={n.id}
                            onClick={() => {
                              document.getElementById(`track-note-${n.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
                            }}
                            className="cursor-pointer border-b border-line-soft transition-colors last:border-0 hover:bg-bg-sunk"
                          >
                            <td className="py-2 pr-2 font-mono font-medium text-ink">{n.trackDate}</td>
                            <td className="py-2 px-2 text-right font-mono text-ink-2">¥{n.priceSnapshot.toFixed(2)}</td>
                            <td className={`py-2 px-2 text-right font-mono font-semibold ${pctToneClass(chg)}`}>
                              {fmtSignedPct(chg)}
                            </td>
                            <td className="py-2 px-2 text-right font-mono text-ink-3">
                              {n.quantRank !== null ? `#${n.quantRank}` : "--"}
                            </td>
                            <td className="py-2 px-2 text-right font-mono text-ink-2">{Math.round(n.signalStrength)}</td>
                            <td className="py-2 pl-2">
                              <Badge tone={st.tone}>{st.label}</Badge>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* 5. 逐期多维深度复盘时间轴 */}
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-ui-body-lg font-bold text-ink">
                  逐期多维跟踪复盘（{shown.notes.length} 期）
                </h3>
                <span className="text-ui-caption text-ink-4">按时间倒序 · 融合量化/板块/联播/洞察</span>
              </div>

              {shown.notes.length === 0 ? (
                <div className="rounded-card border border-line bg-surface p-5 text-ui-label text-ink-4">
                  已纳入长期跟踪池，等待下一交易时段（11:35 / 15:45 / 21:40）自动生成首条多维深度跟踪复盘。
                </div>
              ) : (
                <div className="space-y-3.5">
                  {shown.notes.map((n, idx) => (
                    <TrackingNoteTimelineCard key={n.id} note={n} index={idx} />
                  ))}
                </div>
              )}
            </section>

            {/* 6. 关联成交、委托与风控留痕 */}
            {(orders.length > 0 || realizedTrades.length > 0 || riskEvents.length > 0) && (
              <section className="rounded-card border border-line bg-surface p-4 space-y-3.5">
                <h3 className="text-ui-body font-bold text-ink">关联交易执行与风控审计留痕</h3>

                {realizedTrades.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-ui-caption font-medium text-ink-4">FIFO 闭环结算记录（{realizedTrades.length}）</div>
                    {realizedTrades.map((t) => (
                      <div
                        key={t.trade_key}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line-soft px-3 py-2 text-ui-caption-lg"
                      >
                        <div>
                          <div className="font-mono text-ink-2">
                            买 ¥{t.buy_price.toFixed(2)} ({fmtBeijingDateTime(t.buy_time, t.buy_date)}) → 卖 ¥{t.sell_price.toFixed(2)} ({fmtBeijingDateTime(t.sell_time, t.sell_date)})
                          </div>
                          <div className="font-mono text-ui-caption text-ink-4">
                            {t.quantity} 股 · 持仓 {t.holding_days} 天 · 税费 {fmtMoney(t.buy_fee + t.sell_fee)}
                          </div>
                        </div>
                        <div className="text-right font-mono">
                          <div className={`font-semibold ${pctToneClass(t.net_profit)}`}>
                            净收益 {fmtMoney(t.net_profit)} ({fmtSignedPct(t.net_return * 100)})
                          </div>
                          <div className="text-ui-caption text-ink-4">毛收益 {fmtMoney(t.gross_profit)}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {orders.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-ui-caption font-medium text-ink-4">委托流水（{orders.length}）</div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-ui-caption">
                        <thead>
                          <tr className="border-b border-line-soft text-ink-4">
                            <th className="py-1.5 pr-2 font-medium">时间 / 方向</th>
                            <th className="py-1.5 px-2 text-right font-medium">均价 × 股数</th>
                            <th className="py-1.5 px-2 font-medium">档位阶段</th>
                            <th className="py-1.5 pl-2 text-right font-medium">状态</th>
                          </tr>
                        </thead>
                        <tbody>
                          {orders.map((o) => (
                            <tr key={o.clientOrderId} className="border-b border-line-soft last:border-0">
                              <td className="py-2 pr-2">
                                <span className="font-medium text-ink">{o.side === "BUY" ? "买入" : o.side === "SELL" ? "卖出" : o.side}</span>
                                <span className="ml-1.5 font-mono text-ink-4">{fmtBeijingDateTime(o.createdAt, o.businessDate)}</span>
                              </td>
                              <td className="py-2 px-2 text-right font-mono text-ink">
                                ¥{(o.averageFillPrice || o.price).toFixed(2)} × {o.filledQuantity || o.quantity}
                              </td>
                              <td className="py-2 px-2 text-ink-3">
                                {o.urgencyStage} / {o.priceLevel}
                              </td>
                              <td className="py-2 pl-2 text-right">
                                <Badge tone={o.status === "FILLED" ? "ok" : o.status === "REJECTED" ? "hot" : "neutral"}>
                                  {o.status === "FILLED" ? "已成交" : o.status === "REJECTED" ? "已拒绝" : o.status}
                                </Badge>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {riskEvents.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-ui-caption font-medium text-ink-4">L1–L4 风控审计记录（{riskEvents.length}）</div>
                    {riskEvents.map((ev) => (
                      <div key={ev.id} className="rounded-control border border-line-soft px-3 py-2 text-ui-caption-lg">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <Badge tone={ev.action === "BLOCK" ? "hot" : "amber"}>
                              {ev.layer} · {ev.action}
                            </Badge>
                            <span className="font-mono text-ui-caption text-ink-4">{ev.ruleCode}</span>
                          </div>
                          <span className="font-mono text-ui-caption text-ink-4">{ev.businessDate}</span>
                        </div>
                        <p className="mt-1 text-ink-2">{ev.message}</p>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        </aside>
      </div>
    </Presence>,
    document.body,
  );
}
