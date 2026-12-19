package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

var (
	// ErrProfileNotFound indicates no owner profile record matched the lookup key.
	ErrProfileNotFound = errors.New("owner profile not found")
	// ErrPendingMediaNotFound indicates the temporary moderation media token was missing or expired.
	ErrPendingMediaNotFound = errors.New("pending avatar media not found or expired")
)

// OwnerProfileRecord persists an authorized owner's nickname and bounded avatar bytes keyed by owner_subject.
type OwnerProfileRecord struct {
	OwnerSubject          string
	Nickname              string
	AvatarMIME            string
	AvatarData            []byte
	AvatarStatus          string
	PendingAvatarMIME     string
	PendingAvatarData     []byte
	PendingMediaToken     string
	PendingMediaExpiresAt *time.Time
	PendingTraceID        string
	UpdatedAt             time.Time
}

// ProfileStore defines persistence operations for owner display profiles.
type ProfileStore interface {
	AccountID(ctx context.Context, subject string) (string, error)
	GetProfile(ctx context.Context, ownerSubject string) (*OwnerProfileRecord, error)
	UpsertProfile(ctx context.Context, p *OwnerProfileRecord) error
	GetPendingMediaByToken(ctx context.Context, token string, now time.Time) (mime string, data []byte, err error)
	ResolveMediaCheckByTraceID(ctx context.Context, traceID string, approved bool, now time.Time) (*OwnerProfileRecord, error)
}

// SQLiteProfileStore implements ProfileStore on top of SQLite.
type SQLiteProfileStore struct {
	db *sql.DB
}

// NewProfileStore creates a new SQLite-backed ProfileStore.
func NewProfileStore(db *sql.DB) *SQLiteProfileStore {
	return &SQLiteProfileStore{db: db}
}

func scanOwnerProfile(scanner interface{ Scan(dest ...any) error }) (*OwnerProfileRecord, error) {
	var (
		rec             OwnerProfileRecord
		avatarData      []byte
		pendingData     []byte
		pendingExpNull  sql.NullString
		updatedAtString string
	)
	if err := scanner.Scan(
		&rec.OwnerSubject,
		&rec.Nickname,
		&rec.AvatarMIME,
		&avatarData,
		&rec.AvatarStatus,
		&rec.PendingAvatarMIME,
		&pendingData,
		&rec.PendingMediaToken,
		&pendingExpNull,
		&rec.PendingTraceID,
		&updatedAtString,
	); err != nil {
		return nil, err
	}
	if len(avatarData) > 0 {
		rec.AvatarData = append([]byte(nil), avatarData...)
	}
	if len(pendingData) > 0 {
		rec.PendingAvatarData = append([]byte(nil), pendingData...)
	}
	if pendingExpNull.Valid && pendingExpNull.String != "" {
		if t, err := parseTimestamp(pendingExpNull.String); err == nil {
			utc := t.UTC()
			rec.PendingMediaExpiresAt = &utc
		}
	}
	t, err := parseTimestamp(updatedAtString)
	if err != nil {
		return nil, fmt.Errorf("invalid owner_profiles.updated_at %q: %w", updatedAtString, err)
	}
	rec.UpdatedAt = t.UTC()
	if rec.AvatarStatus == "" {
		rec.AvatarStatus = "none"
	}
	return &rec, nil
}

// GetProfile retrieves the owner profile for ownerSubject.
func (s *SQLiteProfileStore) GetProfile(ctx context.Context, ownerSubject string) (*OwnerProfileRecord, error) {
	if s == nil || s.db == nil {
		return nil, errors.New("profile store unavailable")
	}
	if ownerSubject == "" {
		return nil, ErrProfileNotFound
	}
	row := s.db.QueryRowContext(ctx, `
		SELECT owner_subject, nickname, avatar_mime, avatar_data, avatar_status,
		       pending_avatar_mime, pending_avatar_data, pending_media_token,
		       pending_media_expires_at, pending_trace_id, updated_at
		FROM owner_profiles
		WHERE owner_subject = ?`, ownerSubject)
	rec, err := scanOwnerProfile(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrProfileNotFound
		}
		return nil, fmt.Errorf("failed to read owner profile: %w", err)
	}
	return rec, nil
}

// UpsertProfile inserts or replaces an owner profile row.
func (s *SQLiteProfileStore) UpsertProfile(ctx context.Context, p *OwnerProfileRecord) error {
	if s == nil || s.db == nil {
		return errors.New("profile store unavailable")
	}
	if p == nil || p.OwnerSubject == "" {
		return errors.New("ownerSubject must not be empty")
	}
	avatarStatus := p.AvatarStatus
	if avatarStatus == "" {
		avatarStatus = "none"
	}
	var pendingExp any
	if p.PendingMediaExpiresAt != nil {
		pendingExp = p.PendingMediaExpiresAt.UTC().Format(time.RFC3339Nano)
	}
	updatedAt := p.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = time.Now().UTC()
	}

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO owner_profiles (
			owner_subject, nickname, avatar_mime, avatar_data, avatar_status,
			pending_avatar_mime, pending_avatar_data, pending_media_token,
			pending_media_expires_at, pending_trace_id, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_subject) DO UPDATE SET
			nickname = excluded.nickname,
			avatar_mime = excluded.avatar_mime,
			avatar_data = excluded.avatar_data,
			avatar_status = excluded.avatar_status,
			pending_avatar_mime = excluded.pending_avatar_mime,
			pending_avatar_data = excluded.pending_avatar_data,
			pending_media_token = excluded.pending_media_token,
			pending_media_expires_at = excluded.pending_media_expires_at,
			pending_trace_id = excluded.pending_trace_id,
			updated_at = excluded.updated_at`,
		p.OwnerSubject,
		p.Nickname,
		p.AvatarMIME,
		p.AvatarData,
		avatarStatus,
		p.PendingAvatarMIME,
		p.PendingAvatarData,
		p.PendingMediaToken,
		pendingExp,
		p.PendingTraceID,
		updatedAt.UTC().Format(time.RFC3339Nano),
	)
	if err != nil {
		return fmt.Errorf("failed to upsert owner profile: %w", err)
	}
	return nil
}

// GetPendingMediaByToken returns temporary pending avatar bytes for WeChat async moderation.
func (s *SQLiteProfileStore) GetPendingMediaByToken(ctx context.Context, token string, now time.Time) (string, []byte, error) {
	if s == nil || s.db == nil {
		return "", nil, errors.New("profile store unavailable")
	}
	if token == "" {
		return "", nil, ErrPendingMediaNotFound
	}
	var (
		mime    string
		data    []byte
		expNull sql.NullString
	)
	err := s.db.QueryRowContext(ctx, `
		SELECT pending_avatar_mime, pending_avatar_data, pending_media_expires_at
		FROM owner_profiles
		WHERE pending_media_token = ?`, token).Scan(&mime, &data, &expNull)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil, ErrPendingMediaNotFound
		}
		return "", nil, fmt.Errorf("failed to load pending avatar media: %w", err)
	}
	if mime == "" || len(data) == 0 || !expNull.Valid || expNull.String == "" {
		return "", nil, ErrPendingMediaNotFound
	}
	expiresAt, err := parseTimestamp(expNull.String)
	if err != nil || !now.UTC().Before(expiresAt.UTC()) {
		return "", nil, ErrPendingMediaNotFound
	}
	return mime, append([]byte(nil), data...), nil
}

// ResolveMediaCheckByTraceID promotes or rejects a pending avatar when WeChat delivers its async moderation result.
func (s *SQLiteProfileStore) ResolveMediaCheckByTraceID(ctx context.Context, traceID string, approved bool, now time.Time) (*OwnerProfileRecord, error) {
	if s == nil || s.db == nil {
		return nil, errors.New("profile store unavailable")
	}
	if traceID == "" {
		return nil, ErrProfileNotFound
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to begin resolve media check transaction: %w", err)
	}
	defer tx.Rollback()

	row := tx.QueryRowContext(ctx, `
		SELECT owner_subject, nickname, avatar_mime, avatar_data, avatar_status,
		       pending_avatar_mime, pending_avatar_data, pending_media_token,
		       pending_media_expires_at, pending_trace_id, updated_at
		FROM owner_profiles
		WHERE pending_trace_id = ?`, traceID)
	rec, err := scanOwnerProfile(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrProfileNotFound
		}
		return nil, fmt.Errorf("failed to locate pending traceId: %w", err)
	}

	ts := now.UTC()
	if approved {
		rec.AvatarMIME = rec.PendingAvatarMIME
		rec.AvatarData = append([]byte(nil), rec.PendingAvatarData...)
		rec.AvatarStatus = "approved"
	} else {
		rec.AvatarMIME = ""
		rec.AvatarData = nil
		rec.AvatarStatus = "rejected"
	}
	rec.PendingAvatarMIME = ""
	rec.PendingAvatarData = nil
	rec.PendingMediaToken = ""
	rec.PendingMediaExpiresAt = nil
	rec.PendingTraceID = ""
	rec.UpdatedAt = ts

	if _, err := tx.ExecContext(ctx, `
		UPDATE owner_profiles
		SET avatar_mime = ?,
		    avatar_data = ?,
		    avatar_status = ?,
		    pending_avatar_mime = '',
		    pending_avatar_data = NULL,
		    pending_media_token = '',
		    pending_media_expires_at = NULL,
		    pending_trace_id = '',
		    updated_at = ?
		WHERE owner_subject = ?`,
		rec.AvatarMIME,
		rec.AvatarData,
		rec.AvatarStatus,
		ts.Format(time.RFC3339Nano),
		rec.OwnerSubject,
	); err != nil {
		return nil, fmt.Errorf("failed to update resolved avatar state: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("failed to commit resolved media check: %w", err)
	}
	return rec, nil
}
