CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_tracking_notes_inst_date_idx
  ON stock_tracking_notes (instrument, track_date DESC);
