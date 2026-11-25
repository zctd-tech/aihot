CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS stock_reports_date_slot_uidx ON stock_reports (report_date, slot);
