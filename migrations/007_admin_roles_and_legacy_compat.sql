ALTER TABLE admin_accounts
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES user_accounts(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_accounts_user_id
  ON admin_accounts(user_id)
  WHERE user_id IS NOT NULL;

ALTER TABLE search_consumptions
  ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES user_accounts(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_search_consumptions_user_id
  ON search_consumptions(user_id, session_id, expires_at);
