import { defineWebModule } from "@aihot/web/modules";
import { IconChart, IconDoc, IconMonitor, IconRss, IconTrendUp } from "@aihot/web/components/icons";

export const stockWebModule = defineWebModule({
  name: "stock",
  sidebar: {
    sectionKey: "stock",
    section: "A 股情报",
    items: [
      { to: "/stock", label: "投资洞察", icon: IconTrendUp, end: true },
      { to: "/stock/daily", label: "股市日报", icon: IconDoc },
      { to: "/stock/telegraph", label: "实时电报", icon: IconRss },
      { to: "/stock/sectors", label: "投资板块", icon: IconChart },
      { to: "/stock/xwlb", label: "新闻联播", icon: IconMonitor },
    ],
  },
  tabs: [
    {
      key: "stock",
      to: "/stock",
      label: "A股",
      icon: IconTrendUp,
      covers: ["/stock/daily", "/stock/telegraph", "/stock/sectors", "/stock/xwlb"],
    },
  ],
});
