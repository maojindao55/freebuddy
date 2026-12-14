ALTER TABLE hosts ADD COLUMN owner_subject TEXT NOT NULL DEFAULT '';
CREATE INDEX hosts_active_owner ON hosts (owner_subject, paired_at DESC, id) WHERE revoked_at IS NULL;
