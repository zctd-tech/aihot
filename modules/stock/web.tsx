import { defineWebModule } from "@aihot/web/modules";
import { IconDoc, IconTrendUp } from "@aihot/web/components/icons";
import { stockSections } from "./web/navigation";

export const stockWebModule = defineWebModule({
  name: "stock",
  sidebar: { sectionKey: "stock", section: "A 股情报", items: stockSections },
  tabs: [
    { key: "stock", to: "/", label: "A股", icon: IconTrendUp, covers: ["/stock"] },
    {
      key: "stock-review",
      to: "/stock/daily",
      label: "复盘",
      icon: IconDoc,
      covers: ["/stock/weekly", "/stock/monthly"],
    },
  ],
});
