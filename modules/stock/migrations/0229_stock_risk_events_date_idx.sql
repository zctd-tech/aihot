CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_risk_events_date_idx
  ON stock_risk_events (business_date DESC, layer, created_at DESC);
