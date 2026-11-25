CREATE INDEX CONCURRENTLY IF NOT EXISTS indie_items_selected_published_idx ON indie_items (selected, published_at DESC, id DESC);
