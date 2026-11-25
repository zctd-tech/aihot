import { z } from "zod";
import type { MarketSignalsSnapshot, ReportConstraints, ReportSlot } from "./types.ts";

export const TELEGRAPH_ANALYZE_PROMPT_VERSION = "stock-telegraph-v1";
export const XWLB_PARSE_PROMPT_VERSION = "stock-xwlb-v2";
export const SLOT_REPORT_PROMPT_VERSION = "stock-slot-report-v2";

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

export function buildTelegraphAnalyzePrompt(title: string | null, content: string): { system: string; user: string } {
  const text = title ? `标题：${title}\n内容：${content}` : content;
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
  const text = title ? `标题：${title}\n内容：${content}` : content;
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

export function buildSlotReportPrompt(opts: {
  date: string;
  slot: ReportSlot;
  topSectors: Array<{ name: string; count7d: number; todayCount: number; subConcepts: string[] }>;
  xwlbSummary: string | null;
  telegraphs: Array<{ time: string; level: string; title: string | null; content: string }>;
  marketSignals?: MarketSignalsSnapshot | null;
  constraints?: ReportConstraints;
}): { system: string; user: string } {
  const sectorLines = opts.topSectors.length
    ? opts.topSectors.map((s, i) => `${i + 1}. ${s.name}（近7天提及 ${s.count7d} 次，今日 ${s.todayCount} 次；细分：${s.subConcepts.join("、") || "无"}）`).join("\n")
    : "（暂无近 7 天新闻联播板块数据）";

  const teleLines = opts.telegraphs.length
    ? opts.telegraphs.map((t) => `[${t.time}][${t.level}级] ${t.title ? `【${t.title}】` : ""}${t.content.slice(0, 120)}`).join("\n")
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

  const cLines: string[] = [];
  if (opts.constraints?.markets?.length) cLines.push(`只选以下市场：${opts.constraints.markets.join("、")}`);
  if (opts.constraints?.horizons?.length) cLines.push(`只选以下周期：${opts.constraints.horizons.join("、")}`);
  if (opts.constraints?.strengths?.length) cLines.push(`只选以下确定性：${opts.constraints.strengths.join("、")}`);
  const constraintBlock = cLines.length ? `\n【管理员筛选约束（必须严格遵守）】\n- ${cLines.join("\n- ")}\n` : "";

  return {
    system: "你是拥有20年实战经验的A股策略分析师，擅长将新闻联播持续政策主线、财联社盘中电报催化与实盘资金情绪交叉印证。只输出合法JSON。",
    user: `【任务】生成 ${opts.date} · ${SLOT_LABELS[opts.slot]} 的多信号融合投资洞察与个股关注清单。

【信号一：近 7 天《新闻联播》板块提及次数排行 Top10】
${sectorLines}
最新新闻联播主线：${opts.xwlbSummary ?? "暂无"}

【信号二：当前窗口财联社重点电报】
${teleLines}
${signal3Block}${constraintBlock}
【严格要求】
1. 精选 8~10 只 A 股标的，按综合确定性从高到低排序；优先选择与主力资金净流入/强势题材形成共振的细分龙头，避免纯无量空涨题材；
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
      "gain_range": "+4%~+10%",
      "logic": "选股核心逻辑（驱动依据+受益环节+操作建议，60字内）",
      "risk": "主要风险点（25字内）",
      "horizon": "短线|中线",
      "strength": "强|中|弱",
      "strength_reason": "政策直接受益|业绩超预期|资金异动|题材炒作"
    }
  ]
}`,
  };
}
