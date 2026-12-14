-- Track monotonic per-host binding epochs across revoke and re-claim boundaries.
ALTER TABLE hosts ADD COLUMN binding_epoch INTEGER NOT NULL DEFAULT 1;
