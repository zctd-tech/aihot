CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_quant_task_runs_date_idx
  ON stock_quant_task_runs (business_date DESC, task_type);
