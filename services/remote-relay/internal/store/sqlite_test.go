package store

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestOpen_Memory(t *testing.T) {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open in-memory db: %v", err)
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	if err := db.PingContext(ctx); err != nil {
		t.Fatalf("failed to ping in-memory db: %v", err)
	}
}

func TestOpen_File(t *testing.T) {
	tmpDir, err := os.MkdirTemp("", "relay-store-test-*")
	if err != nil {
		t.Fatalf("failed to create temp dir: %v", err)
	}
	defer os.RemoveAll(tmpDir)

	dbPath := filepath.Join(tmpDir, "sub", "test_relay.db")
	db, err := Open(dbPath)
	if err != nil {
		t.Fatalf("failed to open file db: %v", err)
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	if err := db.PingContext(ctx); err != nil {
		t.Fatalf("failed to ping file db: %v", err)
	}

	// Verify journal mode is WAL
	var journalMode string
	err = db.QueryRowContext(ctx, "PRAGMA journal_mode;").Scan(&journalMode)
	if err != nil {
		t.Fatalf("failed to query journal_mode: %v", err)
	}
	if journalMode != "wal" {
		t.Errorf("expected journal_mode wal, got %s", journalMode)
	}

	// Verify foreign keys are enabled
	var foreignKeys int
	err = db.QueryRowContext(ctx, "PRAGMA foreign_keys;").Scan(&foreignKeys)
	if err != nil {
		t.Fatalf("failed to query foreign_keys: %v", err)
	}
	if foreignKeys != 1 {
		t.Errorf("expected foreign_keys 1, got %d", foreignKeys)
	}
}

func TestOpen_EmptyPath(t *testing.T) {
	_, err := Open("")
	if err == nil {
		t.Fatal("expected error for empty sqlite path, got nil")
	}
}

func TestStore_PersistenceAcrossRestart(t *testing.T) {
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "persist_test.db")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. Initial boot: open DB, run migrations, create an admin session record
	db1, err := Open(dbPath)
	if err != nil {
		t.Fatalf("first Open failed: %v", err)
	}

	if err := RunMigrations(ctx, db1.DB); err != nil {
		_ = db1.Close()
		t.Fatalf("RunMigrations failed: %v", err)
	}

	sessionStore1 := NewSessionStore(db1.DB)
	now := time.Now().UTC().Truncate(time.Millisecond)
	sess := &AdminSession{
		ID:               "sess_persist_123",
		AdminSubject:     "subj_persist_123",
		TokenHash:        "thash_persist_123",
		RefreshHash:      "rhash_persist_123",
		TokenFamilyID:    "fam_persist_123",
		DeviceLabel:      "Dev Phone",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(24 * time.Hour),
		RefreshExpiresAt: now.Add(7 * 24 * time.Hour),
	}
	if err := sessionStore1.CreateSession(ctx, sess); err != nil {
		_ = db1.Close()
		t.Fatalf("CreateSession failed: %v", err)
	}

	// Create and claim a pairing to verify host & pairing persistence across restart
	pStore1 := NewPairingStore(db1.DB)
	pairing1 := &Pairing{
		ID:          "pair_persist_123",
		HostID:      "host_persist_123",
		KeyID:       "key_persist_123",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Persisted Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore1.CreatePairing(ctx, pairing1); err != nil {
		_ = db1.Close()
		t.Fatalf("CreatePairing failed: %v", err)
	}
	claimedHost, err := pStore1.ClaimPairing(ctx, pairing1.ID, pairing1.SecretHash, now.Add(2*time.Second))
	if err != nil {
		_ = db1.Close()
		t.Fatalf("ClaimPairing failed: %v", err)
	}
	if claimedHost == nil || claimedHost.ID != pairing1.HostID {
		_ = db1.Close()
		t.Fatalf("unexpected claimed host: %+v", claimedHost)
	}

	// Verify session is active before restart
	got1, err := sessionStore1.GetActiveSessionByTokenHash(ctx, "thash_persist_123")
	if err != nil {
		_ = db1.Close()
		t.Fatalf("GetActiveSessionByTokenHash before restart failed: %v", err)
	}
	if got1.ID != sess.ID {
		_ = db1.Close()
		t.Fatalf("expected session ID %q, got %q", sess.ID, got1.ID)
	}

	// 2. Simulate shutdown / restart by closing db1
	if err := db1.Close(); err != nil {
		t.Fatalf("db1.Close failed: %v", err)
	}

	// 3. Re-open database from same file path (simulating restart)
	db2, err := Open(dbPath)
	if err != nil {
		t.Fatalf("second Open failed: %v", err)
	}
	defer db2.Close()

	// Verify migrations are still applied and idempotent
	if err := RunMigrations(ctx, db2.DB); err != nil {
		t.Fatalf("second RunMigrations failed: %v", err)
	}
	migrations, err := GetAppliedMigrations(ctx, db2.DB)
	if err != nil {
		t.Fatalf("GetAppliedMigrations after restart failed: %v", err)
	}
	if len(migrations) != 8 || migrations[0].Version != 1 || migrations[1].Version != 2 || migrations[2].Version != 3 || migrations[3].Version != 4 || migrations[4].Version != 5 || migrations[5].Version != 6 || migrations[6].Version != 7 || migrations[7].Version != 8 {
		t.Fatalf("expected 8 migrations with versions 1..8, got %+v", migrations)
	}

	// 4. Verify identity session metadata persisted across restart
	sessionStore2 := NewSessionStore(db2.DB)
	got2, err := sessionStore2.GetActiveSessionByTokenHash(ctx, "thash_persist_123")
	if err != nil {
		t.Fatalf("GetActiveSessionByTokenHash after restart failed: %v", err)
	}
	if got2.ID != sess.ID {
		t.Errorf("expected session ID %q, got %q", sess.ID, got2.ID)
	}
	if got2.AdminSubject != sess.AdminSubject {
		t.Errorf("expected admin subject %q after restart, got %q", sess.AdminSubject, got2.AdminSubject)
	}
	if got2.TokenHash != sess.TokenHash || got2.RefreshHash != sess.RefreshHash {
		t.Errorf("token hash or refresh hash mismatch after restart")
	}
	if got2.TokenFamilyID != sess.TokenFamilyID || got2.DeviceLabel != sess.DeviceLabel {
		t.Errorf("family ID or device label mismatch after restart")
	}

	// 5. Verify touch works on persisted session after restart
	newUsedAt := now.Add(5 * time.Minute)
	if err := sessionStore2.TouchSession(ctx, got2.ID, newUsedAt); err != nil {
		t.Fatalf("TouchSession after restart failed: %v", err)
	}

	// 6. Verify pairing and host rows persisted across restart
	pStore2 := NewPairingStore(db2.DB)
	persistedPairing, err := pStore2.GetPairing(ctx, "pair_persist_123")
	if err != nil {
		t.Fatalf("GetPairing after restart failed: %v", err)
	}
	if persistedPairing.HostID != "host_persist_123" || persistedPairing.KeyID != "key_persist_123" {
		t.Errorf("persisted pairing fields mismatch: %+v", persistedPairing)
	}
	if persistedPairing.ClaimedAt == nil {
		t.Errorf("expected ClaimedAt to be set on persisted pairing")
	}

	persistedHost, err := pStore2.GetHost(ctx, "host_persist_123")
	if err != nil {
		t.Fatalf("GetHost after restart failed: %v", err)
	}
	if persistedHost.KeyID != "key_persist_123" || persistedHost.DisplayName != "Persisted Host" {
		t.Errorf("persisted host fields mismatch: %+v", persistedHost)
	}
	isActive, err := pStore2.IsHostActive(ctx, "host_persist_123")
	if err != nil || !isActive {
		t.Errorf("expected host to be active after restart, err: %v", err)
	}

	// 7. Verify all expected metadata tables exist and are queryable.
	for _, tbl := range []string{"admin_sessions", "hosts", "pairings", "audit_events"} {
		var count int
		if err := db2.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+tbl).Scan(&count); err != nil {
			t.Errorf("failed to query table %s after restart: %v", tbl, err)
		}
	}
}
