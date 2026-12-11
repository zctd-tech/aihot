ALTER TABLE stock_trading_positions
ADD CONSTRAINT stock_trading_positions_available_quantity
CHECK (quantity >= 0 AND available_quantity BETWEEN 0 AND quantity) NOT VALID;
