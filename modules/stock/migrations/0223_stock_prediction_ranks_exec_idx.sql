CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_prediction_ranks_exec_idx
  ON stock_prediction_ranks (execution_date DESC, model_id, rank ASC);
