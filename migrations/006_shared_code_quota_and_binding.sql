ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS bound_user_id UUID REFERENCES user_accounts(id);
ALTER TABLE access_codes ADD COLUMN IF NOT EXISTS validity_start_at TIMESTAMPTZ;
UPDATE access_codes
SET validity_start_at = COALESCE(validity_start_at, created_at),
    expires_at = CASE
      WHEN expires_at IS NULL AND validity_kind = 'fixed' AND validity_seconds IS NOT NULL
        THEN created_at + make_interval(secs => validity_seconds::double precision)
      ELSE expires_at
    END
WHERE validity_kind = 'fixed';
CREATE INDEX IF NOT EXISTS idx_access_codes_bound_user ON access_codes(bound_user_id, status, deleted_at);
