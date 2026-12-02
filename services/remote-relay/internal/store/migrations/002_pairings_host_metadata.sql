-- 002_pairings_host_metadata.sql: Add host_id and key_id columns to pairings and hosts
ALTER TABLE pairings ADD COLUMN host_id TEXT NOT NULL DEFAULT '';
ALTER TABLE pairings ADD COLUMN key_id TEXT NOT NULL DEFAULT '';

ALTER TABLE hosts ADD COLUMN key_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_pairings_host_id ON pairings(host_id);
CREATE INDEX IF NOT EXISTS idx_pairings_secret_hash ON pairings(secret_hash);
