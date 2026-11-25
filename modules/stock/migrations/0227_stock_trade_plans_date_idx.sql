CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_trade_plans_date_idx
  ON stock_trade_plans (business_date DESC, status, created_at DESC);
