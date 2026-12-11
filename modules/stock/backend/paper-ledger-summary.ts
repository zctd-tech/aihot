import { sql } from "@aihot/backend/db";

/** A completed sell can match several FIFO entry lots. Count its net outcome exactly once. */
export async function getPaperLedgerSummary(asOf: string | null = null, exactDate = false) {
  const [row] = await sql<{
    closedTrades: number; wins: number; losses: number; grossProfit: number; netProfit: number; totalFees: number;
  }[]>`
    WITH closed_orders AS (
      SELECT sell_order_id, sum(gross_profit) AS gross_profit, sum(net_profit) AS net_profit,
             sum(buy_fee + sell_fee) AS fees
      FROM stock_realized_trades
      WHERE account_key = 'paper:default'
        AND (${asOf}::date IS NULL OR sell_date <= ${asOf}::date)
        AND (NOT ${exactDate} OR sell_date = ${asOf}::date)
      GROUP BY sell_order_id
    )
    SELECT count(*)::int AS "closedTrades", count(*) FILTER (WHERE net_profit > 0)::int AS wins,
      count(*) FILTER (WHERE net_profit < 0)::int AS losses,
      coalesce(sum(gross_profit), 0) AS "grossProfit", coalesce(sum(net_profit), 0) AS "netProfit",
      coalesce(sum(fees), 0) AS "totalFees"
    FROM closed_orders
  `;
  const summary = row!;
  return { ...summary, winRate: summary.closedTrades ? summary.wins / summary.closedTrades : 0 };
}
