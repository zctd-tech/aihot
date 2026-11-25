CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_order_attempts_date_idx
  ON stock_order_attempts (business_date DESC, execution_mode, status);
