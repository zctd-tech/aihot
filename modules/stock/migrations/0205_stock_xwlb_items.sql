CREATE TABLE IF NOT EXISTS stock_xwlb_items (
  id bigserial PRIMARY KEY,
  report_date date NOT NULL,
  seq integer NOT NULL,
  title text NOT NULL,
  source_url text,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
