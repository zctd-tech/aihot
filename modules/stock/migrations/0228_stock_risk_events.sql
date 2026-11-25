CREATE TABLE IF NOT EXISTS stock_risk_events (
  id BIGSERIAL PRIMARY KEY,
  business_date DATE NOT NULL,
  plan_id TEXT,
  layer TEXT NOT NULL,
  rule_code TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'WARNING',
  action TEXT NOT NULL DEFAULT 'WARN',
  instrument TEXT,
  message TEXT NOT NULL,
  detail_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
