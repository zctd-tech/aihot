CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_xwlb_items_date_idx ON stock_xwlb_items (report_date DESC, seq ASC);
