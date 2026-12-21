package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// AccountID is shared by signed host profile reads and desktop sign-ins.
// The identifier is for display, never an authentication credential.
func (s *SQLiteProfileStore) AccountID(ctx context.Context, subject string) (string, error) {
	if subject == "" {
		return "", sql.ErrNoRows
	}
	var uid string
	err := s.db.QueryRowContext(ctx, "SELECT uid FROM accounts WHERE owner_subject = ?", subject).Scan(&uid)
	if errors.Is(err, sql.ErrNoRows) {
		err = s.db.QueryRowContext(ctx, `INSERT INTO accounts(owner_subject) VALUES (?)
            ON CONFLICT(owner_subject) DO UPDATE SET owner_subject = excluded.owner_subject RETURNING uid`, subject).Scan(&uid)
	}
	return uid, err
}

type DesktopSessions struct{ DB *sql.DB }

func (s DesktopSessions) Start(ctx context.Context, tokenHash, scanHash string, now, deadline time.Time) error {
	if _, err := s.DB.ExecContext(ctx, "DELETE FROM desktop_sessions WHERE expires_at <= ?", now.Unix()); err != nil {
		return err
	}
	_, err := s.DB.ExecContext(ctx, "INSERT INTO desktop_sessions(token_hash,scan_hash,expires_at) VALUES (?,?,?)",
		tokenHash, scanHash, deadline.Unix())
	return err
}

func (s DesktopSessions) CreateConfirmed(ctx context.Context, tokenHash, subject string, now, deadline time.Time) error {
	if _, err := s.DB.ExecContext(ctx, "DELETE FROM desktop_sessions WHERE expires_at <= ?", now.Unix()); err != nil {
		return err
	}
	_, err := s.DB.ExecContext(ctx, "INSERT INTO desktop_sessions(token_hash,owner_subject,expires_at) VALUES (?,?,?)",
		tokenHash, subject, deadline.Unix())
	return err
}

func (s DesktopSessions) Confirm(ctx context.Context, scanHash, subject string, now, deadline time.Time) (bool, error) {
	result, err := s.DB.ExecContext(ctx, `UPDATE desktop_sessions SET owner_subject = ?, scan_hash = NULL, expires_at = ?
        WHERE scan_hash = ? AND expires_at > ?`, subject, deadline.Unix(), scanHash, now.Unix())
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n == 1, err
}

// An empty subject denotes a pending approval. Expired sessions are indistinguishable from missing ones.
func (s DesktopSessions) Lookup(ctx context.Context, tokenHash string, now time.Time) (subject, uid string, err error) {
	err = s.DB.QueryRowContext(ctx, `SELECT coalesce(d.owner_subject,''), coalesce(a.uid,'') FROM desktop_sessions d
        LEFT JOIN accounts a USING(owner_subject) WHERE d.token_hash = ? AND d.expires_at > ?`, tokenHash, now.Unix()).Scan(&subject, &uid)
	return
}

func (s DesktopSessions) Delete(ctx context.Context, tokenHash string) error {
	_, err := s.DB.ExecContext(ctx, "DELETE FROM desktop_sessions WHERE token_hash = ?", tokenHash)
	return err
}
