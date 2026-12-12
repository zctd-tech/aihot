CREATE INDEX CONCURRENTLY IF NOT EXISTS stock_telegraphs_notice_idx ON stock_telegraphs (ctime)
  WHERE title LIKE '%：%' AND (content LIKE '%.SH)%' OR content LIKE '%.SZ)%' OR content LIKE '%.BJ)%');
