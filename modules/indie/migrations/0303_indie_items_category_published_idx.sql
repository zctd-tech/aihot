CREATE INDEX CONCURRENTLY IF NOT EXISTS indie_items_category_published_idx ON indie_items (category, published_at DESC, id DESC);
