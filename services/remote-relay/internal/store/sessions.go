package store

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

var (
	// ErrSessionNotFound indicates the session was not found in the database.
	ErrSessionNotFound = errors.New("admin session not found")
	// ErrSessionExpired indicates the session or refresh token has expired.
	ErrSessionExpired = errors.New("admin session expired")
	// ErrSessionRevoked indicates the session has already been revoked.
	ErrSessionRevoked = errors.New("admin session revoked")
	// ErrReplayDetected indicates a revoked refresh token was used, triggering family revocation.
	ErrReplayDetected = errors.New("refresh token replay detected: token family revoked")
	// ErrSessionSubjectMismatch indicates the session has an empty or mismatched admin subject.
	ErrSessionSubjectMismatch = errors.New("admin session subject mismatch")
)

// AdminSession models an active or revoked admin session record.
// Note: Raw tokens and raw admin identifiers (AppID, OpenID) are NEVER stored in this struct or the database.
type AdminSession struct {
	ID               string
	AdminSubject     string
	TokenHash        string
	RefreshHash      string
	TokenFamilyID    string
	DeviceLabel      string
	CreatedAt        time.Time
	LastUsedAt       time.Time
	ExpiresAt        time.Time
	RefreshExpiresAt time.Time
	RevokedAt        *time.Time
}

// RefreshTarget identifies the session and family metadata associated with a refresh token hash
// so callers can acquire per-session lifecycle locks before committing rotation or replay revocation.
type RefreshTarget struct {
	SessionID              string
	AdminSubject           string
	TokenFamilyID          string
	Revoked                bool
	ActiveFamilySessionIDs []string
}

// SessionRotationResult describes the committed outcome of RotateSessionWithInvalidation,
// including which prior session or token family was revoked in SQLite.
type SessionRotationResult struct {
	Session           *AdminSession
	ReplacedSessionID string
	RevokedFamilyID   string
	RevokedSessionIDs []string
}

// SessionStore defines the persistence interface for managing admin sessions.
type SessionStore interface {
	CreateSession(ctx context.Context, s *AdminSession) error
	GetActiveSessionByTokenHash(ctx context.Context, tokenHash string) (*AdminSession, error)
	GetRefreshTargetByHash(ctx context.Context, refreshHash string) (*RefreshTarget, error)
	TouchSession(ctx context.Context, id string, lastUsedAt time.Time) error
	RotateSession(ctx context.Context, oldRefreshHash string, newSession *AdminSession) (*AdminSession, error)
	RotateSessionWithInvalidation(ctx context.Context, oldRefreshHash string, newSession *AdminSession) (*SessionRotationResult, error)
	RevokeSessionByTokenHash(ctx context.Context, tokenHash string, now time.Time) (revokedFamilyID string, err error)
	RevokeFamily(ctx context.Context, familyID string, now time.Time) error
}

// SQLiteSessionStore implements SessionStore on top of a SQLite database.
type SQLiteSessionStore struct {
	db *sql.DB
}

// NewSessionStore creates a new SQLite-backed SessionStore.
func NewSessionStore(db *sql.DB) *SQLiteSessionStore {
	return &SQLiteSessionStore{db: db}
}

// CreateSession inserts a new admin session record into the database.
func (s *SQLiteSessionStore) CreateSession(ctx context.Context, session *AdminSession) error {
	if session == nil {
		return errors.New("cannot create nil session")
	}

	query := `INSERT INTO admin_sessions (
		id, admin_subject, token_hash, refresh_hash, token_family_id, device_label,
		created_at, last_used_at, expires_at, refresh_expires_at, revoked_at
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`

	_, err := s.db.ExecContext(ctx, query,
		session.ID,
		session.AdminSubject,
		session.TokenHash,
		session.RefreshHash,
		session.TokenFamilyID,
		session.DeviceLabel,
		session.CreatedAt.UTC().Format(time.RFC3339Nano),
		session.LastUsedAt.UTC().Format(time.RFC3339Nano),
		session.ExpiresAt.UTC().Format(time.RFC3339Nano),
		session.RefreshExpiresAt.UTC().Format(time.RFC3339Nano),
	)
	if err != nil {
		return fmt.Errorf("failed to insert admin session: %w", err)
	}
	return nil
}

// GetActiveSessionByTokenHash looks up an unrevoked, non-expired session by token hash.
func (s *SQLiteSessionStore) GetActiveSessionByTokenHash(ctx context.Context, tokenHash string) (*AdminSession, error) {
	query := `SELECT id, admin_subject, token_hash, refresh_hash, token_family_id, device_label,
	                 created_at, last_used_at, expires_at, refresh_expires_at, revoked_at
	          FROM admin_sessions
	          WHERE token_hash = ?`

	row := s.db.QueryRowContext(ctx, query, tokenHash)

	var (
		sess             AdminSession
		createdAtStr     string
		lastUsedAtStr    string
		expiresAtStr     string
		refreshExpStr    string
		revokedAtNullStr sql.NullString
	)

	err := row.Scan(
		&sess.ID,
		&sess.AdminSubject,
		&sess.TokenHash,
		&sess.RefreshHash,
		&sess.TokenFamilyID,
		&sess.DeviceLabel,
		&createdAtStr,
		&lastUsedAtStr,
		&expiresAtStr,
		&refreshExpStr,
		&revokedAtNullStr,
	)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrSessionNotFound
		}
		return nil, fmt.Errorf("failed to scan session: %w", err)
	}

	if revokedAtNullStr.Valid && revokedAtNullStr.String != "" {
		return nil, ErrSessionRevoked
	}

	createdAt, _ := parseTimestamp(createdAtStr)
	lastUsedAt, _ := parseTimestamp(lastUsedAtStr)
	expiresAt, err := parseTimestamp(expiresAtStr)
	if err != nil {
		return nil, fmt.Errorf("invalid expires_at in db: %w", err)
	}
	refreshExp, _ := parseTimestamp(refreshExpStr)

	now := time.Now().UTC()
	if !expiresAt.After(now) {
		return nil, ErrSessionExpired
	}

	sess.CreatedAt = createdAt
	sess.LastUsedAt = lastUsedAt
	sess.ExpiresAt = expiresAt
	sess.RefreshExpiresAt = refreshExp

	return &sess, nil
}

// GetRefreshTargetByHash resolves the session ID, token family, and any currently
// unrevoked sessions in that family for a refresh token hash without mutating state.
func (s *SQLiteSessionStore) GetRefreshTargetByHash(ctx context.Context, refreshHash string) (*RefreshTarget, error) {
	var (
		target       RefreshTarget
		revokedAtStr sql.NullString
	)
	row := s.db.QueryRowContext(ctx,
		`SELECT id, admin_subject, token_family_id, revoked_at FROM admin_sessions WHERE refresh_hash = ?`,
		refreshHash,
	)
	if err := row.Scan(&target.SessionID, &target.AdminSubject, &target.TokenFamilyID, &revokedAtStr); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrSessionNotFound
		}
		return nil, fmt.Errorf("failed to query refresh target: %w", err)
	}
	target.Revoked = revokedAtStr.Valid && revokedAtStr.String != ""
	if target.Revoked && target.TokenFamilyID != "" {
		rows, err := s.db.QueryContext(ctx,
			`SELECT id FROM admin_sessions WHERE token_family_id = ? AND revoked_at IS NULL`,
			target.TokenFamilyID,
		)
		if err != nil {
			return nil, fmt.Errorf("failed to query active family sessions: %w", err)
		}
		defer rows.Close()
		for rows.Next() {
			var sid string
			if err := rows.Scan(&sid); err != nil {
				return nil, fmt.Errorf("failed to scan active family session id: %w", err)
			}
			target.ActiveFamilySessionIDs = append(target.ActiveFamilySessionIDs, sid)
		}
		if err := rows.Err(); err != nil {
			return nil, fmt.Errorf("failed to iterate active family sessions: %w", err)
		}
	}
	return &target, nil
}

// TouchSession updates the last_used_at timestamp of an active session.
func (s *SQLiteSessionStore) TouchSession(ctx context.Context, id string, lastUsedAt time.Time) error {
	query := `UPDATE admin_sessions SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL`
	_, err := s.db.ExecContext(ctx, query, lastUsedAt.UTC().Format(time.RFC3339Nano), id)
	return err
}

// RotateSession atomically invalidates an old refresh token and issues a new session in the same family.
// It rejects empty or mismatched admin_subject inside the same transaction while preserving replay detection
// and inheriting the verified admin_subject onto the rotated session.
func (s *SQLiteSessionStore) RotateSession(ctx context.Context, oldRefreshHash string, newSession *AdminSession) (*AdminSession, error) {
	res, err := s.RotateSessionWithInvalidation(ctx, oldRefreshHash, newSession)
	if err != nil {
		return nil, err
	}
	return res.Session, nil
}

// RotateSessionWithInvalidation atomically rotates a refresh token or revokes its token family on replay,
// returning the committed invalidation target (replaced session ID or confirmed-revoked family/sessions).
// SQLite execution or commit errors fail without reporting ErrReplayDetected.
func (s *SQLiteSessionStore) RotateSessionWithInvalidation(ctx context.Context, oldRefreshHash string, newSession *AdminSession) (*SessionRotationResult, error) {
	if newSession == nil {
		return nil, errors.New("new session cannot be nil")
	}
	if newSession.AdminSubject == "" {
		return nil, ErrSessionSubjectMismatch
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to begin transaction: %w", err)
	}
	defer tx.Rollback()

	query := `SELECT id, admin_subject, token_family_id, device_label, refresh_expires_at, revoked_at
	          FROM admin_sessions
	          WHERE refresh_hash = ?`

	var (
		id            string
		adminSubject  string
		tokenFamilyID string
		deviceLabel   string
		refreshExpStr string
		revokedAtStr  sql.NullString
	)

	row := tx.QueryRowContext(ctx, query, oldRefreshHash)
	if err := row.Scan(&id, &adminSubject, &tokenFamilyID, &deviceLabel, &refreshExpStr, &revokedAtStr); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrSessionNotFound
		}
		return nil, fmt.Errorf("failed to scan session for refresh: %w", err)
	}

	now := time.Now().UTC()
	nowStr := now.Format(time.RFC3339Nano)

	// Replay attack detection: if this refresh token was already revoked, revoke the whole family!
	if revokedAtStr.Valid && revokedAtStr.String != "" {
		rows, err := tx.QueryContext(ctx,
			`SELECT id FROM admin_sessions WHERE token_family_id = ? AND revoked_at IS NULL`,
			tokenFamilyID)
		if err != nil {
			return nil, fmt.Errorf("failed to query unrevoked sessions on replay: %w", err)
		}
		var revokedIDs []string
		for rows.Next() {
			var sid string
			if scanErr := rows.Scan(&sid); scanErr != nil {
				_ = rows.Close()
				return nil, fmt.Errorf("failed to scan unrevoked session id on replay: %w", scanErr)
			}
			revokedIDs = append(revokedIDs, sid)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("failed to iterate unrevoked sessions on replay: %w", err)
		}
		_ = rows.Close()

		if _, err := tx.ExecContext(ctx,
			`UPDATE admin_sessions SET revoked_at = ? WHERE token_family_id = ? AND revoked_at IS NULL`,
			nowStr, tokenFamilyID); err != nil {
			return nil, fmt.Errorf("failed to revoke token family on replay: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return nil, fmt.Errorf("failed to commit replay family revocation: %w", err)
		}
		return &SessionRotationResult{
			RevokedFamilyID:   tokenFamilyID,
			RevokedSessionIDs: revokedIDs,
		}, ErrReplayDetected
	}

	// Reject legacy empty subject or sessions created under a different admin config.
	if adminSubject == "" || subtle.ConstantTimeCompare([]byte(adminSubject), []byte(newSession.AdminSubject)) != 1 {
		return nil, ErrSessionSubjectMismatch
	}

	// Expiry check
	refreshExpiresAt, err := parseTimestamp(refreshExpStr)
	if err != nil {
		return nil, fmt.Errorf("invalid refresh_expires_at in db: %w", err)
	}
	if !refreshExpiresAt.After(now) {
		return nil, ErrSessionExpired
	}

	// Revoke the old session
	res, err := tx.ExecContext(ctx, `UPDATE admin_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, nowStr, id)
	if err != nil {
		return nil, fmt.Errorf("failed to revoke old session: %w", err)
	}
	if rowsAffected, affErr := res.RowsAffected(); affErr != nil {
		return nil, fmt.Errorf("failed to confirm old session revocation: %w", affErr)
	} else if rowsAffected != 1 {
		return nil, ErrSessionRevoked
	}

	// Preserve the verified admin subject, token family, and device label
	newSession.AdminSubject = adminSubject
	newSession.TokenFamilyID = tokenFamilyID
	if newSession.DeviceLabel == "" {
		newSession.DeviceLabel = deviceLabel
	}

	insertQuery := `INSERT INTO admin_sessions (
		id, admin_subject, token_hash, refresh_hash, token_family_id, device_label,
		created_at, last_used_at, expires_at, refresh_expires_at, revoked_at
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`

	_, err = tx.ExecContext(ctx, insertQuery,
		newSession.ID,
		newSession.AdminSubject,
		newSession.TokenHash,
		newSession.RefreshHash,
		newSession.TokenFamilyID,
		newSession.DeviceLabel,
		newSession.CreatedAt.UTC().Format(time.RFC3339Nano),
		newSession.LastUsedAt.UTC().Format(time.RFC3339Nano),
		newSession.ExpiresAt.UTC().Format(time.RFC3339Nano),
		newSession.RefreshExpiresAt.UTC().Format(time.RFC3339Nano),
	)
	if err != nil {
		return nil, fmt.Errorf("failed to insert rotated session: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("failed to commit session rotation: %w", err)
	}

	return &SessionRotationResult{
		Session:           newSession,
		ReplacedSessionID: id,
		RevokedFamilyID:   tokenFamilyID,
	}, nil
}

// RevokeSessionByTokenHash revokes the session matching tokenHash and any unrevoked sessions in its token family.
// Returns the revoked family ID.
func (s *SQLiteSessionStore) RevokeSessionByTokenHash(ctx context.Context, tokenHash string, now time.Time) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", fmt.Errorf("failed to begin transaction: %w", err)
	}
	defer tx.Rollback()

	query := `SELECT id, token_family_id, revoked_at FROM admin_sessions WHERE token_hash = ?`
	var (
		id            string
		tokenFamilyID string
		revokedAtStr  sql.NullString
	)

	row := tx.QueryRowContext(ctx, query, tokenHash)
	if err := row.Scan(&id, &tokenFamilyID, &revokedAtStr); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", ErrSessionNotFound
		}
		return "", fmt.Errorf("failed to query session for revocation: %w", err)
	}

	if revokedAtStr.Valid && revokedAtStr.String != "" {
		return "", ErrSessionRevoked
	}

	nowStr := now.UTC().Format(time.RFC3339Nano)
	// Revoke the entire family to prevent refresh after explicit logout
	updateQuery := `UPDATE admin_sessions SET revoked_at = ? WHERE token_family_id = ? AND revoked_at IS NULL`
	if _, err := tx.ExecContext(ctx, updateQuery, nowStr, tokenFamilyID); err != nil {
		return "", fmt.Errorf("failed to revoke sessions in family: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return "", fmt.Errorf("failed to commit revocation: %w", err)
	}

	return tokenFamilyID, nil
}

// RevokeFamily revokes all active sessions belonging to the given token family.
func (s *SQLiteSessionStore) RevokeFamily(ctx context.Context, familyID string, now time.Time) error {
	nowStr := now.UTC().Format(time.RFC3339Nano)
	query := `UPDATE admin_sessions SET revoked_at = ? WHERE token_family_id = ? AND revoked_at IS NULL`
	_, err := s.db.ExecContext(ctx, query, nowStr, familyID)
	return err
}

func parseTimestamp(s string) (time.Time, error) {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		t, err = time.Parse(time.RFC3339, s)
	}
	return t, err
}
