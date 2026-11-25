CREATE TABLE IF NOT EXISTS stock_model_evaluations (
  business_key TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  model_version_id BIGINT REFERENCES stock_model_versions(id) ON DELETE SET NULL,
  business_date DATE NOT NULL,
  window_observations INTEGER NOT NULL DEFAULT 6,
  observations INTEGER NOT NULL DEFAULT 0,
  positive_period_ratio DOUBLE PRECISION,
  total_gross_return DOUBLE PRECISION,
  total_net_return DOUBLE PRECISION,
  max_drawdown DOUBLE PRECISION,
  avg_rank_ic DOUBLE PRECISION,
  decision TEXT NOT NULL DEFAULT 'WARMUP',
  reason TEXT NOT NULL DEFAULT '',
  retrain_status TEXT NOT NULL DEFAULT 'NONE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
