CREATE TABLE IF NOT EXISTS stock_xwlb_days (
  report_date date PRIMARY KEY,
  source_mode text NOT NULL DEFAULT 'auto',
  status text NOT NULL DEFAULT 'fetching',
  segment_count integer NOT NULL DEFAULT 0,
  content_hash text NOT NULL DEFAULT '',
  stable_hits integer NOT NULL DEFAULT 0,
  raw_text text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  market_mood text NOT NULL DEFAULT '',
  insight_md text NOT NULL DEFAULT '',
  stocks_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_message text,
  analyzed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
