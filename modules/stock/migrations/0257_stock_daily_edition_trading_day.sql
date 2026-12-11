ALTER TABLE stock_daily_editions ADD COLUMN IF NOT EXISTS is_trading_day BOOLEAN NOT NULL DEFAULT true;
