import { defineModule } from "@aihot/contracts/modules";

export const stockModule = defineModule({
  name: "stock",
  pages: [
    {
      layout: "web/layout.tsx",
      id: "stock-layout",
      pages: [
        { path: "", file: "web/overview.tsx", id: "stock-home" },
        { path: "stock", file: "web/overview.tsx", id: "stock-overview" },
        { path: "stock/guide", file: "web/guide.tsx", id: "stock-guide" },
        { path: "stock/events", file: "web/events.tsx", id: "stock-events" },
        { path: "stock/policy", file: "web/policy.tsx", id: "stock-policy" },
        { path: "stock/funds", file: "web/funds.tsx", id: "stock-funds" },
        { path: "stock/valuation", file: "web/valuation.tsx", id: "stock-valuation" },
        { path: "stock/daily", file: "web/daily.tsx", id: "stock-daily-latest" },
        { path: "stock/daily/:date", file: "web/daily.tsx", id: "stock-daily-detail" },
        { path: "stock/weekly", file: "web/daily.tsx", id: "stock-weekly-latest" },
        { path: "stock/weekly/:key", file: "web/daily.tsx", id: "stock-weekly-detail" },
        { path: "stock/monthly", file: "web/daily.tsx", id: "stock-monthly-latest" },
        { path: "stock/monthly/:key", file: "web/daily.tsx", id: "stock-monthly-detail" },
        { path: "stock/telegraph", file: "web/telegraph.tsx", id: "stock-telegraph" },
        { path: "stock/sectors", file: "web/sectors.tsx", id: "stock-sectors" },
        { path: "stock/xwlb", file: "web/xwlb.tsx", id: "stock-xwlb" },
        { path: "stock/quant", file: "web/quant.tsx", id: "stock-quant" },
        { path: "stock/trading", file: "web/trading.tsx", id: "stock-trading" },
        { path: "stock/journal", file: "web/journal.tsx", id: "stock-journal" },
      ],
    },
  ],
  apiPaths: [
    /^\/api\/stock(?:\/|$)/,
    /^\/api\/v1\/stock(?:\/|$)/,
  ],
});
