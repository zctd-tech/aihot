import type {
  MarketSignalsSnapshot,
  PolicyCapitalResonance,
  ResonanceLevel,
  SectorLiveSignal,
  SectorRankItem,
  StockPick,
} from "./types.ts";

/**
 * 政策 × 资金 × 盘面 × 重点关注标的 跨源关联引擎（纯函数，零外部依赖）。
 * 负责将东财板块资金流、同花顺涨停/强势题材归因、同花顺 451 标准板块词表、
 * 近 7 天《新闻联播》提及排行与当期 AI 重点关注标的无歧义打通。
 */

export interface StandardSectorMeta {
  slug: string;
  name: string;
  categoryGroup: string;
}

/** 东财/新浪/同花顺热点口径 → 同花顺标准板块名 高置信同义桥接词表 */
const ALIAS_TO_THS_SECTOR: Record<string, string[]> = {
  // 东财行业 & 概念口径
  旅游概念: ["旅游及酒店"],
  旅游酒店: ["旅游及酒店"],
  通信网络设备及器件: ["通信设备"],
  通信: ["通信设备", "通信服务"],
  光纤概念: ["光纤概念", "光通信", "通信设备"],
  一般零售: ["零售"],
  商贸零售: ["零售"],
  百货零售: ["零售"],
  百货: ["零售"],
  新零售: ["新零售", "零售"],
  医药生物: ["医疗服务", "化学制药", "生物制品"],
  流感: ["流感", "化学制药", "中药"],
  中药创新药: ["创新药", "中药"],
  农牧饲渔: ["农产品加工", "养殖业", "种植业与林业"],
  农业种植: ["种植业与林业", "农产品加工"],
  水产养殖: ["水产养殖", "养殖业"],
  航天航空: ["商业航天", "军工装备"],
  国防军工: ["军工装备", "军工电子"],
  通用设备: ["通用设备", "工业母机"],
  专用设备: ["专用设备", "工业母机"],
  电力行业: ["电力", "绿色电力"],
  工程建设: ["建筑装饰", "水利"],
  水利建设: ["水利"],
  多元金融: ["多元金融", "证券"],
  券商概念: ["证券"],
  券商金股: ["证券"],
  // 新浪行业 & 概念口径（零封 IP 备源桥接）
  电子信息: ["通信设备", "半导体", "消费电子"],
  生物制药: ["化学制药", "生物制品", "创新药"],
  商业百货: ["零售"],
  机械行业: ["通用设备", "专用设备", "工业母机"],
  农林牧渔: ["农产品加工", "种植业与林业", "养殖业"],
  造纸行业: ["造纸"],
  化工行业: ["化学制品", "化学原料"],
  汽车制造: ["汽车整车", "汽车零部件", "新能源汽车"],
  建筑建材: ["建筑装饰", "建筑材料", "水利"],
  农药化肥: ["农化制品"],
  煤炭行业: ["煤炭开采加工"],
  钢铁行业: ["钢铁"],
  家电行业: ["白色家电", "小家电"],
  酒店旅游: ["旅游及酒店"],
  供水供气: ["燃气", "电力"],
  环保行业: ["环境治理"],
  服装鞋类: ["服装家纺"],
  物资外贸: ["贸易", "跨境电商", "一带一路"],
  水泥行业: ["建筑材料"],
  飞机制造: ["军工装备", "商业航天"],
  发电设备: ["电力设备", "绿色电力"],
  金融行业: ["银行", "证券", "保险"],
  交通运输: ["物流", "公路铁路运输", "航运港口"],
  传媒娱乐: ["文化传媒"],
  军工航天: ["商业航天", "军工装备"],
  光伏: ["光伏概念", "绿色电力"],
  新能源: ["新能源汽车", "绿色电力"],
  海南自贸: ["海南自贸区"],
  水产品: ["水产养殖"],
};

export function normalizeBoardCore(raw: string): string {
  return raw
    .trim()
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/(概念股|概念|板块|行业|产业)$/g, "")
    .trim();
}

export interface SectorMatcher {
  byExact: Map<string, StandardSectorMeta>;
  byCore: Map<string, StandardSectorMeta[]>;
  all: StandardSectorMeta[];
}

export function createSectorMatcher(sectors: readonly StandardSectorMeta[]): SectorMatcher {
  const byExact = new Map<string, StandardSectorMeta>();
  const byCore = new Map<string, StandardSectorMeta[]>();
  for (const s of sectors) {
    byExact.set(s.name, s);
    const core = normalizeBoardCore(s.name);
    if (core.length >= 2) {
      const arr = byCore.get(core) ?? [];
      arr.push(s);
      byCore.set(core, arr);
    }
  }
  return { byExact, byCore, all: [...sectors] };
}

/**
 * 将外部板块名/同花顺热点题材标签映射到同花顺标准板块（可能命中 1~2 个相关细分板块）。
 * 优先级：精确同名 → 人工同义桥接 → 去后缀核心词精确相等 → 长度≥3 安全包含匹配。
 */
export function matchExternalLabelToSectors(
  label: string,
  matcher: SectorMatcher,
  preferSlugs?: ReadonlySet<string>,
): StandardSectorMeta[] {
  const trimmed = label.trim();
  if (!trimmed) return [];

  const pickPreferred = (candidates: StandardSectorMeta[]): StandardSectorMeta[] => {
    if (!preferSlugs || candidates.length <= 1) return candidates;
    const preferred = candidates.filter((c) => preferSlugs.has(c.slug));
    return preferred.length > 0 ? preferred : candidates;
  };

  const out: StandardSectorMeta[] = [];
  const pushUnique = (item: StandardSectorMeta | undefined) => {
    if (item && !out.some((x) => x.slug === item.slug)) out.push(item);
  };

  // 1. 精确同名
  pushUnique(matcher.byExact.get(trimmed));

  // 2. 人工高置信桥接
  for (const targetName of ALIAS_TO_THS_SECTOR[trimmed] ?? []) {
    pushUnique(matcher.byExact.get(targetName));
  }

  if (out.length > 0) return pickPreferred(out);

  // 3. 去后缀核心词精确一致（如 机器人概念 ↔ 机器人）
  const core = normalizeBoardCore(trimmed);
  if (core.length >= 2) {
    for (const c of matcher.byCore.get(core) ?? []) pushUnique(c);
    for (const targetName of ALIAS_TO_THS_SECTOR[core] ?? []) {
      pushUnique(matcher.byExact.get(targetName));
    }
  }
  if (out.length > 0) return pickPreferred(out);

  // 4. 长度 >= 3 的安全子串包含（如 中药创新药 -> 创新药，人形机器人 -> 机器人概念）
  if (core.length >= 3) {
    for (const sec of matcher.all) {
      const secCore = normalizeBoardCore(sec.name);
      if (secCore.length >= 3 && (core.includes(secCore) || secCore.includes(core))) {
        pushUnique(sec);
      }
    }
  }

  return pickPreferred(out).slice(0, 2);
}

export function enrichMarketSignalsWithXwlb(opts: {
  signals: MarketSignalsSnapshot;
  allSectors: readonly StandardSectorMeta[];
  rank7d: readonly SectorRankItem[];
  rank1d: readonly SectorRankItem[];
  focusStocks: readonly StockPick[];
}): MarketSignalsSnapshot {
  const { signals, allSectors, rank7d, rank1d, focusStocks } = opts;
  const rank7dBySlug = new Map(rank7d.map((r) => [r.slug, r]));
  const rank1dBySlug = new Map(rank1d.map((r) => [r.slug, r.count]));
  const hotSlugs = new Set(rank7d.map((r) => r.slug));
  const matcher = createSectorMatcher(allSectors);

  const sectorSlugByName: Record<string, string> = {};
  for (const s of allSectors) {
    sectorSlugByName[s.name] = s.slug;
  }

  // 每个标准板块聚合到的盘面信号桶
  const sectorSignalsBySlug: Record<string, SectorLiveSignal> = {};
  const ensureBucket = (sec: StandardSectorMeta): SectorLiveSignal => {
    let b = sectorSignalsBySlug[sec.slug];
    if (!b) {
      const r7 = rank7dBySlug.get(sec.slug);
      b = {
        slug: sec.slug,
        sectorName: sec.name,
        matchedBoardName: null,
        changePct: null,
        mainNetYi: null,
        leader: null,
        hotStockCount: 0,
        hotSamples: [],
        matchedThemes: [],
        xwlb7dCount: r7?.count ?? 0,
        xwlb1dCount: rank1dBySlug.get(sec.slug) ?? 0,
        xwlbTrend: r7?.trend ?? null,
        resonanceLevel: null,
      };
      sectorSignalsBySlug[sec.slug] = b;
    }
    return b;
  };

  // 先为所有近 7 天上榜联播板块建桶
  for (const r of rank7d) {
    ensureBucket({ slug: r.slug, name: r.name, categoryGroup: r.categoryGroup });
  }

  // 1. 遍历全量东财板块资金流索引（boardFlowIndex），挂载到对应标准板块
  for (const [boardName, flow] of Object.entries(signals.boardFlowIndex)) {
    const matched = matchExternalLabelToSectors(boardName, matcher, hotSlugs);
    for (const sec of matched) {
      const bucket = ensureBucket(sec);
      const isExact = sec.name === boardName;
      // 精确同名优先，否则取主力净流入更高者
      if (
        bucket.mainNetYi === null ||
        (isExact && bucket.matchedBoardName !== sec.name) ||
        (!isExact && bucket.matchedBoardName !== sec.name && flow.mainNetYi > bucket.mainNetYi)
      ) {
        bucket.matchedBoardName = boardName;
        bucket.changePct = flow.changePct;
        bucket.mainNetYi = flow.mainNetYi;
        bucket.leader = flow.leader || bucket.leader;
      }
    }
  }

  // 2. 富化 industryFlows / conceptFlows 行级联播徽章
  const enrichFlowRow = <T extends { name: string }>(row: T) => {
    const matched = matchExternalLabelToSectors(row.name, matcher, hotSlugs);
    const primary = matched.find((m) => rank7dBySlug.has(m.slug)) ?? matched[0];
    const r7 = primary ? rank7dBySlug.get(primary.slug) : undefined;
    return {
      ...row,
      xwlbSlug: primary?.slug ?? null,
      xwlbSectorName: primary?.name ?? null,
      xwlb7dCount: r7?.count ?? 0,
      xwlbTrend: r7?.trend ?? null,
    };
  };
  const industryFlows = signals.industryFlows.map(enrichFlowRow);
  const conceptFlows = signals.conceptFlows.map(enrichFlowRow);

  // 3. 富化同花顺强势题材归因（hotThemes），并回填到标准板块桶
  const hotThemes = signals.hotThemes.map((t) => {
    const matched = matchExternalLabelToSectors(t.theme, matcher, hotSlugs);
    for (const sec of matched) {
      const bucket = ensureBucket(sec);
      bucket.hotStockCount += t.count;
      if (!bucket.matchedThemes.includes(t.theme)) bucket.matchedThemes.push(t.theme);
      for (const sample of t.samples) {
        if (bucket.hotSamples.length < 4 && !bucket.hotSamples.includes(sample)) {
          bucket.hotSamples.push(sample);
        }
      }
    }
    const primary = matched.find((m) => rank7dBySlug.has(m.slug)) ?? matched[0];
    const r7 = primary ? rank7dBySlug.get(primary.slug) : undefined;
    return {
      ...t,
      xwlbSlug: primary?.slug ?? null,
      xwlbSectorName: primary?.name ?? null,
      xwlb7dCount: r7?.count ?? 0,
    };
  });

  // 4. 富化连板龙头（leaders）：解析 reason + industry 关联新闻联播板块与重点关注标的
  const focusCodeSet = new Set(focusStocks.map((s) => s.code));
  const leaders = signals.leaders.map((l) => {
    const tags = [
      ...l.reason.split(/[+＋、,，/｜|]/).map((s) => s.trim()).filter(Boolean),
      l.industry.trim(),
    ].filter(Boolean);
    let bestSec: StandardSectorMeta | undefined;
    let bestCount = -1;
    for (const tag of tags) {
      const matched = matchExternalLabelToSectors(tag, matcher, hotSlugs);
      for (const sec of matched) {
        const b = ensureBucket(sec);
        if (b.hotSamples.length < 4 && l.name && !b.hotSamples.includes(l.name)) {
          b.hotSamples.push(l.name);
        }
        if (b.hotStockCount === 0) b.hotStockCount = 1;
        const cnt = rank7dBySlug.get(sec.slug)?.count ?? 0;
        if (cnt > bestCount) {
          bestCount = cnt;
          bestSec = sec;
        }
      }
    }
    return {
      ...l,
      xwlbSlug: bestSec?.slug ?? null,
      xwlbSectorName: bestSec?.name ?? null,
      xwlb7dCount: bestCount > 0 ? bestCount : 0,
      inFocusReport: focusCodeSet.has(l.code),
    };
  });

  // 5. 按板块归口当期重点关注标的，并计算「政策 × 资金共振」主线榜
  const focusBySectorName = new Map<string, Array<{ code: string; name: string }>>();
  for (const st of focusStocks) {
    const arr = focusBySectorName.get(st.sector) ?? [];
    if (!arr.some((x) => x.code === st.code)) arr.push({ code: st.code, name: st.name });
    focusBySectorName.set(st.sector, arr);

    // 若重点关注标的的 sector 不在近 7 天榜但属于标准板块，也确保有桶
    const exactSec = matcher.byExact.get(st.sector);
    if (exactSec) ensureBucket(exactSec);
  }

  const resonances: PolicyCapitalResonance[] = [];
  for (const r of rank7d) {
    const bucket = sectorSignalsBySlug[r.slug];
    if (!bucket) continue;
    const hasPositiveFlow = (bucket.mainNetYi ?? 0) > 0.15;
    const hasHotStocks = bucket.hotStockCount > 0;
    if (!hasPositiveFlow && !hasHotStocks) continue;

    let level: ResonanceLevel;
    if (hasPositiveFlow && hasHotStocks) {
      level = "三振强共振";
    } else if (hasPositiveFlow) {
      level = "政策×资金";
    } else {
      level = "政策×涨停";
    }
    bucket.resonanceLevel = level;

    const flowScore = Math.max(0, bucket.mainNetYi ?? 0) * 2.2;
    const hotScore = bucket.hotStockCount * 2.5;
    const policyScore = r.count * 3 + (bucket.xwlb1dCount > 0 ? 4 : 0);
    const levelBonus = level === "三振强共振" ? 12 : 0;
    const score = Number((policyScore + flowScore + hotScore + levelBonus).toFixed(2));

    resonances.push({
      slug: r.slug,
      name: r.name,
      categoryGroup: r.categoryGroup,
      level,
      score,
      xwlb7dCount: r.count,
      xwlb1dCount: bucket.xwlb1dCount,
      xwlbTrend: r.trend,
      changePct: bucket.changePct,
      mainNetYi: bucket.mainNetYi,
      leader: bucket.leader,
      hotStockCount: bucket.hotStockCount,
      hotSamples: bucket.hotSamples.slice(0, 3),
      matchedThemes: bucket.matchedThemes.slice(0, 3),
      focusStocks: (focusBySectorName.get(r.name) ?? []).slice(0, 3),
    });
  }

  resonances.sort((a, b) => b.score - a.score);

  return {
    ...signals,
    hotThemes: hotThemes.slice(0, 10),
    leaders: leaders.slice(0, 8),
    industryFlows: industryFlows.slice(0, 12),
    conceptFlows: conceptFlows.slice(0, 12),
    resonances: resonances.slice(0, 8),
    sectorSignalsBySlug,
    sectorSlugByName,
  };
}
