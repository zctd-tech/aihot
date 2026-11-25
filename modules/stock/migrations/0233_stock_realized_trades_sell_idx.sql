CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_realized_trades_sell_idx
  ON stock_realized_trades (execution_mode, sell_date DESC);
