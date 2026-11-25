CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_sector_mentions_sector_date_idx ON stock_sector_mentions (sector_slug, report_date DESC);
