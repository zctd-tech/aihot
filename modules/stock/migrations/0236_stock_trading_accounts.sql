CREATE TABLE IF NOT EXISTS stock_trading_accounts (
  account_key TEXT PRIMARY KEY,
  execution_mode TEXT NOT NULL DEFAULT 'paper',
  initial_cash DOUBLE PRECISION NOT NULL DEFAULT 100000,
  available_cash DOUBLE PRECISION NOT NULL DEFAULT 100000,
  frozen_cash DOUBLE PRECISION NOT NULL DEFAULT 0,
  kill_switch_active BOOLEAN NOT NULL DEFAULT false,
  kill_switch_reason TEXT,
  config_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
