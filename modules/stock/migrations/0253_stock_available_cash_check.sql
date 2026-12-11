ALTER TABLE stock_trading_accounts
ADD CONSTRAINT stock_trading_accounts_available_cash_nonnegative CHECK (available_cash >= 0) NOT VALID;
