import { sql } from "@aihot/backend/db";
import { fetchMarketSignals } from "./market-signals-fetcher.ts";
import { enrichMarketSignalsWithXwlb } from "./resonance-matcher.ts";
import { STANDARD_SECTORS } from "./sectors-seed.ts";
import { getSectorRanking } from "./sector-service.ts";
import type { MarketSignalsSnapshot, StockPick } from "./types.ts";

/**
 * 获取已与《新闻联播》近 7 天/当日板块排行及当期重点关注标的全链路打通的盘面信号快照。
 */
export async function getCrossLinkedMarketSignals(opts: {
  reportDate?: string;
  slot?: string;
} = {}): Promise<MarketSignalsSnapshot> {
  const [rawSignals, rank7d, rank1d, reportRows] = await Promise.all([
    fetchMarketSignals(),
    getSectorRanking("7d").catch(() => ({ window: "7d" as const, startDate: "", endDate: "", items: [] })),
    getSectorRanking("1d").catch(() => ({ window: "1d" as const, startDate: "", endDate: "", items: [] })),
    opts.reportDate
      ? sql<{ stocks_json: StockPick[] }[]>`
          SELECT stocks_json
          FROM stock_reports
          WHERE report_date = ${opts.reportDate}::date
          ORDER BY CASE slot
            WHEN ${opts.slot ?? "evening"} THEN -1
            WHEN 'evening' THEN 0
            WHEN 'post' THEN 1
            WHEN 'mid' THEN 2
            ELSE 3
          END
          LIMIT 1
        `.catch(() => [])
      : sql<{ stocks_json: StockPick[] }[]>`
          SELECT stocks_json
          FROM stock_reports
          ORDER BY report_date DESC, CASE slot WHEN 'evening' THEN 0 WHEN 'post' THEN 1 WHEN 'mid' THEN 2 ELSE 3 END
          LIMIT 1
        `.catch(() => []),
  ]);

  const focusStocks = Array.isArray(reportRows[0]?.stocks_json) ? reportRows[0]!.stocks_json : [];

  return enrichMarketSignalsWithXwlb({
    signals: rawSignals,
    allSectors: STANDARD_SECTORS,
    rank7d: rank7d.items,
    rank1d: rank1d.items,
    focusStocks,
  });
}
