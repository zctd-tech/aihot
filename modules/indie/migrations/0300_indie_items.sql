CREATE TABLE IF NOT EXISTS indie_items (
  id text PRIMARY KEY,
  title text NOT NULL,
  original_title text,
  summary text NOT NULL DEFAULT '',
  reason text,
  category text NOT NULL DEFAULT 'ai-products',
  score real,
  selected boolean NOT NULL DEFAULT false,
  source_name text NOT NULL DEFAULT '',
  original_url text NOT NULL,
  remote_item_url text NOT NULL,
  published_at timestamptz NOT NULL,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  synced_at timestamptz NOT NULL DEFAULT now()
);
