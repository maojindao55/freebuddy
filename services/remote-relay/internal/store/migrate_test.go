package store

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRunMigrations_EmptyDB(t *testing.T) {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open in-memory db: %v", err)
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("failed to run migrations: %v", err)
	}

	records, err := GetAppliedMigrations(ctx, db.DB)
	if err != nil {
		t.Fatalf("failed to get applied migrations: %v", err)
	}

	if len(records) == 0 {
		t.Fatal("expected at least one applied migration")
	}

	if records[0].Version != 1 {
		t.Errorf("expected version 1, got %d", records[0].Version)
	}
}

func TestRunMigrations_Idempotency(t *testing.T) {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open in-memory db: %v", err)
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Run first time
	if err := RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("first RunMigrations failed: %v", err)
	}

	// Run second time (should be a no-op and succeed)
	if err := RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("second RunMigrations failed: %v", err)
	}

	records, err := GetAppliedMigrations(ctx, db.DB)
	if err != nil {
		t.Fatalf("failed to get applied migrations: %v", err)
	}
	if len(records) != 8 {
		t.Fatalf("expected exactly 8 migration records, got %d", len(records))
	}
}

func TestRunMigrations_003To004_PreservesActiveAndRevokedHostsWithEpoch1(t *testing.T) {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open in-memory db: %v", err)
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	initTableSQL := `
	CREATE TABLE IF NOT EXISTS schema_migrations (
		version INTEGER PRIMARY KEY,
		name TEXT NOT NULL,
		applied_at TEXT NOT NULL
	);`
	if _, err := db.ExecContext(ctx, initTableSQL); err != nil {
		t.Fatalf("failed to create schema_migrations: %v", err)
	}

	files, err := loadMigrationFiles()
	if err != nil {
		t.Fatalf("failed to load migration files: %v", err)
	}
	for _, m := range files {
		if m.version <= 3 {
			if err := applyMigration(ctx, db.DB, m); err != nil {
				t.Fatalf("failed to apply migration %d: %v", m.version, err)
			}
		}
	}

	// Verify 003 schema has no binding_epoch column yet.
	var epochColCount int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM pragma_table_info('hosts') WHERE name = 'binding_epoch'`).Scan(&epochColCount); err != nil {
		t.Fatalf("failed to inspect hosts columns: %v", err)
	}
	if epochColCount != 0 {
		t.Fatalf("expected binding_epoch column absent at 003, got %d", epochColCount)
	}

	pairedAt := time.Date(2026, 11, 1, 10, 0, 0, 0, time.UTC)
	revokedAt := time.Date(2026, 11, 2, 12, 30, 0, 0, time.UTC)
	const activeHostID = "host_migr_active_01"
	const revokedHostID = "host_migr_revoked_01"

	if _, err := db.ExecContext(ctx,
		`INSERT INTO hosts (id, key_id, public_key, display_name, paired_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
		activeHostID, "key_active_01", "pub_active_01", "Active Host", pairedAt.Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("failed to insert active host at 003: %v", err)
	}
	if _, err := db.ExecContext(ctx,
		`INSERT INTO hosts (id, key_id, public_key, display_name, paired_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL, ?)`,
		revokedHostID, "key_revoked_01", "pub_revoked_01", "Revoked Host", pairedAt.Format(time.RFC3339Nano), revokedAt.Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("failed to insert revoked host at 003: %v", err)
	}

	// Run 003 -> 004 migration.
	if err := RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("RunMigrations 003->004 failed: %v", err)
	}

	records, err := GetAppliedMigrations(ctx, db.DB)
	if err != nil {
		t.Fatalf("GetAppliedMigrations failed: %v", err)
	}
	if len(records) != 8 || records[3].Version != 4 || records[4].Version != 5 || records[5].Version != 6 || records[6].Version != 7 || records[7].Version != 8 {
		t.Fatalf("expected migrations 1..8 applied, got %+v", records)
	}

	pStore := NewPairingStore(db.DB)

	activeHost, err := pStore.GetHost(ctx, activeHostID)
	if err != nil {
		t.Fatalf("GetHost active failed: %v", err)
	}
	if activeHost.RevokedAt != nil {
		t.Fatalf("expected active host RevokedAt nil, got %v", activeHost.RevokedAt)
	}
	if activeHost.BindingEpoch != 1 {
		t.Fatalf("expected active host BindingEpoch=1, got %d", activeHost.BindingEpoch)
	}
	if activeHost.KeyID != "key_active_01" || activeHost.PublicKey != "pub_active_01" || activeHost.DisplayName != "Active Host" || !activeHost.PairedAt.Equal(pairedAt) {
		t.Fatalf("active host fields altered during migration: %+v", activeHost)
	}
	if active, err := pStore.IsHostActive(ctx, activeHostID); err != nil || !active {
		t.Fatalf("expected migrated active host active=true, got active=%t err=%v", active, err)
	}

	revokedHost, err := pStore.GetHost(ctx, revokedHostID)
	if err != nil {
		t.Fatalf("GetHost revoked failed: %v", err)
	}
	if revokedHost.RevokedAt == nil || !revokedHost.RevokedAt.Equal(revokedAt) {
		t.Fatalf("expected revoked host RevokedAt=%v, got %v", revokedAt, revokedHost.RevokedAt)
	}
	if revokedHost.BindingEpoch != 1 {
		t.Fatalf("expected revoked host BindingEpoch=1, got %d", revokedHost.BindingEpoch)
	}
	if revokedHost.KeyID != "key_revoked_01" || revokedHost.PublicKey != "pub_revoked_01" || revokedHost.DisplayName != "Revoked Host" || !revokedHost.PairedAt.Equal(pairedAt) {
		t.Fatalf("revoked host fields altered during migration: %+v", revokedHost)
	}
	if active, err := pStore.IsHostActive(ctx, revokedHostID); err != nil || active {
		t.Fatalf("expected migrated revoked host active=false, got active=%t err=%v", active, err)
	}

	// Post-migration operations on migrated rows work and advance epoch on re-claim.
	now := time.Date(2026, 11, 3, 9, 0, 0, 0, time.UTC)
	if err := pStore.RevokeHost(ctx, activeHostID, now); err != nil {
		t.Fatalf("RevokeHost on migrated active host failed: %v", err)
	}
	afterRevoke, err := pStore.GetHost(ctx, activeHostID)
	if err != nil || afterRevoke.RevokedAt == nil || afterRevoke.BindingEpoch != 1 {
		t.Fatalf("expected migrated active host revoked with epoch=1, got %+v err=%v", afterRevoke, err)
	}

	rebind := &Pairing{
		ID:          "pair_rebind_migr_01",
		HostID:      revokedHostID,
		KeyID:       "key_revoked_02",
		PublicKey:   "pub_revoked_02",
		DisplayName: "Rebound Host",
		SecretHash:  "hash_rebind_migr_01",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, rebind); err != nil {
		t.Fatalf("CreatePairing for migrated revoked host failed: %v", err)
	}
	reclaimed, err := pStore.ClaimPairing(ctx, rebind.ID, rebind.SecretHash, now.Add(time.Second))
	if err != nil {
		t.Fatalf("ClaimPairing for migrated revoked host failed: %v", err)
	}
	if reclaimed.BindingEpoch != 2 || reclaimed.RevokedAt != nil {
		t.Fatalf("expected re-claimed migrated host epoch=2 and active, got %+v", reclaimed)
	}
}

func TestRunMigrations_004To005_PreservesLegacyEmptyAdminSubjectWithoutBackfill(t *testing.T) {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open in-memory db: %v", err)
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	initTableSQL := `
	CREATE TABLE IF NOT EXISTS schema_migrations (
		version INTEGER PRIMARY KEY,
		name TEXT NOT NULL,
		applied_at TEXT NOT NULL
	);`
	if _, err := db.ExecContext(ctx, initTableSQL); err != nil {
		t.Fatalf("failed to create schema_migrations: %v", err)
	}

	files, err := loadMigrationFiles()
	if err != nil {
		t.Fatalf("failed to load migration files: %v", err)
	}
	for _, m := range files {
		if m.version <= 4 {
			if err := applyMigration(ctx, db.DB, m); err != nil {
				t.Fatalf("failed to apply migration %d: %v", m.version, err)
			}
		}
	}

	var colCount int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM pragma_table_info('admin_sessions') WHERE name = 'admin_subject'`).Scan(&colCount); err != nil {
		t.Fatalf("failed to inspect admin_sessions columns: %v", err)
	}
	if colCount != 0 {
		t.Fatalf("expected admin_subject column absent at 004, got %d", colCount)
	}

	now := time.Now().UTC().Truncate(time.Millisecond)
	if _, err := db.ExecContext(ctx,
		`INSERT INTO admin_sessions (id, token_hash, refresh_hash, token_family_id, device_label, created_at, last_used_at, expires_at, refresh_expires_at, revoked_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
		"sess_legacy_004",
		"thash_legacy_004",
		"rhash_legacy_004",
		"fam_legacy_004",
		"Legacy Phone",
		now.Format(time.RFC3339Nano),
		now.Format(time.RFC3339Nano),
		now.Add(time.Hour).Format(time.RFC3339Nano),
		now.Add(24*time.Hour).Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("failed to insert legacy admin_sessions row at 004: %v", err)
	}

	if err := RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("RunMigrations 004->005 failed: %v", err)
	}

	records, err := GetAppliedMigrations(ctx, db.DB)
	if err != nil {
		t.Fatalf("GetAppliedMigrations failed: %v", err)
	}
	if len(records) != 8 || records[4].Version != 5 || records[5].Version != 6 || records[6].Version != 7 || records[7].Version != 8 {
		t.Fatalf("expected migrations 1..8 applied, got %+v", records)
	}

	sStore := NewSessionStore(db.DB)
	legacySess, err := sStore.GetActiveSessionByTokenHash(ctx, "thash_legacy_004")
	if err != nil {
		t.Fatalf("expected legacy row still readable at store layer, got %v", err)
	}
	if legacySess.AdminSubject != "" {
		t.Fatalf("expected legacy admin_subject to remain empty (no backfill), got %q", legacySess.AdminSubject)
	}
}

func TestRunMigrations_005To006_PreservesLegacyHostsWithEmptyOwner(t *testing.T) {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open in-memory db: %v", err)
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	initTableSQL := `
	CREATE TABLE IF NOT EXISTS schema_migrations (
		version INTEGER PRIMARY KEY,
		name TEXT NOT NULL,
		applied_at TEXT NOT NULL
	);`
	if _, err := db.ExecContext(ctx, initTableSQL); err != nil {
		t.Fatalf("failed to create schema_migrations: %v", err)
	}

	files, err := loadMigrationFiles()
	if err != nil {
		t.Fatalf("failed to load migration files: %v", err)
	}
	for _, m := range files {
		if m.version <= 5 {
			if err := applyMigration(ctx, db.DB, m); err != nil {
				t.Fatalf("failed to apply migration %d: %v", m.version, err)
			}
		}
	}

	now := time.Now().UTC().Truncate(time.Millisecond)
	if _, err := db.ExecContext(ctx,
		`INSERT INTO hosts (id, key_id, public_key, display_name, paired_at, last_seen_at, revoked_at, binding_epoch)
		 VALUES (?, ?, ?, ?, ?, NULL, NULL, 1)`,
		"host_legacy_005",
		"key_legacy_005",
		"pub_legacy_005",
		"Legacy Mac",
		now.Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("failed to insert legacy host at 005: %v", err)
	}
	if _, err := db.ExecContext(ctx,
		`INSERT INTO hosts (id, key_id, public_key, display_name, paired_at, last_seen_at, revoked_at, binding_epoch)
		 VALUES (?, ?, ?, ?, ?, NULL, ?, 1)`,
		"host_legacy_revoked_005",
		"key_legacy_revoked_005",
		"pub_legacy_revoked_005",
		"Legacy Revoked",
		now.Format(time.RFC3339Nano),
		now.Add(time.Minute).Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("failed to insert legacy revoked host at 005: %v", err)
	}

	if err := RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("RunMigrations 005->006 failed: %v", err)
	}

	records, err := GetAppliedMigrations(ctx, db.DB)
	if err != nil {
		t.Fatalf("GetAppliedMigrations failed: %v", err)
	}
	if len(records) != 8 || records[5].Version != 6 || records[6].Version != 7 || records[7].Version != 8 {
		t.Fatalf("expected migrations 1..8 applied, got %+v", records)
	}

	pStore := NewPairingStore(db.DB)
	legacyHost, err := pStore.GetHost(ctx, "host_legacy_005")
	if err != nil {
		t.Fatalf("GetHost failed: %v", err)
	}
	if legacyHost.OwnerSubject != "" {
		t.Fatalf("expected empty owner_subject after migration, got %q", legacyHost.OwnerSubject)
	}

	ownedBefore, err := pStore.ListOwnedHosts(ctx, "owner_admin")
	if err != nil {
		t.Fatalf("ListOwnedHosts before adopt failed: %v", err)
	}
	if len(ownedBefore) != 0 {
		t.Fatalf("expected 0 owned hosts before adopt, got %+v", ownedBefore)
	}

	if err := pStore.AdoptLegacyHosts(ctx, "owner_admin"); err != nil {
		t.Fatalf("AdoptLegacyHosts failed: %v", err)
	}
	legacyHost, err = pStore.GetHost(ctx, "host_legacy_005")
	if err != nil || legacyHost.OwnerSubject != "owner_admin" {
		t.Fatalf("expected adopted owner_admin, got %+v err=%v", legacyHost, err)
	}

	// Non-empty owner is preserved by subsequent AdoptLegacyHosts calls.
	if _, err := db.ExecContext(ctx,
		`INSERT INTO hosts (id, key_id, public_key, display_name, paired_at, last_seen_at, revoked_at, binding_epoch, owner_subject)
		 VALUES (?, ?, ?, ?, ?, NULL, NULL, 1, ?)`,
		"host_user_b",
		"key_user_b",
		"pub_user_b",
		"User B Mac",
		now.Add(2*time.Minute).Format(time.RFC3339Nano),
		"owner_user_b",
	); err != nil {
		t.Fatalf("failed to insert owner_user_b host: %v", err)
	}
	if err := pStore.AdoptLegacyHosts(ctx, "owner_other"); err != nil {
		t.Fatalf("second AdoptLegacyHosts failed: %v", err)
	}

	ownedAdmin, err := pStore.ListOwnedHosts(ctx, "owner_admin")
	if err != nil {
		t.Fatalf("ListOwnedHosts owner_admin failed: %v", err)
	}
	if len(ownedAdmin) != 1 || ownedAdmin[0].ID != "host_legacy_005" {
		t.Fatalf("expected only active host_legacy_005 for owner_admin, got %+v", ownedAdmin)
	}
	ownedUserB, err := pStore.ListOwnedHosts(ctx, "owner_user_b")
	if err != nil {
		t.Fatalf("ListOwnedHosts owner_user_b failed: %v", err)
	}
	if len(ownedUserB) != 1 || ownedUserB[0].ID != "host_user_b" {
		t.Fatalf("expected only host_user_b for owner_user_b, got %+v", ownedUserB)
	}
}

func TestSchema_TablesAndColumns_StrictDataBoundary(t *testing.T) {
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open in-memory db: %v", err)
	}
	defer db.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("failed to run migrations: %v", err)
	}

	// Expected tables
	expectedTables := map[string][]string{
		"admin_sessions": {
			"id", "admin_subject", "token_hash", "refresh_hash", "token_family_id",
			"device_label", "created_at", "last_used_at", "expires_at",
			"refresh_expires_at", "revoked_at",
		},
		"hosts": {
			"id", "public_key", "display_name", "paired_at",
			"last_seen_at", "revoked_at", "key_id", "binding_epoch", "owner_subject",
		},
		"pairings": {
			"id", "secret_hash", "public_key", "display_name",
			"created_at", "expires_at", "claimed_at", "host_id", "key_id",
		},
		"audit_events": {
			"id", "occurred_at", "actor_type", "actor_id",
			"action", "target_type", "target_id", "outcome",
			"request_id", "remote_ip_hash",
		},
		"accounts":         {"owner_subject", "uid"},
		"desktop_sessions": {"token_hash", "scan_hash", "owner_subject", "expires_at"},
		"owner_profiles": {
			"owner_subject", "nickname", "avatar_mime", "avatar_data", "avatar_status",
			"pending_avatar_mime", "pending_avatar_data", "pending_media_token",
			"pending_media_expires_at", "pending_trace_id", "updated_at",
		},
		"schema_migrations": {
			"version", "name", "applied_at",
		},
	}

	// Check table existence and columns
	for table, expectedCols := range expectedTables {
		rows, err := db.QueryContext(ctx, fmt.Sprintf("PRAGMA table_info(%s);", table))
		if err != nil {
			t.Fatalf("failed to get table_info for %s: %v", table, err)
		}

		actualCols := make(map[string]bool)
		for rows.Next() {
			var cid int
			var name, colType string
			var notnull, pk int
			var dfltValue interface{}
			if err := rows.Scan(&cid, &name, &colType, &notnull, &dfltValue, &pk); err != nil {
				rows.Close()
				t.Fatalf("failed to scan table_info for %s: %v", table, err)
			}
			actualCols[name] = true
		}
		rows.Close()

		if len(actualCols) == 0 {
			t.Errorf("table %s was not created", table)
			continue
		}

		for _, col := range expectedCols {
			if !actualCols[col] {
				t.Errorf("table %s missing expected column %s", table, col)
			}
		}
	}

	// Strict payload leak assertion:
	// 1. Fetch all table names first into slice to avoid holding connection open
	var tableNames []string
	tableRows, err := db.QueryContext(ctx, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';")
	if err != nil {
		t.Fatalf("failed to list tables: %v", err)
	}
	for tableRows.Next() {
		var tbl string
		if err := tableRows.Scan(&tbl); err != nil {
			tableRows.Close()
			t.Fatalf("failed to scan table name: %v", err)
		}
		tableNames = append(tableNames, tbl)
	}
	tableRows.Close()

	// 2. Verify that NO forbidden column names exist in any table
	forbiddenSubstrings := []string{
		"payload", "message", "chat", "content", "code", "terminal",
		"token_raw", "plain_token", "app_secret", "private_key",
		"params", "result", "body", "input", "output", "stream",
	}

	for _, tbl := range tableNames {
		colsRows, err := db.QueryContext(ctx, fmt.Sprintf("PRAGMA table_info(%s);", tbl))
		if err != nil {
			t.Fatalf("failed to query columns for %s: %v", tbl, err)
		}

		for colsRows.Next() {
			var cid int
			var name, colType string
			var notnull, pk int
			var dfltValue interface{}
			if err := colsRows.Scan(&cid, &name, &colType, &notnull, &dfltValue, &pk); err != nil {
				colsRows.Close()
				t.Fatalf("failed to scan column for %s: %v", tbl, err)
			}

			lowerName := strings.ToLower(name)
			for _, forbidden := range forbiddenSubstrings {
				if strings.Contains(lowerName, forbidden) {
					t.Errorf("SECURITY VIOLATION: table %s contains forbidden column name %s (matched %s)", tbl, name, forbidden)
				}
			}
		}
		colsRows.Close()
	}
}
