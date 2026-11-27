CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_review_insights_status_idx
  ON stock_review_insights (status, reinforce_count DESC, last_review_date DESC);
