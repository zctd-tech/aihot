CREATE TABLE IF NOT EXISTS indie_reports (
  kind text NOT NULL,
  period_key text NOT NULL,
  generated_at timestamptz NOT NULL,
  lead_title text NOT NULL DEFAULT '',
  lead_paragraph text NOT NULL DEFAULT '',
  overview text,
  remote_url text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  synced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, period_key)
);
