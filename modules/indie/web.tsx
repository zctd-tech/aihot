import { defineWebModule } from "@aihot/web/modules";
import { IconCode } from "@aihot/web/components/icons";

export const indieWebModule = defineWebModule({
  name: "indie",
  sidebar: {
    sectionKey: "content",
    section: "行业观察",
    items: [{ to: "/indie", label: "独立开发", icon: IconCode }],
  },
  tabs: [
    {
      key: "indie",
      to: "/indie",
      label: "独立开发",
      icon: IconCode,
      covers: ["/indie/hot", "/indie/daily"],
    },
  ],
  tools: [
    {
      to: "/indie",
      label: "独立开发者观察",
      icon: <IconCode size={20} />,
    },
  ],
});
