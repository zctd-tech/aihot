CREATE INDEX CONCURRENTLY IF NOT EXISTS indie_items_published_idx ON indie_items (published_at DESC, id DESC);
