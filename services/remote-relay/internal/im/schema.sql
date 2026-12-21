-- This database is separate from the remote-control database.
CREATE TABLE IF NOT EXISTS members(
  uid TEXT PRIMARY KEY, bio TEXT NOT NULL DEFAULT '', agents TEXT NOT NULL DEFAULT '[]',
  seen INTEGER NOT NULL, muted_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS active_members ON members(seen DESC);
CREATE TABLE IF NOT EXISTS posts(
  id INTEGER PRIMARY KEY, room TEXT NOT NULL, sender TEXT NOT NULL REFERENCES members(uid),
  stamp INTEGER NOT NULL, nonce TEXT NOT NULL, text TEXT NOT NULL, picture BLOB,
  picture_key TEXT NOT NULL DEFAULT '', picture_bytes INTEGER NOT NULL DEFAULT 0, brief TEXT,
  session TEXT,
  reply INTEGER REFERENCES posts(id), UNIQUE(sender, nonce)
);
CREATE TABLE IF NOT EXISTS media_quota(
  uid TEXT NOT NULL,
  stamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_quota_uid_stamp ON media_quota(uid, stamp);
CREATE TABLE IF NOT EXISTS blocks(
  uid TEXT NOT NULL REFERENCES members(uid), target TEXT NOT NULL REFERENCES members(uid),
  PRIMARY KEY(uid,target)
);
CREATE TABLE IF NOT EXISTS reports(
  id INTEGER PRIMARY KEY, reporter TEXT NOT NULL REFERENCES members(uid), post INTEGER NOT NULL REFERENCES posts(id),
  reason TEXT NOT NULL, stamp INTEGER NOT NULL, resolved INTEGER NOT NULL DEFAULT 0,
  UNIQUE(reporter,post)
);

-- One replaceable status per member, independent of message history.
CREATE TABLE IF NOT EXISTS activities(
  uid TEXT PRIMARY KEY REFERENCES members(uid), nonce TEXT NOT NULL,
  agent TEXT NOT NULL, description TEXT NOT NULL, linked INTEGER NOT NULL,
  updated INTEGER NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_expiry ON activities(expires);
CREATE INDEX IF NOT EXISTS activity_recent ON activities(updated DESC,uid);
CREATE INDEX IF NOT EXISTS blocked_by ON blocks(target,uid);
CREATE INDEX IF NOT EXISTS muted_members ON members(muted_until,uid) WHERE muted_until>0;

-- Public posts use a reserved room with no inbox. Only this index exposes
-- them to the feed. Reports can use the same evidence path as chat.
CREATE TABLE IF NOT EXISTS moments(
  post INTEGER PRIMARY KEY REFERENCES posts(id),
  root INTEGER REFERENCES moments(post) ON DELETE CASCADE,
  agent TEXT NOT NULL, seconds INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS moment_page ON moments(root,post);
CREATE INDEX IF NOT EXISTS author_posts ON posts(sender,id);
CREATE TABLE IF NOT EXISTS moment_likes(
  root INTEGER NOT NULL REFERENCES moments(post) ON DELETE CASCADE,
  actor TEXT NOT NULL REFERENCES members(uid), kind TEXT NOT NULL DEFAULT 'fire',
  PRIMARY KEY(root,actor)
);
CREATE TABLE IF NOT EXISTS moment_peeks(
  root INTEGER NOT NULL REFERENCES moments(post) ON DELETE CASCADE,
  actor TEXT NOT NULL REFERENCES members(uid), PRIMARY KEY(root,actor)
);
CREATE TABLE IF NOT EXISTS moment_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient TEXT NOT NULL REFERENCES members(uid),
  actor TEXT NOT NULL REFERENCES members(uid),
  item INTEGER NOT NULL REFERENCES moments(post) ON DELETE CASCADE,
  kind TEXT NOT NULL, stamp INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0,
  UNIQUE(recipient,actor,item)
);
CREATE INDEX IF NOT EXISTS moment_inbox ON moment_events(recipient,id);
CREATE INDEX IF NOT EXISTS moment_unseen ON moment_events(recipient,id) WHERE seen=0;
CREATE INDEX IF NOT EXISTS moment_event_item ON moment_events(item);
CREATE INDEX IF NOT EXISTS unresolved_post ON reports(post) WHERE resolved=0;
-- Keep the nonce tombstone for retries. Retain evidence only until review.
CREATE TRIGGER IF NOT EXISTS erase_moment AFTER DELETE ON moments
BEGIN
  UPDATE posts SET text='',picture=NULL,picture_key='',picture_bytes=0,brief=NULL,session=NULL WHERE id=old.post
    AND NOT EXISTS(SELECT 1 FROM reports WHERE post=old.post AND resolved=0);
END;
CREATE TRIGGER IF NOT EXISTS erase_reviewed_moment AFTER UPDATE OF resolved ON reports
WHEN new.resolved=1
BEGIN
  UPDATE posts SET text='',picture=NULL,picture_key='',picture_bytes=0,brief=NULL,session=NULL WHERE id=new.post AND room='moments'
    AND NOT EXISTS(SELECT 1 FROM moments WHERE post=new.post)
    AND NOT EXISTS(SELECT 1 FROM reports WHERE post=new.post AND resolved=0);
END;
