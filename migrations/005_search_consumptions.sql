CREATE TABLE IF NOT EXISTS search_consumptions (
  search_id TEXT PRIMARY KEY,
  access_code_id UUID REFERENCES access_codes(id),
  user_id UUID REFERENCES user_accounts(id),
  session_id UUID NOT NULL,
  query_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '15 minutes'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((access_code_id IS NOT NULL) OR (user_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_search_consumptions_code ON search_consumptions(access_code_id, session_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_search_consumptions_user ON search_consumptions(user_id, session_id, expires_at);
