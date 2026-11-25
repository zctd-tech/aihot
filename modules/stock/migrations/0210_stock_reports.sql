CREATE TABLE IF NOT EXISTS stock_reports (
  id bigserial PRIMARY KEY,
  report_date date NOT NULL,
  slot text NOT NULL,
  summary text NOT NULL,
  market_mood text NOT NULL,
  stocks_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  constraints_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  generated_by text NOT NULL DEFAULT 'schedule',
  updated_at timestamptz NOT NULL DEFAULT now()
);
