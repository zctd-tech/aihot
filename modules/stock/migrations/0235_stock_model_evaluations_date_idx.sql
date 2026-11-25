CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_model_evaluations_date_idx
  ON stock_model_evaluations (model_id, business_date DESC);
