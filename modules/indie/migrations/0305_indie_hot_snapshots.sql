CREATE TABLE IF NOT EXISTS indie_hot_snapshots (
  id integer PRIMARY KEY,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  synced_at timestamptz NOT NULL DEFAULT now()
);
