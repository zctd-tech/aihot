CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_model_versions_id_idx
  ON stock_model_versions (model_id, role_mode, created_at DESC);
