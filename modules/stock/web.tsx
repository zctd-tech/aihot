import { defineWebModule } from "@aihot/web/modules";
import { IconChart, IconDoc, IconList, IconMonitor, IconRss, IconTrendUp } from "@aihot/web/components/icons";

export const stockWebModule = defineWebModule({
  name: "stock",
  sidebar: {
    sectionKey: "stock",
    section: "A 股情报",
    items: [
      { to: "/", label: "投资洞察", icon: IconTrendUp, end: true, covers: ["/stock", "/stock/guide"] },
      { to: "/stock/events", label: "事件追踪", icon: IconList },
      { to: "/stock/policy", label: "政策风向", icon: IconRss },
      { to: "/stock/funds", label: "资金追踪", icon: IconTrendUp },
      { to: "/stock/valuation", label: "核心估值", icon: IconChart },
      { to: "/stock/daily", label: "每日复盘", icon: IconDoc, covers: ["/stock/weekly", "/stock/monthly"] },
      { to: "/stock/quant", label: "量化回测", icon: IconChart },
      { to: "/stock/trading", label: "开放验证", icon: IconList },
      { to: "/stock/journal", label: "投资心得", icon: IconDoc },
      { to: "/stock/telegraph", label: "实时电报", icon: IconRss },
      { to: "/stock/sectors", label: "投资板块", icon: IconChart },
      { to: "/stock/xwlb", label: "新闻联播", icon: IconMonitor },
    ],
  },
  tabs: [
    {
      key: "stock",
      to: "/",
      label: "A股",
      icon: IconTrendUp,
      covers: ["/stock", "/stock/events", "/stock/policy", "/stock/funds", "/stock/valuation", "/stock/quant", "/stock/trading", "/stock/journal", "/stock/telegraph", "/stock/sectors"],
    },
    {
      key: "stock-review",
      to: "/stock/daily",
      label: "复盘",
      icon: IconDoc,
      covers: ["/stock/daily", "/stock/weekly", "/stock/monthly"],
    },
    {
      key: "stock-xwlb",
      to: "/stock/xwlb",
      label: "新闻联播",
      icon: IconMonitor,
      covers: ["/stock/xwlb"],
    },
  ],
});
