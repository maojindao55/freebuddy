-- A public identifier is separate from the private WeChat subject and host IDs.
CREATE TABLE accounts (
    owner_subject TEXT PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE DEFAULT (upper(hex(randomblob(6))))
);

-- No host binding or remote control rights. Confirmation consumes the scan hash.
CREATE TABLE desktop_sessions (
    token_hash TEXT PRIMARY KEY,
    scan_hash TEXT UNIQUE,
    owner_subject TEXT REFERENCES accounts(owner_subject),
    expires_at INTEGER NOT NULL,
    CHECK ((scan_hash IS NULL) <> (owner_subject IS NULL))
);
CREATE INDEX desktop_sessions_expiry ON desktop_sessions(expires_at);
