CREATE TABLE IF NOT EXISTS stock_sectors (
  slug text PRIMARY KEY,
  name text NOT NULL UNIQUE,
  category_group text NOT NULL,
  scope_hint text NOT NULL DEFAULT '',
  enabled boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
