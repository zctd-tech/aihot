CREATE TABLE IF NOT EXISTS stock_sector_mentions (
  id bigserial PRIMARY KEY,
  report_date date NOT NULL,
  xwlb_item_id bigint NOT NULL,
  sector_slug text NOT NULL,
  sub_concepts jsonb NOT NULL DEFAULT '[]'::jsonb,
  direction text NOT NULL DEFAULT '中性',
  excerpt text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
