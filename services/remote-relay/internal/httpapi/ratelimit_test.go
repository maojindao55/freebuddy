package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func TestClientIP_TrustProxySemantics(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/hosts", nil)
	req.RemoteAddr = "172.18.0.2:54321"
	req.Header.Set("X-Forwarded-For", "1.2.3.4, 198.51.100.7")
	req.Header.Set("X-Real-IP", "203.0.113.9")

	// When TrustProxy=false, proxy headers MUST be ignored.
	if got := clientIP(req, false); got != "172.18.0.2" {
		t.Fatalf("expected RemoteAddr 172.18.0.2 when TrustProxy=false, got %q", got)
	}

	// When TrustProxy=true, rightmost valid IP in X-Forwarded-For wins (prevents spoofed leftmost header).
	if got := clientIP(req, true); got != "198.51.100.7" {
		t.Fatalf("expected rightmost XFF 198.51.100.7 when TrustProxy=true, got %q", got)
	}

	// Fallback to X-Real-IP when XFF is absent.
	req2 := httptest.NewRequest(http.MethodGet, "/v1/hosts", nil)
	req2.RemoteAddr = "172.18.0.2:54321"
	req2.Header.Set("X-Real-IP", "203.0.113.9")
	if got := clientIP(req2, true); got != "203.0.113.9" {
		t.Fatalf("expected X-Real-IP 203.0.113.9, got %q", got)
	}
}

func TestIPRateLimiter_TokenBucketAndBoundedMemory(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	limiter := NewIPRateLimiter(2) // 2 requests/minute => 1 token per 30s, burst=2
	limiter.now = func() time.Time { return now }
	limiter.maxEntries = 3

	// First 2 requests succeed.
	if ok, _ := limiter.Allow("198.51.100.1"); !ok {
		t.Fatal("expected request 1 to pass")
	}
	if ok, _ := limiter.Allow("198.51.100.1"); !ok {
		t.Fatal("expected request 2 to pass")
	}
	// Third request immediately denied with retryAfter >= 30s.
	if ok, retry := limiter.Allow("198.51.100.1"); ok || retry < 30*time.Second {
		t.Fatalf("expected denial with retry>=30s, got ok=%v retry=%v", ok, retry)
	}

	// Another IP is independent.
	if ok, _ := limiter.Allow("198.51.100.2"); !ok {
		t.Fatal("expected distinct IP to pass")
	}

	// Advance 30s -> 1 token refilled.
	now = now.Add(30 * time.Second)
	if ok, _ := limiter.Allow("198.51.100.1"); !ok {
		t.Fatal("expected request after 30s refill to pass")
	}

	// Fill beyond maxEntries -> map stays strictly bounded.
	limiter.Allow("198.51.100.3")
	limiter.Allow("198.51.100.4")
	limiter.Allow("198.51.100.5")
	if got := len(limiter.buckets); got > 3 {
		t.Fatalf("expected buckets capped at 3, got %d", got)
	}
}

func TestServer_HTTP_RateLimitsAndHealthExemption(t *testing.T) {
	cfg := config.DefaultConfig()
	cfg.DevAuthMode = true
	cfg.DevAuthAdminToken = "dev-admin-token-with-sufficient-entropy-32"
	cfg.DevAuthHostToken = "dev-host-token-with-sufficient-entropy-32"
	cfg.TrustProxy = true
	cfg.RateLimitPairingStartPerMin = 2
	cfg.RateLimitAuthPerMin = 1
	cfg.RateLimitAPIPerMin = 100

	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()
	if err := store.RunMigrations(context.Background(), db.DB); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := NewServer(cfg, db, logger)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	sendPairingStart := func(ip string) *http.Response {
		req, err := http.NewRequest(http.MethodPost, ts.URL+"/v1/pairings/start", bytes.NewReader([]byte(`{}`)))
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Forwarded-For", ip)
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("do req: %v", err)
		}
		return resp
	}

	// First 2 requests from IP A reach the handler (400 invalid request, not 429).
	for i := 0; i < 2; i++ {
		resp := sendPairingStart("198.51.100.10")
		resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests {
			t.Fatalf("request %d unexpectedly rate-limited", i+1)
		}
	}

	// Third request from IP A is rejected with 429 + Retry-After + protocol backpressure code.
	resp := sendPairingStart("198.51.100.10")
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429, got %d", resp.StatusCode)
	}
	if resp.Header.Get("Retry-After") == "" {
		t.Fatal("expected Retry-After header on 429")
	}
	var errBody protocol.StructuredError
	if err := json.NewDecoder(resp.Body).Decode(&errBody); err != nil {
		t.Fatalf("decode 429 body: %v", err)
	}
	if errBody.Code != protocol.ErrCodeBackpressure || !errBody.Retryable {
		t.Fatalf("unexpected 429 error body: %+v", errBody)
	}

	// Different IP B still passes through.
	respB := sendPairingStart("198.51.100.20")
	respB.Body.Close()
	if respB.StatusCode == http.StatusTooManyRequests {
		t.Fatalf("distinct IP should not be rate-limited")
	}

	// Health probes are never rate-limited even for the saturated IP A.
	for i := 0; i < 5; i++ {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/healthz", nil)
		req.Header.Set("X-Forwarded-For", "198.51.100.10")
		hResp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("healthz: %v", err)
		}
		hResp.Body.Close()
		if hResp.StatusCode != http.StatusOK {
			t.Fatalf("expected /healthz 200, got %d", hResp.StatusCode)
		}
	}
}

func TestServer_WebSocketConcurrencyLimit(t *testing.T) {
	cfg := config.DefaultConfig()
	cfg.DevAuthMode = true
	cfg.DevAuthAdminToken = "dev-admin-token-with-sufficient-entropy-32"
	cfg.DevAuthHostToken = "dev-host-token-with-sufficient-entropy-32"
	cfg.TrustProxy = true
	cfg.MaxWSConnsPerIP = 1
	cfg.MaxTotalWSConns = 2
	cfg.RateLimitAPIPerMin = 0

	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()
	if err := store.RunMigrations(context.Background(), db.DB); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := NewServer(cfg, db, logger)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/ws/admin"
	dialAdmin := func(ip string) (*websocket.Conn, *http.Response, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			HTTPHeader: http.Header{
				"X-Dev-Admin-Token": []string{cfg.DevAuthAdminToken},
				"X-Forwarded-For":   []string{ip},
			},
		})
	}

	// First WS from IP 1 succeeds.
	c1, _, err := dialAdmin("198.51.100.1")
	if err != nil {
		t.Fatalf("dial c1 failed: %v", err)
	}
	defer c1.CloseNow()

	// Second concurrent WS from IP 1 rejected with HTTP 429 before upgrade.
	_, resp2, err := dialAdmin("198.51.100.1")
	if err == nil {
		t.Fatal("expected second concurrent WS from same IP to be rejected")
	}
	if resp2 == nil || resp2.StatusCode != http.StatusTooManyRequests {
		status := 0
		if resp2 != nil {
			status = resp2.StatusCode
		}
		t.Fatalf("expected HTTP 429 on per-IP WS limit, got status=%d err=%v", status, err)
	}

	// First WS from IP 2 succeeds (global count now = 2 == MaxTotalWSConns).
	c2, _, err := dialAdmin("198.51.100.2")
	if err != nil {
		t.Fatalf("dial c2 failed: %v", err)
	}
	defer c2.CloseNow()

	// Third WS from IP 3 rejected by global MaxTotalWSConns=2.
	_, resp3, err := dialAdmin("198.51.100.3")
	if err == nil {
		t.Fatal("expected third WS to hit MaxTotalWSConns")
	}
	if resp3 == nil || resp3.StatusCode != http.StatusTooManyRequests {
		status := 0
		if resp3 != nil {
			status = resp3.StatusCode
		}
		t.Fatalf("expected HTTP 429 on global WS limit, got status=%d err=%v", status, err)
	}

	// Close c1 and wait briefly for handler defer to release its slot -> IP 1 can reconnect.
	_ = c1.Close(websocket.StatusNormalClosure, "done")
	deadline := time.Now().Add(2 * time.Second)
	for srv.wsLimiter.ActiveForIP("198.51.100.1") > 0 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	c4, _, err := dialAdmin("198.51.100.1")
	if err != nil {
		t.Fatalf("expected reconnect after closing c1 to succeed, got %v", err)
	}
	_ = c4.Close(websocket.StatusNormalClosure, "done")
}

func TestServer_PairingClaim_OwnerHostQuotaAndGC(t *testing.T) {
	cfg := config.DefaultConfig()
	cfg.DevAuthMode = false
	cfg.WeChatAppID = "wx_quota_app"
	cfg.WeChatAppSecret = "wx_quota_secret_12345"
	cfg.WeChatPublicSignIn = true
	cfg.TokenHashPepper = "super-secret-pepper-with-sufficient-entropy-12345"
	cfg.MaxHostsPerOwner = 1
	cfg.PairingRetention = 1 * time.Hour

	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()
	if err := store.RunMigrations(context.Background(), db.DB); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := NewServer(cfg, db, logger)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Seed a valid production public-signin session for user A.
	ctx := context.Background()
	now := time.Now().UTC()
	ownerSubject := "wechat:" + auth.ComputeAdminSubject(cfg.WeChatAppID, "public-signin") + ":" + auth.ComputeAdminSubject(cfg.WeChatAppID, "openid_user_quota")
	rawAccessToken := "access_token_quota_test_with_sufficient_entropy_123456"
	rawRefreshToken := "refresh_token_quota_test_with_sufficient_entropy_12345"
	sess := &store.AdminSession{
		ID:               "sess_quota_1",
		AdminSubject:     ownerSubject,
		TokenHash:        auth.HashToken(rawAccessToken, cfg.EffectivePepper()),
		RefreshHash:      auth.HashToken(rawRefreshToken, cfg.EffectivePepper()),
		TokenFamilyID:    "fam_quota_1",
		DeviceLabel:      "wechat-mini",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}
	if err := srv.SessionStore().CreateSession(ctx, sess); err != nil {
		t.Fatalf("create session: %v", err)
	}

	seedPairing := func(id, hostID, secret string, expiresAt time.Time) {
		p := &store.Pairing{
			ID:          id,
			HostID:      hostID,
			KeyID:       "key_" + hostID,
			PublicKey:   "pub_" + hostID,
			DisplayName: "Computer " + hostID,
			SecretHash:  protocol.ComputePairingSecretHash(secret),
			CreatedAt:   expiresAt.Add(-5 * time.Minute),
			ExpiresAt:   expiresAt,
		}
		if err := srv.PairingStore().CreatePairing(ctx, p); err != nil {
			t.Fatalf("create pairing %s: %v", id, err)
		}
	}

	secret1 := "secret_quota_host_1_1234567890123456789012345678"
	secret2 := "secret_quota_host_2_1234567890123456789012345678"
	seedPairing("pair_http_q1", "host_http_q1", secret1, now.Add(5*time.Minute))
	seedPairing("pair_http_q2", "host_http_q2", secret2, now.Add(5*time.Minute))
	seedPairing("pair_http_stale", "host_http_stale", secret2, now.Add(-2*time.Hour))

	claim := func(pairingID, secret string) *http.Response {
		body, _ := json.Marshal(protocol.PairingClaimRequest{PairingID: pairingID, Secret: secret})
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/pairings/claim", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+rawAccessToken)
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatalf("claim request: %v", err)
		}
		return resp
	}

	// First host succeeds.
	r1 := claim("pair_http_q1", secret1)
	r1.Body.Close()
	if r1.StatusCode != http.StatusOK {
		t.Fatalf("expected first claim 200, got %d", r1.StatusCode)
	}

	// Second host hits per-account quota (429 backpressure).
	r2 := claim("pair_http_q2", secret2)
	defer r2.Body.Close()
	if r2.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected second claim 429, got %d", r2.StatusCode)
	}
	var errBody protocol.StructuredError
	if err := json.NewDecoder(r2.Body).Decode(&errBody); err != nil {
		t.Fatalf("decode error: %v", err)
	}
	if errBody.Code != protocol.ErrCodeBackpressure {
		t.Fatalf("expected backpressure error code, got %+v", errBody)
	}

	// Revoking the first host frees the quota slot so claiming the second host succeeds.
	if err := srv.PairingStore().RevokeHostForOwner(ctx, "host_http_q1", ownerSubject, now.Add(time.Second)); err != nil {
		t.Fatalf("revoke host_http_q1: %v", err)
	}
	r3 := claim("pair_http_q2", secret2)
	r3.Body.Close()
	if r3.StatusCode != http.StatusOK {
		t.Fatalf("expected second claim after revoke 200, got %d", r3.StatusCode)
	}

	// CleanupExpiredPairings deletes the 2h-expired unclaimed pairing while preserving active ones.
	deleted, err := srv.CleanupExpiredPairings(ctx, now)
	if err != nil {
		t.Fatalf("CleanupExpiredPairings: %v", err)
	}
	if deleted != 1 {
		t.Fatalf("expected 1 stale pairing deleted, got %d", deleted)
	}
}
