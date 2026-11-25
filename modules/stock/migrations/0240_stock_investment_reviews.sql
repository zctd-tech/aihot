CREATE TABLE IF NOT EXISTS stock_investment_reviews (
  id BIGSERIAL PRIMARY KEY,
  review_date DATE NOT NULL UNIQUE,
  model_used TEXT NOT NULL DEFAULT '',
  headline TEXT NOT NULL DEFAULT '',
  data_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  daily_review_md TEXT NOT NULL DEFAULT '',
  insights_md TEXT NOT NULL DEFAULT '',
  lessons_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  next_day_focus_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  decision_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
