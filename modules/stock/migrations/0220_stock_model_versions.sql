CREATE TABLE IF NOT EXISTS stock_model_versions (
  id BIGSERIAL PRIMARY KEY,
  model_id TEXT NOT NULL,
  artifact_hash TEXT NOT NULL UNIQUE,
  algorithm TEXT NOT NULL,
  feature_set TEXT NOT NULL,
  role_mode TEXT NOT NULL DEFAULT 'ACTIVE',
  ensemble_weight DOUBLE PRECISION NOT NULL DEFAULT 0,
  contract_hash TEXT NOT NULL DEFAULT '',
  artifact_path TEXT NOT NULL DEFAULT '',
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
