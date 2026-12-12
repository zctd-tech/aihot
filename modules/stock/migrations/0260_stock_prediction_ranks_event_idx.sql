CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_prediction_ranks_event_idx
  ON stock_prediction_ranks (instrument, prediction_date DESC, created_at DESC, model_version_id DESC)
  WHERE model_id = 'ENSEMBLE_FUSION';
