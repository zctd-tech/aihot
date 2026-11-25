import { defineModule } from "@aihot/contracts/modules";

export const indieModule = defineModule({
  name: "indie",
  pages: [
    {
      layout: "web/layout.tsx",
      id: "indie-layout",
      pages: [
        { path: "indie", file: "web/feed.tsx", id: "indie-feed" },
        { path: "indie/hot", file: "web/hot.tsx", id: "indie-hot" },
        { path: "indie/daily", file: "web/daily.tsx", id: "indie-daily" },
      ],
    },
  ],
  apiPaths: [
    /^\/api\/indie(?:\/|$)/,
    /^\/api\/v1\/indie(?:\/|$)/,
  ],
});
