import { z } from "zod";
import type {
  DailyEditionNavItem,
  DailyQuantBaseline,
  DailySectorDivergenceRow,
  IndexQuote,
  MacroRadarSnapshot,
  MarketSignalsSnapshot,
  PeriodEditionNavItem,
  ReportConstraints,
  ReportSlot,
  RiskRadarSnapshot,
  SectorRankItem,
  StockPeriodKind,
} from "./types.ts";

export const TELEGRAPH_ANALYZE_PROMPT_VERSION = "stock-telegraph-v2";
export const XWLB_PARSE_PROMPT_VERSION = "stock-xwlb-v2";
export const SLOT_REPORT_PROMPT_VERSION = "stock-slot-report-v4";
export const DAILY_EDITION_PROMPT_VERSION = "stock-daily-edition-v2";
export const PERIOD_EDITION_PROMPT_VERSION = "stock-period-edition-v1";

export const TelegraphAnalyzeSchema = z.object({
  summary: z.string().min(1),
  analysis_md: z.string().min(1),
});

export const XwlbMentionSchema = z.object({
  sector: z.string().min(1),
  sub_concepts: z.array(z.string()).default([]),
  direction: z.enum(["利好", "中性", "承压"]).default("中性"),
  excerpt: z.string().min(1),
});

export const XwlbParseSchema = z.object({
  summary: z.string().min(1),
  market_mood: z.enum(["偏多", "震荡", "偏空"]).default("震荡"),
  insight_md: z.string().default(""),
  items: z.array(z.object({
    seq: z.number().int().min(1),
    mentions: z.array(XwlbMentionSchema).default([]),
  })).default([]),
  stocks: z.array(z.record(z.string(), z.unknown())).default([]),
});

export const SlotReportSchema = z.object({
  summary: z.string().min(1),
  market_mood: z.enum(["偏多", "震荡", "偏空"]).default("震荡"),
  stocks: z.array(z.record(z.string(), z.unknown())).default([]),
});

const WindDirectionEnum = z.enum(["进攻偏多", "结构轮动", "震荡整理", "防御偏空", "冰点博弈"]);
const DivergenceDirectionEnum = z.enum(["正向共振", "正向超预期", "结构分化", "反向背离", "负向共振"]);
const SectorDivStatusEnum = z.enum(["正向共振", "正向超预期", "结构分化", "反向背离", "资金观望"]);
const PredictionStatusEnum = z.enum(["已兑现", "部分兑现", "证伪", "延续观察"]);
const ThemeStageEnum = z.enum(["新启动", "加速", "分歧", "延续", "退潮"]);

const HorizonStrategySchema = z.object({
  window: z.string().default(""),
  stance: z.string().default("结构性观察"),
  summary: z.string().default(""),
  drivers: z.array(z.string()).default([]),
  focus_sectors: z.array(z.string()).default([]),
  tactics: z.string().default(""),
  invalidation: z.string().default(""),
});

export const DailyEditionSchema = z.object({
  title: z.string().min(4),
  subtitle: z.string().default(""),
  lead_paragraph: z.string().min(20),
  style_verdict: z.object({
    headline: z.string().default(""),
    taboo: z.string().default(""),
  }).optional(),
  highlights: z.array(z.object({
    title: z.string().min(2),
    tag: z.string().default("焦点"),
    summary: z.string().default(""),
    anchor: z.string().optional(),
  })).default([]),
  cross_day: z.object({
    summary: z.string().default(""),
    prev_checks: z.array(z.object({
      date: z.string().default(""),
      prediction: z.string().default(""),
      actual: z.string().default(""),
      status: PredictionStatusEnum.catch("延续观察"),
      comment: z.string().default(""),
    })).default([]),
    theme_trajectories: z.array(z.object({
      theme: z.string().min(1),
      stage: ThemeStageEnum.catch("延续"),
      streak_days: z.number().int().min(1).max(60).catch(1),
      linked_dates: z.array(z.string()).default([]),
      evolution: z.string().default(""),
    })).default([]),
  }).default({ summary: "", prev_checks: [], theme_trajectories: [] }),
  market_wind: z.object({
    direction: WindDirectionEnum.catch("震荡整理"),
    risk_appetite_score: z.number().min(0).max(100).catch(50),
    capital_style: z.string().default("结构轮动"),
    summary: z.string().default(""),
    analysis: z.string().default(""),
    capital_drivers: z.array(z.string()).default([]),
    risk_alerts: z.array(z.string()).default([]),
    short_term_micro: z.object({
      ladder_summary: z.string().default(""),
      main_vs_branch: z.string().default(""),
      high_targets: z.array(z.object({
        name: z.string().min(1),
        code: z.string().nullable().optional(),
        status: z.string().default(""),
        note: z.string().default(""),
      })).default([]),
    }).optional(),
  }),
  xwlb_divergence: z.object({
    direction: DivergenceDirectionEnum.catch("结构分化"),
    score: z.number().min(-100).max(100).catch(0),
    summary: z.string().default(""),
    attribution: z.string().default(""),
    expectation_gap: z.string().default(""),
    sector_matrix: z.array(z.object({
      sector: z.string().min(1),
      status: SectorDivStatusEnum.catch("结构分化"),
      reason: z.string().default(""),
    })).default([]),
  }),
  horizons: z.object({
    short_term: HorizonStrategySchema,
    medium_term: HorizonStrategySchema,
    long_term: HorizonStrategySchema,
  }),
  key_events: z.array(z.object({
    time: z.string().default(""),
    level: z.string().default("B"),
    title: z.string().min(2),
    impact: z.string().default(""),
    sectors: z.array(z.string()).default([]),
    follow_up_date: z.string().nullable().optional(),
  })).default([]),
});

// Check the exact text we send, after a report's excerpt limit. Never drop a partial or edited heading.
function telegraphText(title: string | null, content: string, report = false) {
  if (!title || content.startsWith(`【${title}】`)) return content;
  return report ? `【${title}】${content}` : `标题：${title}\n内容：${content}`;
}

export function buildTelegraphAnalyzePrompt(title: string | null, content: string): { system: string; user: string } {
  const text = telegraphText(title, content);
  return {
    system: "你是深耕A股市场的资深宏观与行业策略分析师。只输出合法JSON，不要markdown代码块以外的额外说明。",
    user: `请基于以下【财联社电报原文】，进行客观、专业、简洁的A股投研解读，严格输出 JSON：
{
  "summary": "一句话核心结论（消息定性 + 直接受益/承压板块 + 1-2只龙头标的，45字内）",
  "analysis_md": "完整五段结构化解读（Markdown，包含：一、核心信息提炼；二、细分影响与产业链传导；三、相关个股梳理（必须写标准全称+6位代码，如贵州茅台（600519））；四、投资者实操关注点与风险提示；五、补充总结）"
}

要求：
1. 一切基于原文内容，信息不足时如实说明，不编造数据；
2. 个股必须标注标准A股全称与正确6位数字代码（主板60/000/001/002/003，创业板300/301，科创板688/689，北交所8/43/920）；
3. 严禁输出空话套话。

【待解读电报】
${text}`,
  };
}

export function buildTelegraphStreamPrompt(title: string | null, content: string): { system: string; user: string } {
  const text = telegraphText(title, content);
  return {
    system: "你是深耕A股市场的资深宏观与行业策略分析师，客观中立、结构清晰。",
    user: `请基于以下【财联社电报原文】，输出结构化 Markdown 深度解读（第一行请以「结论摘要：…」给出45字内核心结论，随后分五段输出）：
一、核心信息提炼（事件本质、时效、利好/利空/中性定性）
二、细分影响分析（大盘情绪、直接受益/承压板块、产业链传导）
三、相关个股梳理（必须标注标准全称+正确6位数字代码，如中芯国际（688981））
四、实操关注点与风险提示（短线/中线视角、主要风险与证伪点）
五、补充总结（1-2句核心博弈逻辑）

【待解读电报】
${text}`,
  };
}

export function buildXwlbParsePrompt(
  date: string,
  segments: Array<{ seq: number; title: string; body: string }>,
  sectors: Array<{ name: string; categoryGroup: string }>,
): { system: string; user: string } {
  const industries = sectors.filter((s) => s.categoryGroup === "同花顺行业").map((s) => s.name);
  const concepts = sectors.filter((s) => s.categoryGroup !== "同花顺行业").map((s) => s.name);
  const segText = segments
    .map((s) => `[#${s.seq}] 标题：${s.title}\n正文：${s.body.slice(0, 750)}`)
    .join("\n\n");

  return {
    system: "你是严谨的A股政策与行业研究分析师，只输出合法JSON，绝不自造同花顺词表外的板块名称。",
    user: `请逐条分析 ${date} 期央视《新闻联播》全部内容，完成两项任务：① 逐条映射到【同花顺官方行业与概念板块词表】并给出专属原文摘录；② 生成当日政策主线洞察与精选受益标的。

【同花顺官方行业板块（${industries.length} 个）】
${industries.join("、")}

【同花顺官方概念板块（${concepts.length} 个）】
${concepts.join("、")}

【严格规则】
1. 只能从上面两个同花顺板块列表中**一字不差地原字选取**，严禁自造、改写或缩写板块名。
2. 必须有原文中具体行业、产品、工程或政策抓手直接支撑才允许映射；严禁对“新质生产力”“高质量发展”等泛宏观词做猜测性发散；优先选择最精准、颗粒度最贴切的细分行业或概念板块（例如提及冰雪旅游选「冰雪产业」，提及算力中心选「算力租赁」或「东数西算(算力)」，提及6G选「6G概念」）。
3. 纯礼节外交、体育比分、灾害天气、无明确资本市场映射的条目，mentions 必须为空数组 []。
4. 普通单条新闻最多映射 3 个最直接相关板块；仅当标题包含「国内联播快讯」或「国际联播快讯」的合集条目允许最多映射 5 个板块。
5. 同一条新闻内同一板块最多出现 1 次；每个 mention 的 excerpt 必须摘录原文中**直接对应该板块的那一句子新闻**（45字内），严禁多个板块复用不相关摘录。
6. stocks 精选 6~10 只 A 股标的，code 必须为正确 6 位数字，sector 必须填写上方词表中的同花顺板块名，signal_source 统一写 "新闻联播政策"。

严格输出 JSON：
{
  "summary": "今日新闻联播核心政策主线一句话（30字内）",
  "market_mood": "偏多|震荡|偏空",
  "insight_md": "2~3段简洁政策与产业洞察（Markdown）",
  "items": [
    {
      "seq": 1,
      "mentions": [
        {
          "sector": "必须一字不差匹配同花顺词表中的板块名",
          "sub_concepts": ["补充关键词1", "补充关键词2"],
          "direction": "利好|中性|承压",
          "excerpt": "原文中直接支撑该板块的一句话（45字内）"
        }
      ]
    }
  ],
  "stocks": [
    {
      "name": "公司A股全称",
      "code": "6位股票代码",
      "market": "主板|创业板|科创板|北交所",
      "sector": "必须一字不差匹配同花顺板块名",
      "sub_concept": "细分亮点",
      "signal_source": "新闻联播政策",
      "gain_range": "+4%~+10%",
      "logic": "新闻联播直接依据+受益逻辑+操作方向（60字内）",
      "risk": "主要风险点（25字内）",
      "horizon": "短线|中线",
      "strength": "强|中|弱",
      "strength_reason": "政策直接受益|业绩超预期|资金异动|题材炒作"
    }
  ]
}

【${date} 新闻联播逐条正文】
${segText}`,
  };
}

const SLOT_LABELS: Record<ReportSlot, string> = {
  pre: "盘前洞察（08:30）",
  mid: "午间追踪（12:00）",
  post: "盘后复盘（15:30）",
  evening: "晚间政策综合（新闻联播后）",
};

function formatMacroAndRiskBlocks(
  macro?: MacroRadarSnapshot | null,
  riskRadar?: RiskRadarSnapshot | null,
): string {
  const sections: string[] = [];

  if (macro) {
    const mLines: string[] = [];
    if (macro.a50) {
      mLines.push(
        `- 富时中国A50期指：${macro.a50.last} (${macro.a50.changePct >= 0 ? "+" : ""}${macro.a50.changePct}%，更新时间 ${macro.a50.datetime})`,
      );
    }
    if (macro.yieldCurve?.y10 !== null && macro.yieldCurve?.y10 !== undefined) {
      const bp = macro.yieldCurve.y10ChangeBp !== null ? ` (${macro.yieldCurve.y10ChangeBp >= 0 ? "+" : ""}${macro.yieldCurve.y10ChangeBp}bp)` : "";
      const lprPart = macro.lpr ? ` ｜ LPR 1Y ${macro.lpr.lpr1y}% / 5Y ${macro.lpr.lpr5y ?? "--"}%` : "";
      const erpPart = macro.equityRiskPremiumPct !== null ? ` ｜ 沪深300股债性价比ERP ${macro.equityRiskPremiumPct}%` : "";
      mLines.push(`- 利率与股债锚（${macro.yieldCurve.date}）：10Y国债 ${macro.yieldCurve.y10}%${bp}${lprPart}${erpPart}`);
    }
    if (macro.csiValuations.length > 0) {
      const valTxt = macro.csiValuations
        .map((v) => `${v.name} PE=${v.peTotal ?? v.peCalc ?? "--"}${v.dividendYieldPct !== null ? `/股息${v.dividendYieldPct}%` : ""}`)
        .join("、");
      mLines.push(`- 中证宽基估值：${valTxt}`);
    }
    if (macro.macroCalendar.length > 0) {
      const calTxt = macro.macroCalendar
        .slice(0, 6)
        .map((e) => `[${e.time.slice(5)} ${e.country}] ${e.title}${e.actual !== null ? `(公布${e.actual}/预期${e.forecast ?? "--"})` : e.forecast !== null ? `(预期${e.forecast}/前值${e.previous ?? "--"})` : ""}`)
        .join("；");
      mLines.push(`- 近期中国重要宏观日历（重要度≥3）：${calTxt}`);
    }
    if (mLines.length > 0) {
      sections.push(`\n【宏观利率、外盘 A50 与宽基估值】\n${mLines.join("\n")}\n`);
    }
  }

  if (riskRadar && !riskRadar.degraded) {
    const rLines: string[] = [];
    if (riskRadar.dragonTigerTopBuy.length > 0) {
      const buyTxt = riskRadar.dragonTigerTopBuy
        .slice(0, 6)
        .map((x) => `${x.name}(${x.code} 净买+${(x.netBuyWan / 10000).toFixed(2)}亿/${x.changePct >= 0 ? "+" : ""}${x.changePct}%)`)
        .join("、");
      rLines.push(`- 龙虎榜净买前排（${riskRadar.dragonTigerDate}）：${buyTxt}`);
    }
    if (riskRadar.monitorPool.length > 0) {
      const monTxt = riskRadar.monitorPool.slice(0, 8).map((m) => `${m.name}(${m.code})`).join("、");
      rLines.push(`- ⚠️ 交易所重点监控池（共 ${riskRadar.monitorPool.length} 只，严禁作为高确定性买点推荐）：${monTxt}`);
    }
    if (riskRadar.anomalyPool.length > 0) {
      const anoTxt = riskRadar.anomalyPool
        .slice(0, 8)
        .map((a) => `${a.name}(${a.code} 偏离${a.deviationPct}%)`)
        .join("、");
      rLines.push(`- ⚠️ 严重异常波动异动池（${riskRadar.anomalyDate}，共 ${riskRadar.anomalyPool.length} 只）：${anoTxt}`);
    }
    if (riskRadar.upcomingLockups.length > 0) {
      const lockTxt = riskRadar.upcomingLockups
        .filter((l) => l.ratioPct >= 5)
        .slice(0, 6)
        .map((l) => `${l.name}(${l.code} ${l.freeDate}解禁${l.ratioPct}%)`)
        .join("、");
      if (lockTxt) rLines.push(`- ⚠️ 未来30天大额限售解禁排雷：${lockTxt}`);
    }
    if (riskRadar.recentReductions.length > 0) {
      const redTxt = riskRadar.recentReductions
        .filter((x) => Math.abs(x.changePctTotal) >= 1)
        .slice(0, 5)
        .map((x) => `${x.name}(${x.code} 减持${Math.abs(x.changePctTotal).toFixed(2)}%)`)
        .join("、");
      if (redTxt) rLines.push(`- ⚠️ 近14日重要股东大额减持：${redTxt}`);
    }
    if (rLines.length > 0) {
      sections.push(`\n【龙虎榜资金与短线排雷预警（选股与复盘必须参考避雷）】\n${rLines.join("\n")}\n`);
    }
  }

  return sections.join("");
}

export function buildSlotReportPrompt(opts: {
  date: string;
  slot: ReportSlot;
  topSectors: Array<{ name: string; count7d: number; todayCount: number; subConcepts: string[] }>;
  xwlbSummary: string | null;
  telegraphs: Array<{ time: string; level: string; title: string | null; content: string }>;
  marketSignals?: MarketSignalsSnapshot | null;
  macroRadar?: MacroRadarSnapshot | null;
  riskRadar?: RiskRadarSnapshot | null;
  constraints?: ReportConstraints;
}): { system: string; user: string } {
  const sectorLines = opts.topSectors.length
    ? opts.topSectors.map((s, i) => `${i + 1}. ${s.name}（近7天提及 ${s.count7d} 次，今日 ${s.todayCount} 次；细分：${s.subConcepts.join("、") || "无"}）`).join("\n")
    : "（暂无近 7 天新闻联播板块数据）";

  const teleLines = opts.telegraphs.length
    ? opts.telegraphs.map((t) => `[${t.time}][${t.level}级] ${telegraphText(t.title, t.content.slice(0, 120), true)}`).join("\n")
    : "（当前窗口暂无新增财联社电报）";

  let signal3Block = "";
  if (opts.marketSignals) {
    const ms = opts.marketSignals;
    const s = ms.sentiment;
    const parts: string[] = [];
    if (s.ztCount > 0 || s.dtCount > 0) {
      const ladderTxt = s.ladder.slice(0, 5).map((x) => `${x.days}板${x.count}家`).join(" / ");
      const yztTxt = s.yztAvgPct !== null ? `，昨涨停今均涨幅 ${s.yztAvgPct >= 0 ? "+" : ""}${s.yztAvgPct}%` : "";
      parts.push(`- 盘面情绪（${ms.date}）：涨停 ${s.ztCount} 家、跌停 ${s.dtCount} 家、炸板率 ${s.breakRate}%、最高 ${s.maxHeight} 连板${yztTxt}${ladderTxt ? `（梯队：${ladderTxt}）` : ""}`);
    }
    if (ms.industryFlows.length > 0) {
      const topInd = ms.industryFlows
        .slice(0, 5)
        .map((b) => `${b.name}(${b.mainNetYi >= 0 ? "+" : ""}${b.mainNetYi}亿/${b.changePct >= 0 ? "+" : ""}${b.changePct}%)`)
        .join("、");
      parts.push(`- 行业主力净流入 Top5：${topInd}`);
    }
    if (ms.conceptFlows.length > 0) {
      const topCon = ms.conceptFlows
        .slice(0, 5)
        .map((b) => `${b.name}(${b.mainNetYi >= 0 ? "+" : ""}${b.mainNetYi}亿/${b.changePct >= 0 ? "+" : ""}${b.changePct}%)`)
        .join("、");
      parts.push(`- 概念主力净流入 Top5：${topCon}`);
    }
    if (ms.resonances && ms.resonances.length > 0) {
      const resTxt = ms.resonances
        .slice(0, 6)
        .map((r) => {
          const flowPart = r.mainNetYi !== null ? `主力${r.mainNetYi >= 0 ? "+" : ""}${r.mainNetYi}亿` : "";
          const hotPart = r.hotStockCount > 0 ? `强势${r.hotStockCount}只` : "";
          return `${r.name}[${r.level}·联播7d${r.xwlb7dCount}次${flowPart ? `·${flowPart}` : ""}${hotPart ? `·${hotPart}` : ""}]`;
        })
        .join("、");
      parts.push(`- 已验证「新闻联播政策×盘面资金」共振板块：${resTxt}`);
    }
    if (ms.hotThemes.length > 0) {
      const topThemes = ms.hotThemes.slice(0, 6).map((t) => `${t.theme}(${t.count}只)`).join("、");
      parts.push(`- 同花顺涨停/强势股题材归因 Top6：${topThemes}`);
    }
    if (parts.length > 0) {
      signal3Block = `\n【信号三：实盘情绪与主力资金流向（用于交叉验证资金承接）】\n${parts.join("\n")}\n`;
    }
  }

  const macroAndRiskBlock = formatMacroAndRiskBlocks(opts.macroRadar, opts.riskRadar);
  const cLines: string[] = [];
  if (opts.constraints?.markets?.length) cLines.push(`只选以下市场：${opts.constraints.markets.join("、")}`);
  if (opts.constraints?.horizons?.length) cLines.push(`只选以下周期：${opts.constraints.horizons.join("、")}`);
  if (opts.constraints?.strengths?.length) cLines.push(`只选以下确定性：${opts.constraints.strengths.join("、")}`);
  const constraintBlock = cLines.length ? `\n【管理员筛选约束（必须严格遵守）】\n- ${cLines.join("\n- ")}\n` : "";

  return {
    system: "你是拥有20年实战经验的A股策略分析师，擅长将新闻联播持续政策主线、财联社盘中电报催化、宏观利率/A50与实盘资金情绪及风控排雷交叉印证。只输出合法JSON。",
    user: `【任务】生成 ${opts.date} · ${SLOT_LABELS[opts.slot]} 的多信号融合投资洞察与个股关注清单。

【信号一：近 7 天《新闻联播》板块提及次数排行 Top10】
${sectorLines}
最新新闻联播主线：${opts.xwlbSummary ?? "暂无"}

【信号二：当前窗口财联社重点电报】
${teleLines}
${signal3Block}${macroAndRiskBlock}${constraintBlock}
【严格要求】
1. 本期只列有具体公司依据的 A 股研究线索，按依据充分程度排序，最多 10 只，不设最低数量。缺少公司层面的证据时 stocks 返回 []。不得用板块热度推断个股订单、资金或涨幅，不预测收益，不给买卖指令。排除重点监控、严重异常波动、近期大额解禁或减持标的。
2. 每只标的必须准确标注 signal_source：
   - "双信号共振"：所属板块位列近 7 天新闻联播热榜，且当前电报或盘面资金存在直接催化；
   - "新闻联播政策"：主要由新闻联播政策持续催化；
   - "财联社催化"：主要由财联社突发/业绩/行业电报催化；
3. code 必须是真实正确的 6 位数字代码（北交所请优先使用迁移后的 920xxx 新代码，不要使用已停用的 43x/83x/87x 老代码），sector 优先使用上面排行榜中的一级标准板块名；
4. 严格输出 JSON：
{
  "summary": "本时段核心投资主线一句话（板块+驱动逻辑，35字内）",
  "market_mood": "偏多|震荡|偏空",
  "stocks": [
    {
      "name": "公司A股全称",
      "code": "6位股票代码",
      "market": "主板|创业板|科创板|北交所",
      "sector": "一级标准板块名",
      "sub_concept": "细分概念",
      "signal_source": "双信号共振|新闻联播政策|财联社催化",
      "logic": "明确哪条电报或数据指向这家公司、受益环节和下一项可核查指标（80字内）",
      "risk": "哪些事实会推翻本条判断（40字内）",
      "horizon": "短线|中线",
      "strength": "强|中|弱",
      "strength_reason": "政策直接受益|业绩超预期|资金异动|题材炒作"
    }
  ]
}`,
  };
}

export function buildDailyEditionPrompt(opts: {
  date: string;
  indices: IndexQuote[];
  signals: MarketSignalsSnapshot | null;
  macroRadar?: MacroRadarSnapshot | null;
  riskRadar?: RiskRadarSnapshot | null;
  slotReports: Array<{ slot: ReportSlot; mood: string; summary: string }>;
  xwlbDay: { date: string; mood: string; summary: string; insightMd: string } | null;
  rank1d: SectorRankItem[];
  rank7d: SectorRankItem[];
  rank30d: SectorRankItem[];
  baseline: DailyQuantBaseline;
  sectorBaselineMatrix: DailySectorDivergenceRow[];
  recentEditions: Array<
    DailyEditionNavItem & {
      leadParagraph: string;
      shortTermSummary: string;
      themeNames: string[];
    }
  >;
  fallbackHistory: Array<{ date: string; xwlbMood: string; xwlbSummary: string; reportMood: string | null; reportSummary: string | null }>;
  telegraphs: Array<{ time: string; level: string; title: string | null; content: string }>;
}): { system: string; user: string } {
  const idxLines = opts.indices
    .map((i) => `${i.name}: ${i.value} (${i.change >= 0 ? "+" : ""}${i.change}%)`)
    .join(" ｜ ");

  const slotLines = opts.slotReports.length > 0
    ? opts.slotReports.map((r) => `- ${SLOT_LABELS[r.slot]} [${r.mood}]：${r.summary}`).join("\n")
    : "（当日尚无时段报告）";

  const ms = opts.signals;
  const marketLines: string[] = [];
  if (ms) {
    const s = ms.sentiment;
    const ladderTxt = s.ladder.slice(0, 5).map((x) => `${x.days}板${x.count}家`).join("/");
    marketLines.push(
      `涨停 ${s.ztCount} 家 / 跌停 ${s.dtCount} 家 / 炸板率 ${s.breakRate}% / 最高 ${s.maxHeight} 连板` +
      (s.yztAvgPct !== null ? ` / 昨涨停均涨 ${s.yztAvgPct >= 0 ? "+" : ""}${s.yztAvgPct}%` : "") +
      (s.promotionRate !== null ? ` / 晋级率 ${s.promotionRate}%` : "") +
      (ladderTxt ? `（梯队：${ladderTxt}）` : ""),
    );
    if (ms.industryFlows.length > 0) {
      marketLines.push(
        `行业主力流入 Top6：${ms.industryFlows.slice(0, 6).map((b) => `${b.name}(${b.mainNetYi >= 0 ? "+" : ""}${b.mainNetYi}亿/${b.changePct >= 0 ? "+" : ""}${b.changePct}%)`).join("、")}`,
      );
    }
    if (ms.conceptFlows.length > 0) {
      marketLines.push(
        `概念主力流入 Top6：${ms.conceptFlows.slice(0, 6).map((b) => `${b.name}(${b.mainNetYi >= 0 ? "+" : ""}${b.mainNetYi}亿/${b.changePct >= 0 ? "+" : ""}${b.changePct}%)`).join("、")}`,
      );
    }
    if (ms.hotThemes.length > 0) {
      marketLines.push(
        `同花顺强势题材归因 Top8：${ms.hotThemes.slice(0, 8).map((t) => `${t.theme}(${t.count}只${t.xwlb7dCount ? `·联播7d${t.xwlb7dCount}次` : ""})`).join("、")}`,
      );
    }
    if (ms.leaders.length > 0) {
      marketLines.push(
        `连板/高标梯队 Top8：${ms.leaders.slice(0, 8).map((l) => `${l.name}(${l.code}) ${l.limitDays}板${l.boardType ? `·${l.boardType}` : ""}${l.sealFundYi > 0 ? `·封单${l.sealFundYi}亿` : ""}${l.firstSeal ? `·首封${l.firstSeal.slice(0, 5)}` : ""}｜${l.reason || l.industry || "无归因"}`).join("；")}`,
      );
    }
    if (ms.resonances && ms.resonances.length > 0) {
      marketLines.push(
        `政策×盘面共振板块：${ms.resonances.slice(0, 6).map((r) => `${r.name}[${r.level}·联播7d${r.xwlb7dCount}次·主力${r.mainNetYi !== null ? `${r.mainNetYi >= 0 ? "+" : ""}${r.mainNetYi}亿` : "未知"}·强势${r.hotStockCount}只]`).join("、")}`,
      );
    }
  }

  const matrixLines = opts.sectorBaselineMatrix.length > 0
    ? opts.sectorBaselineMatrix
        .map((m) => `- ${m.sector}｜联播：${m.xwlbSignal}｜盘面：${m.marketAction}｜初判：${m.status}`)
        .join("\n")
    : "（暂无联播板块对照数据）";

  const xwlbBlock = opts.xwlbDay
    ? `日期：${opts.xwlbDay.date}｜定调：${opts.xwlbDay.mood}\n核心主线：${opts.xwlbDay.summary}\n政策洞察：${opts.xwlbDay.insightMd.slice(0, 480)}\n近7天高频板块 Top8：${opts.rank7d.slice(0, 8).map((s) => `${s.name}(${s.count}次/${s.trend})`).join("、")}\n近30天持续主线 Top6：${opts.rank30d.slice(0, 6).map((s) => `${s.name}(${s.count}次)`).join("、")}`
    : `（当日《新闻联播》尚未入库）\n近7天高频板块 Top8：${opts.rank7d.slice(0, 8).map((s) => `${s.name}(${s.count}次/${s.trend})`).join("、")}`;

  let historyBlock = "";
  if (opts.recentEditions.length > 0) {
    historyBlock = opts.recentEditions
      .map(
        (e) =>
          `[${e.date} 第${e.issueNumber}期] 《${e.title}》｜风向：${e.windDirection}(风险偏好${e.riskAppetiteScore})｜联播偏离：${e.xwlbDivergenceDirection}(${e.xwlbDivergenceScore >= 0 ? "+" : ""}${e.xwlbDivergenceScore})\n` +
          `  导语：${e.leadParagraph.slice(0, 120)}\n` +
          `  当时短期研判：${e.shortTermSummary.slice(0, 100)}\n` +
          `  追踪主线：${e.themeNames.join("、") || "无"}`,
      )
      .join("\n");
  } else if (opts.fallbackHistory.length > 0) {
    historyBlock =
      "（本期为首期正式《股市复盘 · 日报》，以下为前几日历史《新闻联播》与时段洞察，请据此建立跨日关联与前情脉络）：\n" +
      opts.fallbackHistory
        .map(
          (h) =>
            `[${h.date}] 联播[${h.xwlbMood}]：${h.xwlbSummary}` +
            (h.reportSummary ? ` ｜ 盘面[${h.reportMood ?? "震荡"}]：${h.reportSummary}` : ""),
        )
        .join("\n");
  } else {
    historyBlock = "（暂无更早历史记录，请基于今日盘面与近 7 天联播主线建立初始脉络基线）";
  }

  const teleLines = opts.telegraphs.length > 0
    ? opts.telegraphs
        .slice(0, 26)
        .map((t) => `[${t.time}][${t.level}] ${telegraphText(t.title, t.content.slice(0, 110), true)}`)
        .join("\n")
    : "（当日暂无重点财联社电报）";

  const macroAndRiskBlock = formatMacroAndRiskBlocks(opts.macroRadar, opts.riskRadar);

  return {
    system:
      "你是国内顶级买方机构首席策略师兼《股市复盘》主编。你的文风像一份克制、锋利、言之有物的专业金融复盘刊物：结论先行、数据说话、敢于点破预期差与背离，绝不写空洞套话。所有数据必须严格依据输入，不编造行情点位或不存在的政策。只输出合法 JSON。",
    user: `请为 ${opts.date} 撰稿一期完整的《股市复盘 · 日报》（结构化 JSON）。

【一、当日大盘指数与实盘情绪】
指数：${idxLines || "暂无实时指数"}
${marketLines.join("\n") || "（暂无盘面情绪数据）"}
${macroAndRiskBlock}
【二、当日 4 时段盘面演变】
${slotLines}

【三、《新闻联播》政策与板块主线】
${xwlbBlock}

【四、规则量化基线（供参考并结合事实做深度归因，可微调±15分但不可脱离数据）】
- 风险偏好基准分：${opts.baseline.baseRiskScore}/100（风向初判：${opts.baseline.baseWindDirection}）
- 联播政策情绪分：${opts.baseline.xwlbPolicyScore} ｜ 盘面响应分：${opts.baseline.marketActionScore}
- 联播偏离度基准值：${opts.baseline.baseDivergenceScore >= 0 ? "+" : ""}${opts.baseline.baseDivergenceScore}（-100完全反向背离 ← 0结构分化 → +100高度正向共振；方向初判：${opts.baseline.baseDivergenceDirection}）
- 联播重点板块 vs 盘面实况对照：
${matrixLines}

【五、近 3–7 日历史日报/前情脉络（用于跨日关联、预判验证与主线演进）】
${historyBlock}

【六、当日重点财联社电报】
${teleLines}

【严格输出 JSON 结构与要求】
（注意：严禁与历史日报标题雷同或照搬措辞，必须提炼 ${opts.date} 当日独有的边际变化、资金切换与增量矛盾！严禁只盯局部涨停高标而忽视指数/下跌家数/板块净流向的幸存者偏差。）
{
  "title": "头版主标题（18-28字，有报刊质感，点明今日核心矛盾或主线）",
  "subtitle": "一句话副标题（35字内，补充风向与联播偏离核心结论）",
  "lead_paragraph": "头版导语（120-200字，浓缩今日市场定性、核心资金去向、与联播是共振还是背离，以及后市最关键的观察点）",
  "style_verdict": {
    "headline": "22字内大白话今日风格定调（如：白马防御接盘，高位科技与容量标兑现退潮）",
    "taboo": "20字内明确操作禁忌（如：炸板率超40%，严禁追高连板与后排跟风股）"
  },
  "highlights": [
    {
      "title": "看点标题（16-24字）",
      "tag": "跨日验证|风向切换|联播背离|资金共振|周期策略",
      "summary": "一句话展开（45字内）",
      "anchor": "s-crossday|s-wind|s-divergence|s-horizons|s-events"
    }
  ],
  "cross_day": {
    "summary": "跨日脉络总述（80-130字：对比前1-5日，今日资金与政策主线是延续、切换还是反转）",
    "prev_checks": [
      {
        "date": "YYYY-MM-DD（引用的历史日期）",
        "prediction": "该日的核心预判或主线判断（35字内）",
        "actual": "今日盘面实际演绎结果（40字内）",
        "status": "已兑现|部分兑现|证伪|延续观察",
        "comment": "复盘启示（40字内）"
      }
    ],
    "theme_trajectories": [
      {
        "theme": "主线名称（如商业航天、医药防御、AI算力）",
        "stage": "新启动|加速|分歧|延续|退潮",
        "streak_days": 3,
        "linked_dates": ["YYYY-MM-DD"],
        "evolution": "从前日到今日的演进逻辑与资金承接变化（55字内）"
      }
    ]
  },
  "market_wind": {
    "direction": "进攻偏多|结构轮动|震荡整理|防御偏空|冰点博弈",
    "risk_appetite_score": 0到100整数,
    "capital_style": "如：防御红利与事件催化并行（14字内）",
    "summary": "股市风向一句话总定调（50字内）",
    "analysis": "2-3段深度盘面剖析（用换行分隔段落，结合指数、涨停/炸板、主力净流入与盘中演变讲清市场底层博弈逻辑，220-340字）",
    "capital_drivers": ["主力资金驱动要点1（35字内）", "要点2", "要点3"],
    "risk_alerts": ["盘面核心风险提示1（35字内）", "风险提示2"],
    "short_term_micro": {
      "ladder_summary": "连板高度、晋级率、炸板率及高标同身位PK/卡位拆解（60-110字，严格依据连板梯队与异动监控数据）",
      "main_vs_branch": "明确区分当日主线与伴生支线/轮动防御线及上限约束（45-90字，如某题材是主线还是分歧伴生支线）",
      "high_targets": [
        {
          "name": "高标或核心辨识度股票简称（3-5只，严格来自输入梯队/异动池/电报）",
          "code": "6位代码或null",
          "status": "如：5天4板一字 / 异动偏离承压 / 断板分歧",
          "note": "卡位、封单、澄清风险或对板块的带动/压制意义（30字内）"
        }
      ]
    }
  },
  "xwlb_divergence": {
    "direction": "正向共振|正向超预期|结构分化|反向背离|负向共振",
    "score": -100到100整数（正数=盘面正向顺应/强于联播，0附近=结构分化，负数=盘面逆联播走弱/反向背离）,
    "summary": "联播偏离度核心结论（55字内，明确指出是正向还是反向及主因）",
    "attribution": "深度归因分析（140-220字：解释为何今日盘面与《新闻联播》同步或背离——例如外盘压制、提前抢跑兑现、高位估值消化、还是政策直击资金痛点）",
    "expectation_gap": "预期差与交易启示（70-120字：哪些联播方向被盘面错杀存在次日修复预期差，哪些只是口号题材需谨防冲高回落）",
    "sector_matrix": [
      {
        "sector": "必须优先对应上方对照矩阵中的同花顺标准板块名（4-6个）",
        "status": "正向共振|正向超预期|结构分化|反向背离|资金观望",
        "reason": "该板块今日同步或背离的具体归因（40字内）"
      }
    ]
  },
  "horizons": {
    "short_term": {
      "window": "1-5 个交易日 · 情绪与催化博弈",
      "stance": "如：控仓防御、紧盯事件与高标承接（18字内）",
      "summary": "短期核心推演（75-110字）",
      "drivers": ["核心变量1", "核心变量2", "核心变量3"],
      "focus_sectors": ["关注方向1", "方向2", "方向3"],
      "tactics": "实操节奏与仓位建议（50字内）",
      "invalidation": "证伪/风控阈值（35字内）"
    },
    "medium_term": {
      "window": "1-3 个月 · 景气验证与政策落地",
      "stance": "中期定调（18字内）",
      "summary": "中期核心推演（75-110字，结合近7-30天联播持续主线与资金风格演变）",
      "drivers": ["核心变量1", "核心变量2", "核心变量3"],
      "focus_sectors": ["关注方向1", "方向2", "方向3"],
      "tactics": "配置节奏建议（50字内）",
      "invalidation": "中期证伪点（35字内）"
    },
    "long_term": {
      "window": "6-12 个月+ · 产业周期与宏观格局",
      "stance": "长期定调（18字内）",
      "summary": "长期核心推演（75-110字，从国家战略、产业升级、内需结构与估值周期审视）",
      "drivers": ["核心变量1", "核心变量2", "核心变量3"],
      "focus_sectors": ["核心底仓方向1", "方向2", "方向3"],
      "tactics": "长期布局思路（50字内）",
      "invalidation": "长期系统性风险（35字内）"
    }
  },
  "key_events": [
    {
      "time": "HH:MM",
      "level": "A|B",
      "title": "要闻精炼标题（24字内）",
      "impact": "对A股与板块的具体影响（45字内）",
      "sectors": ["相关板块1", "相关板块2"],
      "follow_up_date": "若是前几日事件的延续填 YYYY-MM-DD，否则填 null"
    }
  ]
}

注意：highlights 固定输出 3 条；cross_day.prev_checks 输出 2-3 条；cross_day.theme_trajectories 输出 3-5 条；xwlb_divergence.sector_matrix 输出 4-6 条；key_events 输出 4-6 条。`,
  };
}

export function buildPeriodEditionPrompt(opts: {
  kind: StockPeriodKind;
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  dailyEditions: Array<{
    date: string;
    issueNumber: number;
    title: string;
    leadParagraph: string;
    windDirection: string;
    riskAppetiteScore: number;
    xwlbDivergenceDirection: string;
    xwlbDivergenceScore: number;
    shortTermStance: string;
    themes: string[];
    keyEvents: Array<{ title: string; impact: string; level: string }>;
  }>;
  xwlbDays: Array<{ date: string; mood: string; summary: string }>;
  topSectors: Array<{ name: string; count: number; bullishCount: number; topSubConcepts: string[] }>;
  sectorBaselineMatrix: DailySectorDivergenceRow[];
  avgRiskScore: number;
  avgDivergenceScore: number;
  avgZtCount: number | null;
  avgDtCount: number | null;
  recentPeriods: Array<PeriodEditionNavItem & { leadParagraph: string }>;
}): { system: string; user: string } {
  const isWeekly = opts.kind === "weekly";
  const kindCn = isWeekly ? "周报" : "月报";
  const spanCn = isWeekly ? "本周" : "本月";
  const nextSpanCn = isWeekly ? "下周" : "下月";

  const dailyBlock = opts.dailyEditions.length > 0
    ? opts.dailyEditions
        .map(
          (d) =>
            `[${d.date} 第${d.issueNumber}期] 《${d.title}》｜风向:${d.windDirection}(${d.riskAppetiteScore})｜联播偏离:${d.xwlbDivergenceDirection}(${d.xwlbDivergenceScore >= 0 ? "+" : ""}${d.xwlbDivergenceScore})\n` +
            `  导语：${d.leadParagraph.slice(0, 150)}\n` +
            `  主线：${d.themes.join("、") || "无"} ｜ 短线研判：${d.shortTermStance}\n` +
            (d.keyEvents.length > 0
              ? `  要闻：${d.keyEvents.slice(0, 2).map((e) => `[${e.level}]${e.title}`).join("；")}`
              : ""),
        )
        .join("\n")
    : "（本周期暂无已归档日报，请结合下述新闻联播与板块数据复盘）";

  const xwlbBlock = opts.xwlbDays.length > 0
    ? opts.xwlbDays.slice(0, isWeekly ? 7 : 15).map((x) => `[${x.date}][${x.mood}] ${x.summary}`).join("\n")
    : "（本周期暂无《新闻联播》记录）";

  const sectorBlock = opts.topSectors.length > 0
    ? opts.topSectors
        .slice(0, 12)
        .map((s) => `${s.name}(提及${s.count}次/利好${s.bullishCount}次${s.topSubConcepts.length ? `·${s.topSubConcepts.slice(0, 2).join("/")}` : ""})`)
        .join("、")
    : "（暂无板块频次数据）";

  const matrixBlock = opts.sectorBaselineMatrix.length > 0
    ? opts.sectorBaselineMatrix
        .map((m) => `- ${m.sector}｜联播：${m.xwlbSignal}｜盘面：${m.marketAction}｜初判：${m.status}`)
        .join("\n")
    : "（暂无板块对照数据）";

  const prevPeriodBlock = opts.recentPeriods.length > 0
    ? opts.recentPeriods
        .map(
          (p) =>
            `[${p.key} 第${p.issueNumber}期] 《${p.title}》｜风向:${p.windDirection}(${p.riskAppetiteScore})｜联播:${p.xwlbDivergenceDirection}(${p.xwlbDivergenceScore >= 0 ? "+" : ""}${p.xwlbDivergenceScore})\n` +
            `  导语：${p.leadParagraph.slice(0, 120)}`,
        )
        .join("\n")
    : `（本期为首期正式《股市复盘 · ${kindCn}》，请建立周期脉络基线）`;

  const sentimentLine = opts.avgZtCount !== null
    ? `日均涨停约 ${opts.avgZtCount} 家 / 日均跌停约 ${opts.avgDtCount ?? 0} 家`
    : "（暂无涨跌停均值统计）";

  return {
    system: `你是国内顶级买方机构首席策略师兼《股市复盘 · ${kindCn}》主编。你的职责是在${spanCn}全部日报与实盘脉络之上进行更高维度的中观复盘：提炼资金风格切换、主线兴衰、政策与实盘的偏离演变、前期研判兑现情况，并给出${nextSpanCn}及中长期的可执行策略。严禁编造数据或空洞套话，只输出合法 JSON。`,
    user: `请为 ${opts.periodKey}（${opts.periodStart} 至 ${opts.periodEnd}）撰稿一期完整的《股市复盘 · ${kindCn}》（结构化 JSON）。

【一、${spanCn}量化汇总基线】
- 覆盖日报期数：${opts.dailyEditions.length} 期
- 区间风险偏好均值：${opts.avgRiskScore}/100
- 区间联播偏离度均值：${opts.avgDivergenceScore >= 0 ? "+" : ""}${opts.avgDivergenceScore}（-100深度反向背离 ← 0结构分化 → +100高度正向共振）
- 盘面情绪统计：${sentimentLine}
- ${spanCn}《新闻联播》高频板块 Top12：${sectorBlock}

【二、${spanCn}逐日股市复盘档案（按时间正序）】
${dailyBlock}

【三、${spanCn}《新闻联播》政策脉络】
${xwlbBlock}

【四、${spanCn}重点板块联播 × 盘面汇总矩阵】
${matrixBlock}

【五、过往${kindCn}前情（用于跨周期衔接，严禁标题雷同）】
${prevPeriodBlock}

【严格输出 JSON 结构与要求】
{
  "title": "${kindCn}头版主标题（18-28字，高度凝练${spanCn}核心矛盾、风格切换或关键拐点）",
  "subtitle": "一句话副标题（35字内，总结${spanCn}风向演变与联播共振/背离格局）",
  "lead_paragraph": "头版总述导语（140-220字，提纲挈领复盘${spanCn}市场主线切换、赚钱效应演变、政策与资金的共振/背离，以及${nextSpanCn}最关键的胜负手）",
  "highlights": [
    {
      "title": "看点标题（16-24字）",
      "tag": "周期复盘|风向切换|联播背离|主线轮动|下期策略",
      "summary": "一句话展开（45字内）",
      "anchor": "s-crossday|s-wind|s-divergence|s-horizons|s-events"
    }
  ],
  "cross_day": {
    "summary": "${spanCn}脉络演变总述（90-140字：从${spanCn}初到${spanCn}末，情绪、资金与主线经历了怎样的转折）",
    "prev_checks": [
      {
        "date": "YYYY-MM-DD（${spanCn}内的关键交易日日期）",
        "prediction": "当时的核心预判或关键节点信号（35字内）",
        "actual": "${spanCn}后续盘面实际演绎结果（40字内）",
        "status": "已兑现|部分兑现|证伪|延续观察",
        "comment": "复盘启示（40字内）"
      }
    ],
    "theme_trajectories": [
      {
        "theme": "核心主线名称",
        "stage": "新启动|加速|分歧|延续|退潮",
        "streak_days": 4,
        "linked_dates": ["YYYY-MM-DD"],
        "evolution": "${spanCn}内该主线的起承转合与资金承接演变（60字内）"
      }
    ]
  },
  "market_wind": {
    "direction": "进攻偏多|结构轮动|震荡整理|防御偏空|冰点博弈",
    "risk_appetite_score": 0到100整数,
    "capital_style": "如：高切低与防御红利并行（14字内）",
    "summary": "${spanCn}股市风向一句话总定调（50字内）",
    "analysis": "2-3段深度周期盘面剖析（用换行分隔段落，梳理${spanCn}风险偏好曲线、量能与资金风格迁移及赚钱效应，240-360字）",
    "capital_drivers": ["${spanCn}主力资金核心驱动1（35字内）", "要点2", "要点3"],
    "risk_alerts": ["${nextSpanCn}核心风险提示1（35字内）", "风险提示2"]
  },
  "xwlb_divergence": {
    "direction": "正向共振|正向超预期|结构分化|反向背离|负向共振",
    "score": -100到100整数,
    "summary": "${spanCn}联播偏离度核心结论（55字内）",
    "attribution": "深度归因分析（150-230字：复盘${spanCn}政策主线与实盘资金为何共振或背离，哪些政策获得了持续定价，哪些沦为一日游）",
    "expectation_gap": "${nextSpanCn}预期差与交易启示（80-130字：哪些政策方向在${spanCn}被错杀蓄势，哪些已透支预期需防兑现）",
    "sector_matrix": [
      {
        "sector": "必须优先对应上方矩阵中的同花顺标准板块名（4-6个）",
        "status": "正向共振|正向超预期|结构分化|反向背离|资金观望",
        "reason": "该板块${spanCn}同步或背离的具体归因（40字内）"
      }
    ]
  },
  "horizons": {
    "short_term": {
      "window": "${isWeekly ? "下周（1-5 个交易日）· 战术节奏" : "下月前半程 · 战术节奏"}",
      "stance": "${nextSpanCn}战术定调（18字内）",
      "summary": "短期核心推演（80-120字）",
      "drivers": ["核心变量1", "核心变量2", "核心变量3"],
      "focus_sectors": ["关注方向1", "方向2", "方向3"],
      "tactics": "实操节奏与仓位建议（50字内）",
      "invalidation": "证伪/风控阈值（35字内）"
    },
    "medium_term": {
      "window": "1-3 个月 · 景气验证与政策落地",
      "stance": "中期定调（18字内）",
      "summary": "中期核心推演（80-120字）",
      "drivers": ["核心变量1", "核心变量2", "核心变量3"],
      "focus_sectors": ["关注方向1", "方向2", "方向3"],
      "tactics": "配置节奏建议（50字内）",
      "invalidation": "中期证伪点（35字内）"
    },
    "long_term": {
      "window": "6-12 个月+ · 产业周期与宏观格局",
      "stance": "长期定调（18字内）",
      "summary": "长期核心推演（80-120字）",
      "drivers": ["核心变量1", "核心变量2", "核心变量3"],
      "focus_sectors": ["核心底仓方向1", "方向2", "方向3"],
      "tactics": "长期布局思路（50字内）",
      "invalidation": "长期系统性风险（35字内）"
    }
  },
  "key_events": [
    {
      "time": "MM-DD",
      "level": "A|B",
      "title": "${spanCn}关键催化事件标题（24字内）",
      "impact": "对A股与板块的中期影响（45字内）",
      "sectors": ["相关板块1", "相关板块2"],
      "follow_up_date": "事件发生日期 YYYY-MM-DD（必须在${opts.periodStart}至${opts.periodEnd}内），无则填 null"
    }
  ]
}

注意：highlights 固定输出 3 条；cross_day.prev_checks 输出 2-4 条；cross_day.theme_trajectories 输出 3-5 条；xwlb_divergence.sector_matrix 输出 4-6 条；key_events 输出 4-6 条。`,
  };
}
