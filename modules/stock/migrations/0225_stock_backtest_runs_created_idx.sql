CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_backtest_runs_created_idx
  ON stock_backtest_runs (source_kind, created_at DESC);
