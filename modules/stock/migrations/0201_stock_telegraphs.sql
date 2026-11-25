CREATE TABLE IF NOT EXISTS stock_telegraphs (
  id bigint PRIMARY KEY,
  ctime bigint NOT NULL,
  level text NOT NULL DEFAULT 'C',
  title text,
  content text NOT NULL,
  ai_status text NOT NULL DEFAULT 'none',
  ai_summary text,
  ai_analysis text,
  ai_error text,
  ai_updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
