CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_sentiment_scores_model_idx
  ON stock_sentiment_scores (model_id, role_mode, scored_at DESC);
