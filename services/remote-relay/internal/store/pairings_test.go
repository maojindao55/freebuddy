package store

import (
	"context"
	"database/sql"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func setupTestPairingStore(t *testing.T) (*DB, PairingStore, func()) {
	t.Helper()
	db, err := Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open test database: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := RunMigrations(ctx, db.DB); err != nil {
		db.Close()
		t.Fatalf("failed to run migrations: %v", err)
	}

	store := NewPairingStore(db.DB)
	cleanup := func() {
		_ = db.Close()
	}
	return db, store, cleanup
}

func TestPairingStore_CancelClaimAndRevoke(t *testing.T) {
	_, pairingStore, cleanup := setupTestPairingStore(t)
	defer cleanup()
	ctx := context.Background()
	now := time.Now().UTC()
	newPairing := func(id, host string) *Pairing {
		return &Pairing{ID: id, HostID: host, KeyID: "key_test", PublicKey: "fixture_pub", DisplayName: "Test Host", SecretHash: "fixture_hash", CreatedAt: now, ExpiresAt: now.Add(time.Minute)}
	}
	first := newPairing("pair_cancel_test", "host_cancel_test")
	if err := pairingStore.CreatePairing(ctx, first); err != nil {
		t.Fatal(err)
	}
	if err := pairingStore.CancelPairing(ctx, first.ID, first.HostID, first.SecretHash, now); err != nil {
		t.Fatal(err)
	}
	if err := pairingStore.CancelPairing(ctx, first.ID, first.HostID, first.SecretHash, now); err != nil {
		t.Fatalf("valid cancellation replay must be idempotent: %v", err)
	}
	if _, err := pairingStore.ClaimPairing(ctx, first.ID, first.SecretHash, now); !errors.Is(err, ErrPairingNotFound) {
		t.Fatalf("cancelled pairing was claimable: %v", err)
	}
	second := newPairing("pair_revoke_test", "host_revoke_test")
	if err := pairingStore.CreatePairing(ctx, second); err != nil {
		t.Fatal(err)
	}
	if _, err := pairingStore.ClaimPairing(ctx, second.ID, second.SecretHash, now); err != nil {
		t.Fatal(err)
	}
	if err := pairingStore.CancelPairing(ctx, second.ID, second.HostID, second.SecretHash, now); !errors.Is(err, ErrPairingAlreadyClaimed) {
		t.Fatalf("claimed pairing cancelled: %v", err)
	}
	if err := pairingStore.RevokeHost(ctx, second.HostID, now); err != nil {
		t.Fatal(err)
	}
	if active, err := pairingStore.IsHostActive(ctx, second.HostID); err != nil || active {
		t.Fatalf("revoked host active: %t, %v", active, err)
	}
	if err := pairingStore.RevokeHost(ctx, second.HostID, now); err != nil {
		t.Fatalf("revoke replay: %v", err)
	}
	if err := pairingStore.CancelPairing(ctx, first.ID, first.HostID, first.SecretHash, first.ExpiresAt); !errors.Is(err, ErrPairingNotFound) {
		t.Fatalf("expired cancel must be not_found: %v", err)
	}
}

func TestPairingStore_CancelClaimRace(t *testing.T) {
	_, pairingStore, cleanup := setupTestPairingStore(t)
	defer cleanup()
	ctx := context.Background()
	now := time.Now().UTC()
	pairing := &Pairing{ID: "pair_cancel_race", HostID: "host_cancel_race", KeyID: "key_race", PublicKey: "fixture_pub", DisplayName: "Race Host", SecretHash: "fixture_hash", CreatedAt: now, ExpiresAt: now.Add(time.Minute)}
	if err := pairingStore.CreatePairing(ctx, pairing); err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	claimResult := make(chan error, 1)
	cancelResult := make(chan error, 1)
	go func() {
		<-start
		_, err := pairingStore.ClaimPairing(ctx, pairing.ID, pairing.SecretHash, now)
		claimResult <- err
	}()
	go func() {
		<-start
		cancelResult <- pairingStore.CancelPairing(ctx, pairing.ID, pairing.HostID, pairing.SecretHash, now)
	}()
	close(start)
	claimErr, cancelErr := <-claimResult, <-cancelResult
	if (claimErr == nil) == (cancelErr == nil) {
		t.Fatalf("exactly one operation must win; claim=%v cancel=%v", claimErr, cancelErr)
	}
	if claimErr == nil && !errors.Is(cancelErr, ErrPairingAlreadyClaimed) {
		t.Fatalf("claim won but cancel returned %v", cancelErr)
	}
	if cancelErr == nil && !errors.Is(claimErr, ErrPairingNotFound) {
		t.Fatalf("cancel won but claim returned %v", claimErr)
	}
}

func TestPairingStore_CreateAndClaim(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	pairing := &Pairing{
		ID:          "pair_test_001",
		HostID:      "host_test_001",
		KeyID:       "key_test_001",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Test Host Mac",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}

	// 1. Create pairing
	if err := pStore.CreatePairing(ctx, pairing); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}

	// Verify retrieval
	got, err := pStore.GetPairing(ctx, pairing.ID)
	if err != nil {
		t.Fatalf("GetPairing failed: %v", err)
	}
	if got.ID != pairing.ID || got.HostID != pairing.HostID || got.KeyID != pairing.KeyID {
		t.Errorf("GetPairing returned unexpected data: %+v", got)
	}
	if got.ClaimedAt != nil {
		t.Errorf("expected ClaimedAt to be nil before claim")
	}

	// Host should not be active yet
	active, err := pStore.IsHostActive(ctx, pairing.HostID)
	if err != nil {
		t.Fatalf("IsHostActive failed: %v", err)
	}
	if active {
		t.Fatalf("host should not be active before claim")
	}

	// 2. Claim pairing
	claimTime := now.Add(10 * time.Second)
	host, err := pStore.ClaimPairing(ctx, pairing.ID, pairing.SecretHash, claimTime)
	if err != nil {
		t.Fatalf("ClaimPairing failed: %v", err)
	}
	if host.ID != pairing.HostID {
		t.Errorf("expected host ID %s, got %s", pairing.HostID, host.ID)
	}
	if host.KeyID != pairing.KeyID {
		t.Errorf("expected host KeyID %s, got %s", pairing.KeyID, host.KeyID)
	}
	if host.DisplayName != pairing.DisplayName {
		t.Errorf("expected displayName %s, got %s", pairing.DisplayName, host.DisplayName)
	}

	// 3. Verify host is now active in hosts table
	active, err = pStore.IsHostActive(ctx, pairing.HostID)
	if err != nil {
		t.Fatalf("IsHostActive after claim failed: %v", err)
	}
	if !active {
		t.Fatalf("host should be active after claim")
	}

	// Verify pairing claimed_at is recorded
	claimedPairing, err := pStore.GetPairing(ctx, pairing.ID)
	if err != nil {
		t.Fatalf("GetPairing after claim failed: %v", err)
	}
	if claimedPairing.ClaimedAt == nil {
		t.Fatalf("expected ClaimedAt to be set after claim")
	}
}

func TestPairingStore_Claim_InvalidSecret(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	pairing := &Pairing{
		ID:          "pair_invalid_sec",
		HostID:      "host_invalid_sec",
		KeyID:       "key_invalid_sec",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Test Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}

	if err := pStore.CreatePairing(ctx, pairing); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}

	// Present wrong secretHash
	_, err := pStore.ClaimPairing(ctx, pairing.ID, "wrong_hash_11111111111111111111111111111111", now)
	if !errors.Is(err, ErrPairingInvalidSecret) {
		t.Fatalf("expected ErrPairingInvalidSecret, got: %v", err)
	}

	// Pairing should remain unclaimed
	got, err := pStore.GetPairing(ctx, pairing.ID)
	if err != nil {
		t.Fatalf("GetPairing failed: %v", err)
	}
	if got.ClaimedAt != nil {
		t.Fatalf("pairing should not be marked claimed after failed secret check")
	}
}

func TestPairingStore_Claim_Expired(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	pairing := &Pairing{
		ID:          "pair_exp",
		HostID:      "host_exp",
		KeyID:       "key_exp",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Test Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}

	if err := pStore.CreatePairing(ctx, pairing); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}

	// Claim after expiration time (e.g. 6 minutes later)
	afterExpiry := now.Add(6 * time.Minute)
	_, err := pStore.ClaimPairing(ctx, pairing.ID, pairing.SecretHash, afterExpiry)
	if !errors.Is(err, ErrPairingExpired) {
		t.Fatalf("expected ErrPairingExpired, got: %v", err)
	}
}

func TestPairingStore_Claim_Duplicate(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	pairing := &Pairing{
		ID:          "pair_dup",
		HostID:      "host_dup",
		KeyID:       "key_dup",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Test Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}

	if err := pStore.CreatePairing(ctx, pairing); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}

	// First claim succeeds
	_, err := pStore.ClaimPairing(ctx, pairing.ID, pairing.SecretHash, now)
	if err != nil {
		t.Fatalf("first claim failed: %v", err)
	}

	// Second claim must fail with ErrPairingAlreadyClaimed
	_, err = pStore.ClaimPairing(ctx, pairing.ID, pairing.SecretHash, now.Add(1*time.Second))
	if !errors.Is(err, ErrPairingAlreadyClaimed) {
		t.Fatalf("expected ErrPairingAlreadyClaimed on duplicate claim, got: %v", err)
	}
}

func TestPairingStore_Claim_Concurrent(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	pairing := &Pairing{
		ID:          "pair_concurrent",
		HostID:      "host_concurrent",
		KeyID:       "key_concurrent",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Test Concurrent Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}

	if err := pStore.CreatePairing(ctx, pairing); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}

	const concurrency = 10
	var successCount int32
	var alreadyClaimedCount int32
	var wg sync.WaitGroup

	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := pStore.ClaimPairing(ctx, pairing.ID, pairing.SecretHash, now)
			if err == nil {
				atomic.AddInt32(&successCount, 1)
			} else if errors.Is(err, ErrPairingAlreadyClaimed) {
				atomic.AddInt32(&alreadyClaimedCount, 1)
			}
		}()
	}

	wg.Wait()

	if successCount != 1 {
		t.Fatalf("expected exactly 1 successful claim, got %d", successCount)
	}
	if alreadyClaimedCount != concurrency-1 {
		t.Fatalf("expected %d claims to fail with ErrPairingAlreadyClaimed, got %d", concurrency-1, alreadyClaimedCount)
	}
}

func TestPairingStore_HostCollision(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	pairing1 := &Pairing{
		ID:          "pair_host_col_1",
		HostID:      "host_colliding_id",
		KeyID:       "key_1",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Host One",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}

	if err := pStore.CreatePairing(ctx, pairing1); err != nil {
		t.Fatalf("CreatePairing 1 failed: %v", err)
	}

	// Claim host 1
	if _, err := pStore.ClaimPairing(ctx, pairing1.ID, pairing1.SecretHash, now); err != nil {
		t.Fatalf("ClaimPairing 1 failed: %v", err)
	}

	// Attempt to create a second pairing for the same already-active hostId
	pairing2 := &Pairing{
		ID:          "pair_host_col_2",
		HostID:      "host_colliding_id", // Same host ID
		KeyID:       "key_2",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Host Two",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}

	err := pStore.CreatePairing(ctx, pairing2)
	if !errors.Is(err, ErrHostColliding) {
		t.Fatalf("expected ErrHostColliding on duplicate host pairing creation, got: %v", err)
	}
}

func TestPairingStore_Claim_ExactExpirationBoundary(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	expiresAt := now.Add(5 * time.Minute)

	pairing := &Pairing{
		ID:          "pair_exact_exp_1",
		HostID:      "host_exact_exp_1",
		KeyID:       "key_exact_exp_1",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Test Host Exact",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   expiresAt,
	}

	if err := pStore.CreatePairing(ctx, pairing); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}

	// 1. Claim at EXACT expiration boundary: now == expiresAt must fail with ErrPairingExpired
	_, err := pStore.ClaimPairing(ctx, pairing.ID, pairing.SecretHash, expiresAt)
	if !errors.Is(err, ErrPairingExpired) {
		t.Fatalf("expected ErrPairingExpired when claiming at exact expiresAt, got: %v", err)
	}

	// Verify pairing remains unclaimed
	got, err := pStore.GetPairing(ctx, pairing.ID)
	if err != nil {
		t.Fatalf("GetPairing failed: %v", err)
	}
	if got.ClaimedAt != nil {
		t.Fatalf("pairing should not be marked claimed when claim at exact expiration fails")
	}

	// Verify host was not activated
	active, err := pStore.IsHostActive(ctx, pairing.HostID)
	if err != nil {
		t.Fatalf("IsHostActive failed: %v", err)
	}
	if active {
		t.Fatalf("host should not be active after expired claim attempt")
	}

	// 2. Second pairing: Claim just before expiration boundary (now < expiresAt) must succeed
	pairing2 := &Pairing{
		ID:          "pair_exact_exp_2",
		HostID:      "host_exact_exp_2",
		KeyID:       "key_exact_exp_2",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Test Host Exact 2",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   expiresAt,
	}
	if err := pStore.CreatePairing(ctx, pairing2); err != nil {
		t.Fatalf("CreatePairing 2 failed: %v", err)
	}

	justBefore := expiresAt.Add(-1 * time.Millisecond)
	host, err := pStore.ClaimPairing(ctx, pairing2.ID, pairing2.SecretHash, justBefore)
	if err != nil {
		t.Fatalf("expected claim just before expiresAt to succeed, got: %v", err)
	}
	if host.ID != pairing2.HostID {
		t.Errorf("expected host ID %s, got %s", pairing2.HostID, host.ID)
	}

	active, err = pStore.IsHostActive(ctx, pairing2.HostID)
	if err != nil || !active {
		t.Fatalf("expected host to be active after valid claim before expiresAt")
	}
}

func TestPairingStore_Claim_CorruptedTimestamps(t *testing.T) {
	testDB, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	// 1. Corrupted expires_at in DB -> ClaimPairing must fail closed
	pairing1 := &Pairing{
		ID:          "pair_corrupt_exp",
		HostID:      "host_corrupt_exp",
		KeyID:       "key_corrupt_exp",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Corrupt Expires Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, pairing1); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}

	// Corrupt expires_at in database
	if _, err := testDB.DB.ExecContext(ctx, "UPDATE pairings SET expires_at = ? WHERE id = ?", "not-a-valid-timestamp", pairing1.ID); err != nil {
		t.Fatalf("failed to corrupt expires_at: %v", err)
	}

	// ClaimPairing must fail closed with an error
	_, err := pStore.ClaimPairing(ctx, pairing1.ID, pairing1.SecretHash, now)
	if err == nil {
		t.Fatalf("expected ClaimPairing to fail closed on corrupted expires_at, got nil")
	}

	// Pairing should remain unclaimed
	var claimedAtStr sql.NullString
	if err := testDB.DB.QueryRowContext(ctx, "SELECT claimed_at FROM pairings WHERE id = ?", pairing1.ID).Scan(&claimedAtStr); err != nil {
		t.Fatalf("failed to query claimed_at: %v", err)
	}
	if claimedAtStr.Valid {
		t.Fatalf("pairing must not be claimed after fail-closed error")
	}

	// Host should not exist
	active, err := pStore.IsHostActive(ctx, pairing1.HostID)
	if err != nil {
		t.Fatalf("IsHostActive failed: %v", err)
	}
	if active {
		t.Fatalf("host must not be created or active")
	}

	// 2. Corrupted created_at in DB -> ClaimPairing must fail closed
	pairing2 := &Pairing{
		ID:          "pair_corrupt_created",
		HostID:      "host_corrupt_created",
		KeyID:       "key_corrupt_created",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Corrupt Created Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, pairing2); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}

	if _, err := testDB.DB.ExecContext(ctx, "UPDATE pairings SET created_at = ? WHERE id = ?", "bad-created-timestamp", pairing2.ID); err != nil {
		t.Fatalf("failed to corrupt created_at: %v", err)
	}

	_, err = pStore.ClaimPairing(ctx, pairing2.ID, pairing2.SecretHash, now)
	if err == nil {
		t.Fatalf("expected ClaimPairing to fail closed on corrupted created_at, got nil")
	}
}

func TestPairingStore_GetPairing_CorruptedTimestamps(t *testing.T) {
	testDB, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	pairing := &Pairing{
		ID:          "pair_get_corrupt",
		HostID:      "host_get_corrupt",
		KeyID:       "key_get_corrupt",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Corrupt Get Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, pairing); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}

	// Corrupt created_at
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE pairings SET created_at = 'bad' WHERE id = ?", pairing.ID)
	if _, err := pStore.GetPairing(ctx, pairing.ID); err == nil {
		t.Fatalf("expected GetPairing to fail on corrupt created_at")
	}
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE pairings SET created_at = ? WHERE id = ?", now.Format(time.RFC3339Nano), pairing.ID)

	// Corrupt expires_at
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE pairings SET expires_at = 'bad' WHERE id = ?", pairing.ID)
	if _, err := pStore.GetPairing(ctx, pairing.ID); err == nil {
		t.Fatalf("expected GetPairing to fail on corrupt expires_at")
	}
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE pairings SET expires_at = ? WHERE id = ?", now.Add(5*time.Minute).Format(time.RFC3339Nano), pairing.ID)

	// Corrupt claimed_at
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE pairings SET claimed_at = 'bad' WHERE id = ?", pairing.ID)
	if _, err := pStore.GetPairing(ctx, pairing.ID); err == nil {
		t.Fatalf("expected GetPairing to fail on corrupt claimed_at")
	}
}

func TestPairingStore_GetHost_CorruptedTimestamps(t *testing.T) {
	testDB, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	pairing := &Pairing{
		ID:          "pair_host_corrupt",
		HostID:      "host_corrupt_test",
		KeyID:       "key_corrupt_test",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Corrupt Host Test",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, pairing); err != nil {
		t.Fatalf("CreatePairing failed: %v", err)
	}
	if _, err := pStore.ClaimPairing(ctx, pairing.ID, pairing.SecretHash, now); err != nil {
		t.Fatalf("ClaimPairing failed: %v", err)
	}

	// 1. Corrupt paired_at
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE hosts SET paired_at = 'bad' WHERE id = ?", pairing.HostID)
	if _, err := pStore.GetHost(ctx, pairing.HostID); err == nil {
		t.Fatalf("expected GetHost to fail on corrupt paired_at")
	}
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE hosts SET paired_at = ? WHERE id = ?", now.Format(time.RFC3339Nano), pairing.HostID)

	// 2. Corrupt last_seen_at
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE hosts SET last_seen_at = 'bad' WHERE id = ?", pairing.HostID)
	if _, err := pStore.GetHost(ctx, pairing.HostID); err == nil {
		t.Fatalf("expected GetHost to fail on corrupt last_seen_at")
	}
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE hosts SET last_seen_at = NULL WHERE id = ?", pairing.HostID)

	// 3. Corrupt revoked_at: MUST fail closed in GetHost and IsHostActive!
	_, _ = testDB.DB.ExecContext(ctx, "UPDATE hosts SET revoked_at = 'bad' WHERE id = ?", pairing.HostID)
	if _, err := pStore.GetHost(ctx, pairing.HostID); err == nil {
		t.Fatalf("expected GetHost to fail on corrupt revoked_at")
	}

	// Crucial check: IsHostActive must NOT return true for a host with corrupted revoked_at!
	active, err := pStore.IsHostActive(ctx, pairing.HostID)
	if err == nil {
		t.Fatalf("expected IsHostActive to return error for corrupt revoked_at, got nil error")
	}
	if active {
		t.Fatalf("SECURITY VIOLATION: host with corrupt revoked_at considered active!")
	}
}

func TestPairingStore_RevokeHost_InvalidatesOldUnclaimedPairingsAndPreservesNew(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	const hostID = "host_revoke_tx_01"

	oldUnclaimed := &Pairing{
		ID:          "pair_old_unclaimed",
		HostID:      hostID,
		KeyID:       "key_old_unclaimed",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Old Unclaimed",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(10 * time.Minute),
	}
	activePairing := &Pairing{
		ID:          "pair_active_claimed",
		HostID:      hostID,
		KeyID:       "key_active_claimed",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Active Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(10 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, oldUnclaimed); err != nil {
		t.Fatalf("create oldUnclaimed: %v", err)
	}
	if err := pStore.CreatePairing(ctx, activePairing); err != nil {
		t.Fatalf("create activePairing: %v", err)
	}
	if _, err := pStore.ClaimPairing(ctx, activePairing.ID, activePairing.SecretHash, now.Add(time.Second)); err != nil {
		t.Fatalf("claim activePairing: %v", err)
	}

	// Revoke non-existent host returns ErrHostNotFound.
	if err := pStore.RevokeHost(ctx, "host_unknown", now); !errors.Is(err, ErrHostNotFound) {
		t.Fatalf("expected ErrHostNotFound for unknown host, got %v", err)
	}

	// First revoke must set revoked_at AND atomically cancel oldUnclaimed.
	revokeTime := now.Add(2 * time.Second)
	if err := pStore.RevokeHost(ctx, hostID, revokeTime); err != nil {
		t.Fatalf("first RevokeHost failed: %v", err)
	}
	host, err := pStore.GetHost(ctx, hostID)
	if err != nil {
		t.Fatalf("GetHost after revoke failed: %v", err)
	}
	if host.RevokedAt == nil || !host.RevokedAt.Equal(revokeTime) {
		t.Fatalf("expected revoked_at=%v, got %v", revokeTime, host.RevokedAt)
	}

	gotOld, err := pStore.GetPairing(ctx, oldUnclaimed.ID)
	if err != nil {
		t.Fatalf("GetPairing oldUnclaimed: %v", err)
	}
	if gotOld.CancelledAt == nil {
		t.Fatal("expected old unclaimed pairing to be cancelled atomically on first host revoke")
	}
	if _, err := pStore.ClaimPairing(ctx, oldUnclaimed.ID, oldUnclaimed.SecretHash, now.Add(3*time.Second)); !errors.Is(err, ErrPairingNotFound) {
		t.Fatalf("old unclaimed pairing must not be claimable after revoke, got %v", err)
	}

	// Start a new pairing for the same hostId after revoke: revoked_at must remain set.
	newPairing := &Pairing{
		ID:          "pair_post_revoke_new",
		HostID:      hostID,
		KeyID:       "key_post_revoke_new",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Re-paired Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now.Add(4 * time.Second),
		ExpiresAt:   now.Add(15 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, newPairing); err != nil {
		t.Fatalf("CreatePairing post-revoke failed: %v", err)
	}
	hostStillRevoked, err := pStore.GetHost(ctx, hostID)
	if err != nil || hostStillRevoked.RevokedAt == nil {
		t.Fatalf("revoked_at must not be cleared when starting new pairing: host=%+v err=%v", hostStillRevoked, err)
	}

	// Repeat revoke while host is already revoked must be idempotent and MUST NOT cancel newPairing.
	if err := pStore.RevokeHost(ctx, hostID, now.Add(5*time.Second)); err != nil {
		t.Fatalf("repeat RevokeHost failed: %v", err)
	}
	hostAfterRepeat, err := pStore.GetHost(ctx, hostID)
	if err != nil || hostAfterRepeat.RevokedAt == nil || !hostAfterRepeat.RevokedAt.Equal(revokeTime) {
		t.Fatalf("repeat RevokeHost must preserve original revoked_at=%v, got %+v err=%v", revokeTime, hostAfterRepeat, err)
	}
	gotNew, err := pStore.GetPairing(ctx, newPairing.ID)
	if err != nil {
		t.Fatalf("GetPairing newPairing: %v", err)
	}
	if gotNew.CancelledAt != nil {
		t.Fatalf("repeat RevokeHost must NOT cancel post-revoke new pairing, got cancelled_at=%v", gotNew.CancelledAt)
	}

	// Claiming newPairing succeeds and re-activates the host, while oldUnclaimed remains unusable.
	claimedNew, err := pStore.ClaimPairing(ctx, newPairing.ID, newPairing.SecretHash, now.Add(6*time.Second))
	if err != nil {
		t.Fatalf("ClaimPairing post-revoke new pairing failed: %v", err)
	}
	if claimedNew.KeyID != newPairing.KeyID {
		t.Fatalf("expected updated keyId %q, got %q", newPairing.KeyID, claimedNew.KeyID)
	}
	if active, err := pStore.IsHostActive(ctx, hostID); err != nil || !active {
		t.Fatalf("expected host active after claiming post-revoke pairing, active=%t err=%v", active, err)
	}
	if _, err := pStore.ClaimPairing(ctx, oldUnclaimed.ID, oldUnclaimed.SecretHash, now.Add(7*time.Second)); !errors.Is(err, ErrPairingNotFound) {
		t.Fatalf("old invalidated pairing must stay unclaimable after re-pair, got %v", err)
	}
}

func TestPairingStore_RevokeHost_ConcurrentIdempotent(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()
	const hostID = "host_concurrent_revoke"

	oldUnclaimed := &Pairing{
		ID:          "pair_conc_rev_old",
		HostID:      hostID,
		KeyID:       "key_conc_old",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Concurrent Old",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	claimed := &Pairing{
		ID:          "pair_conc_rev_active",
		HostID:      hostID,
		KeyID:       "key_conc_active",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Concurrent Active",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, oldUnclaimed); err != nil {
		t.Fatal(err)
	}
	if err := pStore.CreatePairing(ctx, claimed); err != nil {
		t.Fatal(err)
	}
	if _, err := pStore.ClaimPairing(ctx, claimed.ID, claimed.SecretHash, now); err != nil {
		t.Fatal(err)
	}

	const workers = 10
	start := make(chan struct{})
	errs := make(chan error, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			errs <- pStore.RevokeHost(ctx, hostID, now.Add(time.Duration(idx+1)*time.Millisecond))
		}(i)
	}
	close(start)
	wg.Wait()
	close(errs)

	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent RevokeHost on existing host must succeed idempotently, got: %v", err)
		}
	}

	if active, err := pStore.IsHostActive(ctx, hostID); err != nil || active {
		t.Fatalf("expected revoked host inactive, active=%t err=%v", active, err)
	}
	gotOld, err := pStore.GetPairing(ctx, oldUnclaimed.ID)
	if err != nil || gotOld.CancelledAt == nil {
		t.Fatalf("expected old unclaimed pairing cancelled after concurrent revoke: %+v err=%v", gotOld, err)
	}
}

func TestPairingStore_BindingEpoch_IncrementsOnSameKeyRebindAndFailsClosed(t *testing.T) {
	testDB, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Millisecond)
	const hostID = "host_epoch_same_key"
	const keyID = "key_same"
	const pubKey = "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o"
	const secretHash = "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g"

	p1 := &Pairing{
		ID: "pair_epoch_1", HostID: hostID, KeyID: keyID, PublicKey: pubKey,
		DisplayName: "Same Key Host", SecretHash: secretHash, CreatedAt: now, ExpiresAt: now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, p1); err != nil {
		t.Fatalf("create p1: %v", err)
	}
	h1, err := pStore.ClaimPairing(ctx, p1.ID, p1.SecretHash, now)
	if err != nil {
		t.Fatalf("claim p1: %v", err)
	}
	if h1.BindingEpoch != 1 {
		t.Fatalf("expected initial BindingEpoch=1, got %d", h1.BindingEpoch)
	}

	if err := pStore.RevokeHost(ctx, hostID, now); err != nil {
		t.Fatalf("revoke host: %v", err)
	}

	// Re-bind with the exact same hostId, keyId, publicKey, and timestamp.
	p2 := &Pairing{
		ID: "pair_epoch_2", HostID: hostID, KeyID: keyID, PublicKey: pubKey,
		DisplayName: "Same Key Host", SecretHash: secretHash, CreatedAt: now, ExpiresAt: now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, p2); err != nil {
		t.Fatalf("create p2: %v", err)
	}
	h2, err := pStore.ClaimPairing(ctx, p2.ID, p2.SecretHash, now)
	if err != nil {
		t.Fatalf("claim p2: %v", err)
	}
	if h2.BindingEpoch != 2 {
		t.Fatalf("expected re-bound BindingEpoch=2 even with same key/timestamp, got %d", h2.BindingEpoch)
	}
	got, err := pStore.GetHost(ctx, hostID)
	if err != nil {
		t.Fatalf("GetHost: %v", err)
	}
	if got.BindingEpoch != 2 || got.RevokedAt != nil {
		t.Fatalf("unexpected GetHost after re-bind: %+v", got)
	}

	// Corrupt binding_epoch <= 0 -> GetHost and IsHostActive must fail closed.
	if _, err := testDB.DB.ExecContext(ctx, `UPDATE hosts SET binding_epoch = 0 WHERE id = ?`, hostID); err != nil {
		t.Fatalf("corrupt binding_epoch: %v", err)
	}
	if _, err := pStore.GetHost(ctx, hostID); err == nil {
		t.Fatal("expected GetHost to fail closed on binding_epoch=0")
	}
	if active, err := pStore.IsHostActive(ctx, hostID); err == nil || active {
		t.Fatalf("expected IsHostActive to fail closed on binding_epoch=0, active=%t err=%v", active, err)
	}
}

func TestPairingStore_OwnerHostQuotaAndRevokeFreesSlot(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

	makePairing := func(id, hostID string) *Pairing {
		p := &Pairing{
			ID:          id,
			HostID:      hostID,
			KeyID:       "key_" + hostID,
			PublicKey:   "pub_" + hostID,
			DisplayName: "Host " + hostID,
			SecretHash:  "hash_" + id,
			CreatedAt:   now,
			ExpiresAt:   now.Add(5 * time.Minute),
		}
		if err := pStore.CreatePairing(ctx, p); err != nil {
			t.Fatalf("create pairing %s: %v", id, err)
		}
		return p
	}

	p1 := makePairing("pair_q1", "host_q1")
	p2 := makePairing("pair_q2", "host_q2")
	p3 := makePairing("pair_q3", "host_q3")

	// Owner A claims first host under limit=1 -> succeeds.
	if _, err := pStore.ClaimPairingForOwnerWithLimit(ctx, p1.ID, p1.SecretHash, "owner_a", 1, now); err != nil {
		t.Fatalf("owner_a first claim failed: %v", err)
	}

	// Owner A tries to claim second host under limit=1 -> ErrOwnerHostLimitReached, pairing NOT consumed.
	if _, err := pStore.ClaimPairingForOwnerWithLimit(ctx, p2.ID, p2.SecretHash, "owner_a", 1, now); !errors.Is(err, ErrOwnerHostLimitReached) {
		t.Fatalf("expected ErrOwnerHostLimitReached, got %v", err)
	}
	gotP2, err := pStore.GetPairing(ctx, p2.ID)
	if err != nil {
		t.Fatalf("GetPairing p2: %v", err)
	}
	if gotP2.ClaimedAt != nil {
		t.Fatalf("rejected pairing should not be marked claimed")
	}

	// Owner B has an independent quota -> can claim p3.
	if _, err := pStore.ClaimPairingForOwnerWithLimit(ctx, p3.ID, p3.SecretHash, "owner_b", 1, now); err != nil {
		t.Fatalf("owner_b claim failed: %v", err)
	}

	// Owner A revokes host_q1 -> quota slot freed -> claiming p2 now succeeds.
	if err := pStore.RevokeHostForOwner(ctx, "host_q1", "owner_a", now.Add(time.Second)); err != nil {
		t.Fatalf("revoke host_q1: %v", err)
	}
	if _, err := pStore.ClaimPairingForOwnerWithLimit(ctx, p2.ID, p2.SecretHash, "owner_a", 1, now.Add(2*time.Second)); err != nil {
		t.Fatalf("owner_a claim after revoke failed: %v", err)
	}
}

func TestPairingStore_DeleteExpiredUnclaimedPairings(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	cutoff := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

	create := func(id, hostID string, expiresAt time.Time) *Pairing {
		p := &Pairing{
			ID:          id,
			HostID:      hostID,
			KeyID:       "key_" + hostID,
			PublicKey:   "pub_" + hostID,
			DisplayName: "Host " + hostID,
			SecretHash:  "hash_" + id,
			CreatedAt:   expiresAt.Add(-5 * time.Minute),
			ExpiresAt:   expiresAt,
		}
		if err := pStore.CreatePairing(ctx, p); err != nil {
			t.Fatalf("create %s: %v", id, err)
		}
		return p
	}

	// 1. Old expired unclaimed pairing -> should be deleted.
	pOld := create("pair_gc_old", "host_gc_old", cutoff.Add(-10*time.Minute))
	// 2. Old expired CLAIMED pairing -> must be preserved.
	pClaimed := create("pair_gc_claimed", "host_gc_claimed", cutoff.Add(-10*time.Minute))
	if _, err := pStore.ClaimPairing(ctx, pClaimed.ID, pClaimed.SecretHash, pClaimed.ExpiresAt.Add(-time.Minute)); err != nil {
		t.Fatalf("claim pClaimed: %v", err)
	}
	// 3. Sub-second AFTER cutoff (12:00:00.5Z vs 12:00:00Z) -> must NOT be deleted!
	pAfterSubsec := create("pair_gc_subsec", "host_gc_subsec", cutoff.Add(500*time.Millisecond))
	// 4. Future active pairing -> must NOT be deleted.
	pActive := create("pair_gc_active", "host_gc_active", cutoff.Add(5*time.Minute))

	deleted, err := pStore.DeleteExpiredUnclaimedPairings(ctx, cutoff)
	if err != nil {
		t.Fatalf("DeleteExpiredUnclaimedPairings: %v", err)
	}
	if deleted != 1 {
		t.Fatalf("expected 1 deleted pairing, got %d", deleted)
	}

	if _, err := pStore.GetPairing(ctx, pOld.ID); !errors.Is(err, ErrPairingNotFound) {
		t.Fatalf("expected old unclaimed pairing to be deleted, got err=%v", err)
	}
	for _, keepID := range []string{pClaimed.ID, pAfterSubsec.ID, pActive.ID} {
		if _, err := pStore.GetPairing(ctx, keepID); err != nil {
			t.Fatalf("expected pairing %s to be preserved, got err=%v", keepID, err)
		}
	}
}

func TestPairingStore_UpdateHostDisplayName(t *testing.T) {
	_, pStore, cleanup := setupTestPairingStore(t)
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	p := &Pairing{
		ID:          "pair_rename_01",
		HostID:      "host_rename_01",
		KeyID:       "key_rename_01",
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Original Mac",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, p); err != nil {
		t.Fatalf("CreatePairing: %v", err)
	}
	claimed, err := pStore.ClaimPairingForOwner(ctx, p.ID, p.SecretHash, "owner_rename", now)
	if err != nil {
		t.Fatalf("ClaimPairingForOwner: %v", err)
	}

	// Reject empty and oversized display names.
	if err := pStore.UpdateHostDisplayName(ctx, claimed.ID, "   ", claimed.BindingEpoch); err == nil {
		t.Fatal("expected error for blank displayName")
	}
	if err := pStore.UpdateHostDisplayName(ctx, claimed.ID, "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", claimed.BindingEpoch); err == nil {
		t.Fatal("expected error for oversized displayName")
	}

	// Stale bindingEpoch must not update the stored name.
	if err := pStore.UpdateHostDisplayName(ctx, claimed.ID, "Stale Epoch Mac", claimed.BindingEpoch+1); err != nil {
		t.Fatalf("stale epoch UpdateHostDisplayName: %v", err)
	}
	got, err := pStore.GetHost(ctx, claimed.ID)
	if err != nil {
		t.Fatalf("GetHost: %v", err)
	}
	if got.DisplayName != "Original Mac" {
		t.Fatalf("stale epoch overwrote displayName to %q", got.DisplayName)
	}

	// Matching bindingEpoch updates both GetHost and ListOwnedHosts.
	if err := pStore.UpdateHostDisplayName(ctx, claimed.ID, "  mac-book-dev  ", claimed.BindingEpoch); err != nil {
		t.Fatalf("UpdateHostDisplayName: %v", err)
	}
	got, err = pStore.GetHost(ctx, claimed.ID)
	if err != nil {
		t.Fatalf("GetHost: %v", err)
	}
	if got.DisplayName != "mac-book-dev" {
		t.Fatalf("expected updated displayName mac-book-dev, got %q", got.DisplayName)
	}
	owned, err := pStore.ListOwnedHosts(ctx, "owner_rename")
	if err != nil || len(owned) != 1 || owned[0].DisplayName != "mac-book-dev" {
		t.Fatalf("unexpected ListOwnedHosts after rename: err=%v, owned=%+v", err, owned)
	}

	// Revoked host must not update.
	if err := pStore.RevokeHostForOwner(ctx, claimed.ID, "owner_rename", now.Add(time.Minute)); err != nil {
		t.Fatalf("RevokeHostForOwner: %v", err)
	}
	if err := pStore.UpdateHostDisplayName(ctx, claimed.ID, "After Revoke", claimed.BindingEpoch); err != nil {
		t.Fatalf("revoked UpdateHostDisplayName: %v", err)
	}
	got, err = pStore.GetHost(ctx, claimed.ID)
	if err != nil {
		t.Fatalf("GetHost: %v", err)
	}
	if got.DisplayName != "mac-book-dev" {
		t.Fatalf("revoked host overwrote displayName to %q", got.DisplayName)
	}
}
