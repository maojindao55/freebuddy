-- This database is separate from the remote-control database.
CREATE TABLE IF NOT EXISTS members(
  uid TEXT PRIMARY KEY, bio TEXT NOT NULL DEFAULT '', agents TEXT NOT NULL DEFAULT '[]',
  seen INTEGER NOT NULL, muted_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS active_members ON members(seen DESC);
CREATE TABLE IF NOT EXISTS posts(
  id INTEGER PRIMARY KEY, room TEXT NOT NULL, sender TEXT NOT NULL REFERENCES members(uid),
  stamp INTEGER NOT NULL, nonce TEXT NOT NULL, text TEXT NOT NULL, picture BLOB, excerpt TEXT,
  reply INTEGER REFERENCES posts(id), UNIQUE(sender, nonce)
);
CREATE INDEX IF NOT EXISTS thread_page ON posts(room,id);
CREATE TABLE IF NOT EXISTS inbox(
  uid TEXT NOT NULL REFERENCES members(uid), peer TEXT NOT NULL, room TEXT NOT NULL,
  through INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(uid,peer)
);
CREATE TABLE IF NOT EXISTS blocks(
  uid TEXT NOT NULL REFERENCES members(uid), target TEXT NOT NULL REFERENCES members(uid),
  PRIMARY KEY(uid,target)
);
CREATE TABLE IF NOT EXISTS reports(
  id INTEGER PRIMARY KEY, reporter TEXT NOT NULL REFERENCES members(uid), post INTEGER NOT NULL REFERENCES posts(id),
  reason TEXT NOT NULL, stamp INTEGER NOT NULL, resolved INTEGER NOT NULL DEFAULT 0,
  UNIQUE(reporter,post)
);
