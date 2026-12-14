package httpapi

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

type pairingFixtureData struct {
	HostID        string `json:"hostId"`
	KeyID         string `json:"keyId"`
	PublicKey     string `json:"publicKey"`
	Secret        string `json:"secret"`
	SecretHash    string `json:"secretHash"`
	CanonicalUtf8 string `json:"canonicalUtf8"`
	Proof         string `json:"proof"`
}

func loadPairingFixture(t *testing.T) pairingFixtureData {
	t.Helper()
	candidates := []string{
		filepath.Join("..", "..", "..", "..", "protocol", "remote", "v1", "fixtures", "signing", "pairing-start-canonical.json"),
		filepath.Join("..", "..", "..", "protocol", "remote", "v1", "fixtures", "signing", "pairing-start-canonical.json"),
		filepath.Join("protocol", "remote", "v1", "fixtures", "signing", "pairing-start-canonical.json"),
	}

	for _, c := range candidates {
		if data, err := os.ReadFile(c); err == nil {
			var f pairingFixtureData
			if err := json.Unmarshal(data, &f); err == nil {
				return f
			}
		}
	}
	t.Fatal("could not find pairing-start-canonical.json fixture")
	return pairingFixtureData{}
}

func setupTestPairingServerWithLogCapture(t *testing.T, devMode bool) (*Server, *store.DB, *bytes.Buffer, func()) {
	t.Helper()
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open in-memory db: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := store.RunMigrations(ctx, db.DB); err != nil {
		_ = db.Close()
		t.Fatalf("failed to run migrations: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.PairingTTL = 5 * time.Minute
	cfg.TokenHashPepper = "test_pepper_12345"
	if devMode {
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = "test_admin_token_abcdef1234567890"
		cfg.DevAuthHostToken = "test_host_token_abcdef1234567890"
	} else {
		cfg.WeChatAppID = testAppID
		cfg.WeChatAppSecret = testAppSecret
		cfg.AdminOpenID = testAdminOpenID
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	srv := NewServer(cfg, db, logger)

	cleanup := func() {
		_ = db.Close()
	}
	return srv, db, &logBuf, cleanup
}

func setupTestPairingServer(t *testing.T, devMode bool) (*Server, *store.DB, func()) {
	srv, db, _, cleanup := setupTestPairingServerWithLogCapture(t, devMode)
	return srv, db, cleanup
}

func TestPairingHTTP_Start_StoreUnavailableFailsClosed(t *testing.T) {
	fixture := loadPairingFixture(t)
	cfg := config.DefaultConfig()
	logger := slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))
	srv := NewServer(cfg, nil, logger)
	body, err := json.Marshal(protocol.PairingStartRequest{
		HostID: fixture.HostID, KeyID: fixture.KeyID, PublicKey: fixture.PublicKey,
		DisplayName: "Fixture Host", SecretHash: fixture.SecretHash, Proof: fixture.Proof,
	})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for unavailable pairing store, got %d", w.Code)
	}
	var response map[string]json.RawMessage
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("invalid error response: %v", err)
	}
	if _, ok := response["pairingId"]; ok {
		t.Fatal("unpersisted pairing ID returned")
	}
	if _, ok := response["secret"]; ok {
		t.Fatal("pairing secret returned")
	}
	var structured protocol.StructuredError
	if err := json.Unmarshal(w.Body.Bytes(), &structured); err != nil || structured.Code != protocol.ErrCodeInternalError {
		t.Fatalf("expected structured internal error, got %q: %v", structured.Code, err)
	}
}

func TestPairingHTTP_CancelAndAdminRevoke(t *testing.T) {
	srv, _, cleanup := setupTestPairingServer(t, true)
	defer cleanup()
	fixture := loadPairingFixture(t)
	ctx := context.Background()
	now := time.Now().UTC()
	pairing := &store.Pairing{ID: "pair_fixture_001", HostID: fixture.HostID, KeyID: fixture.KeyID, PublicKey: fixture.PublicKey, DisplayName: "Fixture Host", SecretHash: fixture.SecretHash, CreatedAt: now, ExpiresAt: now.Add(time.Minute)}
	if err := srv.PairingStore().CreatePairing(ctx, pairing); err != nil {
		t.Fatal(err)
	}
	cancel := protocol.PairingCancelRequest{HostID: fixture.HostID, PairingID: pairing.ID, SecretHash: fixture.SecretHash, Proof: "LK_Uu95DR4gIdIgR1Dj4PB37gfap_2J0v_xbsBOyGBzV4FrLIzePO2ALh4meiU1jWSSXblIlRKLUQS380i0YAg"}
	post := func(path string, body any, token string) *httptest.ResponseRecorder {
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, req)
		return w
	}
	for i := 0; i < 2; i++ {
		if w := post("/v1/pairings/cancel", cancel, ""); w.Code != http.StatusOK {
			t.Fatalf("cancel attempt %d: %d %s", i, w.Code, w.Body.String())
		}
	}
	if _, err := srv.PairingStore().ClaimPairing(ctx, pairing.ID, fixture.SecretHash, now); err != store.ErrPairingNotFound {
		t.Fatalf("cancelled pairing claim: %v", err)
	}
	cancel.PairingID = "pair_missing"
	if w := post("/v1/pairings/cancel", cancel, ""); w.Code != http.StatusNotFound {
		t.Fatalf("missing cancel: %d", w.Code)
	}
	bound := &store.Pairing{ID: "pair_bound_001", HostID: "host_bound_001", KeyID: fixture.KeyID, PublicKey: fixture.PublicKey, DisplayName: "Bound Host", SecretHash: fixture.SecretHash, CreatedAt: now, ExpiresAt: now.Add(time.Minute)}
	if err := srv.PairingStore().CreatePairing(ctx, bound); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.PairingStore().ClaimPairing(ctx, bound.ID, bound.SecretHash, now); err != nil {
		t.Fatal(err)
	}
	request := protocol.HostRevokeRequest{HostID: bound.HostID}
	if w := post("/v1/hosts/revoke", request, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("revoke without admin: %d", w.Code)
	}
	if w := post("/v1/hosts/revoke", request, "test_admin_token_abcdef1234567890"); w.Code != http.StatusOK {
		t.Fatalf("authorized revoke: %d %s", w.Code, w.Body.String())
	}
	if active, err := srv.PairingStore().IsHostActive(ctx, bound.HostID); err != nil || active {
		t.Fatalf("revoked host active: %t %v", active, err)
	}
}

func TestPairingHTTP_StartAndClaim_Flow(t *testing.T) {
	srv, db, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	fixture := loadPairingFixture(t)

	// 1. POST /v1/pairings/start with fixture
	startReqBody := protocol.PairingStartRequest{
		HostID:      fixture.HostID,
		KeyID:       fixture.KeyID,
		PublicKey:   fixture.PublicKey,
		DisplayName: "Fixture Host Mac",
		SecretHash:  fixture.SecretHash,
		Proof:       fixture.Proof,
	}
	startReqJSON, _ := json.Marshal(startReqBody)

	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(startReqJSON))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 OK from start, got %d: %s", w.Code, w.Body.String())
	}

	var startResp protocol.PairingStartResponse
	if err := json.Unmarshal(w.Body.Bytes(), &startResp); err != nil {
		t.Fatalf("failed to unmarshal start response: %v", err)
	}
	if err := startResp.Validate(); err != nil {
		t.Fatalf("start response failed schema validation: %v", err)
	}
	if !strings.HasPrefix(startResp.PairingID, "pair_") {
		t.Errorf("expected pairingId with prefix pair_, got %s", startResp.PairingID)
	}

	// 2. POST /v1/pairings/claim with dev admin token
	claimReqBody := protocol.PairingClaimRequest{
		PairingID: startResp.PairingID,
		Secret:    fixture.Secret,
	}
	claimReqJSON, _ := json.Marshal(claimReqBody)

	claimReq := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(claimReqJSON))
	claimReq.Header.Set("Content-Type", "application/json")
	claimReq.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
	claimW := httptest.NewRecorder()

	srv.Handler().ServeHTTP(claimW, claimReq)

	if claimW.Code != http.StatusOK {
		t.Fatalf("expected 200 OK from claim, got %d: %s", claimW.Code, claimW.Body.String())
	}

	var claimResp protocol.PairingClaimResponse
	if err := json.Unmarshal(claimW.Body.Bytes(), &claimResp); err != nil {
		t.Fatalf("failed to unmarshal claim response: %v", err)
	}
	if err := claimResp.Validate(); err != nil {
		t.Fatalf("claim response failed schema validation: %v", err)
	}
	if claimResp.HostID != fixture.HostID || claimResp.KeyID != fixture.KeyID || claimResp.DisplayName != "Fixture Host Mac" {
		t.Errorf("claim response fields mismatch: %+v", claimResp)
	}

	// 3. Verify SQLite metadata persistence and data boundary:
	// - host row created in hosts table
	// - pairings row has secret_hash and claimed_at set
	// - NO secret plaintext stored in DB
	ctx := context.Background()
	var (
		storedHostID    string
		storedPublicKey string
		storedPairedAt  string
		storedKeyID     string
	)
	err := db.DB.QueryRowContext(ctx, "SELECT id, key_id, public_key, paired_at FROM hosts WHERE id = ?", fixture.HostID).
		Scan(&storedHostID, &storedKeyID, &storedPublicKey, &storedPairedAt)
	if err != nil {
		t.Fatalf("failed to query host from db: %v", err)
	}
	if storedHostID != fixture.HostID || storedKeyID != fixture.KeyID || storedPublicKey != fixture.PublicKey {
		t.Errorf("stored host mismatch: id=%s key_id=%s pubkey=%s", storedHostID, storedKeyID, storedPublicKey)
	}

	var (
		storedPairingHostID string
		storedSecretHash    string
		storedClaimedAt     string
	)
	err = db.DB.QueryRowContext(ctx, "SELECT host_id, secret_hash, claimed_at FROM pairings WHERE id = ?", startResp.PairingID).
		Scan(&storedPairingHostID, &storedSecretHash, &storedClaimedAt)
	if err != nil {
		t.Fatalf("failed to query pairing from db: %v", err)
	}
	if storedPairingHostID != fixture.HostID || storedSecretHash != fixture.SecretHash {
		t.Errorf("stored pairing mismatch: host_id=%s secret_hash=%s", storedPairingHostID, storedSecretHash)
	}
	if storedClaimedAt == "" {
		t.Errorf("expected pairing to have claimed_at recorded")
	}

	// 4. Strict DB content check: ensure plaintext secret does NOT appear anywhere in the database file
	var totalOccurrences int
	rows, err := db.DB.QueryContext(ctx, `SELECT COUNT(*) FROM pairings WHERE secret_hash = ?`, fixture.Secret)
	if err == nil {
		_ = rows.Scan(&totalOccurrences)
		rows.Close()
	}
	if totalOccurrences > 0 {
		t.Fatalf("SECURITY VIOLATION: plaintext secret found in database!")
	}
}

func TestPairingHTTP_Start_InvalidProof(t *testing.T) {
	srv, _, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	fixture := loadPairingFixture(t)

	// Tamper with the proof
	startReqBody := protocol.PairingStartRequest{
		HostID:      fixture.HostID,
		KeyID:       fixture.KeyID,
		PublicKey:   fixture.PublicKey,
		DisplayName: "Fixture Host Mac",
		SecretHash:  fixture.SecretHash,
		Proof:       "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", // invalid signature
	}
	startReqJSON, _ := json.Marshal(startReqBody)

	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(startReqJSON))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 Unauthorized for invalid proof, got %d: %s", w.Code, w.Body.String())
	}

	var errResp protocol.StructuredError
	if err := json.Unmarshal(w.Body.Bytes(), &errResp); err != nil {
		t.Fatalf("failed to unmarshal structured error: %v", err)
	}
	if errResp.Code != protocol.ErrCodeUnauthorized {
		t.Errorf("expected error code %s, got %s", protocol.ErrCodeUnauthorized, errResp.Code)
	}
}

func TestPairingHTTP_Start_PlaintextSecretRejected(t *testing.T) {
	srv, _, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	fixture := loadPairingFixture(t)

	// Request with prohibited secret field
	payload := map[string]interface{}{
		"hostId":      fixture.HostID,
		"keyId":       fixture.KeyID,
		"publicKey":   fixture.PublicKey,
		"displayName": "Fixture Mac",
		"secretHash":  fixture.SecretHash,
		"proof":       fixture.Proof,
		"secret":      fixture.Secret, // Forbidden unknown field
	}
	payloadJSON, _ := json.Marshal(payload)

	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(payloadJSON))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()

	srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 Bad Request for unknown field 'secret', got %d: %s", w.Code, w.Body.String())
	}
}

func TestPairingHTTP_Claim_Unauthorized(t *testing.T) {
	srv, _, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	claimReqBody := protocol.PairingClaimRequest{
		PairingID: "pair_123",
		Secret:    "cGFpcmluZy1zZWNyZXQtZml4dHVyZS1ieXRlcy0zMiE",
	}
	claimReqJSON, _ := json.Marshal(claimReqBody)

	// 1. Missing Authorization header
	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(claimReqJSON))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 Unauthorized for missing token, got %d", w.Code)
	}

	// 2. Invalid Authorization header
	req = httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(claimReqJSON))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer invalid_opaque_token_too_short")
	w = httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 Unauthorized for invalid token, got %d", w.Code)
	}
}

func TestPairingHTTP_Claim_RealSessionAuth(t *testing.T) {
	srv, _, logBuf, cleanup := setupTestPairingServerWithLogCapture(t, false) // Non-dev mode: requires real session in SQLite
	defer cleanup()

	ctx := context.Background()
	now := time.Now().UTC()

	// Seed a real admin session
	accessToken := "admin_access_token_real_12345678901234567890"
	pepper := "test_pepper_12345"
	tokenHash := auth.HashToken(accessToken, pepper)
	refreshHash := auth.HashToken("refresh_token_real_12345678901234567890", pepper)

	sess := &store.AdminSession{
		ID:               "admin_sess_real_1",
		AdminSubject:     auth.ComputeAdminSubject(srv.cfg.WeChatAppID, srv.cfg.AdminOpenID),
		TokenHash:        tokenHash,
		RefreshHash:      refreshHash,
		TokenFamilyID:    "family_1",
		DeviceLabel:      "Admin iPhone",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(24 * time.Hour),
		RefreshExpiresAt: now.Add(30 * 24 * time.Hour),
	}
	if err := srv.SessionStore().CreateSession(ctx, sess); err != nil {
		t.Fatalf("failed to seed admin session: %v", err)
	}

	fixture := loadPairingFixture(t)

	// Start pairing
	startReqBody := protocol.PairingStartRequest{
		HostID:      fixture.HostID,
		KeyID:       fixture.KeyID,
		PublicKey:   fixture.PublicKey,
		DisplayName: "Fixture Host",
		SecretHash:  fixture.SecretHash,
		Proof:       fixture.Proof,
	}
	startReqJSON, _ := json.Marshal(startReqBody)
	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(startReqJSON))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200 OK from start, got %d: %s", w.Code, w.Body.String())
	}
	var startResp protocol.PairingStartResponse
	_ = json.Unmarshal(w.Body.Bytes(), &startResp)

	// Claim pairing using real session token
	claimReqBody := protocol.PairingClaimRequest{
		PairingID: startResp.PairingID,
		Secret:    fixture.Secret,
	}
	claimReqJSON, _ := json.Marshal(claimReqBody)
	claimReq := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(claimReqJSON))
	claimReq.Header.Set("Content-Type", "application/json")
	claimReq.Header.Set("Authorization", "Bearer "+accessToken)
	claimW := httptest.NewRecorder()
	srv.Handler().ServeHTTP(claimW, claimReq)

	if claimW.Code != http.StatusOK {
		t.Fatalf("expected 200 OK from claim with real session, got %d: %s", claimW.Code, claimW.Body.String())
	}

	// Verify structured audit event logged without token or secret plaintext
	logs := logBuf.String()
	if !strings.Contains(logs, `"action":"pairing_claim"`) {
		t.Errorf("expected audit log to record pairing_claim action")
	}
	if !strings.Contains(logs, `"actor_id":"admin_sess_real_1"`) {
		t.Errorf("expected audit log to record admin session id")
	}
	if strings.Contains(logs, accessToken) {
		t.Errorf("SECURITY VIOLATION: plaintext access token leaked in logs!")
	}
	if strings.Contains(logs, fixture.Secret) {
		t.Errorf("SECURITY VIOLATION: plaintext pairing secret leaked in logs!")
	}
}

func TestPairingHTTP_Claim_DuplicateAndWrongSecret(t *testing.T) {
	srv, _, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	fixture := loadPairingFixture(t)

	// Start pairing
	startReqBody := protocol.PairingStartRequest{
		HostID:      fixture.HostID,
		KeyID:       fixture.KeyID,
		PublicKey:   fixture.PublicKey,
		DisplayName: "Fixture Host",
		SecretHash:  fixture.SecretHash,
		Proof:       fixture.Proof,
	}
	startReqJSON, _ := json.Marshal(startReqBody)
	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(startReqJSON))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)
	var startResp protocol.PairingStartResponse
	_ = json.Unmarshal(w.Body.Bytes(), &startResp)

	// 1. Claim with wrong secret -> 401 Unauthorized
	wrongSecretBody := protocol.PairingClaimRequest{
		PairingID: startResp.PairingID,
		Secret:    "wrong_secret_11111111111111111111111111111111", // valid format, wrong value
	}
	wrongSecretJSON, _ := json.Marshal(wrongSecretBody)
	claimReq := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(wrongSecretJSON))
	claimReq.Header.Set("Content-Type", "application/json")
	claimReq.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
	claimW := httptest.NewRecorder()
	srv.Handler().ServeHTTP(claimW, claimReq)

	if claimW.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 Unauthorized for wrong secret, got %d: %s", claimW.Code, claimW.Body.String())
	}

	// 2. Claim with correct secret -> 200 OK
	correctSecretBody := protocol.PairingClaimRequest{
		PairingID: startResp.PairingID,
		Secret:    fixture.Secret,
	}
	correctSecretJSON, _ := json.Marshal(correctSecretBody)
	claimReq2 := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(correctSecretJSON))
	claimReq2.Header.Set("Content-Type", "application/json")
	claimReq2.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
	claimW2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(claimW2, claimReq2)

	if claimW2.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for correct secret, got %d: %s", claimW2.Code, claimW2.Body.String())
	}

	// 3. Duplicate claim -> 409 Conflict
	claimReq3 := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(correctSecretJSON))
	claimReq3.Header.Set("Content-Type", "application/json")
	claimReq3.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
	claimW3 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(claimW3, claimReq3)

	if claimW3.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for duplicate claim, got %d: %s", claimW3.Code, claimW3.Body.String())
	}
}

func TestPairingHTTP_Claim_Concurrent(t *testing.T) {
	srv, _, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	fixture := loadPairingFixture(t)

	// Start pairing
	startReqBody := protocol.PairingStartRequest{
		HostID:      fixture.HostID,
		KeyID:       fixture.KeyID,
		PublicKey:   fixture.PublicKey,
		DisplayName: "Fixture Host",
		SecretHash:  fixture.SecretHash,
		Proof:       fixture.Proof,
	}
	startReqJSON, _ := json.Marshal(startReqBody)
	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(startReqJSON))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)
	var startResp protocol.PairingStartResponse
	_ = json.Unmarshal(w.Body.Bytes(), &startResp)

	// Launch 10 concurrent claim HTTP requests
	const concurrency = 10
	var successCount int32
	var conflictCount int32
	var wg sync.WaitGroup

	claimBody := protocol.PairingClaimRequest{
		PairingID: startResp.PairingID,
		Secret:    fixture.Secret,
	}
	claimJSON, _ := json.Marshal(claimBody)

	for i := 0; i < concurrency; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			claimReq := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(claimJSON))
			claimReq.Header.Set("Content-Type", "application/json")
			claimReq.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
			rec := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rec, claimReq)

			if rec.Code == http.StatusOK {
				atomic.AddInt32(&successCount, 1)
			} else if rec.Code == http.StatusConflict {
				atomic.AddInt32(&conflictCount, 1)
			}
		}()
	}

	wg.Wait()

	if successCount != 1 {
		t.Fatalf("expected exactly 1 success out of %d concurrent claims, got %d", concurrency, successCount)
	}
	if conflictCount != concurrency-1 {
		t.Fatalf("expected %d conflict responses, got %d", concurrency-1, conflictCount)
	}
}

func TestPairingHTTP_DisplayCodeNotAcceptedOnClaim(t *testing.T) {
	srv, _, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	// Claim body attempting to send displayCode or code instead of secret
	payload := map[string]interface{}{
		"pairingId":   "pair_fixture_001",
		"displayCode": "AB12CD34",
	}
	payloadJSON, _ := json.Marshal(payload)

	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(payloadJSON))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
	w := httptest.NewRecorder()

	srv.Handler().ServeHTTP(w, req)

	// Must be rejected with 400 Bad Request
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 Bad Request when displayCode sent on claim, got %d: %s", w.Code, w.Body.String())
	}
}

type exactBoundaryPairingStore struct {
	store.PairingStore
	offset time.Duration
}

func (s *exactBoundaryPairingStore) ClaimPairing(ctx context.Context, pairingID string, secretHash string, _ time.Time) (*store.Host, error) {
	p, err := s.PairingStore.GetPairing(ctx, pairingID)
	if err != nil {
		return nil, err
	}
	return s.PairingStore.ClaimPairing(ctx, pairingID, secretHash, p.ExpiresAt.Add(s.offset))
}

func TestPairingHTTP_Claim_ExactExpirationBoundary(t *testing.T) {
	srv, db, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	fixture := loadPairingFixture(t)

	startPairing := func(suffix string) string {
		startReqBody := protocol.PairingStartRequest{
			HostID:      fixture.HostID + "_" + suffix,
			KeyID:       fixture.KeyID + "_" + suffix,
			PublicKey:   fixture.PublicKey,
			DisplayName: "Exact Boundary Host " + suffix,
			SecretHash:  fixture.SecretHash,
			Proof:       fixture.Proof,
		}
		// Re-sign proof for unique hostId
		canonical := protocol.BuildPairingStartCanonicalPayload(startReqBody.HostID, startReqBody.KeyID, startReqBody.PublicKey, startReqBody.SecretHash)
		// For tests using fixture, if we modify hostId we need valid proof. Instead, generate fresh keypair:
		pubKey, privKey, err := protocol.GenerateEd25519KeyPair()
		if err != nil {
			t.Fatalf("failed to generate key pair: %v", err)
		}
		startReqBody.PublicKey = pubKey
		canonical = protocol.BuildPairingStartCanonicalPayload(startReqBody.HostID, startReqBody.KeyID, startReqBody.PublicKey, startReqBody.SecretHash)
		proof, err := protocol.SignCanonicalPayload(privKey, canonical)
		if err != nil {
			t.Fatalf("failed to sign proof: %v", err)
		}
		startReqBody.Proof = proof

		startReqJSON, _ := json.Marshal(startReqBody)
		req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(startReqJSON))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("start pairing failed: %d: %s", w.Code, w.Body.String())
		}
		var startResp protocol.PairingStartResponse
		_ = json.Unmarshal(w.Body.Bytes(), &startResp)
		return startResp.PairingID
	}

	rawStore := store.NewPairingStore(db.DB)
	sessionStore := store.NewSessionStore(db.DB)
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	auditLogger := audit.NewLogger(logger)

	// 1. Claim at EXACT expiration boundary: now == expiresAt (offset = 0)
	// Frozen HTTP runtime contract maps logical expiry to not_found.
	pairingID1 := startPairing("exact_exp")
	exactBoundaryStore := &exactBoundaryPairingStore{PairingStore: rawStore, offset: 0}
	exactBoundaryHandler := PairingClaimHandler(exactBoundaryStore, sessionStore, srv.cfg, logger, auditLogger)

	claimReqBody := protocol.PairingClaimRequest{
		PairingID: pairingID1,
		Secret:    fixture.Secret,
	}
	claimReqJSON, _ := json.Marshal(claimReqBody)
	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(claimReqJSON))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
	w := httptest.NewRecorder()

	exactBoundaryHandler.ServeHTTP(w, req)

	if w.Code != http.StatusNotFound {
		t.Fatalf("expected 404 Not Found for exact expiration point, got %d: %s", w.Code, w.Body.String())
	}
	var errResp protocol.StructuredError
	if err := json.Unmarshal(w.Body.Bytes(), &errResp); err != nil {
		t.Fatalf("failed to unmarshal structured error: %v", err)
	}
	if errResp.Code != protocol.ErrCodeNotFound {
		t.Errorf("expected error code %s, got %s", protocol.ErrCodeNotFound, errResp.Code)
	}

	// Verify DB state: pairing must NOT be claimed
	ctx := context.Background()
	p, err := rawStore.GetPairing(ctx, pairingID1)
	if err != nil {
		t.Fatalf("GetPairing failed: %v", err)
	}
	if p.ClaimedAt != nil {
		t.Fatalf("pairing must remain unclaimed when claim at exact expiration fails")
	}

	// 2. Claim just before expiration boundary: now < expiresAt (offset = -1ms)
	// Must succeed with 200 OK
	pairingID2 := startPairing("just_before")
	justBeforeStore := &exactBoundaryPairingStore{PairingStore: rawStore, offset: -1 * time.Millisecond}
	justBeforeHandler := PairingClaimHandler(justBeforeStore, sessionStore, srv.cfg, logger, auditLogger)

	claimReqBody2 := protocol.PairingClaimRequest{
		PairingID: pairingID2,
		Secret:    fixture.Secret,
	}
	claimReqJSON2, _ := json.Marshal(claimReqBody2)
	req2 := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(claimReqJSON2))
	req2.Header.Set("Content-Type", "application/json")
	req2.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
	w2 := httptest.NewRecorder()

	justBeforeHandler.ServeHTTP(w2, req2)

	if w2.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for claim just before expiresAt, got %d: %s", w2.Code, w2.Body.String())
	}
	var claimResp protocol.PairingClaimResponse
	if err := json.Unmarshal(w2.Body.Bytes(), &claimResp); err != nil {
		t.Fatalf("failed to unmarshal claim response: %v", err)
	}
	if claimResp.HostID != fixture.HostID+"_just_before" {
		t.Errorf("expected host ID %s, got %s", fixture.HostID+"_just_before", claimResp.HostID)
	}
}

func TestPairingHTTP_Claim_CorruptedExpiresAt(t *testing.T) {
	srv, db, _, cleanup := setupTestPairingServerWithLogCapture(t, true)
	defer cleanup()

	fixture := loadPairingFixture(t)

	// Start a pairing
	startReqBody := protocol.PairingStartRequest{
		HostID:      fixture.HostID,
		KeyID:       fixture.KeyID,
		PublicKey:   fixture.PublicKey,
		DisplayName: "Fixture Host Mac",
		SecretHash:  fixture.SecretHash,
		Proof:       fixture.Proof,
	}
	startReqJSON, _ := json.Marshal(startReqBody)
	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(startReqJSON))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("start pairing failed: %d: %s", w.Code, w.Body.String())
	}
	var startResp protocol.PairingStartResponse
	_ = json.Unmarshal(w.Body.Bytes(), &startResp)

	// Corrupt expires_at in the database
	ctx := context.Background()
	if _, err := db.DB.ExecContext(ctx, "UPDATE pairings SET expires_at = 'not-a-valid-timestamp' WHERE id = ?", startResp.PairingID); err != nil {
		t.Fatalf("failed to corrupt expires_at in db: %v", err)
	}

	// Claim pairing via HTTP
	claimReqBody := protocol.PairingClaimRequest{
		PairingID: startResp.PairingID,
		Secret:    fixture.Secret,
	}
	claimReqJSON, _ := json.Marshal(claimReqBody)
	claimReq := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(claimReqJSON))
	claimReq.Header.Set("Content-Type", "application/json")
	claimReq.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
	claimW := httptest.NewRecorder()
	srv.Handler().ServeHTTP(claimW, claimReq)

	// Must fail closed with 500 Internal Server Error (ErrCodeInternalError)
	if claimW.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 Internal Server Error for corrupted expires_at, got %d: %s", claimW.Code, claimW.Body.String())
	}
	var errResp protocol.StructuredError
	if err := json.Unmarshal(claimW.Body.Bytes(), &errResp); err != nil {
		t.Fatalf("failed to unmarshal structured error: %v", err)
	}
	if errResp.Code != protocol.ErrCodeInternalError {
		t.Errorf("expected error code %s, got %s", protocol.ErrCodeInternalError, errResp.Code)
	}

	// Verify pairing was NOT marked claimed
	var claimedAtStr sql.NullString
	if err := db.DB.QueryRowContext(ctx, "SELECT claimed_at FROM pairings WHERE id = ?", startResp.PairingID).Scan(&claimedAtStr); err != nil {
		t.Fatalf("failed to query claimed_at: %v", err)
	}
	if claimedAtStr.Valid {
		t.Fatalf("SECURITY VIOLATION: pairing claimed_at was set despite corrupt timestamp!")
	}

	// Verify host was NOT registered
	var hostCount int
	if err := db.DB.QueryRowContext(ctx, "SELECT COUNT(*) FROM hosts WHERE id = ?", fixture.HostID).Scan(&hostCount); err != nil {
		t.Fatalf("failed to count hosts: %v", err)
	}
	if hostCount != 0 {
		t.Fatalf("SECURITY VIOLATION: host row was inserted despite corrupt timestamp!")
	}
}

func TestPairingHTTP_Claim_PastExpiration(t *testing.T) {
	srv, db, _, cleanup := setupTestPairingServerWithLogCapture(t, true)
	defer cleanup()

	fixture := loadPairingFixture(t)

	// Start a pairing
	startReqBody := protocol.PairingStartRequest{
		HostID:      fixture.HostID,
		KeyID:       fixture.KeyID,
		PublicKey:   fixture.PublicKey,
		DisplayName: "Fixture Host Mac",
		SecretHash:  fixture.SecretHash,
		Proof:       fixture.Proof,
	}
	startReqJSON, _ := json.Marshal(startReqBody)
	req := httptest.NewRequest(http.MethodPost, "/v1/pairings/start", bytes.NewReader(startReqJSON))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("start pairing failed: %d: %s", w.Code, w.Body.String())
	}
	var startResp protocol.PairingStartResponse
	_ = json.Unmarshal(w.Body.Bytes(), &startResp)

	// Set expires_at in the past
	ctx := context.Background()
	pastTime := time.Now().UTC().Add(-10 * time.Minute).Format(time.RFC3339Nano)
	if _, err := db.DB.ExecContext(ctx, "UPDATE pairings SET expires_at = ? WHERE id = ?", pastTime, startResp.PairingID); err != nil {
		t.Fatalf("failed to update expires_at in db: %v", err)
	}

	// Claim pairing via HTTP
	claimReqBody := protocol.PairingClaimRequest{
		PairingID: startResp.PairingID,
		Secret:    fixture.Secret,
	}
	claimReqJSON, _ := json.Marshal(claimReqBody)
	claimReq := httptest.NewRequest(http.MethodPost, "/v1/pairings/claim", bytes.NewReader(claimReqJSON))
	claimReq.Header.Set("Content-Type", "application/json")
	claimReq.Header.Set("Authorization", "Bearer test_admin_token_abcdef1234567890")
	claimW := httptest.NewRecorder()
	srv.Handler().ServeHTTP(claimW, claimReq)

	// Frozen HTTP runtime contract maps logical expiry to not_found.
	if claimW.Code != http.StatusNotFound {
		t.Fatalf("expected 404 Not Found for expired pairing, got %d: %s", claimW.Code, claimW.Body.String())
	}
	var errResp protocol.StructuredError
	if err := json.Unmarshal(claimW.Body.Bytes(), &errResp); err != nil {
		t.Fatalf("failed to unmarshal structured error: %v", err)
	}
	if errResp.Code != protocol.ErrCodeNotFound {
		t.Errorf("expected error code %s, got %s", protocol.ErrCodeNotFound, errResp.Code)
	}

	// Verify pairing was NOT claimed
	var claimedAtStr sql.NullString
	if err := db.DB.QueryRowContext(ctx, "SELECT claimed_at FROM pairings WHERE id = ?", startResp.PairingID).Scan(&claimedAtStr); err != nil {
		t.Fatalf("failed to query claimed_at: %v", err)
	}
	if claimedAtStr.Valid {
		t.Fatalf("pairing must remain unclaimed")
	}
}

func TestPairingHTTP_CancelClaimExpiry_RuntimeContract(t *testing.T) {
	srv, db, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	fixture := loadPairingFixture(t)
	ctx := context.Background()

	postJSON := func(path string, body any, token string) *httptest.ResponseRecorder {
		t.Helper()
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, req)
		return w
	}

	assertErrorCode := func(t *testing.T, w *httptest.ResponseRecorder, wantStatus int, wantCode string) {
		t.Helper()
		if w.Code != wantStatus {
			t.Fatalf("expected HTTP %d, got %d: %s", wantStatus, w.Code, w.Body.String())
		}
		var errResp protocol.StructuredError
		if err := json.Unmarshal(w.Body.Bytes(), &errResp); err != nil {
			t.Fatalf("failed to unmarshal structured error: %v", err)
		}
		if errResp.Code != wantCode {
			t.Fatalf("expected error code %q, got %q", wantCode, errResp.Code)
		}
		if errResp.Code == protocol.ErrCodeRequestExpired {
			t.Fatalf("forbidden error code %q returned for pairing HTTP", protocol.ErrCodeRequestExpired)
		}
		if errResp.Retryable {
			t.Fatalf("expected retryable=false for %q", errResp.Code)
		}
	}

	seedAndSign := func(pairingID, hostID, keyID string, expiresAt time.Time) (cancelReq protocol.PairingCancelRequest, claimReq protocol.PairingClaimRequest) {
		t.Helper()
		pubKey, privKey, err := protocol.GenerateEd25519KeyPair()
		if err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC()
		if err := srv.PairingStore().CreatePairing(ctx, &store.Pairing{
			ID: pairingID, HostID: hostID, KeyID: keyID,
			PublicKey: pubKey, DisplayName: "Runtime Contract Host",
			SecretHash: fixture.SecretHash, CreatedAt: now, ExpiresAt: expiresAt,
		}); err != nil {
			t.Fatal(err)
		}
		cancelCanonical := protocol.BuildPairingCancelCanonicalPayload(hostID, pairingID, fixture.SecretHash)
		proof, err := protocol.SignCanonicalPayload(privKey, cancelCanonical)
		if err != nil {
			t.Fatal(err)
		}
		return protocol.PairingCancelRequest{
			HostID: hostID, PairingID: pairingID, SecretHash: fixture.SecretHash, Proof: proof,
		}, protocol.PairingClaimRequest{
			PairingID: pairingID, Secret: fixture.Secret,
		}
	}

	adminToken := "test_admin_token_abcdef1234567890"

	t.Run("cancel_wins_then_claim_returns_not_found", func(t *testing.T) {
		cancelReq, claimReq := seedAndSign("pair_rt_cancel_1", "host_rt_cancel_1", "key_rt_1", time.Now().UTC().Add(5*time.Minute))
		wCancel := postJSON("/v1/pairings/cancel", cancelReq, "")
		if wCancel.Code != http.StatusOK {
			t.Fatalf("expected 200 on cancel, got %d: %s", wCancel.Code, wCancel.Body.String())
		}
		var cancelResp protocol.PairingCancelResponse
		if err := json.Unmarshal(wCancel.Body.Bytes(), &cancelResp); err != nil || !cancelResp.Cancelled || cancelResp.PairingID != cancelReq.PairingID {
			t.Fatalf("unexpected cancel response: %+v, err=%v", cancelResp, err)
		}
		wClaim := postJSON("/v1/pairings/claim", claimReq, adminToken)
		assertErrorCode(t, wClaim, http.StatusNotFound, protocol.ErrCodeNotFound)
	})

	t.Run("claim_wins_then_cancel_returns_conflict", func(t *testing.T) {
		cancelReq, claimReq := seedAndSign("pair_rt_claim_1", "host_rt_claim_1", "key_rt_2", time.Now().UTC().Add(5*time.Minute))
		wClaim := postJSON("/v1/pairings/claim", claimReq, adminToken)
		if wClaim.Code != http.StatusOK {
			t.Fatalf("expected 200 on claim, got %d: %s", wClaim.Code, wClaim.Body.String())
		}
		wCancel := postJSON("/v1/pairings/cancel", cancelReq, "")
		assertErrorCode(t, wCancel, http.StatusConflict, protocol.ErrCodeConflict)
	})

	t.Run("expired_not_gc_cancel_returns_not_found", func(t *testing.T) {
		cancelReq, _ := seedAndSign("pair_rt_exp_cancel_1", "host_rt_exp_cancel_1", "key_rt_3", time.Now().UTC().Add(5*time.Minute))
		past := time.Now().UTC().Add(-1 * time.Second).Format(time.RFC3339Nano)
		if _, err := db.DB.ExecContext(ctx, "UPDATE pairings SET expires_at = ? WHERE id = ?", past, cancelReq.PairingID); err != nil {
			t.Fatal(err)
		}
		wCancel := postJSON("/v1/pairings/cancel", cancelReq, "")
		assertErrorCode(t, wCancel, http.StatusNotFound, protocol.ErrCodeNotFound)
	})
}

func TestPairingHTTP_RevokeHost_OldPairingInvalidated_RepeatPreservesNew_AndConcurrent(t *testing.T) {
	srv, db, cleanup := setupTestPairingServer(t, true)
	defer cleanup()

	ctx := context.Background()
	const adminToken = "test_admin_token_abcdef1234567890"
	const hostID = "host_http_revoke_tx_01"

	postJSON := func(path string, body any, token string) *httptest.ResponseRecorder {
		t.Helper()
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, req)
		return w
	}

	startPairing := func(keyID, secret string) (string, string) {
		t.Helper()
		pubKey, privKey, err := protocol.GenerateEd25519KeyPair()
		if err != nil {
			t.Fatal(err)
		}
		secretHash := protocol.ComputePairingSecretHash(secret)
		proof, err := protocol.SignCanonicalPayload(privKey, protocol.BuildPairingStartCanonicalPayload(hostID, keyID, pubKey, secretHash))
		if err != nil {
			t.Fatal(err)
		}
		w := postJSON("/v1/pairings/start", protocol.PairingStartRequest{
			HostID:      hostID,
			KeyID:       keyID,
			PublicKey:   pubKey,
			DisplayName: "HTTP Revoke Host",
			SecretHash:  secretHash,
			Proof:       proof,
		}, "")
		if w.Code != http.StatusOK {
			t.Fatalf("start pairing %s failed: %d %s", keyID, w.Code, w.Body.String())
		}
		var resp protocol.PairingStartResponse
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		return resp.PairingID, secret
	}

	// 1. Start two pairings before claiming; claim the second, leaving oldPairingID unclaimed.
	oldPairingID, oldSecret := startPairing("key_http_old_1", "cGFpcmluZy1zZWNyZXQtb2xkLTAwMDAwMDAwMDAwMDAx")
	activePairingID, activeSecret := startPairing("key_http_active_1", "cGFpcmluZy1zZWNyZXQtYWN0aXZlLTAwMDAwMDAwMDAx")

	wClaimActive := postJSON("/v1/pairings/claim", protocol.PairingClaimRequest{
		PairingID: activePairingID,
		Secret:    activeSecret,
	}, adminToken)
	if wClaimActive.Code != http.StatusOK {
		t.Fatalf("claim active pairing failed: %d %s", wClaimActive.Code, wClaimActive.Body.String())
	}

	// 2. Concurrent revoke requests on the active host must all succeed idempotently with 200.
	const concurrentRevokes = 8
	startCh := make(chan struct{})
	codes := make(chan int, concurrentRevokes)
	var wg sync.WaitGroup
	for i := 0; i < concurrentRevokes; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-startCh
			w := postJSON("/v1/hosts/revoke", protocol.HostRevokeRequest{HostID: hostID}, adminToken)
			codes <- w.Code
		}()
	}
	close(startCh)
	wg.Wait()
	close(codes)
	for code := range codes {
		if code != http.StatusOK {
			t.Fatalf("concurrent /v1/hosts/revoke returned status %d (expected 200)", code)
		}
	}

	// 3. Old unclaimed pairing must be invalidated and unclaimable (404 not_found).
	wClaimOld := postJSON("/v1/pairings/claim", protocol.PairingClaimRequest{
		PairingID: oldPairingID,
		Secret:    oldSecret,
	}, adminToken)
	if wClaimOld.Code != http.StatusNotFound {
		t.Fatalf("expected 404 claiming invalidated old pairing, got %d: %s", wClaimOld.Code, wClaimOld.Body.String())
	}

	// 4. Start a new pairing after revoke; revoked_at in SQLite must still be preserved.
	newPairingID, newSecret := startPairing("key_http_new_1", "cGFpcmluZy1zZWNyZXQtbmV3LTAwMDAwMDAwMDAwMDAx")
	var revokedAt sql.NullString
	if err := db.DB.QueryRowContext(ctx, `SELECT revoked_at FROM hosts WHERE id = ?`, hostID).Scan(&revokedAt); err != nil {
		t.Fatalf("query host revoked_at: %v", err)
	}
	if !revokedAt.Valid || revokedAt.String == "" {
		t.Fatal("revoked_at must remain set before post-revoke pairing is claimed")
	}

	// 5. Repeat revoke must succeed (200) and must NOT cancel the new post-revoke pairing.
	wRepeatRevoke := postJSON("/v1/hosts/revoke", protocol.HostRevokeRequest{HostID: hostID}, adminToken)
	if wRepeatRevoke.Code != http.StatusOK {
		t.Fatalf("repeat revoke failed: %d %s", wRepeatRevoke.Code, wRepeatRevoke.Body.String())
	}

	// 6. Post-revoke new pairing must still be claimable and re-bind the host.
	wClaimNew := postJSON("/v1/pairings/claim", protocol.PairingClaimRequest{
		PairingID: newPairingID,
		Secret:    newSecret,
	}, adminToken)
	if wClaimNew.Code != http.StatusOK {
		t.Fatalf("expected 200 claiming post-revoke new pairing, got %d: %s", wClaimNew.Code, wClaimNew.Body.String())
	}
	var claimResp protocol.PairingClaimResponse
	if err := json.Unmarshal(wClaimNew.Body.Bytes(), &claimResp); err != nil || claimResp.KeyID != "key_http_new_1" {
		t.Fatalf("unexpected post-revoke claim response: %+v err=%v", claimResp, err)
	}
}
