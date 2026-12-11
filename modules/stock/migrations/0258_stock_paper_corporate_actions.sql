CREATE TABLE IF NOT EXISTS stock_paper_corporate_actions (
  account_key TEXT NOT NULL,
  instrument TEXT NOT NULL,
  ex_date DATE NOT NULL,
  record_date DATE NOT NULL,
  cash_date DATE,
  share_date DATE,
  entitled_quantity INTEGER NOT NULL,
  cash_amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  bonus_quantity INTEGER NOT NULL DEFAULT 0,
  cash_credited BOOLEAN NOT NULL DEFAULT false,
  shares_credited BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (account_key, instrument, ex_date)
);
