CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_decision_logs_date_idx
  ON stock_decision_logs (business_date DESC, action, created_at DESC);
