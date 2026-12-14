-- Keep applied migrations immutable; cancelled pairings remain for replay and audit metadata.
ALTER TABLE pairings ADD COLUMN cancelled_at TEXT;
