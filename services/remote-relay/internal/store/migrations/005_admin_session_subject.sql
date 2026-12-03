-- Bind production admin sessions to a non-secret digest of (WECHAT_APP_ID, ADMIN_OPENID).
-- Legacy rows default to '' (no backfill) and must re-authenticate under current config.
ALTER TABLE admin_sessions ADD COLUMN admin_subject TEXT NOT NULL DEFAULT '';
