CREATE TABLE IF NOT EXISTS stock_review_insights (
  id BIGSERIAL PRIMARY KEY,
  insight_key TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL DEFAULT '交易纪律',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  action_rule TEXT NOT NULL DEFAULT '',
  applies_to TEXT NOT NULL DEFAULT 'ALL',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  confidence DOUBLE PRECISION NOT NULL DEFAULT 0.72,
  reinforce_count INTEGER NOT NULL DEFAULT 1,
  applied_count INTEGER NOT NULL DEFAULT 0,
  first_review_date DATE NOT NULL,
  last_review_date DATE NOT NULL,
  last_applied_date DATE,
  source_dates_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
