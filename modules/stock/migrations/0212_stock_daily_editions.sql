CREATE TABLE IF NOT EXISTS stock_daily_editions (
  id bigserial PRIMARY KEY,
  issue_number integer NOT NULL DEFAULT 1,
  report_date date NOT NULL,
  title text NOT NULL,
  lead_paragraph text NOT NULL DEFAULT '',
  wind_direction text NOT NULL DEFAULT '震荡整理',
  risk_appetite_score integer NOT NULL DEFAULT 50,
  xwlb_divergence_direction text NOT NULL DEFAULT '结构分化',
  xwlb_divergence_score integer NOT NULL DEFAULT 0,
  prev_date date,
  market_snapshot_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  content_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  generated_by text NOT NULL DEFAULT 'schedule',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
