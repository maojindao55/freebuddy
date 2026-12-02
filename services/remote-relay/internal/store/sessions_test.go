package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func setupTestDB(t *testing.T) (*DB, SessionStore) {
	t.Helper()
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open memory db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("failed to run migrations: %v", err)
	}

	store := NewSessionStore(db.DB)
	return db, store
}

func TestSessionStore_CreateAndGet(t *testing.T) {
	_, s := setupTestDB(t)
	ctx := context.Background()
	now := time.Now().UTC()

	sess := &AdminSession{
		ID:               "sess_001",
		AdminSubject:     "subj_001",
		TokenHash:        "thash_001",
		RefreshHash:      "rhash_001",
		TokenFamilyID:    "fam_001",
		DeviceLabel:      "Test Phone",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}

	if err := s.CreateSession(ctx, sess); err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}

	retrieved, err := s.GetActiveSessionByTokenHash(ctx, "thash_001")
	if err != nil {
		t.Fatalf("GetActiveSessionByTokenHash failed: %v", err)
	}
	if retrieved.ID != "sess_001" {
		t.Errorf("expected ID sess_001, got %s", retrieved.ID)
	}
	if retrieved.AdminSubject != "subj_001" {
		t.Errorf("expected AdminSubject subj_001, got %s", retrieved.AdminSubject)
	}
	if retrieved.DeviceLabel != "Test Phone" {
		t.Errorf("expected DeviceLabel 'Test Phone', got %s", retrieved.DeviceLabel)
	}
}

func TestSessionStore_ExpiredSession(t *testing.T) {
	_, s := setupTestDB(t)
	ctx := context.Background()
	now := time.Now().UTC()

	sess := &AdminSession{
		ID:               "sess_expired",
		TokenHash:        "thash_expired",
		RefreshHash:      "rhash_expired",
		TokenFamilyID:    "fam_002",
		CreatedAt:        now.Add(-2 * time.Hour),
		LastUsedAt:       now.Add(-2 * time.Hour),
		ExpiresAt:        now.Add(-1 * time.Hour), // Expired!
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}

	if err := s.CreateSession(ctx, sess); err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}

	_, err := s.GetActiveSessionByTokenHash(ctx, "thash_expired")
	if !errors.Is(err, ErrSessionExpired) {
		t.Errorf("expected ErrSessionExpired, got %v", err)
	}

	// Exact boundary (now == expiresAt) must also be treated as expired.
	boundarySess := &AdminSession{
		ID:               "sess_boundary",
		AdminSubject:     "subj_boundary",
		TokenHash:        "thash_boundary",
		RefreshHash:      "rhash_boundary",
		TokenFamilyID:    "fam_boundary",
		CreatedAt:        now.Add(-time.Minute),
		LastUsedAt:       now.Add(-time.Minute),
		ExpiresAt:        now,
		RefreshExpiresAt: now.Add(time.Hour),
	}
	if err := s.CreateSession(ctx, boundarySess); err != nil {
		t.Fatalf("CreateSession boundary failed: %v", err)
	}
	if _, err := s.GetActiveSessionByTokenHash(ctx, "thash_boundary"); !errors.Is(err, ErrSessionExpired) {
		t.Errorf("expected ErrSessionExpired at exact boundary, got %v", err)
	}
}

func TestSessionStore_RotateSession_Success(t *testing.T) {
	_, s := setupTestDB(t)
	ctx := context.Background()
	now := time.Now().UTC()

	orig := &AdminSession{
		ID:               "sess_orig",
		AdminSubject:     "subj_rotate",
		TokenHash:        "thash_orig",
		RefreshHash:      "rhash_orig",
		TokenFamilyID:    "fam_rotate",
		DeviceLabel:      "Desktop",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	if err := s.CreateSession(ctx, orig); err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}

	newSess := &AdminSession{
		ID:               "sess_new",
		AdminSubject:     "subj_rotate",
		TokenHash:        "thash_new",
		RefreshHash:      "rhash_new",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}

	rotated, err := s.RotateSession(ctx, "rhash_orig", newSess)
	if err != nil {
		t.Fatalf("RotateSession failed: %v", err)
	}
	if rotated.AdminSubject != "subj_rotate" {
		t.Errorf("expected AdminSubject subj_rotate to be preserved, got %s", rotated.AdminSubject)
	}
	if rotated.TokenFamilyID != "fam_rotate" {
		t.Errorf("expected family ID to be inherited, got %s", rotated.TokenFamilyID)
	}
	if rotated.DeviceLabel != "Desktop" {
		t.Errorf("expected device label to be inherited, got %s", rotated.DeviceLabel)
	}

	// Old session token should now be revoked
	_, err = s.GetActiveSessionByTokenHash(ctx, "thash_orig")
	if !errors.Is(err, ErrSessionRevoked) {
		t.Errorf("expected old session to be revoked, got %v", err)
	}

	// New session token should be active
	retrievedNew, err := s.GetActiveSessionByTokenHash(ctx, "thash_new")
	if err != nil {
		t.Fatalf("expected new session to be active, got %v", err)
	}
	if retrievedNew.ID != "sess_new" {
		t.Errorf("expected ID sess_new, got %s", retrievedNew.ID)
	}
	if retrievedNew.AdminSubject != "subj_rotate" {
		t.Errorf("expected persisted rotated AdminSubject subj_rotate, got %s", retrievedNew.AdminSubject)
	}
}

func TestSessionStore_RotateSession_ReplayAttack(t *testing.T) {
	_, s := setupTestDB(t)
	ctx := context.Background()
	now := time.Now().UTC()

	orig := &AdminSession{
		ID:               "sess_orig",
		AdminSubject:     "subj_replay",
		TokenHash:        "thash_orig",
		RefreshHash:      "rhash_orig",
		TokenFamilyID:    "fam_replay",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	if err := s.CreateSession(ctx, orig); err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}

	// First rotation: valid
	newSess1 := &AdminSession{
		ID:               "sess_new_1",
		AdminSubject:     "subj_replay",
		TokenHash:        "thash_new_1",
		RefreshHash:      "rhash_new_1",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	_, err := s.RotateSession(ctx, "rhash_orig", newSess1)
	if err != nil {
		t.Fatalf("First rotation failed: %v", err)
	}

	// Second rotation using the SAME old refresh token: REPLAY ATTACK!
	newSess2 := &AdminSession{
		ID:               "sess_new_2",
		AdminSubject:     "subj_replay",
		TokenHash:        "thash_new_2",
		RefreshHash:      "rhash_new_2",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	_, err = s.RotateSession(ctx, "rhash_orig", newSess2)
	if !errors.Is(err, ErrReplayDetected) {
		t.Fatalf("expected ErrReplayDetected, got %v", err)
	}

	// The active session in the family must NOW ALSO be revoked!
	_, err = s.GetActiveSessionByTokenHash(ctx, "thash_new_1")
	if !errors.Is(err, ErrSessionRevoked) {
		t.Errorf("expected active session in family to be revoked following replay attack, got %v", err)
	}
}

func TestSessionStore_RevokeSessionByTokenHash(t *testing.T) {
	_, s := setupTestDB(t)
	ctx := context.Background()
	now := time.Now().UTC()

	sess := &AdminSession{
		ID:               "sess_logout",
		TokenHash:        "thash_logout",
		RefreshHash:      "rhash_logout",
		TokenFamilyID:    "fam_logout",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	if err := s.CreateSession(ctx, sess); err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}

	revokedFamily, err := s.RevokeSessionByTokenHash(ctx, "thash_logout", now)
	if err != nil {
		t.Fatalf("RevokeSessionByTokenHash failed: %v", err)
	}
	if revokedFamily != "fam_logout" {
		t.Errorf("expected revoked family fam_logout, got %s", revokedFamily)
	}

	// Verify session is now revoked
	_, err = s.GetActiveSessionByTokenHash(ctx, "thash_logout")
	if !errors.Is(err, ErrSessionRevoked) {
		t.Errorf("expected ErrSessionRevoked, got %v", err)
	}

	// Revoking again should return ErrSessionRevoked
	_, err = s.RevokeSessionByTokenHash(ctx, "thash_logout", now)
	if !errors.Is(err, ErrSessionRevoked) {
		t.Errorf("expected ErrSessionRevoked on re-revoking, got %v", err)
	}
}

func TestSessionStore_RotateSession_RejectsEmptyAndMismatchedSubject(t *testing.T) {
	_, s := setupTestDB(t)
	ctx := context.Background()
	now := time.Now().UTC()

	// 1. Legacy/empty stored subject is rejected even if expected subject is non-empty,
	// and never matches an empty expected subject either.
	legacyOrig := &AdminSession{
		ID:               "sess_legacy_empty",
		AdminSubject:     "",
		TokenHash:        "thash_legacy_empty",
		RefreshHash:      "rhash_legacy_empty",
		TokenFamilyID:    "fam_legacy_empty",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	if err := s.CreateSession(ctx, legacyOrig); err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}

	_, err := s.RotateSession(ctx, "rhash_legacy_empty", &AdminSession{
		ID:               "sess_legacy_new_1",
		AdminSubject:     "subj_current",
		TokenHash:        "thash_legacy_new_1",
		RefreshHash:      "rhash_legacy_new_1",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	})
	if !errors.Is(err, ErrSessionSubjectMismatch) {
		t.Fatalf("expected ErrSessionSubjectMismatch for empty stored subject, got %v", err)
	}

	_, err = s.RotateSession(ctx, "rhash_legacy_empty", &AdminSession{
		ID:               "sess_legacy_new_empty",
		AdminSubject:     "",
		TokenHash:        "thash_legacy_new_empty",
		RefreshHash:      "rhash_legacy_new_empty",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	})
	if !errors.Is(err, ErrSessionSubjectMismatch) {
		t.Fatalf("expected ErrSessionSubjectMismatch for empty expected subject, got %v", err)
	}

	// Ensure no new row was inserted and the legacy row wasn't silently rotated.
	if _, err := s.GetActiveSessionByTokenHash(ctx, "thash_legacy_new_1"); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("expected no rotated session created, got %v", err)
	}

	// 2. Active session bound to subj_a cannot rotate when expected subject is subj_b.
	origA := &AdminSession{
		ID:               "sess_subj_a",
		AdminSubject:     "subj_a",
		TokenHash:        "thash_subj_a",
		RefreshHash:      "rhash_subj_a",
		TokenFamilyID:    "fam_subj_a",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	if err := s.CreateSession(ctx, origA); err != nil {
		t.Fatalf("CreateSession origA failed: %v", err)
	}

	_, err = s.RotateSession(ctx, "rhash_subj_a", &AdminSession{
		ID:               "sess_subj_b",
		AdminSubject:     "subj_b",
		TokenHash:        "thash_subj_b",
		RefreshHash:      "rhash_subj_b",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	})
	if !errors.Is(err, ErrSessionSubjectMismatch) {
		t.Fatalf("expected ErrSessionSubjectMismatch for different subject, got %v", err)
	}
	if _, err := s.GetActiveSessionByTokenHash(ctx, "thash_subj_b"); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("expected no rotated session created on mismatch, got %v", err)
	}
	// Original row remains intact (rolled back) and still rotatable under subj_a.
	rotatedA, err := s.RotateSession(ctx, "rhash_subj_a", &AdminSession{
		ID:               "sess_subj_a_2",
		AdminSubject:     "subj_a",
		TokenHash:        "thash_subj_a_2",
		RefreshHash:      "rhash_subj_a_2",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	})
	if err != nil || rotatedA.AdminSubject != "subj_a" {
		t.Fatalf("expected same-subject rotation after rollback to succeed, got %+v err=%v", rotatedA, err)
	}
}

func TestSessionStore_RotateSessionWithInvalidation_SQLiteErrorDoesNotFalselyReportReplayRevocation(t *testing.T) {
	db, s := setupTestDB(t)
	ctx := context.Background()
	now := time.Now().UTC()

	orig := &AdminSession{
		ID:               "sess_sqlerr_orig",
		AdminSubject:     "subj_sqlerr",
		TokenHash:        "thash_sqlerr_orig",
		RefreshHash:      "rhash_sqlerr_orig",
		TokenFamilyID:    "fam_sqlerr",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	if err := s.CreateSession(ctx, orig); err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}

	res1, err := s.RotateSessionWithInvalidation(ctx, "rhash_sqlerr_orig", &AdminSession{
		ID:               "sess_sqlerr_new_1",
		AdminSubject:     "subj_sqlerr",
		TokenHash:        "thash_sqlerr_new_1",
		RefreshHash:      "rhash_sqlerr_new_1",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	})
	if err != nil {
		t.Fatalf("initial RotateSessionWithInvalidation failed: %v", err)
	}
	if res1.ReplacedSessionID != "sess_sqlerr_orig" || res1.RevokedFamilyID != "fam_sqlerr" {
		t.Fatalf("unexpected rotation result: %+v", res1)
	}

	// Simulate an atomic SQLite failure when replay UPDATE attempts to revoke the family.
	if _, err := db.DB.ExecContext(ctx, `
		CREATE TRIGGER abort_replay_family_revoke
		BEFORE UPDATE ON admin_sessions
		WHEN NEW.revoked_at IS NOT NULL AND OLD.token_family_id = 'fam_sqlerr'
		BEGIN
			SELECT RAISE(ABORT, 'simulated_sqlite_update_error');
		END;
	`); err != nil {
		t.Fatalf("create trigger failed: %v", err)
	}

	resReplayErr, err := s.RotateSessionWithInvalidation(ctx, "rhash_sqlerr_orig", &AdminSession{
		ID:               "sess_sqlerr_new_2",
		AdminSubject:     "subj_sqlerr",
		TokenHash:        "thash_sqlerr_new_2",
		RefreshHash:      "rhash_sqlerr_new_2",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	})
	if err == nil {
		t.Fatal("expected SQLite error during replay revocation")
	}
	if errors.Is(err, ErrReplayDetected) {
		t.Fatalf("SQLite error must NOT be reported as ErrReplayDetected, got %v (res=%+v)", err, resReplayErr)
	}

	// Active session in fam_sqlerr must remain unrevoked because the atomic transaction failed.
	if active, getErr := s.GetActiveSessionByTokenHash(ctx, "thash_sqlerr_new_1"); getErr != nil || active.ID != "sess_sqlerr_new_1" {
		t.Fatalf("expected active session to remain intact after failed replay revoke, got %+v err=%v", active, getErr)
	}

	// Drop the fault-injection trigger; replay now commits cleanly and reports ErrReplayDetected + revoked IDs.
	if _, err := db.DB.ExecContext(ctx, `DROP TRIGGER abort_replay_family_revoke`); err != nil {
		t.Fatalf("drop trigger failed: %v", err)
	}
	resReplayOK, err := s.RotateSessionWithInvalidation(ctx, "rhash_sqlerr_orig", &AdminSession{
		ID:               "sess_sqlerr_new_3",
		AdminSubject:     "subj_sqlerr",
		TokenHash:        "thash_sqlerr_new_3",
		RefreshHash:      "rhash_sqlerr_new_3",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	})
	if !errors.Is(err, ErrReplayDetected) {
		t.Fatalf("expected ErrReplayDetected after trigger removal, got %v", err)
	}
	if resReplayOK == nil || resReplayOK.RevokedFamilyID != "fam_sqlerr" || len(resReplayOK.RevokedSessionIDs) != 1 || resReplayOK.RevokedSessionIDs[0] != "sess_sqlerr_new_1" {
		t.Fatalf("unexpected replay result: %+v", resReplayOK)
	}
}

func TestSessionStore_RotateSessionWithInvalidation_CommitFailureDoesNotRevoke(t *testing.T) {
	db, s := setupTestDB(t)
	ctx := context.Background()
	now := time.Now().UTC()

	if _, err := db.DB.ExecContext(ctx, `PRAGMA foreign_keys = ON`); err != nil {
		t.Fatalf("enable foreign_keys: %v", err)
	}
	if _, err := db.DB.ExecContext(ctx, `
		CREATE TABLE commit_fail_parent (id INTEGER PRIMARY KEY);
		CREATE TABLE commit_fail_child (
			pid INTEGER REFERENCES commit_fail_parent(id) DEFERRABLE INITIALLY DEFERRED
		);
	`); err != nil {
		t.Fatalf("create deferred FK test tables: %v", err)
	}

	orig := &AdminSession{
		ID:               "sess_commitfail_orig",
		AdminSubject:     "subj_commitfail",
		TokenHash:        "thash_commitfail_orig",
		RefreshHash:      "rhash_commitfail_orig",
		TokenFamilyID:    "fam_commitfail",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	if err := s.CreateSession(ctx, orig); err != nil {
		t.Fatalf("CreateSession failed: %v", err)
	}
	if _, err := s.RotateSessionWithInvalidation(ctx, "rhash_commitfail_orig", &AdminSession{
		ID:               "sess_commitfail_active",
		AdminSubject:     "subj_commitfail",
		TokenHash:        "thash_commitfail_active",
		RefreshHash:      "rhash_commitfail_active",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}); err != nil {
		t.Fatalf("initial rotation failed: %v", err)
	}

	// UPDATE succeeds, then AFTER UPDATE inserts a deferred FK violation so tx.Commit() fails.
	if _, err := db.DB.ExecContext(ctx, `
		CREATE TRIGGER fail_commit_on_replay
		AFTER UPDATE ON admin_sessions
		WHEN NEW.revoked_at IS NOT NULL AND OLD.token_family_id = 'fam_commitfail'
		BEGIN
			INSERT INTO commit_fail_child(pid) VALUES (999999);
		END;
	`); err != nil {
		t.Fatalf("create commit fail trigger: %v", err)
	}

	res, err := s.RotateSessionWithInvalidation(ctx, "rhash_commitfail_orig", &AdminSession{
		ID:               "sess_commitfail_new",
		AdminSubject:     "subj_commitfail",
		TokenHash:        "thash_commitfail_new",
		RefreshHash:      "rhash_commitfail_new",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(1 * time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	})
	if err == nil {
		t.Fatal("expected commit failure error")
	}
	if errors.Is(err, ErrReplayDetected) {
		t.Fatalf("commit failure must NOT report ErrReplayDetected, got %v (res=%+v)", err, res)
	}

	// Active session must remain unrevoked after rolled-back COMMIT.
	if active, getErr := s.GetActiveSessionByTokenHash(ctx, "thash_commitfail_active"); getErr != nil || active.ID != "sess_commitfail_active" {
		t.Fatalf("expected active session intact after commit failure, got %+v err=%v", active, getErr)
	}
}
