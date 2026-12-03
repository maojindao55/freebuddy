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

func setupPublicOnboardingServer(t *testing.T, adminOpenID string, seedLegacyHost bool) (*httptest.Server, *Server, *store.DB) {
	t.Helper()

	codeToOpenID := map[string]string{
		"code_admin":  adminOpenID,
		"code_user_a": "openid_public_user_a",
		"code_user_b": "openid_public_user_b",
	}
	wechatSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		openID := codeToOpenID[r.URL.Query().Get("js_code")]
		if openID == "" {
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40029, "errmsg": "invalid code"})
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{"openid": openID, "session_key": "discard"})
	}))
	t.Cleanup(wechatSrv.Close)

	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := store.RunMigrations(context.Background(), db.DB); err != nil {
		t.Fatalf("migrate db: %v", err)
	}

	if seedLegacyHost {
		now := time.Now().UTC()
		pStore := store.NewPairingStore(db.DB)
		pub, _, err := protocol.GenerateEd25519KeyPair()
		if err != nil {
			t.Fatal(err)
		}
		p := &store.Pairing{
			ID: "pair_legacy_seed", HostID: "host_legacy_01", KeyID: "key_legacy_01",
			PublicKey: pub, DisplayName: "Legacy Computer",
			SecretHash: protocol.ComputePairingSecretHash("legacy-pairing-secret-32chars-ok-123"),
			CreatedAt:  now, ExpiresAt: now.Add(5 * time.Minute),
		}
		if err := pStore.CreatePairing(context.Background(), p); err != nil {
			t.Fatal(err)
		}
		if _, err := pStore.ClaimPairing(context.Background(), p.ID, p.SecretHash, now); err != nil {
			t.Fatal(err)
		}
	}

	cfg := config.DefaultConfig()
	cfg.DevAuthMode = false
	cfg.WeChatPublicSignIn = true
	cfg.WeChatAPIBaseURL = wechatSrv.URL
	cfg.WeChatAppID = "wx_public_test_appid"
	cfg.WeChatAppSecret = "wx_public_test_secret"
	cfg.AdminOpenID = adminOpenID
	cfg.TokenHashPepper = "public-onboarding-test-pepper-32chars"
	cfg.PairingTTL = 5 * time.Minute
	cfg.RPCTimeout = 2 * time.Second

	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
	srv := NewServer(cfg, db, logger)
	srv.SetWeChatClient(auth.NewWeChatClient(auth.WeChatClientConfig{
		BaseURL:    wechatSrv.URL,
		AppID:      cfg.WeChatAppID,
		AppSecret:  cfg.WeChatAppSecret,
		HTTPClient: wechatSrv.Client(),
	}))
	ts := httptest.NewTLSServer(srv.Handler())
	t.Cleanup(ts.Close)
	return ts, srv, db
}

func loginWeChatUser(t *testing.T, ts *httptest.Server, code string) string {
	t.Helper()
	body, _ := json.Marshal(protocol.WeChatAuthRequest{Code: code, ClientVersion: "1.0.0"})
	resp, err := ts.Client().Post(ts.URL+"/v1/auth/wechat", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("wechat auth post: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected 200 for code %s, got %d: %s", code, resp.StatusCode, raw)
	}
	var authResp protocol.WeChatAuthResponse
	if err := json.NewDecoder(resp.Body).Decode(&authResp); err != nil {
		t.Fatalf("decode auth response: %v", err)
	}
	return authResp.AccessToken
}

func startPairingHTTP(t *testing.T, ts *httptest.Server, hostID, keyID, displayName, secret string) (pairingID, pubKey, privKey string) {
	t.Helper()
	var err error
	pubKey, privKey, err = protocol.GenerateEd25519KeyPair()
	if err != nil {
		t.Fatal(err)
	}
	secretHash := protocol.ComputePairingSecretHash(secret)
	proof, err := protocol.SignCanonicalPayload(privKey, protocol.BuildPairingStartCanonicalPayload(hostID, keyID, pubKey, secretHash))
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(protocol.PairingStartRequest{
		HostID: hostID, KeyID: keyID, PublicKey: pubKey,
		DisplayName: displayName, SecretHash: secretHash, Proof: proof,
	})
	resp, err := ts.Client().Post(ts.URL+"/v1/pairings/start", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("pairing start status=%d body=%s", resp.StatusCode, raw)
	}
	var startResp protocol.PairingStartResponse
	if err := json.NewDecoder(resp.Body).Decode(&startResp); err != nil {
		t.Fatal(err)
	}
	return startResp.PairingID, pubKey, privKey
}

func authedJSONRequest(t *testing.T, ts *httptest.Server, method, path, token string, reqBody any) *http.Response {
	t.Helper()
	var bodyReader io.Reader
	if reqBody != nil {
		data, err := json.Marshal(reqBody)
		if err != nil {
			t.Fatal(err)
		}
		bodyReader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, ts.URL+path, bodyReader)
	if err != nil {
		t.Fatal(err)
	}
	if reqBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestPairingPreview_OutcomesAndValidation(t *testing.T) {
	ts, srv, _ := setupPublicOnboardingServer(t, "", false)
	token := loginWeChatUser(t, ts, "code_user_a")

	const secret = "pairing-preview-secret-value-with-enough-len"
	pairingID, _, _ := startPairingHTTP(t, ts, "host_preview_01", "key_preview_01", "Preview MacBook", secret)

	// Unauthenticated request rejected with 401.
	resp := authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/preview", "", protocol.PairingClaimRequest{
		PairingID: pairingID, Secret: secret,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without bearer, got %d", resp.StatusCode)
	}

	// Valid preview returns host metadata and does not consume pairing.
	resp = authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/preview", token, protocol.PairingClaimRequest{
		PairingID: pairingID, Secret: secret,
	})
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("expected 200 preview, got %d: %s", resp.StatusCode, raw)
	}
	var preview protocol.PairingPreviewResponse
	if err := json.NewDecoder(resp.Body).Decode(&preview); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if err := preview.Validate(); err != nil {
		t.Fatalf("invalid preview body: %v", err)
	}
	if preview.HostID != "host_preview_01" || preview.DisplayName != "Preview MacBook" {
		t.Fatalf("unexpected preview payload: %+v", preview)
	}

	// Wrong secret returns 404.
	resp = authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/preview", token, protocol.PairingClaimRequest{
		PairingID: pairingID, Secret: strings.Repeat("B", 43),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for wrong secret, got %d", resp.StatusCode)
	}

	// Claim succeeds after preview, then preview returns 409 conflict with valid secret and 404 with wrong secret.
	claimResp := authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/claim", token, protocol.PairingClaimRequest{
		PairingID: pairingID, Secret: secret,
	})
	claimResp.Body.Close()
	if claimResp.StatusCode != http.StatusOK {
		t.Fatalf("expected claim 200 after preview, got %d", claimResp.StatusCode)
	}

	resp = authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/preview", token, protocol.PairingClaimRequest{
		PairingID: pairingID, Secret: secret,
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 for already claimed preview with valid secret, got %d", resp.StatusCode)
	}
	var httpErr protocol.StructuredError
	_ = json.NewDecoder(resp.Body).Decode(&httpErr)
	resp.Body.Close()
	if httpErr.Code != protocol.ErrCodeConflict {
		t.Fatalf("expected conflict error code, got %q", httpErr.Code)
	}

	resp = authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/preview", token, protocol.PairingClaimRequest{
		PairingID: pairingID, Secret: strings.Repeat("C", 43),
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for already claimed preview with wrong secret, got %d", resp.StatusCode)
	}

	// Cancelled and expired pairings return 404.
	now := time.Now().UTC()
	pCancelled := &store.Pairing{
		ID: "pair_preview_cancelled", HostID: "host_preview_cancel", KeyID: "key_c", PublicKey: "pub",
		DisplayName: "Cancelled Mac", SecretHash: protocol.ComputePairingSecretHash(secret),
		CreatedAt: now, ExpiresAt: now.Add(5 * time.Minute),
	}
	if err := srv.PairingStore().CreatePairing(context.Background(), pCancelled); err != nil {
		t.Fatal(err)
	}
	if err := srv.PairingStore().CancelPairing(context.Background(), pCancelled.ID, pCancelled.HostID, pCancelled.SecretHash, now); err != nil {
		t.Fatal(err)
	}
	resp = authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/preview", token, protocol.PairingClaimRequest{
		PairingID: pCancelled.ID, Secret: secret,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for cancelled preview, got %d", resp.StatusCode)
	}

	pExpired := &store.Pairing{
		ID: "pair_preview_expired", HostID: "host_preview_exp", KeyID: "key_e", PublicKey: "pub",
		DisplayName: "Expired Mac", SecretHash: protocol.ComputePairingSecretHash(secret),
		CreatedAt: now.Add(-10 * time.Minute), ExpiresAt: now.Add(-time.Minute),
	}
	if err := srv.PairingStore().CreatePairing(context.Background(), pExpired); err != nil {
		t.Fatal(err)
	}
	resp = authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/preview", token, protocol.PairingClaimRequest{
		PairingID: pExpired.ID, Secret: secret,
	})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for expired preview, got %d", resp.StatusCode)
	}
}

func TestPublicSignIn_MultiUserIsolation_HTTPAndWebSocket(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	ts, _, _ := setupPublicOnboardingServer(t, "", false)
	tokenA := loginWeChatUser(t, ts, "code_user_a")
	tokenB := loginWeChatUser(t, ts, "code_user_b")

	const secretA = "user-a-pairing-secret-with-sufficient-entropy-01"
	const secretB = "user-b-pairing-secret-with-sufficient-entropy-02"
	pairA, pubA, privA := startPairingHTTP(t, ts, "host_user_a_01", "key_user_a_01", "Alice MacBook", secretA)
	pairB, _, _ := startPairingHTTP(t, ts, "host_user_b_01", "key_user_b_01", "Bob MacBook", secretB)

	respA := authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/claim", tokenA, protocol.PairingClaimRequest{
		PairingID: pairA, Secret: secretA,
	})
	respA.Body.Close()
	if respA.StatusCode != http.StatusOK {
		t.Fatalf("claim A failed: %d", respA.StatusCode)
	}

	respB := authedJSONRequest(t, ts, http.MethodPost, "/v1/pairings/claim", tokenB, protocol.PairingClaimRequest{
		PairingID: pairB, Secret: secretB,
	})
	respB.Body.Close()
	if respB.StatusCode != http.StatusOK {
		t.Fatalf("claim B failed: %d", respB.StatusCode)
	}

	// Host A connects over challenge-response WS.
	hostWS, hostAuthResp, err := dialChallengeAuthHost(t, ctx, ts, "host_user_a_01", "key_user_a_01", pubA, privA)
	if err != nil {
		t.Fatalf("host A dial: %v", err)
	}
	defer hostWS.Close(websocket.StatusNormalClosure, "done")
	if hostAuthResp.Type != protocol.FrameTypeAuthOk {
		t.Fatalf("expected host A auth.ok, got %s: %s", hostAuthResp.Type, string(hostAuthResp.Payload))
	}

	// User A lists only Alice MacBook (online=true); User B lists only Bob MacBook (online=false).
	listHosts := func(token string) protocol.OwnedHostsResponse {
		r := authedJSONRequest(t, ts, http.MethodGet, "/v1/hosts", token, nil)
		defer r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("GET /v1/hosts status=%d", r.StatusCode)
		}
		var out protocol.OwnedHostsResponse
		if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		if err := out.Validate(); err != nil {
			t.Fatalf("invalid OwnedHostsResponse: %v", err)
		}
		return out
	}

	hostsA := listHosts(tokenA)
	if len(hostsA.Hosts) != 1 || hostsA.Hosts[0].HostID != "host_user_a_01" || !hostsA.Hosts[0].Online {
		t.Fatalf("unexpected hosts for user A: %+v", hostsA)
	}
	hostsB := listHosts(tokenB)
	if len(hostsB.Hosts) != 1 || hostsB.Hosts[0].HostID != "host_user_b_01" || hostsB.Hosts[0].Online {
		t.Fatalf("unexpected hosts for user B: %+v", hostsB)
	}

	// Both User A and User B connect admin WebSockets.
	adminA := connectAndAuthAdmin(t, ctx, ts, tokenA)
	defer adminA.Close(websocket.StatusNormalClosure, "done")
	adminB := connectAndAuthAdmin(t, ctx, ts, tokenB)
	defer adminB.Close(websocket.StatusNormalClosure, "done")

	// User B RPC and resume targeting User A's host must fail with not_found (never forwarded to Host A).
	rpcB := &protocol.Envelope{
		V: protocol.ProtocolVersion, Type: protocol.FrameTypeRpcRequest,
		ID: protocol.GenerateMessageID(), HostID: "host_user_a_01",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
	}
	if err := sendJSONEnvelope(ctx, adminB, rpcB); err != nil {
		t.Fatal(err)
	}
	rpcBResp, err := readJSONEnvelope(ctx, adminB)
	if err != nil {
		t.Fatalf("read rpcB response: %v", err)
	}
	if rpcBResp.Type != protocol.FrameTypeError {
		t.Fatalf("expected error frame for unauthorized RPC, got %s", rpcBResp.Type)
	}
	var rpcErrPayload protocol.StructuredError
	_ = json.Unmarshal(rpcBResp.Payload, &rpcErrPayload)
	if rpcErrPayload.Code != protocol.ErrCodeNotFound {
		t.Fatalf("expected not_found for cross-user RPC, got %q", rpcErrPayload.Code)
	}

	resumeB := &protocol.Envelope{
		V: protocol.ProtocolVersion, Type: protocol.FrameTypeResume,
		ID: protocol.GenerateMessageID(), HostID: "host_user_a_01",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"resumeFrom":0}`),
	}
	if err := sendJSONEnvelope(ctx, adminB, resumeB); err != nil {
		t.Fatal(err)
	}
	resumeBResp, err := readJSONEnvelope(ctx, adminB)
	if err != nil {
		t.Fatalf("read resumeB response: %v", err)
	}
	if resumeBResp.Type != protocol.FrameTypeError {
		t.Fatalf("expected error frame for unauthorized resume, got %s", resumeBResp.Type)
	}
	var resumeErrPayload protocol.StructuredError
	_ = json.Unmarshal(resumeBResp.Payload, &resumeErrPayload)
	if resumeErrPayload.Code != protocol.ErrCodeNotFound {
		t.Fatalf("expected not_found for cross-user resume, got %q", resumeErrPayload.Code)
	}

	// Host A broadcasts an event and snapshot: User A must receive them, User B must NOT.
	seq1 := int64(1)
	if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
		V: protocol.ProtocolVersion, Type: protocol.FrameTypeEvent,
		ID: protocol.GenerateMessageID(), HostID: "host_user_a_01", Seq: &seq1,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"name":"terminal.output","data":{"terminalId":"term_user_a_01","data":"ok","seq":1}}`),
	}); err != nil {
		t.Fatal(err)
	}
	seq2 := int64(2)
	if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
		V: protocol.ProtocolVersion, Type: protocol.FrameTypeSnapshot,
		ID: protocol.GenerateMessageID(), HostID: "host_user_a_01", Seq: &seq2,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"baseSeq":2,"host":{"hostId":"host_user_a_01","online":true,"appVersion":"1.0.0","protocolVersion":1,"remoteEnabled":true,"activeRunCount":0,"pendingDecisionCount":0,"activeTerminalCount":0,"serverTime":"2026-12-03T00:00:00Z"},"conversations":[]}`),
	}); err != nil {
		t.Fatal(err)
	}

	evA, err := readJSONEnvelope(ctx, adminA)
	if err != nil || evA.Type != protocol.FrameTypeEvent {
		t.Fatalf("expected user A to receive host event, got %v err=%v", evA, err)
	}
	snapA, err := readJSONEnvelope(ctx, adminA)
	if err != nil || snapA.Type != protocol.FrameTypeSnapshot {
		t.Fatalf("expected user A to receive host snapshot, got %v err=%v", snapA, err)
	}

	readBTimeoutCtx, readBCancel := context.WithTimeout(ctx, 150*time.Millisecond)
	_, err = readJSONEnvelope(readBTimeoutCtx, adminB)
	readBCancel()
	if err == nil {
		t.Fatalf("user B unexpectedly received a frame from user A's host")
	}

	// User B cannot revoke User A's host (404), while User A can revoke it (200) and it disappears from /v1/hosts.
	revokeByB := authedJSONRequest(t, ts, http.MethodPost, "/v1/hosts/revoke", tokenB, protocol.HostRevokeRequest{HostID: "host_user_a_01"})
	revokeByB.Body.Close()
	if revokeByB.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 when user B revokes user A host, got %d", revokeByB.StatusCode)
	}

	revokeByA := authedJSONRequest(t, ts, http.MethodPost, "/v1/hosts/revoke", tokenA, protocol.HostRevokeRequest{HostID: "host_user_a_01"})
	revokeByA.Body.Close()
	if revokeByA.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 when user A revokes own host, got %d", revokeByA.StatusCode)
	}

	hostsAAfterRevoke := listHosts(tokenA)
	if len(hostsAAfterRevoke.Hosts) != 0 {
		t.Fatalf("expected revoked host excluded from /v1/hosts, got %+v", hostsAAfterRevoke)
	}
}

func TestPublicSignIn_LegacyHostAdoptionAndUnownedRejection(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 1. With ADMIN_OPENID configured alongside WECHAT_PUBLIC_SIGNIN, legacy ownerless host is adopted by ADMIN_OPENID.
	tsAdopted, _, _ := setupPublicOnboardingServer(t, "openid_configured_admin", true)
	adminToken := loginWeChatUser(t, tsAdopted, "code_admin")
	userAToken := loginWeChatUser(t, tsAdopted, "code_user_a")

	rAdmin := authedJSONRequest(t, tsAdopted, http.MethodGet, "/v1/hosts", adminToken, nil)
	var adminHosts protocol.OwnedHostsResponse
	_ = json.NewDecoder(rAdmin.Body).Decode(&adminHosts)
	rAdmin.Body.Close()
	if len(adminHosts.Hosts) != 1 || adminHosts.Hosts[0].HostID != "host_legacy_01" {
		t.Fatalf("expected configured admin to adopt legacy host, got %+v", adminHosts)
	}

	rUserA := authedJSONRequest(t, tsAdopted, http.MethodGet, "/v1/hosts", userAToken, nil)
	var userAHosts protocol.OwnedHostsResponse
	_ = json.NewDecoder(rUserA.Body).Decode(&userAHosts)
	rUserA.Body.Close()
	if len(userAHosts.Hosts) != 0 {
		t.Fatalf("expected public user not to see legacy host, got %+v", userAHosts)
	}

	// 2. Without ADMIN_OPENID in public mode, an unowned host cannot connect over WS and cannot be accessed or revoked.
	tsUnowned, srvUnowned, _ := setupPublicOnboardingServer(t, "", true)
	unownedHost, err := srvUnowned.PairingStore().GetHost(ctx, "host_legacy_01")
	if err != nil {
		t.Fatal(err)
	}
	if unownedHost.OwnerSubject != "" {
		t.Fatalf("expected empty owner when ADMIN_OPENID is unset, got %q", unownedHost.OwnerSubject)
	}

	pubUnowned, privUnowned, _ := protocol.GenerateEd25519KeyPair()
	// Update keypair in store isn't needed if we test pairing/unowned via direct host WS: let's insert a host with known key and empty owner.
	now := time.Now().UTC()
	pUnowned := &store.Pairing{
		ID: "pair_unowned_ws", HostID: "host_unowned_ws", KeyID: "key_unowned_ws",
		PublicKey: pubUnowned, DisplayName: "Unowned WS Host",
		SecretHash: protocol.ComputePairingSecretHash("unowned-ws-secret-32chars-ok-123"),
		CreatedAt:  now, ExpiresAt: now.Add(5 * time.Minute),
	}
	if err := srvUnowned.PairingStore().CreatePairing(ctx, pUnowned); err != nil {
		t.Fatal(err)
	}
	if _, err := srvUnowned.PairingStore().ClaimPairing(ctx, pUnowned.ID, pUnowned.SecretHash, now); err != nil {
		t.Fatal(err)
	}

	ws, respFrame, err := dialChallengeAuthHost(t, ctx, tsUnowned, "host_unowned_ws", "key_unowned_ws", pubUnowned, privUnowned)
	if err != nil {
		t.Fatalf("dial unowned host ws: %v", err)
	}
	defer ws.Close(websocket.StatusNormalClosure, "done")
	if respFrame.Type != protocol.FrameTypeError {
		t.Fatalf("expected error frame for unowned host in public mode, got %s", respFrame.Type)
	}
	var errPayload protocol.StructuredError
	_ = json.Unmarshal(respFrame.Payload, &errPayload)
	if errPayload.Code != protocol.ErrCodeForbidden {
		t.Fatalf("expected forbidden for unowned host, got %q", errPayload.Code)
	}

	otherUserToken := loginWeChatUser(t, tsUnowned, "code_user_a")
	revokeUnowned := authedJSONRequest(t, tsUnowned, http.MethodPost, "/v1/hosts/revoke", otherUserToken, protocol.HostRevokeRequest{HostID: "host_unowned_ws"})
	revokeUnowned.Body.Close()
	if revokeUnowned.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 revoking unowned host in public mode, got %d", revokeUnowned.StatusCode)
	}
}
