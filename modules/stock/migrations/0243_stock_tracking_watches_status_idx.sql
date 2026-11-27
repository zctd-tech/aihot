CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_tracking_watches_status_idx
  ON stock_tracking_watches (status, updated_at DESC);
