import { defineServerModule } from "@aihot/backend/modules";
import { registerIndieRoutes } from "./api/routes.ts";
import {
  getIndieSyncHealth,
  retainIndieItems,
  syncIndieFeeds,
  syncIndieReports,
  warmIndieOnBoot,
} from "./backend/sync-service.ts";

const collecting = () => process.env.COLLECT_ENABLED === "true";

export const indieServerModule = defineServerModule({
  name: "indie",
  http: (app) => {
    if (collecting()) warmIndieOnBoot();
    registerIndieRoutes(app);
  },
  schedules: [
    {
      name: "indie.sync-feeds",
      cron: "*/10 * * * *",
      missed: "skip",
      when: collecting,
      run: () => syncIndieFeeds(),
    },
    {
      name: "indie.sync-reports",
      cron: "5,35 * * * *",
      missed: "once",
      when: collecting,
      run: () => syncIndieReports(5),
    },
  ],
  llms: () => ({
    pages: [
      "- `/indie` — 独立开发者观察：精选动态、6 大分类（需求机会 / 产品发布 / 设计体验 / 开发运维 / 上线渠道 / 增长运营）、热门创造与独立开发日报",
    ],
    api: [
      "- `GET /api/v1/indie/selected` — 独立开发者观察近 7 天精选条目（含原始出处链接、评分与推荐理由）",
    ],
  }),
  sitemap: {
    entries: async () => [
      { loc: "/indie", changefreq: "hourly", priority: 0.8 },
      { loc: "/indie/hot", changefreq: "hourly", priority: 0.7 },
      { loc: "/indie/daily", changefreq: "daily", priority: 0.7 },
    ],
  },
  alerts: async () => {
    const health = await getIndieSyncHealth();
    if (!health.degraded) return [];
    return [
      {
        key: "indie.sync.degraded",
        level: "today",
        title: "独立开发者观察同步连续失败",
        impact: `已连续失败 ${health.consecutiveFailures} 次：${health.lastError ?? "未知错误"}`,
      },
    ];
  },
  retention: (now) => retainIndieItems(now),
});
