import { IconChart, IconDoc, IconGrid, IconRss, IconTrendUp } from "@aihot/web/components/icons";
import type { NavItem } from "@aihot/web/components/shell/nav";
import type { SectionLink } from "@aihot/web/components/shell/SectionNav";

interface StockSection extends NavItem {
  desc: string;
  views?: SectionLink[];
}

function group(label: string, icon: NavItem["icon"], desc: string, views: SectionLink[]): StockSection {
  return { label, icon, desc, views, to: views[0]!.to, covers: views.slice(1).map(v => v.to) };
}

// The sidebar, tablet switcher and phone menu all open the first view of a section.
export const stockSections: StockSection[] = [
  { to: "/", label: "投资洞察", icon: IconTrendUp, desc: "优先研究 · 时段研报", end: true, covers: ["/stock", "/stock/guide"] },
  group("新闻追踪", IconRss, "事件 · 电报 · 联播 · 政策", [
    { to: "/stock/events", label: "事件追踪" },
    { to: "/stock/telegraph", label: "实时电报" },
    { to: "/stock/xwlb", label: "新闻联播" },
    { to: "/stock/policy", label: "政策风向" },
  ]),
  group("市场分析", IconChart, "资金 · 板块 · 估值", [
    { to: "/stock/funds", label: "资金追踪" },
    { to: "/stock/sectors", label: "投资板块" },
    { to: "/stock/valuation", label: "核心估值" },
  ]),
  { to: "/stock/daily", label: "股市复盘", icon: IconDoc, desc: "日报 · 周报 · 月报", covers: ["/stock/weekly", "/stock/monthly"] },
  group("策略验证", IconGrid, "回测 · 模拟交易 · 心得", [
    { to: "/stock/quant", label: "量化回测" },
    { to: "/stock/trading", label: "开放验证" },
    { to: "/stock/journal", label: "投资心得" },
  ]),
];

// Broadcast and policy pages share an issue date. A sequence identifies a story only within that issue.
export function stockViewLink(view: SectionLink, params: URLSearchParams): SectionLink {
  const date = params.get("date");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !["/stock/events", "/stock/xwlb", "/stock/policy"].includes(view.to)) return view;
  const seq = params.get("seq");
  const story = view.to !== "/stock/policy" && seq && /^\d+$/.test(seq) ? "&seq=" + seq : "";
  return { ...view, href: view.to + "?date=" + date + story };
}
