package store

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

var (
	// ErrPairingNotFound indicates the requested pairing was not found.
	ErrPairingNotFound = errors.New("pairing not found")
	// ErrPairingAlreadyClaimed indicates the pairing was already claimed.
	ErrPairingAlreadyClaimed = errors.New("pairing already claimed")
	// ErrPairingExpired indicates the pairing has elapsed its validity window.
	ErrPairingExpired = errors.New("pairing expired")
	// ErrPairingInvalidSecret indicates the presented secret does not match the stored secretHash.
	ErrPairingInvalidSecret = errors.New("invalid pairing secret")
	// ErrHostColliding indicates the hostId is already bound to an active host.
	ErrHostColliding = errors.New("host already paired")
	// ErrHostNotFound indicates the host record was not found.
	ErrHostNotFound     = errors.New("host not found")
	ErrPairingCancelled = errors.New("pairing cancelled")
	// ErrOwnerHostLimitReached indicates the account has reached its maximum active paired hosts.
	ErrOwnerHostLimitReached = errors.New("owner active host limit reached")
)

// Pairing represents a one-time host pairing record.
// Secret plaintext is NEVER stored. Only secretHash is persisted.
type Pairing struct {
	ID          string
	HostID      string
	KeyID       string
	PublicKey   string
	DisplayName string
	SecretHash  string
	CreatedAt   time.Time
	ExpiresAt   time.Time
	ClaimedAt   *time.Time
	CancelledAt *time.Time
}

// Host represents a registered FreeBuddy host identity.
// Private keys are NEVER stored on the relay. Only public keys.
type Host struct {
	ID           string
	OwnerSubject string
	KeyID        string
	PublicKey    string
	DisplayName  string
	PairedAt     time.Time
	LastSeenAt   *time.Time
	RevokedAt    *time.Time
	BindingEpoch int64
}

type OwnedHost struct {
	ID          string
	DisplayName string
}

// PairingStore defines the persistence interface for pairings and hosts.
type PairingStore interface {
	CreatePairing(ctx context.Context, p *Pairing) error
	GetPairing(ctx context.Context, id string) (*Pairing, error)
	ClaimPairing(ctx context.Context, pairingID string, secretHash string, now time.Time) (*Host, error)
	ClaimPairingForOwner(ctx context.Context, pairingID, secretHash, ownerSubject string, now time.Time) (*Host, error)
	ClaimPairingForOwnerWithLimit(ctx context.Context, pairingID, secretHash, ownerSubject string, maxActiveHosts int, now time.Time) (*Host, error)
	CancelPairing(ctx context.Context, pairingID, hostID, secretHash string, now time.Time) error
	DeleteExpiredUnclaimedPairings(ctx context.Context, expiredBefore time.Time) (int64, error)
	RevokeHost(ctx context.Context, hostID string, now time.Time) error
	RevokeHostForOwner(ctx context.Context, hostID, ownerSubject string, now time.Time) error
	GetHost(ctx context.Context, id string) (*Host, error)
	IsHostActive(ctx context.Context, hostID string) (bool, error)
	ListOwnedHosts(ctx context.Context, ownerSubject string) ([]OwnedHost, error)
	UpdateHostDisplayName(ctx context.Context, hostID, displayName string, bindingEpoch int64) error
}

// SQLitePairingStore implements PairingStore backed by SQLite.
type SQLitePairingStore struct {
	db *sql.DB
}

// NewPairingStore creates a new SQLite-backed PairingStore.
func NewPairingStore(db *sql.DB) *SQLitePairingStore {
	return &SQLitePairingStore{db: db}
}

// CreatePairing inserts a new pairing record into the database.
// It verifies that no active (unrevoked) host already occupies this hostId.
func (s *SQLitePairingStore) CreatePairing(ctx context.Context, p *Pairing) error {
	if p == nil {
		return errors.New("cannot create nil pairing")
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("failed to begin create pairing transaction: %w", err)
	}
	defer tx.Rollback()

	var hostCount int
	err = tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM hosts WHERE id = ? AND revoked_at IS NULL`, p.HostID).Scan(&hostCount)
	if err != nil {
		return fmt.Errorf("failed to check host collision: %w", err)
	}
	if hostCount > 0 {
		return ErrHostColliding
	}

	query := `INSERT INTO pairings (
		id, host_id, key_id, public_key, display_name, secret_hash, created_at, expires_at, claimed_at
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`

	_, err = tx.ExecContext(ctx, query,
		p.ID,
		p.HostID,
		p.KeyID,
		p.PublicKey,
		p.DisplayName,
		p.SecretHash,
		p.CreatedAt.UTC().Format(time.RFC3339Nano),
		p.ExpiresAt.UTC().Format(time.RFC3339Nano),
	)
	if err != nil {
		return fmt.Errorf("failed to insert pairing: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("failed to commit pairing: %w", err)
	}
	return nil
}

// GetPairing retrieves a pairing by ID.
func (s *SQLitePairingStore) GetPairing(ctx context.Context, id string) (*Pairing, error) {
	query := `SELECT id, host_id, key_id, public_key, display_name, secret_hash, created_at, expires_at, claimed_at, cancelled_at
	          FROM pairings WHERE id = ?`
	row := s.db.QueryRowContext(ctx, query, id)

	var (
		p              Pairing
		createdAtStr   string
		expiresAtStr   string
		claimedAtStr   sql.NullString
		cancelledAtStr sql.NullString
	)

	if err := row.Scan(&p.ID, &p.HostID, &p.KeyID, &p.PublicKey, &p.DisplayName, &p.SecretHash, &createdAtStr, &expiresAtStr, &claimedAtStr, &cancelledAtStr); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrPairingNotFound
		}
		return nil, fmt.Errorf("failed to query pairing: %w", err)
	}

	createdAt, err := parseTimestamp(createdAtStr)
	if err != nil {
		return nil, fmt.Errorf("failed to parse pairing created_at: %w", err)
	}
	p.CreatedAt = createdAt

	expiresAt, err := parseTimestamp(expiresAtStr)
	if err != nil {
		return nil, fmt.Errorf("failed to parse pairing expires_at: %w", err)
	}
	p.ExpiresAt = expiresAt

	if claimedAtStr.Valid {
		claimedAt, err := parseTimestamp(claimedAtStr.String)
		if err != nil {
			return nil, fmt.Errorf("failed to parse pairing claimed_at: %w", err)
		}
		p.ClaimedAt = &claimedAt
	}
	if cancelledAtStr.Valid {
		cancelledAt, err := parseTimestamp(cancelledAtStr.String)
		if err != nil {
			return nil, fmt.Errorf("failed to parse pairing cancelled_at: %w", err)
		}
		p.CancelledAt = &cancelledAt
	}

	return &p, nil
}

// ClaimPairing atomically claims a pairing within a transaction.
// It verifies existence, non-expiration, single-use, secret hash correctness,
// host collision, marks the pairing claimed, and inserts/activates the host.
func (s *SQLitePairingStore) ClaimPairing(ctx context.Context, pairingID string, secretHash string, now time.Time) (*Host, error) {
	return s.ClaimPairingForOwner(ctx, pairingID, secretHash, "", now)
}

func (s *SQLitePairingStore) ClaimPairingForOwner(ctx context.Context, pairingID, secretHash, ownerSubject string, now time.Time) (*Host, error) {
	return s.ClaimPairingForOwnerWithLimit(ctx, pairingID, secretHash, ownerSubject, 0, now)
}

// ClaimPairingForOwnerWithLimit atomically claims a pairing for ownerSubject while enforcing
// maxActiveHosts when maxActiveHosts > 0 and ownerSubject is non-empty.
func (s *SQLitePairingStore) ClaimPairingForOwnerWithLimit(ctx context.Context, pairingID, secretHash, ownerSubject string, maxActiveHosts int, now time.Time) (*Host, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to begin transaction: %w", err)
	}
	defer tx.Rollback()

	query := `SELECT id, host_id, key_id, public_key, display_name, secret_hash, created_at, expires_at, claimed_at, cancelled_at
	          FROM pairings WHERE id = ?`
	row := tx.QueryRowContext(ctx, query, pairingID)

	var (
		p              Pairing
		createdAtStr   string
		expiresAtStr   string
		claimedAtStr   sql.NullString
		cancelledAtStr sql.NullString
	)

	if err := row.Scan(&p.ID, &p.HostID, &p.KeyID, &p.PublicKey, &p.DisplayName, &p.SecretHash, &createdAtStr, &expiresAtStr, &claimedAtStr, &cancelledAtStr); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrPairingNotFound
		}
		return nil, fmt.Errorf("failed to scan pairing: %w", err)
	}

	// Logical expiry takes precedence over retained claimed/cancelled row state.
	if _, err := parseTimestamp(createdAtStr); err != nil {
		return nil, fmt.Errorf("failed to parse pairing created_at: %w", err)
	}
	expiresAt, err := parseTimestamp(expiresAtStr)
	if err != nil {
		return nil, fmt.Errorf("failed to parse pairing expires_at: %w", err)
	}
	if now.Equal(expiresAt) || now.After(expiresAt) {
		return nil, ErrPairingExpired
	}
	if claimedAtStr.Valid {
		if _, err := parseTimestamp(claimedAtStr.String); err != nil {
			return nil, fmt.Errorf("failed to parse pairing claimed_at: %w", err)
		}
		return nil, ErrPairingAlreadyClaimed
	}
	if cancelledAtStr.Valid {
		if _, err := parseTimestamp(cancelledAtStr.String); err != nil {
			return nil, fmt.Errorf("failed to parse pairing cancelled_at: %w", err)
		}
		return nil, ErrPairingNotFound
	}

	// 3. Constant-time comparison of secretHash
	if subtle.ConstantTimeCompare([]byte(p.SecretHash), []byte(secretHash)) != 1 {
		return nil, ErrPairingInvalidSecret
	}

	// 4. Check host collision: no active unrevoked host with same hostId
	var hostCount int
	err = tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM hosts WHERE id = ? AND revoked_at IS NULL`, p.HostID).Scan(&hostCount)
	if err != nil {
		return nil, fmt.Errorf("failed to check host collision: %w", err)
	}
	if hostCount > 0 {
		return nil, ErrHostColliding
	}

	// 4b. Enforce per-account active host quota atomically before consuming the pairing.
	if maxActiveHosts > 0 && ownerSubject != "" {
		var ownedCount int
		err = tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM hosts WHERE owner_subject = ? AND revoked_at IS NULL`, ownerSubject).Scan(&ownedCount)
		if err != nil {
			return nil, fmt.Errorf("failed to check owner host quota: %w", err)
		}
		if ownedCount >= maxActiveHosts {
			return nil, ErrOwnerHostLimitReached
		}
	}

	// 5. Mark pairing claimed (conditional update handles concurrent attempts atomically)
	nowStr := now.UTC().Format(time.RFC3339Nano)
	res, err := tx.ExecContext(ctx, `UPDATE pairings SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL AND cancelled_at IS NULL`, nowStr, pairingID)
	if err != nil {
		return nil, fmt.Errorf("failed to update pairing claimed_at: %w", err)
	}
	rowsAffected, err := res.RowsAffected()
	if err != nil {
		return nil, fmt.Errorf("failed to check rows affected: %w", err)
	}
	if rowsAffected == 0 {
		return nil, ErrPairingAlreadyClaimed
	}

	// 6. Insert or activate host, advancing binding_epoch on every claim so
	// re-binds of the same hostId (even with the same key) are distinguishable.
	hostQuery := `INSERT INTO hosts (id, key_id, public_key, display_name, paired_at, last_seen_at, revoked_at, binding_epoch, owner_subject)
	              VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, ?)
	              ON CONFLICT(id) DO UPDATE SET
	                key_id = excluded.key_id,
	                public_key = excluded.public_key,
	                display_name = excluded.display_name,
	                paired_at = excluded.paired_at,
	                last_seen_at = NULL,
	                revoked_at = NULL,
	                owner_subject = excluded.owner_subject,
	                binding_epoch = hosts.binding_epoch + 1`
	if _, err := tx.ExecContext(ctx, hostQuery, p.HostID, p.KeyID, p.PublicKey, p.DisplayName, nowStr, ownerSubject); err != nil {
		return nil, fmt.Errorf("failed to insert or update host: %w", err)
	}

	var bindingEpoch int64
	if err := tx.QueryRowContext(ctx, `SELECT binding_epoch FROM hosts WHERE id = ?`, p.HostID).Scan(&bindingEpoch); err != nil {
		return nil, fmt.Errorf("failed to read host binding_epoch: %w", err)
	}
	if bindingEpoch <= 0 {
		return nil, errors.New("invalid host binding_epoch")
	}

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("failed to commit transaction: %w", err)
	}

	return &Host{
		ID:           p.HostID,
		OwnerSubject: ownerSubject,
		KeyID:        p.KeyID,
		PublicKey:    p.PublicKey,
		DisplayName:  p.DisplayName,
		PairedAt:     now,
		BindingEpoch: bindingEpoch,
	}, nil
}

// CancelPairing serializes with ClaimPairing on the same row. The caller must
// verify the host's Ed25519 proof before invoking this operation.
func (s *SQLitePairingStore) CancelPairing(ctx context.Context, pairingID, hostID, secretHash string, now time.Time) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("failed to begin cancellation: %w", err)
	}
	defer tx.Rollback()
	var storedHostID, storedHash, expiresRaw string
	var claimedRaw, cancelledRaw sql.NullString
	err = tx.QueryRowContext(ctx, `SELECT host_id, secret_hash, expires_at, claimed_at, cancelled_at FROM pairings WHERE id = ?`, pairingID).
		Scan(&storedHostID, &storedHash, &expiresRaw, &claimedRaw, &cancelledRaw)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrPairingNotFound
	}
	if err != nil {
		return fmt.Errorf("failed to read cancellation: %w", err)
	}
	expiresAt, err := parseTimestamp(expiresRaw)
	if err != nil {
		return fmt.Errorf("failed to parse pairing expires_at: %w", err)
	}
	if !now.Before(expiresAt) {
		return ErrPairingNotFound
	}
	if subtle.ConstantTimeCompare([]byte(storedHostID), []byte(hostID)) != 1 || subtle.ConstantTimeCompare([]byte(storedHash), []byte(secretHash)) != 1 {
		return ErrPairingInvalidSecret
	}
	if claimedRaw.Valid {
		return ErrPairingAlreadyClaimed
	}
	if cancelledRaw.Valid {
		if _, err := parseTimestamp(cancelledRaw.String); err != nil {
			return fmt.Errorf("failed to parse pairing cancelled_at: %w", err)
		}
		return nil
	}
	result, err := tx.ExecContext(ctx, `UPDATE pairings SET cancelled_at = ? WHERE id = ? AND claimed_at IS NULL AND cancelled_at IS NULL`, now.UTC().Format(time.RFC3339Nano), pairingID)
	if err != nil {
		return fmt.Errorf("failed to cancel pairing: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("failed to read cancellation result: %w", err)
	}
	if affected != 1 {
		return ErrPairingAlreadyClaimed
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("failed to commit cancellation: %w", err)
	}
	return nil
}

// RevokeHost persists a host revocation within a transaction. On the first
// active-to-revoked transition, any existing unclaimed pairings for that hostId
// are atomically invalidated without clearing revoked_at. Repeated or concurrent
// revocations of an already-revoked host are idempotent and do not cancel new
// pairings created after revocation.
func (s *SQLitePairingStore) RevokeHost(ctx context.Context, hostID string, now time.Time) error {
	return s.RevokeHostForOwner(ctx, hostID, "", now)
}

func (s *SQLitePairingStore) RevokeHostForOwner(ctx context.Context, hostID, ownerSubject string, now time.Time) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("failed to begin revocation: %w", err)
	}
	defer tx.Rollback()

	var revokedNullStr sql.NullString
	var storedOwner string
	err = tx.QueryRowContext(ctx, `SELECT revoked_at, owner_subject FROM hosts WHERE id = ?`, hostID).Scan(&revokedNullStr, &storedOwner)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrHostNotFound
	}
	if err != nil {
		return fmt.Errorf("failed to query host for revocation: %w", err)
	}
	if ownerSubject != "" && ownerSubject != storedOwner {
		return ErrHostNotFound
	}

	if revokedNullStr.Valid {
		if _, err := parseTimestamp(revokedNullStr.String); err != nil {
			return fmt.Errorf("failed to parse host revoked_at: %w", err)
		}
		return nil
	}

	nowStr := now.UTC().Format(time.RFC3339Nano)
	result, err := tx.ExecContext(ctx, `UPDATE hosts SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, nowStr, hostID)
	if err != nil {
		return fmt.Errorf("failed to revoke host: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("failed to read revocation result: %w", err)
	}
	if affected == 0 {
		var checkRevoked sql.NullString
		err = tx.QueryRowContext(ctx, `SELECT revoked_at FROM hosts WHERE id = ?`, hostID).Scan(&checkRevoked)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrHostNotFound
		}
		if err != nil {
			return fmt.Errorf("failed to re-check host revocation: %w", err)
		}
		if checkRevoked.Valid {
			if _, err := parseTimestamp(checkRevoked.String); err != nil {
				return fmt.Errorf("failed to parse host revoked_at: %w", err)
			}
			return nil
		}
		return ErrHostNotFound
	}

	if _, err := tx.ExecContext(ctx, `UPDATE pairings SET cancelled_at = ? WHERE host_id = ? AND claimed_at IS NULL AND cancelled_at IS NULL`, nowStr, hostID); err != nil {
		return fmt.Errorf("failed to invalidate unclaimed pairings on host revoke: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("failed to commit host revocation: %w", err)
	}
	return nil
}

// GetHost retrieves a host record by ID.
func (s *SQLitePairingStore) GetHost(ctx context.Context, id string) (*Host, error) {
	query := `SELECT id, key_id, public_key, display_name, paired_at, last_seen_at, revoked_at, binding_epoch, owner_subject
	          FROM hosts WHERE id = ?`
	row := s.db.QueryRowContext(ctx, query, id)

	var (
		h               Host
		pairedAtStr     string
		lastSeenNullStr sql.NullString
		revokedNullStr  sql.NullString
	)

	if err := row.Scan(&h.ID, &h.KeyID, &h.PublicKey, &h.DisplayName, &pairedAtStr, &lastSeenNullStr, &revokedNullStr, &h.BindingEpoch, &h.OwnerSubject); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, ErrHostNotFound
		}
		return nil, fmt.Errorf("failed to query host: %w", err)
	}
	if h.BindingEpoch <= 0 {
		return nil, errors.New("invalid host binding_epoch")
	}

	pairedAt, err := parseTimestamp(pairedAtStr)
	if err != nil {
		return nil, fmt.Errorf("failed to parse host paired_at: %w", err)
	}
	h.PairedAt = pairedAt

	if lastSeenNullStr.Valid {
		lastSeenAt, err := parseTimestamp(lastSeenNullStr.String)
		if err != nil {
			return nil, fmt.Errorf("failed to parse host last_seen_at: %w", err)
		}
		h.LastSeenAt = &lastSeenAt
	}

	if revokedNullStr.Valid {
		revokedAt, err := parseTimestamp(revokedNullStr.String)
		if err != nil {
			return nil, fmt.Errorf("failed to parse host revoked_at: %w", err)
		}
		h.RevokedAt = &revokedAt
	}

	return &h, nil
}

func (s *SQLitePairingStore) AdoptLegacyHosts(ctx context.Context, ownerSubject string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE hosts SET owner_subject = ? WHERE owner_subject = ''`, ownerSubject)
	return err
}

func (s *SQLitePairingStore) ListOwnedHosts(ctx context.Context, ownerSubject string) ([]OwnedHost, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, display_name FROM hosts WHERE owner_subject = ? AND revoked_at IS NULL ORDER BY paired_at DESC, id`, ownerSubject)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hosts := make([]OwnedHost, 0)
	for rows.Next() {
		var host OwnedHost
		if err := rows.Scan(&host.ID, &host.DisplayName); err != nil {
			return nil, err
		}
		hosts = append(hosts, host)
	}
	return hosts, rows.Err()
}

// UpdateHostDisplayName persists a changed display name for an active paired host.
func (s *SQLitePairingStore) UpdateHostDisplayName(ctx context.Context, hostID, displayName string, bindingEpoch int64) error {
	trimmed := strings.TrimSpace(displayName)
	if hostID == "" || len(trimmed) < 1 || len(trimmed) > 120 {
		return errors.New("invalid host display name")
	}
	var err error
	if bindingEpoch > 0 {
		_, err = s.db.ExecContext(
			ctx,
			`UPDATE hosts SET display_name = ? WHERE id = ? AND binding_epoch = ? AND revoked_at IS NULL AND display_name != ?`,
			trimmed, hostID, bindingEpoch, trimmed,
		)
	} else {
		_, err = s.db.ExecContext(
			ctx,
			`UPDATE hosts SET display_name = ? WHERE id = ? AND revoked_at IS NULL AND display_name != ?`,
			trimmed, hostID, trimmed,
		)
	}
	if err != nil {
		return fmt.Errorf("failed to update host display name: %w", err)
	}
	return nil
}

// IsHostActive checks whether a host exists and is not revoked.
func (s *SQLitePairingStore) IsHostActive(ctx context.Context, hostID string) (bool, error) {
	h, err := s.GetHost(ctx, hostID)
	if err != nil {
		if errors.Is(err, ErrHostNotFound) {
			return false, nil
		}
		return false, err
	}
	return h.RevokedAt == nil, nil
}

// DeleteExpiredUnclaimedPairings removes unclaimed pairing rows whose expires_at
// is strictly before expiredBefore. Claimed pairings and rows with invalid timestamps
// are preserved.
func (s *SQLitePairingStore) DeleteExpiredUnclaimedPairings(ctx context.Context, expiredBefore time.Time) (int64, error) {
	res, err := s.db.ExecContext(
		ctx,
		`DELETE FROM pairings WHERE claimed_at IS NULL AND julianday(expires_at) < julianday(?)`,
		expiredBefore.UTC().Format(time.RFC3339Nano),
	)
	if err != nil {
		return 0, fmt.Errorf("failed to delete expired unclaimed pairings: %w", err)
	}
	deleted, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("failed to read deleted pairing count: %w", err)
	}
	return deleted, nil
}
