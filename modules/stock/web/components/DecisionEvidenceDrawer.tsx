import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Badge } from "@aihot/web/components/ui/Badge";
import { Presence } from "@aihot/web/components/ui/Presence";
import { useModal } from "@aihot/web/components/ui/modal";
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
} from "@aihot/web/components/icons";
import { InlineMarkdown, MarkdownContent } from "./MarkdownContent";
import type { DecisionLogView } from "../api";

const ACTION_META: Record<string, { label: string; tone: "ok" | "accent" | "amber" | "hot" | "neutral" }> = {
  BUY: { label: "买入 BUY", tone: "accent" },
  SELL: { label: "卖出 SELL", tone: "amber" },
  HOLD: { label: "观望/持有 HOLD", tone: "neutral" },
  RISK_BLOCKED: { label: "风控拦截", tone: "hot" },
};

const DECISION_TYPE_LABELS: Record<string, string> = {
  PLAN_GENERATED: "计划级总决策",
  BUY_DECISION: "买入建仓决策",
  SELL_DECISION: "卖出离场决策",
  HOLD_DECISION: "持仓续跟决策",
  RISK_BLOCKED: "风控拦截决策",
  EXECUTION_RESULT: "模拟盘执行回执",
};

const SIGNAL_LEVEL_LABELS: Record<string, { label: string; tone: "ok" | "accent" | "amber" | "hot" | "neutral" }> = {
  STRONG_BUY: { label: "强买入信号", tone: "accent" },
  STRONG_SELL: { label: "强卖出信号", tone: "hot" },
  HOLD_TRACK: { label: "持有跟踪", tone: "ok" },
  FILTERED: { label: "未达门槛过滤", tone: "neutral" },
};

const OUTCOME_META: Record<string, { label: string; tone: "ok" | "hot" | "neutral" }> = {
  WIN: { label: "已验真 · 盈利", tone: "ok" },
  LOSS: { label: "已验真 · 亏损", tone: "hot" },
  NEUTRAL: { label: "已验真 · 持平", tone: "neutral" },
  PENDING: { label: "待兑现", tone: "neutral" },
};

const RISK_VERDICT_META: Record<string, { label: string; tone: "ok" | "amber" | "hot" }> = {
  ALLOW: { label: "风控放行", tone: "ok" },
  CAP: { label: "风控降仓", tone: "amber" },
  BLOCK: { label: "风控拦截", tone: "hot" },
};

const ORDER_STATUS_META: Record<string, { label: string; tone: "ok" | "hot" | "amber" | "neutral" }> = {
  FILLED: { label: "已成交", tone: "ok" },
  PARTIAL: { label: "部分成交", tone: "amber" },
  REJECTED: { label: "已拒绝", tone: "hot" },
  CANCELLED: { label: "已撤单", tone: "neutral" },
  SUBMITTED: { label: "已报单", tone: "neutral" },
  RETAINED: { label: "按计划续持", tone: "ok" },
  OVERRIDDEN_BY_SELL: { label: "风控/止损转卖出", tone: "amber" },
  NO_HELD_POSITION: { label: "无对应持仓", tone: "neutral" },
};

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asNum(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function fmtPctRatio(v: number | null, signed = true): string {
  if (v === null) return "--";
  const pct = v * 100;
  return `${signed && pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
}

function fmtPctDirect(v: number | null, signed = false, digits = 1): string {
  if (v === null) return "--";
  return `${signed && v >= 0 ? "+" : ""}${v.toFixed(digits)}%`;
}

function fmtMoney(v: number | null): string {
  if (v === null) return "--";
  return `¥${v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtBeijingDateTime(iso: string | null | undefined, fallback?: string | null): string {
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
  return fallback ?? "--";
}

function pctToneClass(v: number | null): string {
  if (v === null || v === 0) return "text-ink";
  return v > 0 ? "text-hot" : "text-ok";
}

function ProbBar({ label, prob, tone = "accent" }: { label: string; prob: number; tone?: "accent" | "hot" | "amber" | "neutral" }) {
  const pct = Math.max(0, Math.min(100, prob * 100));
  const barCls =
    tone === "hot"
      ? "bg-hot"
      : tone === "amber"
        ? "bg-amber"
        : tone === "neutral"
          ? "bg-ink-4"
          : "bg-accent";
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-ui-label">
        <span className="text-ink-3">{label}</span>
        <span className="font-mono font-semibold text-ink">{pct.toFixed(1)}%</span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-bg-sunk">
        <div className={`h-full rounded-full ${barCls}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export interface DecisionEvidenceDrawerProps {
  open: boolean;
  decision: DecisionLogView | null;
  decisions: DecisionLogView[];
  onSelectDecision: (decisionKey: string) => void;
  onClose: () => void;
}

export function DecisionEvidenceDrawer({
  open,
  decision,
  decisions,
  onSelectDecision,
  onClose,
}: DecisionEvidenceDrawerProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const lastDecisionRef = useRef<DecisionLogView | null>(null);
  if (decision) lastDecisionRef.current = decision;
  const shown = decision ?? lastDecisionRef.current;

  const [showRawJson, setShowRawJson] = useState(false);
  const [copied, setCopied] = useState(false);

  useModal({ open, panel: panelRef, onClose });

  useEffect(() => {
    if (open && bodyRef.current) {
      bodyRef.current.scrollTo({ top: 0 });
    }
    setShowRawJson(false);
    setCopied(false);
  }, [open, decision?.decisionKey]);

  if (typeof document === "undefined" || !shown) return null;

  const currentIdx = decisions.findIndex((d) => d.decisionKey === shown.decisionKey);
  const canSwitch = decisions.length > 1 && currentIdx >= 0;
  const goRelative = (delta: number) => {
    if (!canSwitch) return;
    const nextIdx = (currentIdx + delta + decisions.length) % decisions.length;
    const target = decisions[nextIdx];
    if (target) onSelectDecision(target.decisionKey);
  };

  const actionInfo = ACTION_META[shown.action] ?? { label: shown.action, tone: "neutral" as const };
  const outcomeInfo = OUTCOME_META[shown.outcomeStatus] ?? { label: shown.outcomeStatus, tone: "neutral" as const };
  const riskInfo = RISK_VERDICT_META[shown.riskVerdict] ?? { label: `风控：${shown.riskVerdict}`, tone: "ok" as const };
  const decisionTypeLabel = DECISION_TYPE_LABELS[shown.decisionType] ?? shown.decisionType;

  const ev = asObj(shown.evidence);
  const macro = asObj(ev.macro);
  const candidateMeta = asObj(ev.candidateMeta);
  const thresholds = asObj(ev.signalThresholds);
  const appliedInsights = Array.isArray(ev.appliedReviewInsights) ? ev.appliedReviewInsights : [];
  const signalReasons = Array.isArray(ev.signalReasons) ? ev.signalReasons.map(String).filter(Boolean) : [];

  const evidenceHash = asStr(ev.evidenceHash);
  const targetWeightPct = asNum(ev.targetWeightPct);
  const priceBand = asStr(ev.priceBand);
  const invalidationRule = asStr(ev.invalidationRule);
  const signalScore = asNum(ev.signalScore);
  const signalLevelRaw = asStr(ev.signalLevel);
  const signalLevelInfo = signalLevelRaw
    ? SIGNAL_LEVEL_LABELS[signalLevelRaw] ?? { label: signalLevelRaw, tone: "neutral" as const }
    : null;

  // Macro fields
  const macroTemp = asNum(macro.riskAppetiteScore) ?? shown.riskTemp;
  const macroWind = asStr(macro.windDirection);
  const macroBreakRate = asNum(macro.breakRate);
  const macroZtCount = asNum(macro.ztCount);
  const macroDtCount = asNum(macro.dtCount);
  const macroMaxHeight = asNum(macro.maxHeight);
  const macroDivDir = asStr(macro.xwlbDivergenceDirection);
  const macroDivScore = asNum(macro.xwlbDivergenceScore);
  const macroMaxExp = asNum(macro.maxExposurePct);
  const macroRegime = asStr(macro.marketRegime);
  const macroKillSwitch = typeof macro.killSwitchActive === "boolean" ? macro.killSwitchActive : null;
  const hasMacro =
    macroTemp !== null ||
    Boolean(macroWind) ||
    macroBreakRate !== null ||
    macroZtCount !== null ||
    macroDtCount !== null ||
    Boolean(macroDivDir) ||
    macroMaxExp !== null;

  // Candidate quant meta fields
  const metaClose = asNum(candidateMeta.close);
  const metaLgb = asNum(candidateMeta.lgbPct);
  const metaXgb = asNum(candidateMeta.xgbPct);
  const metaLstm = asNum(candidateMeta.lstmPct);
  const metaExpRet = asNum(candidateMeta.expectedReturn);
  const metaUpProb = asNum(candidateMeta.upProb);
  const metaDownQ10 = asNum(candidateMeta.downsideQuantile);
  const riskFlags: Array<{ label: string; bad: boolean }> = [];
  if (typeof candidateMeta.riskOnlyVeto === "boolean") {
    riskFlags.push({ label: candidateMeta.riskOnlyVeto ? "触发高危负面否决" : "无高危负面", bad: candidateMeta.riskOnlyVeto });
  }
  if (typeof candidateMeta.isSt === "boolean") {
    riskFlags.push({ label: candidateMeta.isSt ? "ST 退市风险" : "非 ST", bad: candidateMeta.isSt });
  }
  if (typeof candidateMeta.inMonitorPool === "boolean") {
    riskFlags.push({ label: candidateMeta.inMonitorPool ? "交易所重点监控" : "未进监控池", bad: candidateMeta.inMonitorPool });
  }
  if (typeof candidateMeta.hasPriceAnomaly === "boolean") {
    riskFlags.push({ label: candidateMeta.hasPriceAnomaly ? "存在严重异动" : "无价格异动", bad: candidateMeta.hasPriceAnomaly });
  }
  const lockupRatio = asNum(candidateMeta.upcomingLockupRatioPct);
  if (lockupRatio !== null && lockupRatio > 0) {
    riskFlags.push({ label: `近期解禁 ${lockupRatio.toFixed(1)}%`, bad: lockupRatio >= 5 });
  }
  const pledgeRatio = asNum(candidateMeta.highPledgeRatioPct);
  if (pledgeRatio !== null && pledgeRatio > 0) {
    riskFlags.push({ label: `质押比例 ${pledgeRatio.toFixed(1)}%`, bad: pledgeRatio >= 40 });
  }
  const hasQuantBreakdown =
    shown.quantRank !== null ||
    shown.quantScore !== null ||
    shown.sentimentScore !== null ||
    metaClose !== null ||
    metaLgb !== null ||
    metaXgb !== null ||
    metaLstm !== null ||
    riskFlags.length > 0;

  // Jev AI decision
  const jev = shown.jevDecision ?? {};
  const hasJevBinary = Boolean(jev.verdict || jev.yesProb !== undefined || jev.pass !== undefined);
  const hasJevLegacy = Boolean(jev.actionChoice || jev.probabilities);
  const hasJev = hasJevBinary || hasJevLegacy;

  // Execution result
  const exec = asObj(shown.executionResult);
  const hasExec = Object.keys(exec).length > 0;
  const execStatus = asStr(exec.status);
  const execStatusInfo = execStatus
    ? ORDER_STATUS_META[execStatus] ?? { label: execStatus, tone: "neutral" as const }
    : null;
  const execSide = asStr(exec.side);
  const execQty = asNum(exec.quantity);
  const execFilledQty = asNum(exec.filled_quantity);
  const execPrice = asNum(exec.price);
  const execAvgFill = asNum(exec.average_fill_price);
  const execFee = asNum(exec.fee_total);
  const execStage = asStr(exec.urgency_stage);
  const execLevel = asStr(exec.price_level);
  const execError = asStr(exec.error_message);
  const execReason = asStr(exec.reason);
  const execLastPrice = asNum(exec.last_price);
  const execAvgCost = asNum(exec.avg_cost);
  const execHoldDays = asNum(exec.hold_days);
  const execPnlPct = asNum(exec.pnl_pct);
  const execCheckedAt = asStr(exec.checked_at);
  const isHoldReceipt = execStatus === "RETAINED" || execStatus === "NO_HELD_POSITION";
  const execOrderId = asStr(exec.client_order_id) ?? shown.clientOrderId;

  const hasSignalSection =
    signalScore !== null ||
    Boolean(signalLevelInfo) ||
    targetWeightPct !== null ||
    Boolean(priceBand) ||
    signalReasons.length > 0 ||
    Boolean(invalidationRule) ||
    Object.keys(thresholds).length > 0;

  const rawBundleText = JSON.stringify(
    {
      decisionKey: shown.decisionKey,
      businessDate: shown.businessDate,
      decisionType: shown.decisionType,
      planId: shown.planId,
      evidence: shown.evidence,
      jevDecision: shown.jevDecision,
      executionResult: shown.executionResult,
    },
    null,
    2,
  );

  const handleCopyJson = () => {
    void navigator.clipboard?.writeText(rawBundleText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  return createPortal(
    <Presence show={open} enter="anim-fade-in" exit="anim-fade-out" duration={220}>
      <div className="fixed inset-0 z-[70] flex justify-end">
        <button
          type="button"
          aria-label="关闭冻结证据抽屉"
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
                  <Badge tone={actionInfo.tone}>{actionInfo.label}</Badge>
                  <h2 id={titleId} className="text-ui-heading-sm font-bold leading-snug text-ink">
                    {shown.stockName || shown.instrument || "组合级决策"}
                  </h2>
                  {shown.code && <span className="font-mono text-ui-label text-ink-4">{shown.code}</span>}
                  {shown.sectorName && <Badge tone="neutral">{shown.sectorName}</Badge>}
                  <Badge tone={outcomeInfo.tone}>
                    {outcomeInfo.label}
                    {shown.realizedReturn !== null ? ` (${fmtPctRatio(shown.realizedReturn)})` : ""}
                  </Badge>
                  <Badge tone={riskInfo.tone}>{riskInfo.label}</Badge>
                </div>
                <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-label text-ink-4">
                  <span>{decisionTypeLabel}</span>
                  <span>·</span>
                  <span className="font-mono">{shown.businessDate}</span>
                  <span>·</span>
                  <span className="font-mono">{shown.modelUsed}</span>
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {canSwitch && (
                  <div className="inline-flex items-center rounded-control border border-line bg-bg-sunk p-0.5">
                    <button
                      type="button"
                      aria-label="上一条决策"
                      onClick={() => goRelative(-1)}
                      className="grid size-7 place-items-center rounded-mark text-ink-3 transition-colors hover:bg-surface hover:text-ink"
                    >
                      <IconChevronLeft size={15} />
                    </button>
                    <span className="px-1.5 font-mono text-ui-caption text-ink-3">
                      {currentIdx + 1}/{decisions.length}
                    </span>
                    <button
                      type="button"
                      aria-label="下一条决策"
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

          {/* 抽屉主滚动区 */}
          <div
            ref={bodyRef}
            className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-5 pb-[max(24px,env(safe-area-inset-bottom))]"
          >
            {/* 1. 冻结证据身份与审计元数据 */}
            <section className="rounded-card border border-line bg-surface p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-ui-body font-bold text-ink">冻结证据档案信息</h3>
                {evidenceHash && (
                  <span className="rounded-mark bg-bg-sunk px-2.5 py-0.5 font-mono text-ui-label text-ink-3">
                    SHA-256 指纹 #{evidenceHash}
                  </span>
                )}
              </div>
              <div className="mt-3 grid grid-cols-1 gap-2 text-ui-label sm:grid-cols-2">
                <div className="rounded-mark bg-bg-sunk px-3 py-2">
                  <span className="text-ink-4">决策时间（北京时间）：</span>
                  <span className="font-mono text-ink">{fmtBeijingDateTime(shown.createdAt, shown.businessDate)}</span>
                </div>
                <div className="rounded-mark bg-bg-sunk px-3 py-2">
                  <span className="text-ink-4">关联计划：</span>
                  <span className="font-mono text-ink">{shown.planId ?? "无（独立记录）"}</span>
                </div>
                {execOrderId && (
                  <div className="rounded-mark bg-bg-sunk px-3 py-2 sm:col-span-2">
                    <span className="text-ink-4">幂等委托号：</span>
                    <span className="font-mono text-ink">{execOrderId}</span>
                  </div>
                )}
              </div>
            </section>

            {/* 2. 完整决策依据与事后复盘 */}
            <section className="rounded-card border border-line bg-surface p-4 space-y-3">
              <h3 className="text-ui-body font-bold text-ink">决策依据与事后复盘</h3>
              <div className="rounded-tile border border-line-soft bg-surface-2 px-4 py-3.5">
                <MarkdownContent text={shown.reasoningMd} density="comfortable" />
              </div>
              {shown.postReflection && (
                <div className="rounded-control border border-accent/25 bg-accent-softer px-3.5 py-2.5 text-ui-body-sm leading-[1.7] text-ink">
                  <span className="font-semibold text-accent-ink">事后复盘点评：</span>
                  <InlineMarkdown text={shown.postReflection} />
                </div>
              )}
            </section>

            {/* 3. AI 准入裁决（Qwen Jev） */}
            {hasJev && (
              <section className="rounded-card border border-line bg-surface p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-ui-body font-bold text-ink">AI 准入裁决（Qwen Jev）</h3>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {jev.verdict && (
                      <Badge tone={jev.verdict === "是" ? "ok" : "hot"}>
                        裁决结果：{jev.verdict === "是" ? "是 · 允许准入" : "否 · 拒绝准入"}
                      </Badge>
                    )}
                    {jev.riskVeto !== undefined && (
                      <Badge tone={jev.riskVeto ? "hot" : "ok"}>
                        风险一票否决：{jev.riskVeto ? "已触发" : "未触发"}
                      </Badge>
                    )}
                  </div>
                </div>

                {hasJevBinary && (
                  <div className="space-y-2.5">
                    {jev.yesProb !== undefined && (
                      <ProbBar
                        label="模型判定「应当准入 (是)」的概率"
                        prob={Number(jev.yesProb)}
                        tone={jev.verdict === "是" ? "accent" : "hot"}
                      />
                    )}
                    {jev.noProb !== undefined && (
                      <ProbBar
                        label="模型判定「放弃/否决 (否)」的概率"
                        prob={Number(jev.noProb)}
                        tone="neutral"
                      />
                    )}
                    {(jev.modelUsed || jev.protocol) && (
                      <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-ui-label text-ink-4">
                        {jev.modelUsed && <span>裁决模型：{jev.modelUsed}</span>}
                        {jev.protocol && <span>协议：{jev.protocol}</span>}
                      </div>
                    )}
                  </div>
                )}

                {!hasJevBinary && hasJevLegacy && (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2 text-ui-body-sm">
                      {jev.actionChoice && <Badge tone="accent">动作判断：{jev.actionChoice}</Badge>}
                      {jev.convictionScore !== undefined && (
                        <span className="font-mono text-ink-2">信心等级 {jev.convictionScore}/5</span>
                      )}
                      {jev.confidence !== undefined && (
                        <span className="font-mono text-ink-2">
                          综合置信 {(Number(jev.confidence) * 100).toFixed(0)}%
                        </span>
                      )}
                    </div>
                    {jev.probabilities && (
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        {jev.probabilities.buy !== undefined && (
                          <ProbBar label="买入概率 (BUY)" prob={Number(jev.probabilities.buy)} tone="accent" />
                        )}
                        {jev.probabilities.hold !== undefined && (
                          <ProbBar label="持有概率 (HOLD)" prob={Number(jev.probabilities.hold)} tone="neutral" />
                        )}
                        {jev.probabilities.sell !== undefined && (
                          <ProbBar label="卖出概率 (SELL)" prob={Number(jev.probabilities.sell)} tone="hot" />
                        )}
                        {jev.probabilities.skip !== undefined && (
                          <ProbBar label="观望跳过 (SKIP)" prob={Number(jev.probabilities.skip)} tone="amber" />
                        )}
                      </div>
                    )}
                    {jev.rationale && (
                      <p className="rounded-mark bg-bg-sunk px-3.5 py-2.5 text-ui-body-sm leading-[1.7] text-ink-2">
                        {jev.rationale}
                      </p>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* 4. 交易信号、仓位计划与证伪底线 */}
            {hasSignalSection && (
              <section className="rounded-card border border-line bg-surface p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-ui-body font-bold text-ink">交易信号、目标仓位与证伪底线</h3>
                  {signalLevelInfo && <Badge tone={signalLevelInfo.tone}>{signalLevelInfo.label}</Badge>}
                </div>

                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                  {signalScore !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">综合信号强度</div>
                      <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">{Math.round(signalScore)}/100</div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-surface">
                        <div
                          className="h-full rounded-full bg-accent"
                          style={{ width: `${Math.max(0, Math.min(100, signalScore))}%` }}
                        />
                      </div>
                    </div>
                  )}
                  {targetWeightPct !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">目标仓位上限</div>
                      <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">{targetWeightPct}%</div>
                    </div>
                  )}
                  {priceBand && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">计划限价带</div>
                      <div className="mt-0.5 font-mono text-ui-body-sm font-semibold text-ink">{priceBand}</div>
                    </div>
                  )}
                  {asNum(thresholds.buy) !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">强信号买入 / 卖出线</div>
                      <div className="num mt-0.5 text-ui-body font-bold text-ink">
                        ≥{asNum(thresholds.buy)} / ≥{asNum(thresholds.sell) ?? "--"} 分
                      </div>
                    </div>
                  )}
                </div>

                {signalReasons.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-ui-label font-medium text-ink-4">触发信号因子（{signalReasons.length} 项）</div>
                    <div className="flex flex-wrap gap-1.5">
                      {signalReasons.map((rs, i) => (
                        <span
                          key={i}
                          className="rounded-mark border border-line-soft bg-surface-2 px-2.5 py-1 text-ui-label text-ink-2"
                        >
                          {rs}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {invalidationRule && (
                  <div className="rounded-control border border-amber/30 bg-amber-soft px-3.5 py-2.5 text-ui-body-sm leading-[1.7] text-ink">
                    <span className="font-semibold text-amber-ink">证伪底线（触发即退出）：</span>
                    {invalidationRule}
                  </div>
                )}
              </section>
            )}

            {/* 5. 量化模型分项与排雷指标 */}
            {hasQuantBreakdown && (
              <section className="rounded-card border border-line bg-surface p-4 space-y-3">
                <h3 className="text-ui-body font-bold text-ink">量化融合因子与排雷快照</h3>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  {shown.quantRank !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">横截面融合排名</div>
                      <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">#{shown.quantRank}</div>
                    </div>
                  )}
                  {shown.quantScore !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">融合综合分</div>
                      <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">
                        {(shown.quantScore * 100).toFixed(1)}
                      </div>
                    </div>
                  )}
                  {shown.sentimentScore !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">点时舆情情感</div>
                      <div className={`num mt-0.5 text-ui-body-lg font-bold ${pctToneClass(shown.sentimentScore)}`}>
                        {shown.sentimentScore >= 0 ? "+" : ""}
                        {shown.sentimentScore.toFixed(2)}
                      </div>
                    </div>
                  )}
                  {metaClose !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">决策时参考价</div>
                      <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">¥{metaClose.toFixed(2)}</div>
                    </div>
                  )}
                  {metaLgb !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">LightGBM 分位</div>
                      <div className="num mt-0.5 text-ui-body font-bold text-ink">{(metaLgb * 100).toFixed(1)}%</div>
                    </div>
                  )}
                  {metaXgb !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">XGBoost 分位</div>
                      <div className="num mt-0.5 text-ui-body font-bold text-ink">{(metaXgb * 100).toFixed(1)}%</div>
                    </div>
                  )}
                  {metaLstm !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">Ranking-LSTM 分位</div>
                      <div className="num mt-0.5 text-ui-body font-bold text-ink">{(metaLstm * 100).toFixed(1)}%</div>
                    </div>
                  )}
                  {metaExpRet !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">模型预期收益</div>
                      <div className={`num mt-0.5 text-ui-body font-bold ${pctToneClass(metaExpRet)}`}>
                        {fmtPctRatio(metaExpRet)}
                      </div>
                    </div>
                  )}
                  {metaUpProb !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">上行概率</div>
                      <div className="num mt-0.5 text-ui-body font-bold text-ink">{(metaUpProb * 100).toFixed(1)}%</div>
                    </div>
                  )}
                  {metaDownQ10 !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">下行 Q10 风险</div>
                      <div className="num mt-0.5 text-ui-body font-bold text-ink-2">{fmtPctRatio(metaDownQ10)}</div>
                    </div>
                  )}
                </div>

                {riskFlags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {riskFlags.map((flag, i) => (
                      <Badge key={i} tone={flag.bad ? "hot" : "ok"}>
                        {flag.label}
                      </Badge>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* 6. 当时大盘宏观与情绪环境 */}
            {hasMacro && (
              <section className="rounded-card border border-line bg-surface p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-ui-body font-bold text-ink">当时大盘宏观与情绪快照</h3>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {macroWind && <Badge tone="accent">{macroWind}</Badge>}
                    {macroRegime && <Badge tone="neutral">{macroRegime}</Badge>}
                    {macroKillSwitch && <Badge tone="hot">回撤熔断激活</Badge>}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  {macroTemp !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">风险偏好温度</div>
                      <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">{macroTemp}/100</div>
                    </div>
                  )}
                  {macroMaxExp !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">L1 仓位上限</div>
                      <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">{macroMaxExp}%</div>
                    </div>
                  )}
                  {macroBreakRate !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">全市场炸板率</div>
                      <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">
                        {fmtPctDirect(macroBreakRate, false, 1)}
                      </div>
                    </div>
                  )}
                  {(macroZtCount !== null || macroDtCount !== null) && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">涨停 / 跌停家数</div>
                      <div className="num mt-0.5 text-ui-body-lg font-bold text-ink">
                        {macroZtCount ?? "--"} / {macroDtCount ?? "--"}
                      </div>
                    </div>
                  )}
                  {macroMaxHeight !== null && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">最高连板高度</div>
                      <div className="num mt-0.5 text-ui-body font-bold text-ink">{macroMaxHeight} 板</div>
                    </div>
                  )}
                  {macroDivDir && (
                    <div className="rounded-control bg-bg-sunk p-3 sm:col-span-2">
                      <div className="text-ui-label text-ink-4">新闻联播与盘面偏离</div>
                      <div className="mt-0.5 text-ui-body-sm font-semibold text-ink">
                        {macroDivDir}
                        {macroDivScore !== null ? `（分值 ${macroDivScore}）` : ""}
                      </div>
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* 7. 本次决策参考的沉淀复盘心得 */}
            {appliedInsights.length > 0 && (
              <section className="rounded-card border border-line bg-surface p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-ui-body font-bold text-ink">本次决策引用的沉淀复盘心得</h3>
                  <span className="text-ui-label text-ink-4">{appliedInsights.length} 条生效纪律</span>
                </div>
                <div className="space-y-2">
                  {appliedInsights.map((raw, idx) => {
                    const item = asObj(raw);
                    const title = asStr(item.title) ?? `复盘纪律 #${idx + 1}`;
                    const tag = asStr(item.tag);
                    const actionRule = asStr(item.actionRule) ?? asStr(item.ruleUpdate) ?? asStr(item.summary);
                    return (
                      <div key={idx} className="rounded-control bg-bg-sunk px-3.5 py-2.5 text-ui-body-sm leading-[1.7]">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {tag && <Badge tone="neutral">{tag}</Badge>}
                          <span className="font-semibold text-ink">{title}</span>
                        </div>
                        {actionRule && <p className="mt-1 text-ui-label text-ink-2">{actionRule}</p>}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* 8. 模拟盘执行回执 */}
            {hasExec && (
              <section className="rounded-card border border-line bg-surface p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-ui-body font-bold text-ink">模拟盘撮合执行回执</h3>
                  {execStatusInfo && <Badge tone={execStatusInfo.tone}>{execStatusInfo.label}</Badge>}
                </div>
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  {execSide && (
                    <div className="rounded-control bg-bg-sunk p-3">
                      <div className="text-ui-label text-ink-4">执行动作</div>
                      <div className="mt-0.5 text-ui-body font-bold text-ink">
                        {execSide === "BUY" ? "买入" : execSide === "SELL" ? "卖出" : execSide === "HOLD" ? "继续持有" : execSide}
                      </div>
                    </div>
                  )}
                  {isHoldReceipt ? (
                    <>
                      {execQty !== null && (
                        <div className="rounded-control bg-bg-sunk p-3">
                          <div className="text-ui-label text-ink-4">持有股数</div>
                          <div className="num mt-0.5 text-ui-body font-bold text-ink">{execQty}</div>
                        </div>
                      )}
                      {(execLastPrice !== null || execAvgCost !== null) && (
                        <div className="rounded-control bg-bg-sunk p-3">
                          <div className="text-ui-label text-ink-4">核验价 / 持仓成本</div>
                          <div className="num mt-0.5 text-ui-body font-bold text-ink">
                            {execLastPrice !== null && execLastPrice > 0 ? `¥${execLastPrice.toFixed(2)}` : "--"} /{" "}
                            {execAvgCost !== null && execAvgCost > 0 ? `¥${execAvgCost.toFixed(2)}` : "--"}
                          </div>
                        </div>
                      )}
                      {(execPnlPct !== null || execHoldDays !== null) && (
                        <div className="rounded-control bg-bg-sunk p-3">
                          <div className="text-ui-label text-ink-4">浮盈亏 / 持仓天数</div>
                          <div className="num mt-0.5 text-ui-body font-bold text-ink">
                            {execPnlPct !== null ? fmtPctRatio(execPnlPct) : "--"}
                            {execHoldDays !== null ? ` · ${execHoldDays}天` : ""}
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      {(execFilledQty !== null || execQty !== null) && (
                        <div className="rounded-control bg-bg-sunk p-3">
                          <div className="text-ui-label text-ink-4">成交 / 委托股数</div>
                          <div className="num mt-0.5 text-ui-body font-bold text-ink">
                            {execFilledQty ?? 0} / {execQty ?? "--"}
                          </div>
                        </div>
                      )}
                      {(execAvgFill !== null || execPrice !== null) && (
                        <div className="rounded-control bg-bg-sunk p-3">
                          <div className="text-ui-label text-ink-4">成交均价 / 委托价</div>
                          <div className="num mt-0.5 text-ui-body font-bold text-ink">
                            {execAvgFill !== null && execAvgFill > 0 ? `¥${execAvgFill.toFixed(2)}` : "--"} /{" "}
                            {execPrice !== null ? `¥${execPrice.toFixed(2)}` : "--"}
                          </div>
                        </div>
                      )}
                      {execFee !== null && (
                        <div className="rounded-control bg-bg-sunk p-3">
                          <div className="text-ui-label text-ink-4">合计费用</div>
                          <div className="num mt-0.5 text-ui-body font-bold text-ink">{fmtMoney(execFee)}</div>
                        </div>
                      )}
                    </>
                  )}
                </div>
                {(execReason || execCheckedAt) && (
                  <div className="text-ui-label text-ink-3">
                    {execReason ? (
                      <>
                        留痕依据：<span className="font-mono text-ink">{execReason}</span>
                      </>
                    ) : null}
                    {execReason && execCheckedAt ? " · " : null}
                    {execCheckedAt ? `核验时间：${execCheckedAt}` : null}
                  </div>
                )}
                {(execStage || execLevel) && (
                  <div className="text-ui-label text-ink-3">
                    执行档位：<span className="font-mono text-ink">{execStage ?? "--"} / {execLevel ?? "--"}</span>
                  </div>
                )}
                {execError && (
                  <div className="rounded-control border border-hot/30 bg-hot-soft px-3.5 py-2.5 text-ui-body-sm text-hot">
                    执行异常 / 拒绝原因：{execError}
                  </div>
                )}
              </section>
            )}

            {/* 9. 原始冻结 JSON（折叠兜底，供技术审计核对） */}
            <section className="rounded-card border border-line bg-surface p-4">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setShowRawJson((v) => !v)}
                  className="flex flex-1 items-center justify-between rounded-control px-1 py-1 text-left text-ui-body-sm font-semibold text-ink-2 transition-colors hover:text-ink"
                >
                  <span>原始冻结 JSON 快照（技术审计核对用）</span>
                  <IconChevronDown
                    size={16}
                    className={`shrink-0 text-ink-4 transition-transform duration-200 ${showRawJson ? "rotate-180" : ""}`}
                  />
                </button>
                {showRawJson && (
                  <button
                    type="button"
                    onClick={handleCopyJson}
                    className="inline-flex shrink-0 items-center gap-1 rounded-control border border-line bg-surface px-2.5 py-1 text-ui-caption-lg font-medium text-ink-2 transition-colors hover:text-ink"
                  >
                    {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                    {copied ? "已复制" : "复制"}
                  </button>
                )}
              </div>
              {showRawJson && (
                <pre className="mt-3 max-h-[320px] overflow-auto rounded-control border border-line-soft bg-bg-sunk p-3 font-mono text-ui-label leading-[1.6] text-ink-2">
                  {rawBundleText}
                </pre>
              )}
            </section>
          </div>
        </aside>
      </div>
    </Presence>,
    document.body,
  );
}
