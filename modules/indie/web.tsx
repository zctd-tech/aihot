import { defineWebModule } from "@aihot/web/modules";
import { IconCode, IconDoc, IconFlame } from "@aihot/web/components/icons";

export const indieWebModule = defineWebModule({
  name: "indie",
  sidebar: {
    sectionKey: "indie",
    section: "独立开发者观察",
    items: [
      { to: "/indie", label: "精选观察", icon: IconCode, end: true },
      { to: "/indie/hot", label: "热门创造", icon: IconFlame },
      { to: "/indie/daily", label: "独立开发日报", icon: IconDoc },
    ],
  },
  tabs: [
    {
      key: "indie",
      to: "/indie",
      label: "独开",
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
