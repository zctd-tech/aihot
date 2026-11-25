CREATE TABLE IF NOT EXISTS stock_event_facts (
  id BIGSERIAL PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  published_at TIMESTAMPTZ NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_role TEXT NOT NULL DEFAULT 'TRADE_SIGNAL',
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  instruments TEXT[] NOT NULL DEFAULT '{}',
  sector_slugs TEXT[] NOT NULL DEFAULT '{}',
  is_backfill BOOLEAN NOT NULL DEFAULT false,
  meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
