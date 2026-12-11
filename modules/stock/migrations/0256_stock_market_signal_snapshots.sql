CREATE TABLE IF NOT EXISTS stock_market_signal_snapshots (
  signal_date DATE NOT NULL,
  scope TEXT NOT NULL,
  snapshot_json JSONB NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (signal_date, scope)
);
