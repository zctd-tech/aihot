// Only explicit sector names from the edition's existing labels. No proxy ETFs or broad-index guesses.
export const pilots: string[] = ["930633", "399971", "399808"];
export const themes: Record<string, string[]> = {
  "930633": ["旅游概念"], "399971": ["文化传媒"], "399808": ["风电设备", "风电", "柔性直流输电"],
};
export const coverage: Record<string, string[]> = {
  "930633": ["旅游概念", "旅游及酒店"],
  "399971": ["文化传媒", "文化传媒概念", "影视院线", "短剧游戏", "游戏"],
  "399808": ["风电", "风电设备", "柔性直流输电", "光伏设备", "光伏概念", "绿色电力", "锂电池概念", "动力电池回收", "储能", "核电"],
  "H30590": ["机器人概念", "人形机器人", "机器人", "工业机器人"],
  "000827": ["环境治理", "环保设备", "污水处理", "固废处理"],
  "000807": ["食品加工制造", "饮料制造", "预制菜", "乳业", "白酒概念"],
  "399997": ["白酒概念", "白酒"],
  "930707": ["养殖业", "养鸡", "猪肉"],
  "930697": ["白色家电", "黑色家电", "厨卫电器", "小家电", "家用电器"],
  "930641": ["中药", "中药概念"],
  "399989": ["医疗服务", "医疗器械", "智能医疗"],
  "H30217": ["医疗器械"],
  "931152": ["创新药", "创新药概念"],
  "000991": ["医疗服务", "医疗器械", "化学制药", "中药", "创新药", "生物制品"],
  "399967": ["军工", "军工电子", "军工装备", "国产航母", "航空发动机", "军民融合"],
  "H30184": ["半导体", "芯片概念", "存储芯片", "先进封装"],
  "980017": ["芯片概念", "存储芯片", "先进封装", "半导体"],
  "931079": ["5G", "6G概念", "通信设备", "光通信"],
  "000993": ["软件开发", "半导体", "网络安全", "计算机设备", "消费电子", "数据安全", "工业互联网"],
  "399995": ["建筑装饰", "高铁", "地下管网", "水利", "新型城镇化"],
  "399393": ["房地产", "物业管理"],
  "399986": ["银行"],
  "H30035": ["证券", "保险", "多元金融"],
  "930708": ["金属铜", "金属铝", "小金属概念", "金属新材料", "稀土永磁", "黄金概念"],
  "399998": ["煤炭开采加工", "煤炭概念"],
  "000813": ["磷化工", "化学原料", "化学制品"],
};

export function relatedCodes(names: string[]) {
  return Object.keys(coverage).filter((code) => names.some((name) => coverage[code].includes(name)));
}

export const broadcastUrl = (code: string, date?: string, seq?: number, themed = false) =>
  "/stock/valuation?view=broadcast&index=" + encodeURIComponent(code) +
  (date ? "&date=" + encodeURIComponent(date) : "") + (seq ? "&seq=" + seq : "") + (themed ? "&scope=theme" : "");

export type BroadcastTag = { sector: string; direction: string; excerpt: string; exact: boolean; topics: string[] };
export type Constituent = { code: string; name: string; weight: number };
export type Hit = {
  date: string; seq: number; title: string; url: string | null; tags: BroadcastTag[];
  kind: string; pressure: boolean; newEvidence: boolean; repeat: boolean;
  mentions: Constituent[]; late: boolean; available: string;
};
export type Pulse = {
  recent: number; previous: number; days: number; priorDays: number; daily: (number | null)[];
  baseline: number | null; evidence: number; risks: number; priorRisks: number; stories: Hit[];
  weight?: { date: string; recorded: string; size: number; names: Constituent[] };
  move?: { date: string; pct: number };
};
export type Measure = { n: number; excess: number; win: number; drawdown: number };
export type Comparison = {
  horizon: number; event: Measure | null; control: Measure | null;
  pending: number; unpaired: number; examples: { rank: number; valuationDate: string; report: string; entry: string; exit: string; excess: number; band: number }[];
};
export type Study = {
  asOf: string | null; online: number; replay: number; late: number; missing: number;
  tests: Record<string, Comparison[]>;
};
export type BroadcastPage = {
  date: string; themed: boolean; dates: string[]; recentEpisodes: number; previousEpisodes: number;
  previousEnd: string; from: string; previousFrom: string;
  codes: Record<string, Pulse>; study?: Study;
};
export type BroadcastSummary = Pick<BroadcastPage, "date" | "recentEpisodes" | "previousEpisodes"> & {
  codes: Record<string, Pick<Pulse, "recent" | "previous" | "days">>;
};
