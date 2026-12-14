-- Store authorized owner display nickname and small bounded avatar bytes keyed by owner_subject.
-- Raw OpenID/AppID must never be stored in this table.
CREATE TABLE IF NOT EXISTS owner_profiles (
    owner_subject TEXT PRIMARY KEY,
    nickname TEXT NOT NULL DEFAULT '',
    avatar_mime TEXT NOT NULL DEFAULT '',
    avatar_data BLOB,
    avatar_status TEXT NOT NULL DEFAULT 'none',
    pending_avatar_mime TEXT NOT NULL DEFAULT '',
    pending_avatar_data BLOB,
    pending_media_token TEXT NOT NULL DEFAULT '',
    pending_media_expires_at TEXT,
    pending_trace_id TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_owner_profiles_pending_trace
    ON owner_profiles(pending_trace_id) WHERE pending_trace_id != '';

CREATE INDEX IF NOT EXISTS idx_owner_profiles_pending_token
    ON owner_profiles(pending_media_token) WHERE pending_media_token != '';
