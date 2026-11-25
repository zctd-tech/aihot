CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_event_facts_pub_idx
  ON stock_event_facts (published_at DESC, event_role);
