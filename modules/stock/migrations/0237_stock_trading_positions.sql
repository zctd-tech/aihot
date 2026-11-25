CREATE TABLE IF NOT EXISTS stock_trading_positions (
  account_key TEXT NOT NULL REFERENCES stock_trading_accounts(account_key) ON DELETE CASCADE,
  instrument TEXT NOT NULL,
  stock_name TEXT NOT NULL DEFAULT '',
  quantity INTEGER NOT NULL DEFAULT 0,
  available_quantity INTEGER NOT NULL DEFAULT 0,
  avg_cost DOUBLE PRECISION NOT NULL DEFAULT 0,
  last_price DOUBLE PRECISION NOT NULL DEFAULT 0,
  buy_date DATE NOT NULL,
  model_version_id BIGINT REFERENCES stock_model_versions(id) ON DELETE SET NULL,
  plan_id TEXT,
  rank_grace_used BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_key, instrument)
);
