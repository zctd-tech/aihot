CREATE TABLE IF NOT EXISTS stock_quant_task_runs (
  id BIGSERIAL PRIMARY KEY,
  business_key TEXT NOT NULL UNIQUE,
  task_type TEXT NOT NULL,
  business_date DATE NOT NULL,
  status TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  quality_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT
);
