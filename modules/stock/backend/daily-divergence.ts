import type {
  DailyQuantBaseline,
  DailySectorDivergenceRow,
  DivergenceDirection,
  IndexQuote,
  MarketSignalsSnapshot,
  SectorDivergenceStatus,
  SectorRankItem,
  WindDirection,
} from "./types.ts";

/**
 * 股市日报量化基线引擎（纯函数，零外部依赖）：
 * 在调用大模型撰写归因与策略之前，先根据当日真实指数、打板情绪、主力资金流向与
 * 《新闻联播》板块提及数据算出客观的：
 * 1) 盘面风险偏好温度（0-100）与股市风向基线；
 * 2) 联播政策情绪 vs 盘面实盘响应的偏离度基线（-100 反向背离 ~ +100 正向共振）；
 * 3) 联播重点板块逐一对照盘面表现的量化矩阵。
 */

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(n)));
}

function moodToScore(mood: string | null | undefined): number {
  if (!mood) return 0;
  if (mood.includes("多")) return 55;
  if (mood.includes("空")) return -55;
  return 0;
}

export function computeDailyQuantBaseline(opts: {
  indices: IndexQuote[];
  signals: MarketSignalsSnapshot | null;
  slotMoods: Array<{ slot: string; mood: string }>;
  xwlbMood: string | null;
  rank1d: SectorRankItem[];
  rank7d: SectorRankItem[];
}): {
  baseline: DailyQuantBaseline;
  sectorBaselineMatrix: DailySectorDivergenceRow[];
} {
  // 1. 指数涨跌均分（上证、深证、创业板、沪深300）
  const validIndices = opts.indices.filter((i) => i.value !== "--" && Number.isFinite(i.change));
  const avgIdxChange = validIndices.length > 0
    ? validIndices.reduce((acc, i) => acc + i.change, 0) / validIndices.length
    : 0;

  // 2. 盘面情绪与风险偏好基准分（0..100，中性 50）
  let risk = 50;
  risk += Math.max(-22, Math.min(22, avgIdxChange * 12));

  const s = opts.signals?.sentiment;
  if (s && (s.ztCount > 0 || s.dtCount > 0)) {
    const ztDtRatio = (s.ztCount - s.dtCount * 2) / Math.max(1, s.ztCount + s.dtCount);
    risk += ztDtRatio * 14;
    if (s.breakRate >= 40) risk -= 10;
    else if (s.breakRate >= 30) risk -= 5;
    else if (s.breakRate > 0 && s.breakRate <= 18) risk += 6;

    if (s.maxHeight >= 5) risk += 6;
    else if (s.maxHeight > 0 && s.maxHeight <= 2) risk -= 5;

    if (s.yztAvgPct !== null) {
      risk += Math.max(-8, Math.min(8, s.yztAvgPct * 2.5));
    }
  }

  // 结合盘后/晚间时段报告定性修正
  const latestSlot =
    opts.slotMoods.find((m) => m.slot === "evening") ??
    opts.slotMoods.find((m) => m.slot === "post") ??
    opts.slotMoods[0];
  if (latestSlot) {
    risk += moodToScore(latestSlot.mood) * 0.22;
  }

  const baseRiskScore = clamp(risk, 8, 95);
  let baseWindDirection: WindDirection = "震荡整理";
  if (baseRiskScore >= 70) baseWindDirection = "进攻偏多";
  else if (baseRiskScore >= 56) baseWindDirection = "结构轮动";
  else if (baseRiskScore >= 43) baseWindDirection = "震荡整理";
  else if (baseRiskScore >= 26) baseWindDirection = "防御偏空";
  else baseWindDirection = "冰点博弈";

  // 3. 联播重点板块 vs 今日盘面对照矩阵（优先取今日提及，再补齐近 7 天 Top）
  const todayBySlug = new Map(opts.rank1d.map((r) => [r.slug, r]));
  const picked: SectorRankItem[] = [];
  const seen = new Set<string>();
  for (const item of [...opts.rank1d, ...opts.rank7d]) {
    if (seen.has(item.slug)) continue;
    seen.add(item.slug);
    picked.push(item);
    if (picked.length >= 8) break;
  }

  const sectorBaselineMatrix: DailySectorDivergenceRow[] = [];
  let alignedCount = 0;
  let divergedCount = 0;
  let observedCount = 0;

  for (const sec of picked) {
    const todayCnt = todayBySlug.get(sec.slug)?.count ?? 0;
    const count7d = opts.rank7d.find((r) => r.slug === sec.slug)?.count ?? sec.count;
    const live = opts.signals?.sectorSignalsBySlug?.[sec.slug] ?? null;

    const changePct = live?.changePct ?? null;
    const mainNetYi = live?.mainNetYi ?? null;
    const hotCount = live?.hotStockCount ?? 0;
    const hasMarketData = changePct !== null || mainNetYi !== null || hotCount > 0;

    let status: SectorDivergenceStatus = "资金观望";
    let reason = "今日缺少活跃盘面资金记录，待后续放量验证";

    if (hasMarketData) {
      observedCount += 1;
      const strongUp = (changePct !== null && changePct >= 0.8) || (mainNetYi !== null && mainNetYi >= 1.0) || hotCount >= 2;
      const clearDown = (changePct !== null && changePct <= -0.6) || (mainNetYi !== null && mainNetYi <= -1.0);

      if (strongUp && !clearDown) {
        status = "正向共振";
        alignedCount += 1;
        reason = live?.resonanceLevel
          ? `盘面资金与政策形成「${live.resonanceLevel}」`
          : "政策提及与盘面资金流入/强势股表现同向共振";
      } else if (clearDown) {
        status = "反向背离";
        divergedCount += 1;
        reason = "联播政策偏暖但当日板块承压或主力净流出，呈现利好钝化/资金分歧";
      } else {
        status = "结构分化";
        reason = "板块涨跌温和，盘内个股分化，以轮动承接为主";
      }
    }

    const xwlbParts: string[] = [];
    if (todayCnt > 0) xwlbParts.push(`今日提及${todayCnt}次`);
    xwlbParts.push(`近7日${count7d}次`);
    if (sec.bullishCount > 0) xwlbParts.push("政策偏暖");

    const mktParts: string[] = [];
    if (changePct !== null) mktParts.push(`${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%`);
    if (mainNetYi !== null) mktParts.push(`主力${mainNetYi >= 0 ? "+" : ""}${mainNetYi.toFixed(2)}亿`);
    if (hotCount > 0) mktParts.push(`强势${hotCount}只`);

    sectorBaselineMatrix.push({
      sector: sec.name,
      sectorSlug: sec.slug,
      xwlbSignal: xwlbParts.join(" · "),
      marketAction: mktParts.length > 0 ? mktParts.join(" · ") : "暂无显著异动",
      changePct,
      mainNetYi,
      status,
      reason,
    });
  }

  // 4. 量化「联播偏离度」：-100（高度反向背离）~ 0（结构分化）~ +100（高度正向共振）
  const bullishRatio = picked.length > 0
    ? picked.filter((p) => p.bullishCount > 0).length / picked.length
    : 0.5;
  const xwlbPolicyScore = clamp(
    moodToScore(opts.xwlbMood) + (bullishRatio - 0.5) * 30,
    -100,
    100,
  );
  const marketActionScore = clamp((baseRiskScore - 50) * 2, -100, 100);

  // 板块同向率贡献（-1 ~ +1）
  const sectorAlignment = observedCount > 0
    ? (alignedCount - divergedCount) / observedCount
    : 0;

  let baseDivergenceScore = 0;
  let baseDivergenceDirection: DivergenceDirection = "结构分化";

  if (xwlbPolicyScore >= 15) {
    // 联播偏多/政策偏暖情景
    if (marketActionScore >= 15 && sectorAlignment >= 0.15) {
      baseDivergenceScore = clamp(35 + marketActionScore * 0.45 + sectorAlignment * 30, 30, 95);
      baseDivergenceDirection = "正向共振";
    } else if (marketActionScore <= -15) {
      // 联播偏多但盘面偏空：若部分核心板块仍强共振，属于偏负向的结构分化；若普遍走弱，属于典型反向背离
      const rawNeg = -35 + marketActionScore * 0.45 + sectorAlignment * 35;
      baseDivergenceScore = clamp(rawNeg, -92, -15);
      baseDivergenceDirection = baseDivergenceScore <= -38 ? "反向背离" : "结构分化";
    } else {
      baseDivergenceScore = clamp(marketActionScore * 0.6 + sectorAlignment * 35, -35, 45);
      baseDivergenceDirection = baseDivergenceScore >= 32
        ? "正向共振"
        : baseDivergenceScore <= -32
          ? "反向背离"
          : "结构分化";
    }
  } else if (xwlbPolicyScore <= -15) {
    // 联播偏谨慎/承压情景
    if (marketActionScore >= 20) {
      baseDivergenceScore = clamp(30 + marketActionScore * 0.5, 30, 85);
      baseDivergenceDirection = "正向超预期";
    } else if (marketActionScore <= -20) {
      baseDivergenceScore = clamp(-35 + marketActionScore * 0.45, -90, -30);
      baseDivergenceDirection = "负向共振";
    } else {
      baseDivergenceScore = clamp(marketActionScore * 0.5, -25, 25);
      baseDivergenceDirection = "结构分化";
    }
  } else {
    // 联播整体中性情景
    if (marketActionScore >= 25) {
      baseDivergenceScore = clamp(28 + marketActionScore * 0.5, 25, 80);
      baseDivergenceDirection = "正向超预期";
    } else if (marketActionScore <= -25) {
      baseDivergenceScore = clamp(-25 + marketActionScore * 0.45, -80, -25);
      baseDivergenceDirection = "反向背离";
    } else {
      baseDivergenceScore = clamp(sectorAlignment * 35 + marketActionScore * 0.35, -28, 28);
      baseDivergenceDirection = "结构分化";
    }
  }

  return {
    baseline: {
      baseRiskScore,
      baseWindDirection,
      xwlbPolicyScore,
      marketActionScore,
      baseDivergenceScore,
      baseDivergenceDirection,
    },
    sectorBaselineMatrix,
  };
}
