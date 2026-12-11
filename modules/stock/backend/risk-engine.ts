import { sql } from "@aihot/backend/db";

export interface MacroRiskContext {
  riskAppetiteScore: number;
  breakRate: number;
  dtCount: number;
  killSwitchActive: boolean;
  killSwitchReason?: string | null;
  currentExposurePct?: number;
  cashCushionPct?: number;
  feeToGrossRatio?: number | null;
}

export interface RiskCheckCandidate {
  instrument: string;
  stockName: string;
  sectorName: string;
  action: "BUY" | "SELL" | "HOLD";
  targetWeightPct: number;
  isSt?: boolean;
  isStale?: boolean;
  riskOnlyVeto?: boolean;
  recentLimitDowns10d?: number;
  downsideQuantile?: number;
  allowedPrefixes?: string[];
  // Batch 1 a-stock-data 短线异动与排雷字段
  inMonitorPool?: boolean;
  hasPriceAnomaly?: boolean;
  anomalyRule?: string | null;
  upcomingLockupRatioPct?: number | null;
  upcomingLockupDays?: number | null;
  highPledgeRatioPct?: number | null;
  recentReductionPct?: number | null;
}

export interface RiskEventInput {
  businessDate: string;
  planId?: string | null;
  layer: "L1" | "L2" | "L3" | "L4";
  ruleCode: string;
  severity: "INFO" | "WARNING" | "HIGH" | "CRITICAL";
  action: "ALLOW" | "WARN" | "CAP" | "BLOCK";
  instrument?: string | null;
  message: string;
  detail?: Record<string, unknown>;
}

export interface RiskAuditSummary {
  passed: boolean;
  macroMaxExposurePct: number;
  macroRegimeLabel: string;
  blockedInstruments: string[];
  cappedWeights: Record<string, number>;
  events: RiskEventInput[];
}

/**
 * L1 市场宏观温度与盘面情绪仓位阀门（纯函数，确定性不可绕过）：
 * - 冰点（风险温度 < 25 或炸板率 > 45% 或跌停 > 50）：锁死总仓位 <= 20%
 * - 防御/震荡（风险温度 25~49）：总仓位 <= 50%
 * - 正常/偏多（风险温度 >= 50）：允许最高 85%
 */
export function computeMacroExposureCap(ctx: MacroRiskContext): { maxExposurePct: number; label: string; reason: string | null } {
  if (ctx.killSwitchActive) {
    return {
      maxExposurePct: 0,
      label: "熔断锁仓",
      reason: ctx.killSwitchReason || "账户级回撤熔断已激活，暂停新开仓",
    };
  }
  if (ctx.riskAppetiteScore < 25 || ctx.breakRate > 45 || ctx.dtCount > 50) {
    return {
      maxExposurePct: 20,
      label: "冰点防御",
      reason: `风险温度 ${ctx.riskAppetiteScore}/100 · 炸板率 ${ctx.breakRate}% · 跌停 ${ctx.dtCount} 家，L1 锁定仓位上限 20%`,
    };
  }
  if (ctx.riskAppetiteScore < 50) {
    return {
      maxExposurePct: 50,
      label: "震荡控仓",
      reason: `风险温度 ${ctx.riskAppetiteScore}/100 处于偏弱震荡区，L1 控制仓位上限 50%`,
    };
  }
  return {
    maxExposurePct: 85,
    label: "正常轮动",
    reason: null,
  };
}

/**
 * 四层确定性风控防火墙（L1 宏观 × L2 黑名单/RISK_ONLY 否决 × L3 集中度/熔断 × L4 价格与权限）。
 */
export function evaluateTradePlanRisk(opts: {
  businessDate: string;
  planId?: string | null;
  macro: MacroRiskContext;
  candidates: RiskCheckCandidate[];
  singleStockMaxPct?: number;
  sectorMaxPct?: number;
  allowedPrefixes?: string[];
  positions?: Array<{ instrument: string; sectorName: string; weightPct: number; projectedSaleFeePct: number }>;
}): RiskAuditSummary {
  const singleMax = opts.singleStockMaxPct ?? 35;
  const sectorMax = opts.sectorMaxPct ?? 50;
  const allowedPrefixes = opts.allowedPrefixes ?? ["SH60", "SZ00"];

  const events: RiskEventInput[] = [];
  const blockedInstruments: string[] = [];
  const cappedWeights: Record<string, number> = {};

  const macroCap = computeMacroExposureCap(opts.macro);
  if (macroCap.reason) {
    events.push({
      businessDate: opts.businessDate,
      planId: opts.planId,
      layer: opts.macro.killSwitchActive ? "L3" : "L1",
      ruleCode: opts.macro.killSwitchActive ? "KILL_SWITCH_ACTIVE" : "MACRO_REGIME_CAP",
      severity: opts.macro.killSwitchActive ? "CRITICAL" : "WARNING",
      action: opts.macro.killSwitchActive ? "BLOCK" : "CAP",
      message: macroCap.reason,
      detail: {
        riskAppetiteScore: opts.macro.riskAppetiteScore,
        breakRate: opts.macro.breakRate,
        dtCount: opts.macro.dtCount,
        maxExposurePct: macroCap.maxExposurePct,
      },
    });
  }

  const plannedExits = new Set(opts.candidates.filter((item) => item.action === "SELL").map((item) => item.instrument));
  const positions = opts.positions ?? [];
  const exits = positions.filter((position) => plannedExits.has(position.instrument));
  const releasedWeight = exits.reduce((sum, position) => sum + position.weightPct, 0);
  const saleFees = exits.reduce((sum, position) => sum + position.projectedSaleFeePct, 0);
  const equityAfterSales = Math.max(0.01, (100 - saleFees) / 100);
  const currentExposure = Math.max(0, (opts.macro.currentExposurePct ?? 0) - releasedWeight) / equityAfterSales;
  const projectedCash = opts.macro.cashCushionPct === undefined ? 100
    : (opts.macro.cashCushionPct + releasedWeight - saleFees) / equityAfterSales;
  const remainingMacroHeadroom = Math.max(0, macroCap.maxExposurePct - currentExposure);
  const buyHeadroom = Math.min(remainingMacroHeadroom, Math.max(0, projectedCash - 15));
  const cashCushionLow = projectedCash < 15;
  const feeThrottled =
    opts.macro.feeToGrossRatio !== undefined &&
    opts.macro.feeToGrossRatio !== null &&
    opts.macro.feeToGrossRatio > 1;
  const hasBuyCandidate = opts.candidates.some((c) => c.action === "BUY");

  if (hasBuyCandidate && currentExposure > 0 && remainingMacroHeadroom < 5) {
    events.push({
      businessDate: opts.businessDate,
      planId: opts.planId,
      layer: "L1",
      ruleCode: "EXISTING_EXPOSURE_AT_CAP",
      severity: "HIGH",
      action: "BLOCK",
      message: `当前持仓仓位 ${currentExposure.toFixed(1)}% 已达或超过环境上限 ${macroCap.maxExposurePct}%（${macroCap.label}），L1 冻结全部新增开仓`,
      detail: { currentExposurePct: currentExposure, maxExposurePct: macroCap.maxExposurePct },
    });
  }
  if (hasBuyCandidate && cashCushionLow) {
    events.push({
      businessDate: opts.businessDate,
      planId: opts.planId,
      layer: "L3",
      ruleCode: "CASH_CUSHION_BELOW_FLOOR",
      severity: "HIGH",
      action: "BLOCK",
      message: `可用现金垫仅 ${projectedCash.toFixed(1)}%（低于 15% 纪律线），L3 冻结全部新增开仓`,
      detail: { cashCushionPct: projectedCash },
    });
  }
  if (hasBuyCandidate && feeThrottled) {
    events.push({
      businessDate: opts.businessDate,
      planId: opts.planId,
      layer: "L3",
      ruleCode: "FEE_TO_GROSS_THROTTLE",
      severity: "HIGH",
      action: "BLOCK",
      message: `近期交易费用/毛利比达 ${(Number(opts.macro.feeToGrossRatio) * 100).toFixed(0)}%（>100% 触发最高档降频），L3 冻结新开仓、仅允许止损卖出`,
      detail: { feeToGrossRatio: opts.macro.feeToGrossRatio },
    });
  }

  const sectorAccum = new Map<string, number>();
  const weightByInstrument = new Map(positions.map((position) => [position.instrument, position.weightPct]));
  for (const position of positions) {
    if (plannedExits.has(position.instrument)) continue;
    const sector = position.sectorName || "未分类";
    sectorAccum.set(sector, (sectorAccum.get(sector) ?? 0) + position.weightPct / equityAfterSales);
  }
  let totalBuyWeight = 0;

  for (const c of opts.candidates) {
    if (c.action === "SELL") {
      cappedWeights[c.instrument] = 0;
      continue;
    }

    if (c.action === "HOLD") {
      cappedWeights[c.instrument] = weightByInstrument.get(c.instrument) ?? 0;
      continue;
    }

    // L2: Hard blacklists & RISK_ONLY event veto (never diluted by bullish news)
    if (c.action === "BUY" && opts.macro.killSwitchActive) {
      blockedInstruments.push(c.instrument);
      continue;
    }
    if (c.action === "BUY" && (cashCushionLow || feeThrottled || (currentExposure > 0 && remainingMacroHeadroom < 5))) {
      blockedInstruments.push(c.instrument);
      continue;
    }
    if (c.action === "BUY" && allowedPrefixes.length > 0 && !allowedPrefixes.some((p) => c.instrument.startsWith(p))) {
      blockedInstruments.push(c.instrument);
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L4",
        ruleCode: "PREFIX_NOT_ALLOWED",
        severity: "WARNING",
        action: "BLOCK",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 不在允许交易板块前缀（${allowedPrefixes.join("/")}）内`,
      });
      continue;
    }
    if (c.action === "BUY" && (c.isSt || c.isStale)) {
      blockedInstruments.push(c.instrument);
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "ST_OR_STALE_BLACKLIST",
        severity: "HIGH",
        action: "BLOCK",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 处于 ST/退市风险或停牌僵尸状态，L2 禁止买入`,
      });
      continue;
    }
    if (c.action === "BUY" && c.riskOnlyVeto) {
      blockedInstruments.push(c.instrument);
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "RISK_ONLY_EVENT_VETO",
        severity: "HIGH",
        action: "BLOCK",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 近 72 小时命中 RISK_ONLY 高危负面公告/电报，L2 一票否决`,
      });
      continue;
    }
    if (c.action === "BUY" && (c.recentLimitDowns10d ?? 0) > 2) {
      blockedInstruments.push(c.instrument);
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "RECENT_LIMIT_DOWN_STREAK",
        severity: "HIGH",
        action: "BLOCK",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 近 10 个交易日跌停 ${c.recentLimitDowns10d} 次，触发闪崩过滤`,
      });
      continue;
    }
    if (c.action === "BUY" && c.inMonitorPool) {
      blockedInstruments.push(c.instrument);
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "MONITOR_POOL_BLACKLIST",
        severity: c.hasPriceAnomaly ? "CRITICAL" : "HIGH",
        action: "BLOCK",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 处于交易所重点监控池${c.hasPriceAnomaly ? "且触发严重异常波动" : ""}，L2 禁止新开仓`,
      });
      continue;
    }
    if (
      c.action === "BUY" &&
      (c.upcomingLockupRatioPct ?? 0) >= 10 &&
      (c.upcomingLockupDays ?? 99) <= 7
    ) {
      blockedInstruments.push(c.instrument);
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "IMMINENT_LARGE_LOCKUP",
        severity: "HIGH",
        action: "BLOCK",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 未来 ${c.upcomingLockupDays} 天内面临占总股本 ${c.upcomingLockupRatioPct?.toFixed(1)}% 大额限售解禁，L2 拦截买入`,
      });
      continue;
    }
    if (c.action === "BUY" && (c.highPledgeRatioPct ?? 0) >= 50) {
      blockedInstruments.push(c.instrument);
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "HIGH_EQUITY_PLEDGE_VETO",
        severity: "HIGH",
        action: "BLOCK",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 股权质押比例高达 ${c.highPledgeRatioPct?.toFixed(1)}% (≥50%)，触发高质押爆仓风险过滤`,
      });
      continue;
    }

    // L3: Single-stock & sector concentration cap
    let w = Math.max(0, c.targetWeightPct);
    if (c.action === "BUY" && c.hasPriceAnomaly && w > 15) {
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "PRICE_ANOMALY_CAP",
        severity: "WARNING",
        action: "CAP",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 触发严重异常波动（${c.anomalyRule ?? "交易异动"}），单票仓位压降至 15%`,
      });
      w = 15;
    }
    if (
      c.action === "BUY" &&
      (c.upcomingLockupRatioPct ?? 0) >= 5 &&
      (c.upcomingLockupDays ?? 99) <= 14 &&
      w > 15
    ) {
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "UPCOMING_LOCKUP_CAP",
        severity: "WARNING",
        action: "CAP",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 14天内有 ${c.upcomingLockupRatioPct?.toFixed(1)}% 限售股解禁，单票仓位压降至 15%`,
      });
      w = 15;
    }
    if (c.action === "BUY" && (c.recentReductionPct ?? 0) >= 2 && w > 20) {
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "RECENT_HOLDER_REDUCTION_CAP",
        severity: "WARNING",
        action: "CAP",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 近 14 日重要股东减持 ${c.recentReductionPct?.toFixed(2)}%，单票仓位压降至 20%`,
      });
      w = 20;
    }
    if (c.action === "BUY" && (c.highPledgeRatioPct ?? 0) >= 40 && w > 20) {
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L2",
        ruleCode: "ELEVATED_PLEDGE_CAP",
        severity: "WARNING",
        action: "CAP",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 股权质押比例偏高 (${c.highPledgeRatioPct?.toFixed(1)}%)，单票仓位压降至 20%`,
      });
      w = 20;
    }
    if (w > singleMax) {
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L3",
        ruleCode: "SINGLE_STOCK_CAP",
        severity: "INFO",
        action: "CAP",
        instrument: c.instrument,
        message: `${c.stockName}(${c.instrument}) 建议仓位 ${w}% 超过单票上限，已自动压降至 ${singleMax}%`,
      });
      w = singleMax;
    }

    const sec = c.sectorName || "未分类";
    const usedSec = sectorAccum.get(sec) ?? 0;
    if (usedSec + w > sectorMax) {
      const allowed = Math.max(0, Math.floor((sectorMax - usedSec) * 10) / 10);
      events.push({
        businessDate: opts.businessDate,
        planId: opts.planId,
        layer: "L3",
        ruleCode: "SECTOR_CONCENTRATION_CAP",
        severity: "WARNING",
        action: allowed > 0 ? "CAP" : "BLOCK",
        instrument: c.instrument,
        message: `板块「${sec}」合计暴露超限 (${sectorMax}%)，${c.stockName} 调整为 ${allowed}%`,
      });
      w = allowed;
    }

    if (c.action === "BUY") {
      if (totalBuyWeight + w > buyHeadroom) {
        w = Math.max(0, Math.floor((buyHeadroom - totalBuyWeight) * 10) / 10);
      }
      if (w < 5) {
        blockedInstruments.push(c.instrument);
        continue;
      }
      totalBuyWeight += w;
    }

    sectorAccum.set(sec, usedSec + w);
    cappedWeights[c.instrument] = w;
  }

  return {
    passed: !opts.macro.killSwitchActive,
    macroMaxExposurePct: macroCap.maxExposurePct,
    macroRegimeLabel: macroCap.label,
    blockedInstruments,
    cappedWeights,
    events,
  };
}

export async function persistRiskEvents(events: RiskEventInput[]): Promise<void> {
  if (!events.length) return;
  for (const ev of events) {
    await sql`
      INSERT INTO stock_risk_events (
        business_date, plan_id, layer, rule_code, severity, action, instrument, message, detail_json
      )
      VALUES (
        ${ev.businessDate}::date, ${ev.planId ?? null}, ${ev.layer}, ${ev.ruleCode},
        ${ev.severity}, ${ev.action}, ${ev.instrument ?? null}, ${ev.message},
        ${sql.json((ev.detail ?? {}) as never)}
      )
    `;
  }
}
