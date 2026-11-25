CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_investment_reviews_date_idx
  ON stock_investment_reviews (review_date DESC);
