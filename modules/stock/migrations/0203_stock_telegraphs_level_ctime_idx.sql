CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_telegraphs_level_ctime_idx ON stock_telegraphs (level, ctime DESC);
