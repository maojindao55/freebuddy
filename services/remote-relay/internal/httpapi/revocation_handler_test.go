package httpapi

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/registry"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/router"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/wsconn"
)

func seedClaimedHost(t *testing.T, ctx context.Context, pStore store.PairingStore, hostID, keyID string) (pubKey, privKey string) {
	t.Helper()
	var err error
	pubKey, privKey, err = protocol.GenerateEd25519KeyPair()
	if err != nil {
		t.Fatalf("generate host keypair: %v", err)
	}
	now := time.Now().UTC()
	p := &store.Pairing{
		ID:          "pair_" + hostID + "_" + keyID,
		HostID:      hostID,
		KeyID:       keyID,
		PublicKey:   pubKey,
		DisplayName: "Revoke Test Host",
		SecretHash:  protocol.ComputePairingSecretHash("revoke-test-secret-32chars-ok-123"),
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, p); err != nil {
		t.Fatalf("create pairing: %v", err)
	}
	if _, err := pStore.ClaimPairing(ctx, p.ID, p.SecretHash, now); err != nil {
		t.Fatalf("claim pairing: %v", err)
	}
	return pubKey, privKey
}

func dialChallengeAuthHost(t *testing.T, ctx context.Context, ts *httptest.Server, hostID, keyID, pubKey, privKey string) (*websocket.Conn, *protocol.Envelope, error) {
	t.Helper()
	ws, _, err := dialWS(ctx, ts, "/v1/ws/host", nil)
	if err != nil {
		return nil, nil, err
	}
	chFrame, err := readJSONEnvelope(ctx, ws)
	if err != nil {
		_ = ws.Close(websocket.StatusNormalClosure, "read_err")
		return nil, nil, err
	}
	if chFrame.Type != protocol.FrameTypeChallenge {
		_ = ws.Close(websocket.StatusNormalClosure, "unexpected")
		return nil, chFrame, nil
	}
	var ch protocol.ChallengePayload
	if err := json.Unmarshal(chFrame.Payload, &ch); err != nil {
		_ = ws.Close(websocket.StatusNormalClosure, "bad_challenge")
		return nil, nil, err
	}
	sig, err := protocol.SignCanonicalPayload(privKey, protocol.BuildHostAuthCanonicalPayload(hostID, ch.Challenge, ch.ConnectionID, ch.IssuedAt))
	if err != nil {
		_ = ws.Close(websocket.StatusNormalClosure, "sign_err")
		return nil, nil, err
	}
	payload, _ := json.Marshal(protocol.HostAuthPayload{
		HostID:          hostID,
		KeyID:           keyID,
		PublicKey:       pubKey,
		Signature:       sig,
		ClientVersion:   "1.0.0",
		ProtocolVersion: protocol.ProtocolVersion,
	})
	if err := sendJSONEnvelope(ctx, ws, &protocol.Envelope{
		V:       protocol.ProtocolVersion,
		Type:    protocol.FrameTypeHostAuth,
		ID:      protocol.GenerateMessageID(),
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: payload,
	}); err != nil {
		_ = ws.Close(websocket.StatusNormalClosure, "send_err")
		return nil, nil, err
	}
	resp, err := readJSONEnvelope(ctx, ws)
	if err != nil {
		_ = ws.Close(websocket.StatusNormalClosure, "resp_err")
		return nil, nil, err
	}
	return ws, resp, nil
}

func TestRevocation_ConcurrentHTTPRevoke_RealWSS_SingleForbiddenAndIdempotent200(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	t.Run("synchronized concurrent revokes send exactly one forbidden frame and close", func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(ctx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)
		rtr.SetHostStore(baseStore)

		const concurrency = 4
		revokeHandler := HostRevokeHandler(baseStore, sessionStore, reg, rtr, cfg, auditLogger)
		var arrived atomic.Int32
		barrierCh := make(chan struct{})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", func(w http.ResponseWriter, r *http.Request) {
			if arrived.Add(1) == concurrency {
				close(barrierCh)
			} else {
				select {
				case <-barrierCh:
				case <-r.Context().Done():
					return
				}
			}
			revokeHandler(w, r)
		})
		mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))

		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		const hostID = "host_concurrent_revoke_wss_01"
		pubKey, privKey := seedClaimedHost(t, ctx, baseStore, hostID, "key_conc_01")
		hostWS, authFrame, err := dialChallengeAuthHost(t, ctx, ts, hostID, "key_conc_01", pubKey, privKey)
		if err != nil || authFrame == nil || authFrame.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected paired host auth.ok, got %v err=%v", authFrame, err)
		}
		defer hostWS.Close(websocket.StatusNormalClosure, "done")

		adminWS := connectAndAuthAdmin(t, ctx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		// Seed an in-flight RPC so we also verify single not_found delivery over real WSS.
		const reqID = "req_conc_revoke_01"
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		if gotReq, err := readJSONEnvelope(ctx, hostWS); err != nil || gotReq.ID != reqID {
			t.Fatalf("expected host to receive %s, got %v err=%v", reqID, gotReq, err)
		}

		// Collect all frames received by hostWS until it closes.
		type hostReadResult struct {
			frames []*protocol.Envelope
			err    error
		}
		hostDone := make(chan hostReadResult, 1)
		go func() {
			var frames []*protocol.Envelope
			for {
				env, err := readJSONEnvelope(ctx, hostWS)
				if err != nil {
					hostDone <- hostReadResult{frames: frames, err: err}
					return
				}
				frames = append(frames, env)
			}
		}()

		start := make(chan struct{})
		type httpRes struct {
			status int
			body   protocol.HostRevokeResponse
			err    error
		}
		results := make(chan httpRes, concurrency)
		var wg sync.WaitGroup
		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				payload, _ := json.Marshal(protocol.HostRevokeRequest{HostID: hostID})
				req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/hosts/revoke", bytes.NewReader(payload))
				if err != nil {
					results <- httpRes{err: err}
					return
				}
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
				resp, err := ts.Client().Do(req)
				if err != nil {
					results <- httpRes{err: err}
					return
				}
				defer resp.Body.Close()
				var body protocol.HostRevokeResponse
				if resp.StatusCode == http.StatusOK {
					_ = protocol.DecodeHTTPJSONBody(resp.Body, &body)
				}
				// Crucially: by the time ANY concurrent HTTP revoke returns 200 OK,
				// the live host connection must already be unregistered/evicted.
				if reg.IsHostOnline(hostID) {
					t.Errorf("host %s still online in registry when HTTP revoke returned %d", hostID, resp.StatusCode)
				}
				results <- httpRes{status: resp.StatusCode, body: body}
			}()
		}
		close(start)
		wg.Wait()
		close(results)

		for res := range results {
			if res.err != nil {
				t.Fatalf("concurrent HTTP revoke error: %v", res.err)
			}
			if res.status != http.StatusOK || !res.body.Revoked || res.body.HostID != hostID {
				t.Fatalf("unexpected revoke result: status=%d body=%+v", res.status, res.body)
			}
		}

		hr := <-hostDone
		if hr.err == nil {
			t.Fatal("expected host WS to close after receiving forbidden")
		}
		if len(hr.frames) != 1 {
			t.Fatalf("expected exactly 1 frame (forbidden) on host WS before close, got %d: %+v", len(hr.frames), hr.frames)
		}
		if hr.frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected error frame (never server.draining), got %s", hr.frames[0].Type)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(hr.frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden frame, got %+v err=%v", sErr, err)
		}

		// Admin receives exactly one v1 rpc.response not_found (retryable: false).
		adminResp, err := readJSONEnvelope(ctx, adminWS)
		if err != nil || adminResp.V != 1 || adminResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected v1 rpc.response for admin, got %v err=%v", adminResp, err)
		}
		var rpcResp protocol.RpcResponsePayload
		if err := json.Unmarshal(adminResp.Payload, &rpcResp); err != nil || rpcResp.RequestID != reqID || rpcResp.Ok || rpcResp.Error == nil || rpcResp.Error.Code != protocol.ErrCodeNotFound || rpcResp.Error.Retryable {
			t.Fatalf("expected non-retryable not_found rpc.response, got %+v err=%v", rpcResp, err)
		}

		// Reconnecting with the revoked host key returns forbidden / retryable: false.
		reWS, reFrame, err := dialChallengeAuthHost(t, ctx, ts, hostID, "key_conc_01", pubKey, privKey)
		if reWS != nil {
			defer reWS.Close(websocket.StatusNormalClosure, "done")
		}
		if err != nil || reFrame == nil || reFrame.Type != protocol.FrameTypeError {
			t.Fatalf("expected forbidden frame on reconnect after revoke, got %v err=%v", reFrame, err)
		}
		var reErr protocol.StructuredError
		if err := json.Unmarshal(reFrame.Payload, &reErr); err != nil || reErr.Code != protocol.ErrCodeForbidden || reErr.Retryable {
			t.Fatalf("expected non-retryable forbidden on reconnect, got %+v err=%v", reErr, err)
		}
	})
}

type blockingActiveCheckStore struct {
	store.PairingStore
	beforeGetHost       func(ctx context.Context, id string)
	onGetHost           func(ctx context.Context, id string, h *store.Host, err error)
	onRevokeBeforeWrite func(ctx context.Context, hostID string) error
	onRevokeCommitted   func(hostID string)
}

func (b *blockingActiveCheckStore) GetHost(ctx context.Context, id string) (*store.Host, error) {
	if b.beforeGetHost != nil {
		b.beforeGetHost(ctx, id)
	}
	h, err := b.PairingStore.GetHost(ctx, id)
	if b.onGetHost != nil {
		b.onGetHost(ctx, id, h, err)
	}
	return h, err
}

func (b *blockingActiveCheckStore) RevokeHost(ctx context.Context, hostID string, now time.Time) error {
	if b.onRevokeBeforeWrite != nil {
		if err := b.onRevokeBeforeWrite(ctx, hostID); err != nil {
			return err
		}
	}
	if err := b.PairingStore.RevokeHost(ctx, hostID, now); err != nil {
		return err
	}
	if b.onRevokeCommitted != nil {
		b.onRevokeCommitted(hostID)
	}
	return nil
}

func TestRevocation_ConcurrentHostReconnectAndHTTPRevoke_RealWSS(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	for iter := 0; iter < 10; iter++ {
		ts, srv, _ := setupE2ETLSServer(t, nil)
		hostID := "host_reconn_revoke_" + string(rune('a'+iter))
		pubKey, privKey := seedClaimedHost(t, ctx, srv.PairingStore(), hostID, "key_rr")

		// Establish initial live host connection.
		ws1, ok1, err := dialChallengeAuthHost(t, ctx, ts, hostID, "key_rr", pubKey, privKey)
		if err != nil || ok1 == nil || ok1.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("iter %d: initial host auth failed: %v err=%v", iter, ok1, err)
		}

		readAllFrames := func(ws *websocket.Conn) ([]*protocol.Envelope, error) {
			var out []*protocol.Envelope
			for {
				env, err := readJSONEnvelope(ctx, ws)
				if err != nil {
					return out, err
				}
				out = append(out, env)
			}
		}

		ws1Ch := make(chan []*protocol.Envelope, 1)
		go func() {
			frames, _ := readAllFrames(ws1)
			ws1Ch <- frames
		}()

		// Race a concurrent reconnect of ws2 against HTTP /v1/hosts/revoke.
		start := make(chan struct{})
		ws2Done := make(chan []*protocol.Envelope, 1)
		httpDone := make(chan int, 1)

		go func() {
			<-start
			ws2, firstFrame, dialErr := dialChallengeAuthHost(t, ctx, ts, hostID, "key_rr", pubKey, privKey)
			if dialErr != nil {
				ws2Done <- nil
				return
			}
			var frames []*protocol.Envelope
			if firstFrame != nil {
				frames = append(frames, firstFrame)
			}
			if firstFrame != nil && firstFrame.Type == protocol.FrameTypeAuthOk {
				more, _ := readAllFrames(ws2)
				frames = append(frames, more...)
			}
			_ = ws2.Close(websocket.StatusNormalClosure, "done")
			ws2Done <- frames
		}()

		go func() {
			<-start
			payload, _ := json.Marshal(protocol.HostRevokeRequest{HostID: hostID})
			req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/hosts/revoke", bytes.NewReader(payload))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
			resp, err := ts.Client().Do(req)
			if err != nil {
				httpDone <- 0
				return
			}
			_ = resp.Body.Close()
			httpDone <- resp.StatusCode
		}()

		close(start)
		if status := <-httpDone; status != http.StatusOK {
			t.Fatalf("iter %d: expected HTTP 200 on revoke, got %d", iter, status)
		}
		if srv.Registry().IsHostOnline(hostID) {
			t.Fatalf("iter %d: host must not remain online in registry after HTTP revoke", iter)
		}

		ws1Frames := <-ws1Ch
		ws2Frames := <-ws2Done
		_ = ws1.Close(websocket.StatusNormalClosure, "done")

		assertAtMostOneForbidden := func(label string, frames []*protocol.Envelope) {
			forbiddenCount := 0
			for _, f := range frames {
				if f.Type == protocol.FrameTypeServerDraining {
					t.Fatalf("iter %d %s: must not send server.draining on revoke", iter, label)
				}
				if f.Type == protocol.FrameTypeError {
					var sErr protocol.StructuredError
					if err := json.Unmarshal(f.Payload, &sErr); err == nil && sErr.Code == protocol.ErrCodeForbidden {
						if sErr.Retryable {
							t.Fatalf("iter %d %s: forbidden must have retryable=false", iter, label)
						}
						forbiddenCount++
					}
				}
			}
			if forbiddenCount > 1 {
				t.Fatalf("iter %d %s: expected at most 1 forbidden frame, got %d", iter, label, forbiddenCount)
			}
		}
		assertAtMostOneForbidden("ws1", ws1Frames)
		assertAtMostOneForbidden("ws2", ws2Frames)
	}

	t.Run("deterministic barrier: reconnect verifies pre-revoke host then RevokeHost commits before LockHostLifecycle", func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(ctx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)

		var hookMu sync.Mutex
		hookArmed := false
		enteredCheck := make(chan struct{})
		releaseCheck := make(chan struct{})
		revokeCommitted := make(chan struct{})
		blockedStore := &blockingActiveCheckStore{
			PairingStore: baseStore,
			onGetHost: func(ctx context.Context, id string, h *store.Host, err error) {
				hookMu.Lock()
				armed := hookArmed
				if armed {
					hookArmed = false
				}
				hookMu.Unlock()
				if armed {
					close(enteredCheck)
					<-releaseCheck
				}
			},
			onRevokeCommitted: func(string) {
				close(revokeCommitted)
			},
		}
		rtr.SetHostStore(blockedStore)

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(blockedStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, blockedStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		const hostID = "host_reconn_barrier_01"
		pubKey, privKey := seedClaimedHost(t, ctx, baseStore, hostID, "key_rb_01")
		ws1, ok1, err := dialChallengeAuthHost(t, ctx, ts, hostID, "key_rb_01", pubKey, privKey)
		if err != nil || ok1 == nil || ok1.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("initial host auth failed: %v err=%v", ok1, err)
		}
		defer ws1.Close(websocket.StatusNormalClosure, "done")

		readAllFrames := func(ws *websocket.Conn) []*protocol.Envelope {
			var out []*protocol.Envelope
			for {
				env, err := readJSONEnvelope(ctx, ws)
				if err != nil {
					return out
				}
				out = append(out, env)
			}
		}
		ws1Ch := make(chan []*protocol.Envelope, 1)
		go func() { ws1Ch <- readAllFrames(ws1) }()

		// Arm hook for ws2's pre-lock GetHost during challenge verification.
		hookMu.Lock()
		hookArmed = true
		hookMu.Unlock()

		ws2Ch := make(chan []*protocol.Envelope, 1)
		go func() {
			ws2, first, dialErr := dialChallengeAuthHost(t, ctx, ts, hostID, "key_rb_01", pubKey, privKey)
			if dialErr != nil {
				ws2Ch <- nil
				return
			}
			var out []*protocol.Envelope
			if first != nil {
				out = append(out, first)
			}
			out = append(out, readAllFrames(ws2)...)
			_ = ws2.Close(websocket.StatusNormalClosure, "done")
			ws2Ch <- out
		}()

		<-enteredCheck
		// Now ws2 read pre-revoke host state and is paused before LockHostLifecycle.
		// Launch HTTP revoke; it acquires LockHostLifecycle, commits RevokeHost, evicts ws1, and returns 200.
		httpCh := make(chan int, 1)
		go func() {
			payload, _ := json.Marshal(protocol.HostRevokeRequest{HostID: hostID})
			req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/hosts/revoke", bytes.NewReader(payload))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
			resp, err := ts.Client().Do(req)
			if err != nil {
				httpCh <- 0
				return
			}
			_ = resp.Body.Close()
			httpCh <- resp.StatusCode
		}()

		// Wait until RevokeHost has actually committed and HTTP revoke completed before releasing ws2.
		<-revokeCommitted
		if status := <-httpCh; status != http.StatusOK {
			t.Fatalf("expected HTTP 200 on revoke, got %d", status)
		}
		close(releaseCheck)

		if reg.IsHostOnline(hostID) {
			t.Fatal("host must be offline in registry after revoke")
		}

		assertExactOneForbidden := func(label string, frames []*protocol.Envelope) {
			t.Helper()
			if len(frames) != 1 || frames[0].Type != protocol.FrameTypeError {
				t.Fatalf("%s: expected exactly 1 error frame, got %+v", label, frames)
			}
			var sErr protocol.StructuredError
			if err := json.Unmarshal(frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
				t.Fatalf("%s: expected non-retryable forbidden, got %+v err=%v", label, sErr, err)
			}
		}
		assertExactOneForbidden("ws1", <-ws1Ch)
		assertExactOneForbidden("ws2", <-ws2Ch)
	})
}

func TestRevocation_SQLiteContract_FirstRepeat404AuthAndVersion(t *testing.T) {
	srv, db, cleanup := setupTestPairingServer(t, false)
	defer cleanup()
	ctx := context.Background()

	// Seed real non-dev SQLite admin session.
	const accessToken = "admin_revoke_contract_token_1234567890123456"
	now := time.Now().UTC()
	if err := srv.SessionStore().CreateSession(ctx, &store.AdminSession{
		ID:               "sess_revoke_contract",
		AdminSubject:     auth.ComputeAdminSubject(srv.cfg.WeChatAppID, srv.cfg.AdminOpenID),
		TokenHash:        auth.HashToken(accessToken, srv.cfg.EffectivePepper()),
		RefreshHash:      auth.HashToken("refresh_revoke_contract_12345678901234567", srv.cfg.EffectivePepper()),
		TokenFamilyID:    "fam_revoke_contract",
		DeviceLabel:      "Admin Phone",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(time.Hour),
		RefreshExpiresAt: now.Add(24 * time.Hour),
	}); err != nil {
		t.Fatal(err)
	}

	postRevoke := func(body any, token string) *httptest.ResponseRecorder {
		data, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "/v1/hosts/revoke", bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, req)
		return w
	}

	// 1. Auth failures -> 401
	if w := postRevoke(protocol.HostRevokeRequest{HostID: "host_missing"}, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", w.Code)
	}
	if w := postRevoke(protocol.HostRevokeRequest{HostID: "host_missing"}, "wrong_token_123456789012345678901234"); w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 with bad token, got %d", w.Code)
	}

	// 2. Unknown host -> 404 not_found (non-retryable)
	w404 := postRevoke(protocol.HostRevokeRequest{HostID: "host_never_existed"}, accessToken)
	if w404.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown host, got %d: %s", w404.Code, w404.Body.String())
	}
	var err404 protocol.StructuredError
	if err := json.Unmarshal(w404.Body.Bytes(), &err404); err != nil || err404.Code != protocol.ErrCodeNotFound || err404.Retryable {
		t.Fatalf("expected non-retryable not_found, got %+v err=%v", err404, err)
	}

	// 3. Unknown field / strict JSON rule -> 400
	wUnknown := postRevoke(map[string]any{"hostId": "host_x", "extra": true}, accessToken)
	if wUnknown.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown field, got %d", wUnknown.Code)
	}

	// 4. First revoke sets revoked_at and cancels unclaimed pairing; repeat revoke preserves revoked_at & new pairing.
	const hostID = "host_sqlite_contract_01"
	pubKey, privKey := seedClaimedHost(t, ctx, srv.PairingStore(), hostID, "key_sc_1")
	_ = privKey
	oldPairing := &store.Pairing{
		ID: "pair_unclaimed_old", HostID: hostID, KeyID: "key_sc_old", PublicKey: pubKey, DisplayName: "Old",
		SecretHash: protocol.ComputePairingSecretHash("old-unclaimed-secret-32chars-ok12"), CreatedAt: now, ExpiresAt: now.Add(5 * time.Minute),
	}
	// Note: CreatePairing refuses when host is active, so insert unclaimed row directly to verify first-revoke cleanup.
	if _, err := db.DB.ExecContext(ctx, `INSERT INTO pairings (id, host_id, key_id, public_key, display_name, secret_hash, created_at, expires_at, claimed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
		oldPairing.ID, oldPairing.HostID, oldPairing.KeyID, oldPairing.PublicKey, oldPairing.DisplayName, oldPairing.SecretHash,
		now.Format(time.RFC3339Nano), oldPairing.ExpiresAt.Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}

	wFirst := postRevoke(protocol.HostRevokeRequest{HostID: hostID}, accessToken)
	if wFirst.Code != http.StatusOK {
		t.Fatalf("expected 200 on first revoke, got %d: %s", wFirst.Code, wFirst.Body.String())
	}
	var firstRevokedAt string
	if err := db.DB.QueryRowContext(ctx, `SELECT revoked_at FROM hosts WHERE id = ?`, hostID).Scan(&firstRevokedAt); err != nil || firstRevokedAt == "" {
		t.Fatalf("expected revoked_at persisted on first revoke, err=%v val=%q", err, firstRevokedAt)
	}
	var oldCancelled sql.NullString
	if err := db.DB.QueryRowContext(ctx, `SELECT cancelled_at FROM pairings WHERE id = ?`, oldPairing.ID).Scan(&oldCancelled); err != nil || !oldCancelled.Valid {
		t.Fatalf("expected unclaimed pre-revoke pairing cancelled on first revoke, err=%v", err)
	}

	// Create a post-revoke pairing, then repeat revoke: must succeed idempotently without cancelling the new pairing or clearing revoked_at.
	newPairing := &store.Pairing{
		ID: "pair_post_revoke_new", HostID: hostID, KeyID: "key_sc_new", PublicKey: pubKey, DisplayName: "New",
		SecretHash: protocol.ComputePairingSecretHash("new-post-revoke-secret-32chars-12"), CreatedAt: now, ExpiresAt: now.Add(5 * time.Minute),
	}
	if err := srv.PairingStore().CreatePairing(ctx, newPairing); err != nil {
		t.Fatal(err)
	}

	wRepeat := postRevoke(protocol.HostRevokeRequest{HostID: hostID}, accessToken)
	if wRepeat.Code != http.StatusOK {
		t.Fatalf("expected 200 on repeat revoke, got %d: %s", wRepeat.Code, wRepeat.Body.String())
	}
	var repeatRevokedAt string
	if err := db.DB.QueryRowContext(ctx, `SELECT revoked_at FROM hosts WHERE id = ?`, hostID).Scan(&repeatRevokedAt); err != nil || repeatRevokedAt != firstRevokedAt {
		t.Fatalf("expected repeat revoke to preserve revoked_at=%q, got %q err=%v", firstRevokedAt, repeatRevokedAt, err)
	}
	var newCancelled sql.NullString
	if err := db.DB.QueryRowContext(ctx, `SELECT cancelled_at FROM pairings WHERE id = ?`, newPairing.ID).Scan(&newCancelled); err != nil || newCancelled.Valid {
		t.Fatalf("expected repeat revoke NOT to cancel post-revoke pairing, err=%v cancelled=%v", err, newCancelled)
	}
}

func TestRevocation_RebindingBoundary_RealWSS(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	postJSON := func(ts *httptest.Server, path string, body any, token string) (int, []byte) {
		t.Helper()
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+path, bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, raw
	}

	startAndClaimSameKey := func(t *testing.T, ts *httptest.Server, hostID, keyID, pubKey, privKey, secret string) protocol.PairingClaimResponse {
		t.Helper()
		secretHash := protocol.ComputePairingSecretHash(secret)
		proof, err := protocol.SignCanonicalPayload(privKey, protocol.BuildPairingStartCanonicalPayload(hostID, keyID, pubKey, secretHash))
		if err != nil {
			t.Fatalf("sign pairing start: %v", err)
		}
		status, raw := postJSON(ts, "/v1/pairings/start", protocol.PairingStartRequest{
			HostID: hostID, KeyID: keyID, PublicKey: pubKey, DisplayName: "Rebound Host", SecretHash: secretHash, Proof: proof,
		}, "")
		if status != http.StatusOK {
			t.Fatalf("pairing start failed: %d %s", status, string(raw))
		}
		var startResp protocol.PairingStartResponse
		if err := json.Unmarshal(raw, &startResp); err != nil {
			t.Fatal(err)
		}
		claimStatus, claimRaw := postJSON(ts, "/v1/pairings/claim", protocol.PairingClaimRequest{
			PairingID: startResp.PairingID, Secret: secret,
		}, testDevAdminToken)
		if claimStatus != http.StatusOK {
			t.Fatalf("pairing claim failed: %d %s", claimStatus, string(claimRaw))
		}
		var claimResp protocol.PairingClaimResponse
		if err := json.Unmarshal(claimRaw, &claimResp); err != nil {
			t.Fatal(err)
		}
		return claimResp
	}

	t.Run("rebinding serializes claim behind revoke eviction and preserves new connection", func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(ctx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.PairingTTL = 5 * time.Minute
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)

		revokeCommitted := make(chan struct{})
		releaseRevoke := make(chan struct{})
		hookedStore := &blockingActiveCheckStore{
			PairingStore: baseStore,
			onRevokeCommitted: func(string) {
				close(revokeCommitted)
				<-releaseRevoke
			},
		}
		rtr.SetHostStore(hookedStore)

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/pairings/start", PairingStartHandler(hookedStore, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/pairings/claim", PairingClaimHandlerWithRegistry(hookedStore, sessionStore, reg, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(hookedStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, hookedStore, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		const hostID = "host_rebind_preserve_01"
		const keyID = "key_rebind_preserve_01"
		pubKey, privKey := seedClaimedHost(t, ctx, baseStore, hostID, keyID)
		ws1, ok1, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok1 == nil || ok1.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws1 auth failed: %v err=%v", ok1, err)
		}
		defer ws1.Close(websocket.StatusNormalClosure, "done")

		ws1Done := make(chan []*protocol.Envelope, 1)
		go func() {
			var frames []*protocol.Envelope
			for {
				env, err := readJSONEnvelope(ctx, ws1)
				if err != nil {
					ws1Done <- frames
					return
				}
				frames = append(frames, env)
			}
		}()

		// 1. Start revoke: holds LockHostLifecycle across DB commit and eviction.
		revokeDone := make(chan int, 1)
		go func() {
			status, _ := postJSON(ts, "/v1/hosts/revoke", protocol.HostRevokeRequest{HostID: hostID}, testDevAdminToken)
			revokeDone <- status
		}()

		<-revokeCommitted

		// 2. While revoke holds the lifecycle lock (after DB commit, before eviction finishes),
		// start a new pairing with the SAME hostId and SAME key, then call claim.
		const newSecret = "rebind_preserve_new_secret_43_chars_ok_123456"
		secretHash := protocol.ComputePairingSecretHash(newSecret)
		proof, err := protocol.SignCanonicalPayload(privKey, protocol.BuildPairingStartCanonicalPayload(hostID, keyID, pubKey, secretHash))
		if err != nil {
			t.Fatal(err)
		}
		startStatus, startRaw := postJSON(ts, "/v1/pairings/start", protocol.PairingStartRequest{
			HostID: hostID, KeyID: keyID, PublicKey: pubKey, DisplayName: "Rebound Host", SecretHash: secretHash, Proof: proof,
		}, "")
		if startStatus != http.StatusOK {
			t.Fatalf("post-revoke pairing start failed: %d %s", startStatus, string(startRaw))
		}
		var startResp protocol.PairingStartResponse
		_ = json.Unmarshal(startRaw, &startResp)

		claimStarted := make(chan struct{})
		claimDone := make(chan int, 1)
		go func() {
			close(claimStarted)
			status, _ := postJSON(ts, "/v1/pairings/claim", protocol.PairingClaimRequest{
				PairingID: startResp.PairingID, Secret: newSecret,
			}, testDevAdminToken)
			claimDone <- status
		}()
		<-claimStarted

		// Release revoke: ws1 must be evicted with 1 forbidden frame and revoke finishes BEFORE claim returns.
		close(releaseRevoke)
		if status := <-revokeDone; status != http.StatusOK {
			t.Fatalf("expected revoke 200, got %d", status)
		}
		if status := <-claimDone; status != http.StatusOK {
			t.Fatalf("expected claim 200 after revoke released lock, got %d", status)
		}

		ws1Frames := <-ws1Done
		if len(ws1Frames) != 1 || ws1Frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected ws1 to receive exactly 1 forbidden frame, got %+v", ws1Frames)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(ws1Frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden on ws1, got %+v err=%v", sErr, err)
		}

		// 3. New binding connects and stays online and usable.
		ws2, ok2, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok2 == nil || ok2.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws2 auth failed: %v err=%v", ok2, err)
		}
		defer ws2.Close(websocket.StatusNormalClosure, "done")
		if !reg.IsHostOnline(hostID) {
			t.Fatal("expected ws2 to remain online in registry")
		}
	})

	t.Run("old handshake paused after signature verify never gets auth.ok after revoke and same-key rebind", func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(ctx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.PairingTTL = 5 * time.Minute
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)

		var hookMu sync.Mutex
		hookArmed := false
		enteredVerify := make(chan struct{})
		releaseVerify := make(chan struct{})
		hookedStore := &blockingActiveCheckStore{
			PairingStore: baseStore,
			onGetHost: func(ctx context.Context, id string, h *store.Host, err error) {
				hookMu.Lock()
				armed := hookArmed
				if armed {
					hookArmed = false
				}
				hookMu.Unlock()
				if armed {
					close(enteredVerify)
					<-releaseVerify
				}
			},
		}
		rtr.SetHostStore(hookedStore)

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/pairings/start", PairingStartHandler(hookedStore, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/pairings/claim", PairingClaimHandlerWithRegistry(hookedStore, sessionStore, reg, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(hookedStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, hookedStore, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		const hostID = "host_old_hs_rebind_01"
		const keyID = "key_old_hs_same"
		pubKey, privKey := seedClaimedHost(t, ctx, baseStore, hostID, keyID)

		// Arm hook for wsOld's pre-lock GetHost (binding epoch 1).
		hookMu.Lock()
		hookArmed = true
		hookMu.Unlock()

		wsOldFramesCh := make(chan []*protocol.Envelope, 1)
		go func() {
			wsOld, first, dialErr := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
			if dialErr != nil {
				wsOldFramesCh <- nil
				return
			}
			var out []*protocol.Envelope
			if first != nil {
				out = append(out, first)
			}
			for {
				env, readErr := readJSONEnvelope(ctx, wsOld)
				if readErr != nil {
					break
				}
				out = append(out, env)
			}
			_ = wsOld.Close(websocket.StatusNormalClosure, "done")
			wsOldFramesCh <- out
		}()

		<-enteredVerify

		// While wsOld is paused after reading binding 1 (before LockHostLifecycle):
		// 1) Revoke host
		if status, raw := postJSON(ts, "/v1/hosts/revoke", protocol.HostRevokeRequest{HostID: hostID}, testDevAdminToken); status != http.StatusOK {
			t.Fatalf("revoke failed: %d %s", status, string(raw))
		}
		// 2) Re-bind SAME hostId with SAME keypair (binding epoch 2)
		startAndClaimSameKey(t, ts, hostID, keyID, pubKey, privKey, "same_key_rebind_secret_43_chars_ok_1234567890")
		// 3) Connect wsNew on binding 2
		wsNew, okNew, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || okNew == nil || okNew.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected wsNew auth.ok, got %v err=%v", okNew, err)
		}
		defer wsNew.Close(websocket.StatusNormalClosure, "done")

		newConnBefore, onlineBefore := reg.GetHost(hostID)
		if !onlineBefore || newConnBefore == nil {
			t.Fatal("expected wsNew registered in registry")
		}

		// Release wsOld: it must NOT receive auth.ok and must NOT displace wsNew!
		close(releaseVerify)
		wsOldFrames := <-wsOldFramesCh
		if len(wsOldFrames) != 1 || wsOldFrames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected wsOld to receive only forbidden error (never auth.ok), got %+v", wsOldFrames)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(wsOldFrames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden on wsOld, got %+v err=%v", sErr, err)
		}

		newConnAfter, onlineAfter := reg.GetHost(hostID)
		if !onlineAfter || newConnAfter != newConnBefore {
			t.Fatal("wsNew must remain the active registered connection for hostID")
		}

		// Verify wsNew is fully functional for admin RPCs.
		adminWS := connectAndAuthAdmin(t, ctx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")
		const reqNewID = "req_after_old_hs_rejected"
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqNewID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		gotReq, err := readJSONEnvelope(ctx, wsNew)
		if err != nil || gotReq.ID != reqNewID {
			t.Fatalf("expected wsNew to receive %s, got %v err=%v", reqNewID, gotReq, err)
		}
		if err := sendJSONEnvelope(ctx, wsNew, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_resp_new_ok", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"requestId":"` + reqNewID + `","ok":true,"result":{"ready":true}}`),
		}); err != nil {
			t.Fatal(err)
		}
		adminResp, err := readJSONEnvelope(ctx, adminWS)
		if err != nil || adminResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response from wsNew, got %v err=%v", adminResp, err)
		}
		var rpcResp protocol.RpcResponsePayload
		if err := json.Unmarshal(adminResp.Payload, &rpcResp); err != nil || !rpcResp.Ok || rpcResp.RequestID != reqNewID {
			t.Fatalf("expected ok:true for %s, got %+v err=%v", reqNewID, rpcResp, err)
		}
	})

	t.Run("old RPC with completion rights does not recover after revoke and same-key rebind, and new binding plus normal reconnect work", func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(ctx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.PairingTTL = 5 * time.Minute
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)

		var hookMu sync.Mutex
		hookArmed := false
		enteredComplete := make(chan struct{})
		releaseComplete := make(chan struct{})
		routerStore := &blockingActiveCheckStore{
			PairingStore: baseStore,
			beforeGetHost: func(ctx context.Context, id string) {
				hookMu.Lock()
				armed := hookArmed
				if armed {
					hookArmed = false
				}
				hookMu.Unlock()
				if armed {
					close(enteredComplete)
					<-releaseComplete
				}
			},
		}
		rtr.SetHostStore(routerStore)

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/pairings/start", PairingStartHandler(baseStore, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/pairings/claim", PairingClaimHandlerWithRegistry(baseStore, sessionStore, reg, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(baseStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		const hostID = "host_wss_rpc_rebind_01"
		const keyID = "key_wss_rpc_rebind_same"
		pubKey, privKey := seedClaimedHost(t, ctx, baseStore, hostID, keyID)

		ws1, ok1, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok1 == nil || ok1.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws1 auth failed: %v err=%v", ok1, err)
		}
		defer ws1.Close(websocket.StatusNormalClosure, "done")

		adminWS := connectAndAuthAdmin(t, ctx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		const reqOld = "req_wss_old_completed_01"
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqOld, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		if gotReq, err := readJSONEnvelope(ctx, ws1); err != nil || gotReq.ID != reqOld {
			t.Fatalf("expected ws1 to receive %s, got %v err=%v", reqOld, gotReq, err)
		}

		// Arm router's GetHost hook so ws1's ok:true response claims completion rights
		// from r.pending and pauses right before completeClaimedPending's SQLite check.
		hookMu.Lock()
		hookArmed = true
		hookMu.Unlock()

		if err := sendJSONEnvelope(ctx, ws1, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_ws1_ok", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"requestId":"` + reqOld + `","ok":true,"result":{"stale":true}}`),
		}); err != nil {
			t.Fatal(err)
		}

		<-enteredComplete

		// Revoke binding 1, evict ws1, re-bind same hostId with same key, and connect ws2.
		if status, raw := postJSON(ts, "/v1/hosts/revoke", protocol.HostRevokeRequest{HostID: hostID}, testDevAdminToken); status != http.StatusOK {
			t.Fatalf("revoke failed: %d %s", status, string(raw))
		}
		evictFrame, err := readJSONEnvelope(ctx, ws1)
		if err != nil || evictFrame.Type != protocol.FrameTypeError {
			t.Fatalf("expected forbidden eviction frame on ws1, got %v err=%v", evictFrame, err)
		}
		startAndClaimSameKey(t, ts, hostID, keyID, pubKey, privKey, "wss_rpc_rebind_secret_43_chars_ok_12345678901")
		ws2, ok2, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok2 == nil || ok2.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws2 auth failed: %v err=%v", ok2, err)
		}
		defer ws2.Close(websocket.StatusNormalClosure, "done")

		// Release the paused completion check for reqOld: must return not_found / retryable:false!
		close(releaseComplete)

		oldResp, err := readJSONEnvelope(ctx, adminWS)
		if err != nil || oldResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response for %s, got %v err=%v", reqOld, oldResp, err)
		}
		var oldPayload protocol.RpcResponsePayload
		if err := json.Unmarshal(oldResp.Payload, &oldPayload); err != nil || oldPayload.RequestID != reqOld || oldPayload.Ok || oldPayload.Error == nil || oldPayload.Error.Code != protocol.ErrCodeNotFound || oldPayload.Error.Retryable {
			t.Fatalf("expected non-retryable not_found for %s, got %+v err=%v", reqOld, oldPayload, err)
		}

		// Normal reconnect on binding 2 (ws2b replaces ws2) and new RPC succeeds!
		ws2b, ok2b, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok2b == nil || ok2b.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected normal reconnect ws2b auth.ok, got %v err=%v", ok2b, err)
		}
		defer ws2b.Close(websocket.StatusNormalClosure, "done")

		if _, _, readErr := ws2.Read(ctx); readErr == nil {
			t.Fatal("expected replaced ws2 to close on normal reconnect")
		}

		const reqNew = "req_wss_new_binding_01"
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqNew, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		gotNewReq, err := readJSONEnvelope(ctx, ws2b)
		if err != nil || gotNewReq.ID != reqNew {
			t.Fatalf("expected ws2b to receive %s, got %v err=%v", reqNew, gotNewReq, err)
		}
		if err := sendJSONEnvelope(ctx, ws2b, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_ws2b_ok", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"requestId":"` + reqNew + `","ok":true,"result":{"bound":2}}`),
		}); err != nil {
			t.Fatal(err)
		}
		newResp, err := readJSONEnvelope(ctx, adminWS)
		if err != nil || newResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response for %s, got %v err=%v", reqNew, newResp, err)
		}
		var newPayload protocol.RpcResponsePayload
		if err := json.Unmarshal(newResp.Payload, &newPayload); err != nil || !newPayload.Ok || newPayload.RequestID != reqNew {
			t.Fatalf("expected ok:true for %s, got %+v err=%v", reqNew, newPayload, err)
		}
	})
}

func TestRevocation_HostReconnectReplacement_ClosesOldSocketBeforeUnlockAndInterleavesWithRevoke(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	type wsReadResult struct {
		frames []*protocol.Envelope
		err    error
	}

	readUntilClose := func(ws *websocket.Conn) wsReadResult {
		var out wsReadResult
		for {
			env, err := readJSONEnvelope(ctx, ws)
			if err != nil {
				out.err = err
				return out
			}
			out.frames = append(out.frames, env)
		}
	}

	assertReplacedClose := func(t *testing.T, res wsReadResult) {
		t.Helper()
		if res.err == nil {
			t.Fatal("expected old host socket to be closed by server on replacement")
		}
		if len(res.frames) != 0 {
			t.Fatalf("expected zero extra frames on replaced old socket, got %+v", res.frames)
		}
		if status := websocket.CloseStatus(res.err); status != -1 && status != websocket.StatusPolicyViolation {
			t.Fatalf("expected EOF or StatusPolicyViolation (%d) on replaced old socket, got %d (err=%v)", websocket.StatusPolicyViolation, status, res.err)
		}
	}

	postRevoke := func(t *testing.T, ts *httptest.Server, hostID string) int {
		t.Helper()
		payload, _ := json.Marshal(protocol.HostRevokeRequest{HostID: hostID})
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/hosts/revoke", bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			var body protocol.HostRevokeResponse
			if err := protocol.DecodeHTTPJSONBody(resp.Body, &body); err != nil || !body.Revoked || body.HostID != hostID {
				t.Fatalf("unexpected revoke response: %+v err=%v", body, err)
			}
		}
		return resp.StatusCode
	}

	t.Run("post-replacement revoke runs before new auth.ok send fails and old socket is already server-closed", func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(ctx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)
		rtr.SetHostStore(baseStore)

		var hookMu sync.Mutex
		hookArmed := false
		trackExit := false
		enteredPostAdmission := make(chan struct{})
		releasePostAdmission := make(chan struct{})
		ws2HandlerExited := make(chan struct{})

		wsHandler := hostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger, func(_ string, _ *wsconn.WSConn) {
			hookMu.Lock()
			armed := hookArmed
			if armed {
				hookArmed = false
			}
			hookMu.Unlock()
			if armed {
				close(enteredPostAdmission)
				<-releasePostAdmission
			}
		})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(baseStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", func(w http.ResponseWriter, r *http.Request) {
			hookMu.Lock()
			exitTracked := trackExit
			if exitTracked {
				trackExit = false
			}
			hookMu.Unlock()
			if exitTracked {
				defer close(ws2HandlerExited)
			}
			wsHandler(w, r)
		})
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		const hostID = "host_repl_revoke_interleave_01"
		const keyID = "key_repl_revoke_01"
		pubKey, privKey := seedClaimedHost(t, ctx, baseStore, hostID, keyID)

		ws1, ok1, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok1 == nil || ok1.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws1 auth failed: %v err=%v", ok1, err)
		}
		defer ws1.Close(websocket.StatusNormalClosure, "done")

		oldConn, ok := reg.GetHost(hostID)
		if !ok || oldConn == nil {
			t.Fatal("expected ws1 registered in registry")
		}

		ws1Done := make(chan wsReadResult, 1)
		go func() {
			ws1Done <- readUntilClose(ws1)
		}()

		hookMu.Lock()
		hookArmed = true
		trackExit = true
		hookMu.Unlock()

		ws2Done := make(chan wsReadResult, 1)
		go func() {
			ws2, first, dialErr := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
			if dialErr != nil {
				ws2Done <- wsReadResult{err: dialErr}
				return
			}
			res := readUntilClose(ws2)
			if first != nil {
				res.frames = append([]*protocol.Envelope{first}, res.frames...)
			}
			_ = ws2.Close(websocket.StatusNormalClosure, "done")
			ws2Done <- res
		}()

		// Pause ws2 immediately after RegisterHost + oldConn close + unlockHost(), before SendEnvelope(authOk).
		<-enteredPostAdmission

		// Before auth.ok is enqueued on ws2 and before revoke runs:
		// 1) ws1 is already server-closed and send-disabled.
		// 2) ws2 is NOT yet online/routable via GetHost/IsHostOnline/GetHosts, yet remains evictable by revoke.
		assertReplacedClose(t, <-ws1Done)
		if sendErr := oldConn.SendEnvelope(protocol.NewPongEnvelope("msg_dead_old", "")); !errors.Is(sendErr, wsconn.ErrClosed) {
			t.Fatalf("expected oldConn invalidated with ErrClosed before unlock, got %v", sendErr)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("expected host not yet online before auth.ok is enqueued")
		}
		if curConn, online := reg.GetHost(hostID); online || curConn != nil {
			t.Fatalf("expected GetHost to return (nil, false) before auth.ok, got (%v, %t)", curConn, online)
		}

		// Revoke interleaves before ws2 sends auth.ok: must evict ws2 and return 200.
		if status := postRevoke(t, ts, hostID); status != http.StatusOK {
			t.Fatalf("expected 200 on revoke, got %d", status)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("expected host offline in registry when HTTP revoke returned 200")
		}

		// Release ws2 so SendEnvelope(authOk) hits ErrClosed and handler exits cleanly.
		close(releasePostAdmission)
		<-ws2HandlerExited

		ws2Res := <-ws2Done
		if ws2Res.err == nil {
			t.Fatal("expected ws2 closed by revoke eviction")
		}
		if len(ws2Res.frames) != 1 || ws2Res.frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected ws2 to receive exactly 1 forbidden error (no auth.ok or server.draining), got %+v", ws2Res.frames)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(ws2Res.frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden on ws2, got %+v err=%v", sErr, err)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("expected host offline after ws2 exit")
		}

		// Subsequent reconnect attempt with revoked key receives single forbidden.
		ws3, reFrame, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if ws3 != nil {
			defer ws3.Close(websocket.StatusNormalClosure, "done")
		}
		if err != nil || reFrame == nil || reFrame.Type != protocol.FrameTypeError {
			t.Fatalf("expected forbidden frame on reconnect after revoke, got %v err=%v", reFrame, err)
		}
		var reErr protocol.StructuredError
		if err := json.Unmarshal(reFrame.Payload, &reErr); err != nil || reErr.Code != protocol.ErrCodeForbidden || reErr.Retryable {
			t.Fatalf("expected non-retryable forbidden on reconnect, got %+v err=%v", reErr, err)
		}
	})

	t.Run("post-replacement new auth.ok send failure still closes old socket and cleans up new registration", func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(ctx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)
		rtr.SetHostStore(baseStore)

		var hookMu sync.Mutex
		hookArmed := false
		trackExit := false
		var capturedNewConn *wsconn.WSConn
		enteredPostAdmission := make(chan struct{})
		releasePostAdmission := make(chan struct{})
		ws2HandlerExited := make(chan struct{})

		wsHandler := hostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger, func(_ string, c *wsconn.WSConn) {
			hookMu.Lock()
			armed := hookArmed
			if armed {
				hookArmed = false
				capturedNewConn = c
			}
			hookMu.Unlock()
			if armed {
				close(enteredPostAdmission)
				<-releasePostAdmission
			}
		})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(baseStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", func(w http.ResponseWriter, r *http.Request) {
			hookMu.Lock()
			exitTracked := trackExit
			if exitTracked {
				trackExit = false
			}
			hookMu.Unlock()
			if exitTracked {
				defer close(ws2HandlerExited)
			}
			wsHandler(w, r)
		})
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		const hostID = "host_repl_send_fail_01"
		const keyID = "key_repl_send_fail_01"
		pubKey, privKey := seedClaimedHost(t, ctx, baseStore, hostID, keyID)

		ws1, ok1, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok1 == nil || ok1.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws1 auth failed: %v err=%v", ok1, err)
		}
		defer ws1.Close(websocket.StatusNormalClosure, "done")

		oldConn, ok := reg.GetHost(hostID)
		if !ok || oldConn == nil {
			t.Fatal("expected ws1 registered")
		}

		ws1Done := make(chan wsReadResult, 1)
		go func() {
			ws1Done <- readUntilClose(ws1)
		}()

		hookMu.Lock()
		hookArmed = true
		trackExit = true
		hookMu.Unlock()

		ws2Done := make(chan wsReadResult, 1)
		go func() {
			ws2, first, dialErr := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
			if dialErr != nil {
				ws2Done <- wsReadResult{err: dialErr}
				return
			}
			res := readUntilClose(ws2)
			if first != nil {
				res.frames = append([]*protocol.Envelope{first}, res.frames...)
			}
			_ = ws2.Close(websocket.StatusNormalClosure, "done")
			ws2Done <- res
		}()

		<-enteredPostAdmission

		// Old socket is already closed by server even before ws2 attempts auth.ok send,
		// and ws2 is not yet online/routable.
		assertReplacedClose(t, <-ws1Done)
		if sendErr := oldConn.SendEnvelope(protocol.NewPongEnvelope("msg_dead_old_2", "")); !errors.Is(sendErr, wsconn.ErrClosed) {
			t.Fatalf("expected oldConn invalidated with ErrClosed, got %v", sendErr)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("expected ws2 not yet online before auth.ok send")
		}

		// Force ws2's auth.ok SendEnvelope to fail after replacement without revoke.
		hookMu.Lock()
		newConn := capturedNewConn
		hookMu.Unlock()
		if newConn == nil || newConn == oldConn {
			t.Fatal("expected captured newConn distinct from oldConn")
		}
		newConn.DisableSend()
		newConn.Close(websocket.StatusGoingAway, "simulated_new_send_failure")

		close(releasePostAdmission)
		<-ws2HandlerExited

		ws2Res := <-ws2Done
		if ws2Res.err == nil || len(ws2Res.frames) != 0 {
			t.Fatalf("expected ws2 closed with 0 frames on simulated send failure, got %+v err=%v", ws2Res.frames, ws2Res.err)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("expected host unregistered after ws2 early exit on auth.ok send failure")
		}

		// Normal same-binding reconnect still works cleanly, and subsequent revoke evicts it.
		ws3, ok3, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok3 == nil || ok3.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected ws3 normal reconnect auth.ok, got %v err=%v", ok3, err)
		}
		defer ws3.Close(websocket.StatusNormalClosure, "done")

		ws3Done := make(chan wsReadResult, 1)
		go func() {
			ws3Done <- readUntilClose(ws3)
		}()

		if status := postRevoke(t, ts, hostID); status != http.StatusOK {
			t.Fatalf("expected 200 on revoke of ws3, got %d", status)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("expected host offline after ws3 revoke")
		}
		ws3Res := <-ws3Done
		if ws3Res.err == nil || len(ws3Res.frames) != 1 || ws3Res.frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected ws3 evicted with single error frame, got %+v err=%v", ws3Res.frames, ws3Res.err)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(ws3Res.frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden on ws3, got %+v err=%v", sErr, err)
		}
	})

	t.Run("pending auth publication rejects admin rpc.request and resume until auth.ok is enqueued and activated across rebind and normal reconnect", func(t *testing.T) {
		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(ctx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.PairingTTL = 5 * time.Minute
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)
		rtr.SetHostStore(baseStore)

		var hookMu sync.Mutex
		armAfterAdmission := false
		var enteredAfterAdmission chan struct{}
		var releaseAfterAdmission chan struct{}

		wsHandler := hostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger, func(_ string, _ *wsconn.WSConn) {
			hookMu.Lock()
			armed := armAfterAdmission
			release := releaseAfterAdmission
			entered := enteredAfterAdmission
			if armed {
				armAfterAdmission = false
			}
			hookMu.Unlock()
			if armed {
				close(entered)
				<-release
			}
		})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/pairings/start", PairingStartHandler(baseStore, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/pairings/claim", PairingClaimHandlerWithRegistry(baseStore, sessionStore, reg, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(baseStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", wsHandler)
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		const hostID = "host_auth_pub_order_01"
		const keyID = "key_auth_pub_order_01"
		pubKey, privKey := seedClaimedHost(t, ctx, baseStore, hostID, keyID)

		adminWS := connectAndAuthAdmin(t, ctx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		assertAdminOfflineError := func(reqID string) {
			t.Helper()
			resp, err := readJSONEnvelope(ctx, adminWS)
			if err != nil {
				t.Fatalf("read admin error for %s: %v", reqID, err)
			}
			if resp.Type != protocol.FrameTypeError || resp.ID != reqID {
				t.Fatalf("expected error frame for %s, got %+v", reqID, resp)
			}
			var sErr protocol.StructuredError
			if err := json.Unmarshal(resp.Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeHostOffline || !sErr.Retryable {
				t.Fatalf("expected retryable host_offline for %s, got %+v err=%v", reqID, sErr, err)
			}
		}

		sendReadRPCAndExpectOffline := func(reqID string) {
			t.Helper()
			if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
				V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
				SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
			}); err != nil {
				t.Fatal(err)
			}
			assertAdminOfflineError(reqID)
		}

		sendResumeAndExpectOffline := func(resID string) {
			t.Helper()
			if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
				V: 1, Type: protocol.FrameTypeResume, ID: resID, HostID: hostID,
				SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"resumeFrom":0}`),
			}); err != nil {
				t.Fatal(err)
			}
			assertAdminOfflineError(resID)
		}

		// Connect initial ws1 (binding epoch 1).
		ws1, ok1, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok1 == nil || ok1.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws1 auth failed: %v err=%v", ok1, err)
		}
		defer ws1.Close(websocket.StatusNormalClosure, "done")

		ws1Done := make(chan wsReadResult, 1)
		go func() {
			ws1Done <- readUntilClose(ws1)
		}()

		// Arm pending-auth pause for ws2 reconnect.
		hookMu.Lock()
		enteredAfterAdmission = make(chan struct{})
		releaseAfterAdmission = make(chan struct{})
		armAfterAdmission = true
		hookMu.Unlock()

		type dialHostFirstFrame struct {
			ws    *websocket.Conn
			first *protocol.Envelope
			err   error
		}
		ws2FirstCh := make(chan dialHostFirstFrame, 1)
		go func() {
			ws2, first, dialErr := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
			ws2FirstCh <- dialHostFirstFrame{ws: ws2, first: first, err: dialErr}
		}()

		// Paused at onAfterAdmission (old ws1 closed in lifecycle lock, ws2 pending before auth.ok enqueued & activated).
		<-enteredAfterAdmission
		assertReplacedClose(t, <-ws1Done)
		if reg.IsHostOnline(hostID) {
			t.Fatal("host must not be online during pending auth publication pause")
		}
		if got, ok := reg.GetHost(hostID); ok || got != nil {
			t.Fatalf("GetHost must return (nil, false) during pending auth pause, got (%v, %t)", got, ok)
		}
		if hosts := reg.GetHosts(); len(hosts) != 0 {
			t.Fatalf("GetHosts must be empty during pending auth pause, got %d", len(hosts))
		}
		sendReadRPCAndExpectOffline("req_pause_after_admission")
		sendResumeAndExpectOffline("res_pause_after_admission")

		// Release ws2 -> ActivateHostWithFrame atomically enqueues auth.ok and activates ws2.
		close(releaseAfterAdmission)
		ws2Res := <-ws2FirstCh
		if ws2Res.err != nil {
			t.Fatalf("ws2 dial failed: %v", ws2Res.err)
		}
		ws2 := ws2Res.ws
		defer ws2.Close(websocket.StatusNormalClosure, "done")

		// Crucial invariant: the very first frame ws2 receives after challenge MUST be auth.ok (no business frames before auth.ok).
		if ws2Res.first == nil || ws2Res.first.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected ws2 first frame to be auth.ok, got %+v", ws2Res.first)
		}
		curConn, online := reg.GetHost(hostID)
		if !online || curConn == nil || curConn.BindingEpoch() != 1 {
			t.Fatalf("expected active ws2 with binding epoch 1, online=%t conn=%v", online, curConn)
		}

		// After auth.ok, read-only RPC and resume succeed and arrive after auth.ok.
		const reqPostAuth = "req_post_auth_ok_01"
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqPostAuth, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		gotRPC, err := readJSONEnvelope(ctx, ws2)
		if err != nil || gotRPC.Type != protocol.FrameTypeRpcRequest || gotRPC.ID != reqPostAuth {
			t.Fatalf("expected ws2 to receive rpc.request %s after auth.ok, got %+v err=%v", reqPostAuth, gotRPC, err)
		}
		if err := sendJSONEnvelope(ctx, ws2, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_post_auth_ok_resp", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"requestId":"` + reqPostAuth + `","ok":true,"result":{"epoch":1}}`),
		}); err != nil {
			t.Fatal(err)
		}
		adminRPCResp, err := readJSONEnvelope(ctx, adminWS)
		if err != nil || adminRPCResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response for %s, got %+v err=%v", reqPostAuth, adminRPCResp, err)
		}

		const resPostAuth = "res_post_auth_ok_01"
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeResume, ID: resPostAuth, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"resumeFrom":0}`),
		}); err != nil {
			t.Fatal(err)
		}
		gotResume, err := readJSONEnvelope(ctx, ws2)
		if err != nil || gotResume.Type != protocol.FrameTypeResume || gotResume.ID != resPostAuth {
			t.Fatalf("expected ws2 to receive resume %s after auth.ok, got %+v err=%v", resPostAuth, gotResume, err)
		}

		// Pre-emptive revoke while ws2b is paused at onAfterAdmission cancels ws2b with single forbidden (no auth.ok, no business frames).
		ws2Done := make(chan wsReadResult, 1)
		go func() {
			ws2Done <- readUntilClose(ws2)
		}()
		hookMu.Lock()
		enteredAfterAdmission = make(chan struct{})
		releaseAfterAdmission = make(chan struct{})
		armAfterAdmission = true
		hookMu.Unlock()

		ws2bDone := make(chan wsReadResult, 1)
		go func() {
			ws2b, first, dialErr := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
			if dialErr != nil {
				ws2bDone <- wsReadResult{err: dialErr}
				return
			}
			res := readUntilClose(ws2b)
			if first != nil {
				res.frames = append([]*protocol.Envelope{first}, res.frames...)
			}
			_ = ws2b.Close(websocket.StatusNormalClosure, "done")
			ws2bDone <- res
		}()

		<-enteredAfterAdmission
		assertReplacedClose(t, <-ws2Done)
		if status := postRevoke(t, ts, hostID); status != http.StatusOK {
			t.Fatalf("expected 200 on pre-activate revoke, got %d", status)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("host must be offline immediately after pre-activate revoke")
		}
		close(releaseAfterAdmission)
		ws2bRes := <-ws2bDone
		if ws2bRes.err == nil || len(ws2bRes.frames) != 1 || ws2bRes.frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected ws2b closed with single forbidden error frame, got %+v err=%v", ws2bRes.frames, ws2bRes.err)
		}
		var ws2bErr protocol.StructuredError
		if err := json.Unmarshal(ws2bRes.frames[0].Payload, &ws2bErr); err != nil || ws2bErr.Code != protocol.ErrCodeForbidden || ws2bErr.Retryable {
			t.Fatalf("expected non-retryable forbidden on ws2b, got %+v err=%v", ws2bErr, err)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("host must remain offline after revoked ws2b exits")
		}

		// Rebind same host with same key (binding epoch 2), pause at onAfterAdmission, verify offline for RPC/resume, then activate + normal reconnect.
		const rebindSecret = "auth_pub_rebind_secret_43_chars_ok_123456789"
		rebindSecretHash := protocol.ComputePairingSecretHash(rebindSecret)
		rebindProof, err := protocol.SignCanonicalPayload(privKey, protocol.BuildPairingStartCanonicalPayload(hostID, keyID, pubKey, rebindSecretHash))
		if err != nil {
			t.Fatal(err)
		}
		postJSON := func(path string, body any, token string) (int, []byte) {
			data, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+path, bytes.NewReader(data))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Content-Type", "application/json")
			if token != "" {
				req.Header.Set("Authorization", "Bearer "+token)
			}
			resp, err := ts.Client().Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			raw, err := io.ReadAll(resp.Body)
			if err != nil {
				t.Fatal(err)
			}
			return resp.StatusCode, raw
		}
		startStatus, startRaw := postJSON("/v1/pairings/start", protocol.PairingStartRequest{
			HostID: hostID, KeyID: keyID, PublicKey: pubKey, DisplayName: "Rebound Host", SecretHash: rebindSecretHash, Proof: rebindProof,
		}, "")
		if startStatus != http.StatusOK {
			t.Fatalf("pairing start failed: %d %s", startStatus, string(startRaw))
		}
		var startResp protocol.PairingStartResponse
		if err := json.Unmarshal(startRaw, &startResp); err != nil {
			t.Fatal(err)
		}
		if claimStatus, claimRaw := postJSON("/v1/pairings/claim", protocol.PairingClaimRequest{
			PairingID: startResp.PairingID, Secret: rebindSecret,
		}, testDevAdminToken); claimStatus != http.StatusOK {
			t.Fatalf("pairing claim failed: %d %s", claimStatus, string(claimRaw))
		}
		hookMu.Lock()
		enteredAfterAdmission = make(chan struct{})
		releaseAfterAdmission = make(chan struct{})
		armAfterAdmission = true
		hookMu.Unlock()

		ws3FirstCh := make(chan dialHostFirstFrame, 1)
		go func() {
			ws3, first, dialErr := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
			ws3FirstCh <- dialHostFirstFrame{ws: ws3, first: first, err: dialErr}
		}()

		<-enteredAfterAdmission
		sendReadRPCAndExpectOffline("req_epoch2_pending")
		sendResumeAndExpectOffline("res_epoch2_pending")
		close(releaseAfterAdmission)

		ws3Res := <-ws3FirstCh
		if ws3Res.err != nil || ws3Res.first == nil || ws3Res.first.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected ws3 auth.ok on epoch 2, got %+v err=%v", ws3Res.first, ws3Res.err)
		}
		ws3 := ws3Res.ws
		defer ws3.Close(websocket.StatusNormalClosure, "done")
		if c3, ok3 := reg.GetHost(hostID); !ok3 || c3.BindingEpoch() != 2 {
			t.Fatalf("expected active ws3 with binding epoch 2, ok=%t conn=%v", ok3, c3)
		}

		// Normal reconnect ws4 replaces ws3 and stays routable at epoch 2.
		ws4, ok4, err := dialChallengeAuthHost(t, ctx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ok4 == nil || ok4.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected ws4 normal reconnect auth.ok, got %+v err=%v", ok4, err)
		}
		defer ws4.Close(websocket.StatusNormalClosure, "done")
		if _, _, readErr := ws3.Read(ctx); readErr == nil {
			t.Fatal("expected replaced ws3 to close on normal reconnect")
		}

		const reqEpoch2 = "req_epoch2_active_01"
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqEpoch2, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		gotEpoch2Req, err := readJSONEnvelope(ctx, ws4)
		if err != nil || gotEpoch2Req.ID != reqEpoch2 {
			t.Fatalf("expected ws4 to receive %s after auth.ok, got %+v err=%v", reqEpoch2, gotEpoch2Req, err)
		}
		if err := sendJSONEnvelope(ctx, ws4, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_epoch2_resp", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"requestId":"` + reqEpoch2 + `","ok":true,"result":{"epoch":2}}`),
		}); err != nil {
			t.Fatal(err)
		}
		adminEpoch2Resp, err := readJSONEnvelope(ctx, adminWS)
		if err != nil || adminEpoch2Resp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response for %s, got %+v err=%v", reqEpoch2, adminEpoch2Resp, err)
		}
		var epoch2Payload protocol.RpcResponsePayload
		if err := json.Unmarshal(adminEpoch2Resp.Payload, &epoch2Payload); err != nil || !epoch2Payload.Ok || epoch2Payload.RequestID != reqEpoch2 {
			t.Fatalf("expected ok:true for %s, got %+v err=%v", reqEpoch2, epoch2Payload, err)
		}
	})

	t.Run("activation serializes behind committed revoke before EvictHost without blocking other hosts", func(t *testing.T) {
		subCtx, subCancel := context.WithTimeout(ctx, 10*time.Second)
		defer subCancel()

		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(subCtx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)

		const hostA = "host_activate_revoke_order_a"
		const keyA = "key_activate_revoke_order_a"
		const hostB = "host_activate_revoke_order_b"
		const keyB = "key_activate_revoke_order_b"

		revokeCommitted := make(chan struct{})
		releaseRevoke := make(chan struct{})
		var releaseRevokeOnce sync.Once
		releaseRevokeFn := func() {
			releaseRevokeOnce.Do(func() { close(releaseRevoke) })
		}
		var revokeBarrierReleased atomic.Bool
		var revokeBarrierEarlyExit atomic.Bool
		var revokeHookOnce sync.Once
		hookedStore := &blockingActiveCheckStore{
			PairingStore: baseStore,
			onRevokeCommitted: func(id string) {
				if id == hostA {
					revokeHookOnce.Do(func() {
						close(revokeCommitted)
						select {
						case <-releaseRevoke:
							revokeBarrierReleased.Store(true)
						case <-subCtx.Done():
							revokeBarrierEarlyExit.Store(true)
						case <-time.After(5 * time.Second):
							revokeBarrierEarlyExit.Store(true)
						}
					})
				}
			},
		}
		rtr.SetHostStore(hookedStore)

		var hookMu sync.Mutex
		armAdmissionHost := ""
		trackExitHost := ""
		enteredAfterAdmission := make(chan struct{})
		releaseAfterAdmission := make(chan struct{})
		var releaseAdmissionOnce sync.Once
		releaseAdmissionFn := func() {
			releaseAdmissionOnce.Do(func() { close(releaseAfterAdmission) })
		}
		var admissionBarrierEarlyExit atomic.Bool
		wsAHandlerExited := make(chan struct{})

		wsHandler := hostWSHandler(rtr, reg, hookedStore, cfg, logger, auditLogger, func(hid string, _ *wsconn.WSConn) {
			hookMu.Lock()
			armed := hid == armAdmissionHost
			if armed {
				armAdmissionHost = ""
			}
			hookMu.Unlock()
			if armed {
				close(enteredAfterAdmission)
				select {
				case <-releaseAfterAdmission:
				case <-subCtx.Done():
					admissionBarrierEarlyExit.Store(true)
				case <-time.After(5 * time.Second):
					admissionBarrierEarlyExit.Store(true)
				}
			}
		})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(hookedStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", func(w http.ResponseWriter, r *http.Request) {
			hookMu.Lock()
			exitHost := trackExitHost
			if exitHost != "" {
				trackExitHost = ""
			}
			hookMu.Unlock()
			if exitHost != "" {
				defer close(wsAHandlerExited)
			}
			wsHandler(w, r)
		})
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()
		// Release barriers before ts.Close() runs (LIFO defer order) so no handler hangs shutdown on early failure.
		defer func() {
			subCancel()
			releaseAdmissionFn()
			releaseRevokeFn()
		}()

		pubA, privA := seedClaimedHost(t, subCtx, baseStore, hostA, keyA)
		pubB, privB := seedClaimedHost(t, subCtx, baseStore, hostB, keyB)

		adminWS := connectAndAuthAdmin(t, subCtx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		// Connect initial wsA0 for hostA so replacement + pending state are both exercised.
		wsA0, okA0, err := dialChallengeAuthHost(t, subCtx, ts, hostA, keyA, pubA, privA)
		if err != nil || okA0 == nil || okA0.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("wsA0 auth failed: %v err=%v", okA0, err)
		}
		defer wsA0.Close(websocket.StatusNormalClosure, "done")
		wsA0Done := make(chan wsReadResult, 1)
		go func() { wsA0Done <- readUntilClose(wsA0) }()

		// Arm wsA1 to pause right after RegisterPendingHost + oldConn close + unlockHost().
		hookMu.Lock()
		armAdmissionHost = hostA
		trackExitHost = hostA
		hookMu.Unlock()

		type wsA1TerminalResult struct {
			first    *protocol.Envelope
			nextMsg  websocket.MessageType
			nextData []byte
			nextErr  error
			dialErr  error
		}
		wsA1ResCh := make(chan wsA1TerminalResult, 1)
		go func() {
			wsA1, first, dialErr := dialChallengeAuthHost(t, subCtx, ts, hostA, keyA, pubA, privA)
			if dialErr != nil {
				wsA1ResCh <- wsA1TerminalResult{dialErr: dialErr}
				return
			}
			if wsA1 == nil {
				wsA1ResCh <- wsA1TerminalResult{
					first:   first,
					dialErr: errors.New("unexpected non-challenge handshake response before host.auth"),
				}
				return
			}
			defer wsA1.Close(websocket.StatusNormalClosure, "done")
			nextMsg, nextData, nextErr := wsA1.Read(subCtx)
			wsA1ResCh <- wsA1TerminalResult{
				first:    first,
				nextMsg:  nextMsg,
				nextData: nextData,
				nextErr:  nextErr,
			}
		}()

		select {
		case <-enteredAfterAdmission:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA1 admission pause: %v", subCtx.Err())
		}
		select {
		case wsA0Res := <-wsA0Done:
			assertReplacedClose(t, wsA0Res)
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA0 replacement close: %v", subCtx.Err())
		}
		if reg.IsHostOnline(hostA) {
			t.Fatal("hostA must remain invisible before activation")
		}

		// Start revoke for hostA: acquires LockHostLifecycle(hostA), commits SQLite revoked_at,
		// and pauses BEFORE calling reg.EvictHost(hostA).
		type revokeResult struct {
			status int
			body   protocol.HostRevokeResponse
			err    error
		}
		revokeStatusCh := make(chan revokeResult, 1)
		go func() {
			payload, err := json.Marshal(protocol.HostRevokeRequest{HostID: hostA})
			if err != nil {
				revokeStatusCh <- revokeResult{err: err}
				return
			}
			req, err := http.NewRequestWithContext(subCtx, http.MethodPost, ts.URL+"/v1/hosts/revoke", bytes.NewReader(payload))
			if err != nil {
				revokeStatusCh <- revokeResult{err: err}
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
			resp, err := ts.Client().Do(req)
			if err != nil {
				revokeStatusCh <- revokeResult{err: err}
				return
			}
			defer resp.Body.Close()
			var body protocol.HostRevokeResponse
			if resp.StatusCode == http.StatusOK {
				if err := protocol.DecodeHTTPJSONBody(resp.Body, &body); err != nil {
					revokeStatusCh <- revokeResult{status: resp.StatusCode, err: err}
					return
				}
			}
			revokeStatusCh <- revokeResult{status: resp.StatusCode, body: body}
		}()

		select {
		case <-revokeCommitted:
		case res := <-revokeStatusCh:
			t.Fatalf("revoke finished before barrier: status=%d err=%v", res.status, res.err)
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for revokeCommitted: %v", subCtx.Err())
		}

		// Release wsA1 so it pre-encodes auth.ok and blocks on LockHostLifecycle(hostA)
		// before ActivateHostWithFrame.
		releaseAdmissionFn()
		if admissionBarrierEarlyExit.Load() {
			t.Fatal("admission barrier timed out or canceled before explicit release")
		}

		waitDeadline := time.NewTimer(3 * time.Second)
		defer waitDeadline.Stop()
		ticker := time.NewTicker(time.Millisecond)
		defer ticker.Stop()
		for reg.HostLifecycleRefs(hostA) < 2 {
			select {
			case <-waitDeadline.C:
				t.Fatalf("timed out waiting for wsA1 activation to contend on LockHostLifecycle(hostA); refs=%d", reg.HostLifecycleRefs(hostA))
			case <-subCtx.Done():
				t.Fatalf("context canceled waiting for wsA1 lifecycle contention: %v", subCtx.Err())
			case <-ticker.C:
			}
		}

		// While HostRevokeHandler holds LockHostLifecycle(hostA) post-SQLite-commit and
		// wsA1 is blocked waiting to activate:
		// 1) hostA must remain offline and wsA1 must not have activated or exited.
		if reg.IsHostOnline(hostA) {
			t.Fatal("hostA must not become online while revoke holds lifecycle lock")
		}
		if cur, online := reg.GetHost(hostA); online || cur != nil {
			t.Fatalf("GetHost(hostA) must return (nil, false), got (%v, %t)", cur, online)
		}
		select {
		case <-wsAHandlerExited:
			t.Fatal("wsA1 handler must still be serialized on LockHostLifecycle(hostA)")
		default:
		}

		// 2) Unrelated hostB must authenticate, activate, and serve RPCs without being stalled.
		wsB, okB, err := dialChallengeAuthHost(t, subCtx, ts, hostB, keyB, pubB, privB)
		if err != nil || okB == nil || okB.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected hostB to authenticate while hostA lifecycle lock is held, got %+v err=%v", okB, err)
		}
		defer wsB.Close(websocket.StatusNormalClosure, "done")
		if !reg.IsHostOnline(hostB) {
			t.Fatal("expected hostB online while hostA lifecycle lock is held")
		}

		const reqHostB = "req_host_b_unblocked_01"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqHostB, HostID: hostB,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		gotBReq, err := readJSONEnvelope(subCtx, wsB)
		if err != nil || gotBReq.ID != reqHostB {
			t.Fatalf("expected hostB to receive %s, got %+v err=%v", reqHostB, gotBReq, err)
		}
		if err := sendJSONEnvelope(subCtx, wsB, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_host_b_ok", HostID: hostB,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"requestId":"` + reqHostB + `","ok":true,"result":{"ready":true}}`),
		}); err != nil {
			t.Fatal(err)
		}
		adminBResp, err := readJSONEnvelope(subCtx, adminWS)
		if err != nil || adminBResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response from hostB, got %+v err=%v", adminBResp, err)
		}
		var bPayload protocol.RpcResponsePayload
		if err := json.Unmarshal(adminBResp.Payload, &bPayload); err != nil || !bPayload.Ok || bPayload.RequestID != reqHostB {
			t.Fatalf("expected ok:true for hostB %s, got %+v err=%v", reqHostB, bPayload, err)
		}

		// 3) Admin RPC to revoked hostA returns non-retryable not_found (never host_offline).
		const reqHostA = "req_host_a_revoked_pre_evict_01"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqHostA, HostID: hostA,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		adminAResp, err := readJSONEnvelope(subCtx, adminWS)
		if err != nil || adminAResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response for revoked hostA, got %+v err=%v", adminAResp, err)
		}
		var aPayload protocol.RpcResponsePayload
		if err := json.Unmarshal(adminAResp.Payload, &aPayload); err != nil || aPayload.Ok || aPayload.RequestID != reqHostA || aPayload.Error == nil || aPayload.Error.Code != protocol.ErrCodeNotFound || aPayload.Error.Retryable {
			t.Fatalf("expected non-retryable not_found for hostA, got %+v err=%v", aPayload, err)
		}

		// Ensure hostB completed while hostA's revoke barrier was STILL held (did not timeout-release).
		if revokeBarrierEarlyExit.Load() {
			t.Fatal("revoke barrier exited early (timeout or cancel) before hostB completed")
		}
		select {
		case earlyRevRes := <-revokeStatusCh:
			t.Fatalf("hostA revoke completed before explicit barrier release: %+v", earlyRevRes)
		default:
		}

		// Release HostRevokeHandler so EvictHost + forbidden eviction finish, then wsA1 unblocks.
		releaseRevokeFn()
		var revRes revokeResult
		select {
		case revRes = <-revokeStatusCh:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for revoke response: %v", subCtx.Err())
		}
		if !revokeBarrierReleased.Load() || revokeBarrierEarlyExit.Load() {
			t.Fatalf("expected explicit revoke barrier release without timeout/cancel, released=%t earlyExit=%t", revokeBarrierReleased.Load(), revokeBarrierEarlyExit.Load())
		}
		if revRes.err != nil || revRes.status != http.StatusOK || !revRes.body.Revoked || revRes.body.HostID != hostA {
			t.Fatalf("unexpected hostA revoke result: %+v", revRes)
		}

		select {
		case <-wsAHandlerExited:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA1 handler exit: %v", subCtx.Err())
		}

		var wsA1Res wsA1TerminalResult
		select {
		case wsA1Res = <-wsA1ResCh:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA1 terminal result: %v", subCtx.Err())
		}
		if wsA1Res.dialErr != nil {
			t.Fatalf("wsA1 dial/first-frame read failed: %v", wsA1Res.dialErr)
		}
		if wsA1Res.first == nil || wsA1Res.first.Type != protocol.FrameTypeError {
			t.Fatalf("expected wsA1 first frame to be error (never auth.ok), got %+v", wsA1Res.first)
		}
		var rawErrFields map[string]json.RawMessage
		if err := json.Unmarshal(wsA1Res.first.Payload, &rawErrFields); err != nil {
			t.Fatalf("unmarshal wsA1 error raw fields: %v", err)
		}
		retryableRaw, hasRetryable := rawErrFields["retryable"]
		if !hasRetryable || string(bytes.TrimSpace(retryableRaw)) != "false" {
			t.Fatalf("expected explicit retryable:false field on wsA1 error payload, got %s", string(wsA1Res.first.Payload))
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(wsA1Res.first.Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden on wsA1, got %+v err=%v", sErr, err)
		}
		if wsA1Res.nextErr == nil {
			t.Fatalf("expected no extra frame after forbidden on wsA1, got msgType=%v data=%s", wsA1Res.nextMsg, string(wsA1Res.nextData))
		}
		if status := websocket.CloseStatus(wsA1Res.nextErr); status != websocket.StatusPolicyViolation {
			t.Fatalf("expected revocation close StatusPolicyViolation (%d) after single forbidden frame, got status=%d err=%v", websocket.StatusPolicyViolation, status, wsA1Res.nextErr)
		}
		if reg.IsHostOnline(hostA) {
			t.Fatal("hostA must remain offline after revoke + wsA1 exit")
		}
		if !reg.IsHostOnline(hostB) {
			t.Fatal("hostB must remain online")
		}
		if refs := reg.HostLifecycleRefs(hostA); refs != 0 {
			t.Fatalf("expected hostA lifecycle lock refs cleaned up, got %d", refs)
		}
	})

	t.Run("activation before immediate revoke always delivers forbidden as final application frame before policy close", func(t *testing.T) {
		for iter := 0; iter < 10; iter++ {
			iterCtx, iterCancel := context.WithTimeout(ctx, 10*time.Second)
			ts, srv, _ := setupE2ETLSServer(t, nil)
			const hostID = "host_act_then_revoke_01"
			const keyID = "key_act_then_revoke_01"
			pubKey, privKey := seedClaimedHost(t, iterCtx, srv.PairingStore(), hostID, keyID)

			wsA, _, err := dialWS(iterCtx, ts, "/v1/ws/host", nil)
			if err != nil {
				iterCancel()
				t.Fatalf("iter %d dialWS: %v", iter, err)
			}
			chFrame, err := readJSONEnvelope(iterCtx, wsA)
			if err != nil || chFrame.Type != protocol.FrameTypeChallenge {
				_ = wsA.Close(websocket.StatusNormalClosure, "err")
				iterCancel()
				t.Fatalf("iter %d expected challenge, got %+v err=%v", iter, chFrame, err)
			}
			var ch protocol.ChallengePayload
			if err := json.Unmarshal(chFrame.Payload, &ch); err != nil {
				_ = wsA.Close(websocket.StatusNormalClosure, "err")
				iterCancel()
				t.Fatalf("iter %d unmarshal challenge: %v", iter, err)
			}
			sig, err := protocol.SignCanonicalPayload(privKey, protocol.BuildHostAuthCanonicalPayload(hostID, ch.Challenge, ch.ConnectionID, ch.IssuedAt))
			if err != nil {
				_ = wsA.Close(websocket.StatusNormalClosure, "err")
				iterCancel()
				t.Fatalf("iter %d sign host.auth: %v", iter, err)
			}
			authPayload, _ := json.Marshal(protocol.HostAuthPayload{
				HostID:          hostID,
				KeyID:           keyID,
				PublicKey:       pubKey,
				Signature:       sig,
				ClientVersion:   "1.0.0",
				ProtocolVersion: protocol.ProtocolVersion,
			})
			if err := sendJSONEnvelope(iterCtx, wsA, &protocol.Envelope{
				V:       protocol.ProtocolVersion,
				Type:    protocol.FrameTypeHostAuth,
				ID:      protocol.GenerateMessageID(),
				HostID:  hostID,
				SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
				Payload: authPayload,
			}); err != nil {
				_ = wsA.Close(websocket.StatusNormalClosure, "err")
				iterCancel()
				t.Fatalf("iter %d send host.auth: %v", iter, err)
			}

			type streamRes struct {
				frames    []*protocol.Envelope
				decodeErr error
				closeErr  error
			}
			streamCh := make(chan streamRes, 1)
			go func() {
				var out streamRes
				for {
					msgType, data, readErr := wsA.Read(iterCtx)
					if readErr != nil {
						out.closeErr = readErr
						streamCh <- out
						return
					}
					if msgType != websocket.MessageText {
						out.decodeErr = errors.New("unexpected non-text websocket message")
						streamCh <- out
						return
					}
					env, decErr := protocol.DecodeEnvelope(data)
					if decErr != nil {
						out.decodeErr = decErr
						streamCh <- out
						return
					}
					out.frames = append(out.frames, env)
				}
			}()

			// Wait until ActivateHostWithFrame has enqueued auth.ok and published online=true,
			// then immediately issue HTTP revoke.
			ticker := time.NewTicker(100 * time.Microsecond)
			for !srv.Registry().IsHostOnline(hostID) {
				select {
				case <-iterCtx.Done():
					ticker.Stop()
					_ = wsA.Close(websocket.StatusNormalClosure, "timeout")
					iterCancel()
					t.Fatalf("iter %d timed out waiting for host activation", iter)
				case <-ticker.C:
				}
			}
			ticker.Stop()

			status := postRevoke(t, ts, hostID)
			if status != http.StatusOK {
				_ = wsA.Close(websocket.StatusNormalClosure, "err")
				iterCancel()
				t.Fatalf("iter %d expected 200 revoke, got %d", iter, status)
			}
			if srv.Registry().IsHostOnline(hostID) {
				_ = wsA.Close(websocket.StatusNormalClosure, "err")
				iterCancel()
				t.Fatalf("iter %d host must be offline after revoke", iter)
			}

			var res streamRes
			select {
			case res = <-streamCh:
			case <-iterCtx.Done():
				_ = wsA.Close(websocket.StatusNormalClosure, "timeout")
				iterCancel()
				t.Fatalf("iter %d timed out reading terminal frames: %v", iter, iterCtx.Err())
			}
			_ = wsA.Close(websocket.StatusNormalClosure, "done")
			iterCancel()

			if res.decodeErr != nil {
				t.Fatalf("iter %d unexpected decode error: %v", iter, res.decodeErr)
			}
			if websocket.CloseStatus(res.closeErr) != websocket.StatusPolicyViolation {
				t.Fatalf("iter %d expected StatusPolicyViolation close, got status=%d err=%v frames=%+v", iter, websocket.CloseStatus(res.closeErr), res.closeErr, res.frames)
			}
			if len(res.frames) < 1 || len(res.frames) > 2 {
				t.Fatalf("iter %d expected 1 or 2 frames ([forbidden] or [auth.ok, forbidden]), got %d: %+v", iter, len(res.frames), res.frames)
			}
			if len(res.frames) == 2 && res.frames[0].Type != protocol.FrameTypeAuthOk {
				t.Fatalf("iter %d when 2 frames received, frame[0] must be auth.ok (never forbidden before auth.ok), got %s", iter, res.frames[0].Type)
			}
			last := res.frames[len(res.frames)-1]
			if last.Type != protocol.FrameTypeError {
				t.Fatalf("iter %d final application frame must be error(forbidden), got %s", iter, last.Type)
			}
			var rawFields map[string]json.RawMessage
			if err := json.Unmarshal(last.Payload, &rawFields); err != nil {
				t.Fatalf("iter %d unmarshal final payload: %v", iter, err)
			}
			if rRaw, ok := rawFields["retryable"]; !ok || string(bytes.TrimSpace(rRaw)) != "false" {
				t.Fatalf("iter %d expected explicit retryable:false on final forbidden frame, got %s", iter, string(last.Payload))
			}
			var sErr protocol.StructuredError
			if err := json.Unmarshal(last.Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
				t.Fatalf("iter %d expected non-retryable forbidden final frame, got %+v err=%v", iter, sErr, err)
			}
		}
	})

	t.Run("active host unsupported_version frame after revoke takeover still yields forbidden last and 1008 host_revoked close", func(t *testing.T) {
		subCtx, subCancel := context.WithTimeout(ctx, 10*time.Second)
		defer subCancel()

		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(subCtx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)
		rtr.SetHostStore(baseStore)

		const hostID = "host_unsup_vs_revoke_01"
		const keyID = "key_unsup_vs_revoke_01"

		var connMu sync.Mutex
		var capturedConn *wsconn.WSConn
		wsHandler := hostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger, func(hid string, c *wsconn.WSConn) {
			if hid == hostID {
				connMu.Lock()
				capturedConn = c
				connMu.Unlock()
			}
		})

		evictedCh := make(chan struct{})
		releaseEvict := make(chan struct{})
		var releaseEvictOnce sync.Once
		releaseEvictFn := func() {
			releaseEvictOnce.Do(func() { close(releaseEvict) })
		}
		var evictBarrierReleased atomic.Bool
		var evictBarrierEarlyExit atomic.Bool
		var evictHookOnce sync.Once
		revokeHandler := hostRevokeHandler(baseStore, sessionStore, reg, rtr, cfg, auditLogger, func(hid string) {
			if hid == hostID {
				evictHookOnce.Do(func() {
					close(evictedCh)
					select {
					case <-releaseEvict:
						evictBarrierReleased.Store(true)
					case <-subCtx.Done():
						evictBarrierEarlyExit.Store(true)
					case <-time.After(5 * time.Second):
						evictBarrierEarlyExit.Store(true)
					}
				})
			}
		})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", revokeHandler)
		mux.HandleFunc("/v1/ws/host", wsHandler)
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()
		defer func() {
			subCancel()
			releaseEvictFn()
		}()

		pubKey, privKey := seedClaimedHost(t, subCtx, baseStore, hostID, keyID)
		wsA, okFrame, err := dialChallengeAuthHost(t, subCtx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || wsA == nil || okFrame == nil || okFrame.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("wsA auth failed: %+v err=%v", okFrame, err)
		}
		defer wsA.Close(websocket.StatusNormalClosure, "done")

		connMu.Lock()
		serverConn := capturedConn
		connMu.Unlock()
		if serverConn == nil {
			t.Fatal("expected captured server wsconn")
		}

		type terminalReadRes struct {
			frames    []*protocol.Envelope
			decodeErr error
			closeErr  error
		}
		readDone := make(chan terminalReadRes, 1)
		go func() {
			var out terminalReadRes
			for {
				msgType, data, readErr := wsA.Read(subCtx)
				if readErr != nil {
					out.closeErr = readErr
					readDone <- out
					return
				}
				if msgType != websocket.MessageText {
					out.decodeErr = errors.New("unexpected non-text websocket message")
					readDone <- out
					return
				}
				env, decErr := protocol.DecodeEnvelope(data)
				if decErr != nil {
					out.decodeErr = decErr
					readDone <- out
					return
				}
				out.frames = append(out.frames, env)
			}
		}()

		type revokeResult struct {
			status int
			body   protocol.HostRevokeResponse
			err    error
		}
		revokeCh := make(chan revokeResult, 1)
		go func() {
			payload, err := json.Marshal(protocol.HostRevokeRequest{HostID: hostID})
			if err != nil {
				revokeCh <- revokeResult{err: err}
				return
			}
			req, err := http.NewRequestWithContext(subCtx, http.MethodPost, ts.URL+"/v1/hosts/revoke", bytes.NewReader(payload))
			if err != nil {
				revokeCh <- revokeResult{err: err}
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
			resp, err := ts.Client().Do(req)
			if err != nil {
				revokeCh <- revokeResult{err: err}
				return
			}
			defer resp.Body.Close()
			var body protocol.HostRevokeResponse
			if resp.StatusCode == http.StatusOK {
				if err := protocol.DecodeHTTPJSONBody(resp.Body, &body); err != nil {
					revokeCh <- revokeResult{status: resp.StatusCode, err: err}
					return
				}
			}
			revokeCh <- revokeResult{status: resp.StatusCode, body: body}
		}()

		select {
		case <-evictedCh:
		case res := <-revokeCh:
			t.Fatalf("revoke completed before evict barrier: %+v", res)
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for evict barrier: %v", subCtx.Err())
		}

		// Revoke has taken over (EvictHost called MarkRevoked), before SendRevocationAndClose runs.
		// Send an unsupported_version frame from active wsA so the reader loop triggers
		// sendUnsupportedVersionAndClose and then exits into defer.
		v2Frame := []byte(`{"v":2,"type":"ping","id":"msg_v2_after_evict","sentAt":"2026-11-30T12:00:00Z","payload":{}}`)
		if err := wsA.Write(subCtx, websocket.MessageText, v2Frame); err != nil {
			t.Fatalf("write v2 frame: %v", err)
		}

		suppressedDeadline := time.NewTimer(3 * time.Second)
		defer suppressedDeadline.Stop()
		ticker := time.NewTicker(time.Millisecond)
		defer ticker.Stop()
		for !serverConn.SuppressedNonRevocationTerminal() {
			select {
			case <-suppressedDeadline.C:
				t.Fatal("timed out waiting for unsupported_version close to hit and yield to revocation")
			case <-subCtx.Done():
				t.Fatalf("context canceled waiting for suppressed unsupported_version: %v", subCtx.Err())
			case <-ticker.C:
			}
		}

		// Ensure reader loop yielding did NOT close wsA prematurely with 1000/handler_exit or send unsupported_version.
		select {
		case earlyRead := <-readDone:
			t.Fatalf("wsA must not receive unsupported_version or close before SendRevocationAndClose runs: %+v", earlyRead)
		default:
		}
		if evictBarrierEarlyExit.Load() {
			t.Fatal("evict barrier timed out or canceled before explicit release")
		}

		releaseEvictFn()
		var revRes revokeResult
		select {
		case revRes = <-revokeCh:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for revoke response: %v", subCtx.Err())
		}
		if !evictBarrierReleased.Load() || evictBarrierEarlyExit.Load() {
			t.Fatalf("expected explicit evict barrier release, released=%t earlyExit=%t", evictBarrierReleased.Load(), evictBarrierEarlyExit.Load())
		}
		if revRes.err != nil || revRes.status != http.StatusOK || !revRes.body.Revoked || revRes.body.HostID != hostID {
			t.Fatalf("unexpected revoke response: %+v", revRes)
		}

		var res terminalReadRes
		select {
		case res = <-readDone:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA terminal frames: %v", subCtx.Err())
		}
		if res.decodeErr != nil {
			t.Fatalf("unexpected decode error: %v", res.decodeErr)
		}
		var ce websocket.CloseError
		if !errors.As(res.closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "host_revoked" {
			t.Fatalf("expected close 1008/host_revoked, got closeErr=%v frames=%+v", res.closeErr, res.frames)
		}
		if len(res.frames) != 1 || res.frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected exactly 1 forbidden error frame after auth.ok (never unsupported_version), got %+v", res.frames)
		}
		var rawFields map[string]json.RawMessage
		if err := json.Unmarshal(res.frames[0].Payload, &rawFields); err != nil {
			t.Fatalf("unmarshal forbidden payload: %v", err)
		}
		if rRaw, ok := rawFields["retryable"]; !ok || string(bytes.TrimSpace(rRaw)) != "false" {
			t.Fatalf("expected explicit retryable:false on forbidden frame, got %s", string(res.frames[0].Payload))
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(res.frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden frame, got %+v err=%v", sErr, err)
		}
	})

	t.Run("mark revoked stops queued RPC/resume before SendRevocationAndClose and ordinary Close cannot preempt forbidden", func(t *testing.T) {
		subCtx, subCancel := context.WithTimeout(ctx, 10*time.Second)
		defer subCancel()

		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(subCtx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)
		rtr.SetHostStore(baseStore)

		const hostID = "host_evict_stops_writer_01"
		const keyID = "key_evict_stops_writer_01"

		var connMu sync.Mutex
		var capturedConn *wsconn.WSConn
		wsHandler := hostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger, func(hid string, c *wsconn.WSConn) {
			if hid == hostID {
				connMu.Lock()
				capturedConn = c
				connMu.Unlock()
			}
		})

		evictedCh := make(chan struct{})
		releaseEvict := make(chan struct{})
		var releaseEvictOnce sync.Once
		releaseEvictFn := func() {
			releaseEvictOnce.Do(func() { close(releaseEvict) })
		}
		var evictBarrierReleased atomic.Bool
		var evictBarrierEarlyExit atomic.Bool
		var evictHookOnce sync.Once
		revokeHandler := hostRevokeHandler(baseStore, sessionStore, reg, rtr, cfg, auditLogger, func(hid string) {
			if hid == hostID {
				evictHookOnce.Do(func() {
					close(evictedCh)
					select {
					case <-releaseEvict:
						evictBarrierReleased.Store(true)
					case <-subCtx.Done():
						evictBarrierEarlyExit.Store(true)
					case <-time.After(5 * time.Second):
						evictBarrierEarlyExit.Store(true)
					}
				})
			}
		})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", revokeHandler)
		mux.HandleFunc("/v1/ws/host", wsHandler)
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		pubKey, privKey := seedClaimedHost(t, subCtx, baseStore, hostID, keyID)
		adminWS := connectAndAuthAdmin(t, subCtx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		wsA, okFrame, err := dialChallengeAuthHost(t, subCtx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || wsA == nil || okFrame == nil || okFrame.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("wsA auth failed: %+v err=%v", okFrame, err)
		}
		defer wsA.Close(websocket.StatusNormalClosure, "done")

		connMu.Lock()
		serverConn := capturedConn
		connMu.Unlock()
		if serverConn == nil {
			t.Fatal("expected captured server wsconn")
		}

		// Pause writerLoop right before writing the next frame so subsequent RPC and resume stay queued.
		enteredBeforeWrite := make(chan struct{})
		releaseBeforeWrite := make(chan struct{})
		var releaseWriteOnce sync.Once
		releaseWriteFn := func() {
			releaseWriteOnce.Do(func() { close(releaseBeforeWrite) })
		}
		var writeBarrierEarlyExit atomic.Bool
		var writeHookOnce sync.Once
		defer func() {
			subCancel()
			releaseWriteFn()
			releaseEvictFn()
		}()

		serverConn.SetBeforeWriteHookForTest(func() {
			writeHookOnce.Do(func() {
				close(enteredBeforeWrite)
				select {
				case <-releaseBeforeWrite:
				case <-subCtx.Done():
					writeBarrierEarlyExit.Store(true)
				case <-time.After(5 * time.Second):
					writeBarrierEarlyExit.Store(true)
				}
			})
		})

		type terminalReadRes struct {
			frames    []*protocol.Envelope
			decodeErr error
			closeErr  error
		}
		readDone := make(chan terminalReadRes, 1)
		go func() {
			var out terminalReadRes
			for {
				msgType, data, readErr := wsA.Read(subCtx)
				if readErr != nil {
					out.closeErr = readErr
					readDone <- out
					return
				}
				if msgType != websocket.MessageText {
					out.decodeErr = errors.New("unexpected non-text websocket message")
					readDone <- out
					return
				}
				env, decErr := protocol.DecodeEnvelope(data)
				if decErr != nil {
					out.decodeErr = decErr
					readDone <- out
					return
				}
				out.frames = append(out.frames, env)
			}
		}()

		const req1 = "req_writer_paused_01"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: req1, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		select {
		case <-enteredBeforeWrite:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for writerLoop beforeWrite pause: %v", subCtx.Err())
		}

		// Enqueue another rpc.request and a resume while writerLoop is blocked before req1's ws.Write.
		const req2 = "req_queued_dropped_02"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: req2, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		const res2 = "res_queued_dropped_02"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeResume, ID: res2, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"resumeFrom":0}`),
		}); err != nil {
			t.Fatal(err)
		}

		queueDeadline := time.NewTimer(3 * time.Second)
		defer queueDeadline.Stop()
		ticker := time.NewTicker(time.Millisecond)
		defer ticker.Stop()
		for len(serverConn.SendQueue()) < 2 {
			select {
			case <-queueDeadline.C:
				t.Fatalf("timed out waiting for queued req2/res2 in sendQueue; len=%d", len(serverConn.SendQueue()))
			case <-subCtx.Done():
				t.Fatalf("context canceled waiting for sendQueue: %v", subCtx.Err())
			case <-ticker.C:
			}
		}

		type revokeResult struct {
			status int
			body   protocol.HostRevokeResponse
			err    error
		}
		revokeCh := make(chan revokeResult, 1)
		go func() {
			payload, err := json.Marshal(protocol.HostRevokeRequest{HostID: hostID})
			if err != nil {
				revokeCh <- revokeResult{err: err}
				return
			}
			req, err := http.NewRequestWithContext(subCtx, http.MethodPost, ts.URL+"/v1/hosts/revoke", bytes.NewReader(payload))
			if err != nil {
				revokeCh <- revokeResult{err: err}
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
			resp, err := ts.Client().Do(req)
			if err != nil {
				revokeCh <- revokeResult{err: err}
				return
			}
			defer resp.Body.Close()
			var body protocol.HostRevokeResponse
			if resp.StatusCode == http.StatusOK {
				if err := protocol.DecodeHTTPJSONBody(resp.Body, &body); err != nil {
					revokeCh <- revokeResult{status: resp.StatusCode, err: err}
					return
				}
			}
			revokeCh <- revokeResult{status: resp.StatusCode, body: body}
		}()

		select {
		case <-evictedCh:
		case res := <-revokeCh:
			t.Fatalf("revoke completed before evict barrier: %+v", res)
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for evict barrier: %v", subCtx.Err())
		}

		// EvictHost (MarkRevoked) + OnHostRevoked already ran, while SendRevocationAndClose has NOT run yet.
		// Release writerLoop: it must exit immediately without writing req1, req2, or res2.
		releaseWriteFn()
		if writeBarrierEarlyExit.Load() {
			t.Fatal("write barrier exited early before explicit release")
		}
		select {
		case <-serverConn.WriterDone():
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for writerLoop to exit on MarkRevoked: %v", subCtx.Err())
		}

		// Verify admin received not_found for both RPCs.
		seenAdminNotFound := map[string]bool{}
		for len(seenAdminNotFound) < 2 {
			adminResp, err := readJSONEnvelope(subCtx, adminWS)
			if err != nil || adminResp.Type != protocol.FrameTypeRpcResponse {
				t.Fatalf("expected rpc.response not_found for revoked RPC, got %+v err=%v", adminResp, err)
			}
			var rpcResp protocol.RpcResponsePayload
			if err := json.Unmarshal(adminResp.Payload, &rpcResp); err != nil || rpcResp.Ok || rpcResp.Error == nil || rpcResp.Error.Code != protocol.ErrCodeNotFound || rpcResp.Error.Retryable {
				t.Fatalf("expected non-retryable not_found rpc.response, got %+v err=%v", rpcResp, err)
			}
			seenAdminNotFound[rpcResp.RequestID] = true
		}
		if !seenAdminNotFound[req1] || !seenAdminNotFound[req2] {
			t.Fatalf("expected not_found for both %s and %s, got %+v", req1, req2, seenAdminNotFound)
		}

		// Ordinary Close calls (e.g. heartbeat_timeout or handler_exit) after MarkRevoked must NOT preempt SendRevocationAndClose.
		serverConn.Close(websocket.StatusGoingAway, "heartbeat_timeout")
		serverConn.Close(websocket.StatusNormalClosure, "handler_exit")
		select {
		case earlyRead := <-readDone:
			t.Fatalf("ordinary Close after MarkRevoked must not close wsA before SendRevocationAndClose: %+v", earlyRead)
		default:
		}
		if evictBarrierEarlyExit.Load() {
			t.Fatal("evict barrier exited early before explicit release")
		}

		releaseEvictFn()
		var revRes revokeResult
		select {
		case revRes = <-revokeCh:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for revoke response: %v", subCtx.Err())
		}
		if !evictBarrierReleased.Load() || evictBarrierEarlyExit.Load() {
			t.Fatalf("expected explicit evict barrier release, released=%t earlyExit=%t", evictBarrierReleased.Load(), evictBarrierEarlyExit.Load())
		}
		if revRes.err != nil || revRes.status != http.StatusOK || !revRes.body.Revoked || revRes.body.HostID != hostID {
			t.Fatalf("unexpected revoke response: %+v", revRes)
		}

		var res terminalReadRes
		select {
		case res = <-readDone:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA terminal frames: %v", subCtx.Err())
		}
		if res.decodeErr != nil {
			t.Fatalf("unexpected decode error: %v", res.decodeErr)
		}
		var ce websocket.CloseError
		if !errors.As(res.closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "host_revoked" {
			t.Fatalf("expected close 1008/host_revoked, got closeErr=%v frames=%+v", res.closeErr, res.frames)
		}
		if len(res.frames) != 1 || res.frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected queued RPC/resume dropped and exactly 1 forbidden error frame delivered, got %+v", res.frames)
		}
		var rawFields map[string]json.RawMessage
		if err := json.Unmarshal(res.frames[0].Payload, &rawFields); err != nil {
			t.Fatalf("unmarshal forbidden payload: %v", err)
		}
		if rRaw, ok := rawFields["retryable"]; !ok || string(bytes.TrimSpace(rRaw)) != "false" {
			t.Fatalf("expected explicit retryable:false on forbidden frame, got %s", string(res.frames[0].Payload))
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(res.frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden frame, got %+v err=%v", sErr, err)
		}
	})
}

func TestRevocation_HostUnsupportedVersionLinearization_RealWSS(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	type terminalReadRes struct {
		frames    []*protocol.Envelope
		decodeErr error
		closeErr  error
	}
	readAllFramesUntilClose := func(readCtx context.Context, ws *websocket.Conn) terminalReadRes {
		var out terminalReadRes
		for {
			msgType, data, readErr := ws.Read(readCtx)
			if readErr != nil {
				out.closeErr = readErr
				return out
			}
			if msgType != websocket.MessageText {
				out.decodeErr = errors.New("unexpected non-text websocket message")
				return out
			}
			env, decErr := protocol.DecodeEnvelope(data)
			if decErr != nil {
				out.decodeErr = decErr
				return out
			}
			out.frames = append(out.frames, env)
		}
	}

	type revokeResult struct {
		status int
		body   protocol.HostRevokeResponse
		err    error
	}
	postRevokeAsync := func(reqCtx context.Context, ts *httptest.Server, hostID string) <-chan revokeResult {
		ch := make(chan revokeResult, 1)
		go func() {
			payload, err := json.Marshal(protocol.HostRevokeRequest{HostID: hostID})
			if err != nil {
				ch <- revokeResult{err: err}
				return
			}
			req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, ts.URL+"/v1/hosts/revoke", bytes.NewReader(payload))
			if err != nil {
				ch <- revokeResult{err: err}
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
			resp, err := ts.Client().Do(req)
			if err != nil {
				ch <- revokeResult{err: err}
				return
			}
			defer resp.Body.Close()
			var body protocol.HostRevokeResponse
			if resp.StatusCode == http.StatusOK {
				if err := protocol.DecodeHTTPJSONBody(resp.Body, &body); err != nil {
					ch <- revokeResult{status: resp.StatusCode, err: err}
					return
				}
			}
			ch <- revokeResult{status: resp.StatusCode, body: body}
		}()
		return ch
	}

	waitForLifecycleRefs := func(t *testing.T, waitCtx context.Context, reg *registry.Registry, hostID string, minRefs int) {
		t.Helper()
		deadline := time.NewTimer(3 * time.Second)
		defer deadline.Stop()
		ticker := time.NewTicker(time.Millisecond)
		defer ticker.Stop()
		for reg.HostLifecycleRefs(hostID) < minRefs {
			select {
			case <-deadline.C:
				t.Fatalf("timed out waiting for HostLifecycleRefs(%s) >= %d; got %d", hostID, minRefs, reg.HostLifecycleRefs(hostID))
			case <-waitCtx.Done():
				t.Fatalf("context canceled waiting for HostLifecycleRefs(%s): %v", hostID, waitCtx.Err())
			case <-ticker.C:
			}
		}
	}

	t.Run("committed revoke before EvictHost blocks active host unsupported_version until forbidden and host_revoked close without blocking other hosts", func(t *testing.T) {
		subCtx, subCancel := context.WithTimeout(ctx, 10*time.Second)
		defer subCancel()

		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(subCtx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)

		const hostA = "host_commit_vs_unsup_a"
		const keyA = "key_commit_vs_unsup_a"
		const hostB = "host_commit_vs_unsup_b"
		const keyB = "key_commit_vs_unsup_b"

		revokeCommitted := make(chan struct{})
		releaseRevoke := make(chan struct{})
		var releaseOnce sync.Once
		releaseRevokeFn := func() {
			releaseOnce.Do(func() { close(releaseRevoke) })
		}
		var barrierReleased atomic.Bool
		var barrierEarlyExit atomic.Bool
		var hookOnce sync.Once

		hookedStore := &blockingActiveCheckStore{
			PairingStore: baseStore,
			onRevokeCommitted: func(id string) {
				if id == hostA {
					hookOnce.Do(func() {
						close(revokeCommitted)
						select {
						case <-releaseRevoke:
							barrierReleased.Store(true)
						case <-subCtx.Done():
							barrierEarlyExit.Store(true)
						case <-time.After(5 * time.Second):
							barrierEarlyExit.Store(true)
						}
					})
				}
			},
		}
		rtr.SetHostStore(hookedStore)

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(hookedStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, hookedStore, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()
		defer func() {
			subCancel()
			releaseRevokeFn()
		}()

		pubA, privA := seedClaimedHost(t, subCtx, baseStore, hostA, keyA)
		pubB, privB := seedClaimedHost(t, subCtx, baseStore, hostB, keyB)

		adminWS := connectAndAuthAdmin(t, subCtx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		wsA, okA, err := dialChallengeAuthHost(t, subCtx, ts, hostA, keyA, pubA, privA)
		if err != nil || wsA == nil || okA == nil || okA.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("wsA auth failed: %+v err=%v", okA, err)
		}
		defer wsA.Close(websocket.StatusNormalClosure, "done")

		// Seed an in-flight RPC to verify pending RPC still resolves as not_found (retryable: false).
		const reqA = "req_unsup_commit_barrier_a"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqA, HostID: hostA,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		if gotReq, err := readJSONEnvelope(subCtx, wsA); err != nil || gotReq.ID != reqA {
			t.Fatalf("expected wsA to receive %s, got %+v err=%v", reqA, gotReq, err)
		}

		wsAReadDone := make(chan terminalReadRes, 1)
		go func() {
			wsAReadDone <- readAllFramesUntilClose(subCtx, wsA)
		}()

		// Trigger HTTP revoke for hostA and pause AFTER SQLite RevokeHost commit, BEFORE EvictHost/MarkRevoked.
		revokeCh := postRevokeAsync(subCtx, ts, hostA)
		select {
		case <-revokeCommitted:
		case res := <-revokeCh:
			t.Fatalf("revoke completed before commit barrier: %+v", res)
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for revokeCommitted: %v", subCtx.Err())
		}

		// Send unsupported_version frame on active wsA during the [SQLite commit .. EvictHost] window.
		v2Frame := []byte(`{"v":2,"type":"ping","id":"msg_v2_during_commit_window","sentAt":"2026-11-30T12:00:00Z","payload":{}}`)
		if err := wsA.Write(subCtx, websocket.MessageText, v2Frame); err != nil {
			t.Fatalf("write v2 frame: %v", err)
		}

		// Deterministic barrier assertion: unsupported_version path must contend on LockHostLifecycle(hostA).
		waitForLifecycleRefs(t, subCtx, reg, hostA, 2)

		select {
		case early := <-wsAReadDone:
			t.Fatalf("wsA must not receive unsupported_version or close while revoke holds lifecycle lock: %+v", early)
		default:
		}
		select {
		case earlyRev := <-revokeCh:
			t.Fatalf("revoke finished before barrier release: %+v", earlyRev)
		default:
		}

		// Verify no global registry lock is held across SQLite/network I/O: unrelated hostB stays unblocked.
		wsB, okB, err := dialChallengeAuthHost(t, subCtx, ts, hostB, keyB, pubB, privB)
		if err != nil || wsB == nil || okB == nil || okB.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected hostB to authenticate while hostA lifecycle lock held, got %+v err=%v", okB, err)
		}
		defer wsB.Close(websocket.StatusNormalClosure, "done")

		const reqB = "req_host_b_unblocked_unsup_01"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqB, HostID: hostB,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		if gotB, err := readJSONEnvelope(subCtx, wsB); err != nil || gotB.ID != reqB {
			t.Fatalf("expected hostB to receive %s, got %+v err=%v", reqB, gotB, err)
		}
		if err := sendJSONEnvelope(subCtx, wsB, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_resp_b_01", HostID: hostB,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"requestId":"` + reqB + `","ok":true,"result":{"ready":true}}`),
		}); err != nil {
			t.Fatal(err)
		}
		adminBResp, err := readJSONEnvelope(subCtx, adminWS)
		if err != nil || adminBResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response from hostB, got %+v err=%v", adminBResp, err)
		}
		var bRespPayload protocol.RpcResponsePayload
		if err := json.Unmarshal(adminBResp.Payload, &bRespPayload); err != nil || !bRespPayload.Ok || bRespPayload.RequestID != reqB {
			t.Fatalf("expected ok:true for hostB %s, got %+v err=%v", reqB, bRespPayload, err)
		}

		if barrierEarlyExit.Load() {
			t.Fatal("revoke commit barrier exited early before explicit release")
		}
		releaseRevokeFn()

		var revRes revokeResult
		select {
		case revRes = <-revokeCh:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for revoke response: %v", subCtx.Err())
		}
		if !barrierReleased.Load() || barrierEarlyExit.Load() {
			t.Fatalf("expected explicit barrier release, released=%t earlyExit=%t", barrierReleased.Load(), barrierEarlyExit.Load())
		}
		if revRes.err != nil || revRes.status != http.StatusOK || !revRes.body.Revoked || revRes.body.HostID != hostA {
			t.Fatalf("unexpected revoke result: %+v", revRes)
		}
		if reg.IsHostOnline(hostA) {
			t.Fatal("hostA must be offline after revoke")
		}

		var wsARes terminalReadRes
		select {
		case wsARes = <-wsAReadDone:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA terminal frames: %v", subCtx.Err())
		}
		if wsARes.decodeErr != nil {
			t.Fatalf("unexpected decode error on wsA: %v", wsARes.decodeErr)
		}
		var ce websocket.CloseError
		if !errors.As(wsARes.closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "host_revoked" {
			t.Fatalf("expected close 1008/host_revoked, got closeErr=%v frames=%+v", wsARes.closeErr, wsARes.frames)
		}
		if len(wsARes.frames) != 1 || wsARes.frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected exactly 1 forbidden frame (never unsupported_version or server.draining), got %+v", wsARes.frames)
		}
		var rawFields map[string]json.RawMessage
		if err := json.Unmarshal(wsARes.frames[0].Payload, &rawFields); err != nil {
			t.Fatalf("unmarshal forbidden raw payload: %v", err)
		}
		if rRaw, ok := rawFields["retryable"]; !ok || string(bytes.TrimSpace(rRaw)) != "false" {
			t.Fatalf("expected explicit retryable:false on forbidden frame, got %s", string(wsARes.frames[0].Payload))
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(wsARes.frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden frame, got %+v err=%v", sErr, err)
		}

		// Admin receives non-retryable not_found for reqA.
		adminAResp, err := readJSONEnvelope(subCtx, adminWS)
		if err != nil || adminAResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response for reqA, got %+v err=%v", adminAResp, err)
		}
		var aRespPayload protocol.RpcResponsePayload
		if err := json.Unmarshal(adminAResp.Payload, &aRespPayload); err != nil || aRespPayload.Ok || aRespPayload.RequestID != reqA || aRespPayload.Error == nil || aRespPayload.Error.Code != protocol.ErrCodeNotFound || aRespPayload.Error.Retryable {
			t.Fatalf("expected non-retryable not_found rpc.response for reqA, got %+v err=%v", aRespPayload, err)
		}

		// Lifecycle lock refcount must drain cleanly back to 0.
		deadline := time.NewTimer(3 * time.Second)
		defer deadline.Stop()
		ticker := time.NewTicker(time.Millisecond)
		defer ticker.Stop()
		for reg.HostLifecycleRefs(hostA) != 0 {
			select {
			case <-deadline.C:
				t.Fatalf("expected HostLifecycleRefs(%s) == 0, got %d", hostA, reg.HostLifecycleRefs(hostA))
			case <-subCtx.Done():
				t.Fatalf("context canceled waiting for refs cleanup: %v", subCtx.Err())
			case <-ticker.C:
			}
		}

		// Reconnecting hostA with revoked key returns non-retryable forbidden.
		reWS, reFrame, err := dialChallengeAuthHost(t, subCtx, ts, hostA, keyA, pubA, privA)
		if reWS != nil {
			defer reWS.Close(websocket.StatusNormalClosure, "done")
		}
		if err != nil || reFrame == nil || reFrame.Type != protocol.FrameTypeError {
			t.Fatalf("expected forbidden frame on reconnect, got %+v err=%v", reFrame, err)
		}
		var reErr protocol.StructuredError
		if err := json.Unmarshal(reFrame.Payload, &reErr); err != nil || reErr.Code != protocol.ErrCodeForbidden || reErr.Retryable {
			t.Fatalf("expected non-retryable forbidden on reconnect, got %+v err=%v", reErr, err)
		}
	})

	t.Run("unsupported_version acquiring lifecycle lock first completes legally and subsequent revoke is idempotent", func(t *testing.T) {
		subCtx, subCancel := context.WithTimeout(ctx, 10*time.Second)
		defer subCancel()

		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(subCtx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)
		rtr.SetHostStore(baseStore)

		const hostID = "host_unsup_first_01"
		const keyID = "key_unsup_first_01"

		var connMu sync.Mutex
		var capturedConn *wsconn.WSConn
		wsHandler := hostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger, func(hid string, c *wsconn.WSConn) {
			if hid == hostID {
				connMu.Lock()
				capturedConn = c
				connMu.Unlock()
			}
		})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(baseStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", wsHandler)
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		pubKey, privKey := seedClaimedHost(t, subCtx, baseStore, hostID, keyID)
		adminWS := connectAndAuthAdmin(t, subCtx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		wsA, okFrame, err := dialChallengeAuthHost(t, subCtx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || wsA == nil || okFrame == nil || okFrame.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("wsA auth failed: %+v err=%v", okFrame, err)
		}
		defer wsA.Close(websocket.StatusNormalClosure, "done")

		connMu.Lock()
		serverConn := capturedConn
		connMu.Unlock()
		if serverConn == nil {
			t.Fatal("expected captured server wsconn")
		}

		// Pause writerLoop right before writing req1 so SendTerminalEnvelopeAndClose
		// holds LockHostLifecycle(hostID) while waiting for writerLoop to finish.
		enteredBeforeWrite := make(chan struct{})
		releaseBeforeWrite := make(chan struct{})
		var releaseWriteOnce sync.Once
		releaseWriteFn := func() {
			releaseWriteOnce.Do(func() { close(releaseBeforeWrite) })
		}
		var writeBarrierEarlyExit atomic.Bool
		var writeHookOnce sync.Once
		defer func() {
			subCancel()
			releaseWriteFn()
		}()

		serverConn.SetBeforeWriteHookForTest(func() {
			writeHookOnce.Do(func() {
				close(enteredBeforeWrite)
				select {
				case <-releaseBeforeWrite:
				case <-subCtx.Done():
					writeBarrierEarlyExit.Store(true)
				case <-time.After(5 * time.Second):
					writeBarrierEarlyExit.Store(true)
				}
			})
		})

		wsAReadDone := make(chan terminalReadRes, 1)
		go func() {
			wsAReadDone <- readAllFramesUntilClose(subCtx, wsA)
		}()

		const reqID = "req_unsup_wins_first_01"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		select {
		case <-enteredBeforeWrite:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for writerLoop beforeWrite pause: %v", subCtx.Err())
		}

		v2Frame := []byte(`{"v":2,"type":"ping","id":"msg_v2_wins_first","sentAt":"2026-11-30T12:00:00Z","payload":{}}`)
		if err := wsA.Write(subCtx, websocket.MessageText, v2Frame); err != nil {
			t.Fatalf("write v2 frame: %v", err)
		}
		waitForLifecycleRefs(t, subCtx, reg, hostID, 1)

		// Now start HTTP revoke; it must serialize behind unsupported_version on LockHostLifecycle(hostID).
		revokeCh1 := postRevokeAsync(subCtx, ts, hostID)
		waitForLifecycleRefs(t, subCtx, reg, hostID, 2)
		select {
		case earlyRev := <-revokeCh1:
			t.Fatalf("revoke completed while unsupported_version held lifecycle lock: %+v", earlyRev)
		default:
		}

		releaseWriteFn()
		if writeBarrierEarlyExit.Load() {
			t.Fatal("writerLoop beforeWrite barrier exited early before explicit release")
		}

		var wsARes terminalReadRes
		select {
		case wsARes = <-wsAReadDone:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA terminal frames: %v", subCtx.Err())
		}
		if wsARes.decodeErr != nil {
			t.Fatalf("unexpected decode error: %v", wsARes.decodeErr)
		}
		var ce websocket.CloseError
		if !errors.As(wsARes.closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "unsupported_version" {
			t.Fatalf("expected close 1008/unsupported_version, got closeErr=%v frames=%+v", wsARes.closeErr, wsARes.frames)
		}
		if len(wsARes.frames) != 2 || wsARes.frames[0].Type != protocol.FrameTypeRpcRequest || wsARes.frames[0].ID != reqID {
			t.Fatalf("expected [rpc.request, error(unsupported_version)], got %+v", wsARes.frames)
		}
		last := wsARes.frames[1]
		var sErr protocol.StructuredError
		if last.Type != protocol.FrameTypeError || json.Unmarshal(last.Payload, &sErr) != nil || sErr.Code != protocol.ErrCodeUnsupportedVersion || sErr.Retryable {
			t.Fatalf("expected non-retryable unsupported_version frame last, got %+v", last)
		}

		// Pending RPC disconnected before revoke committed resolves as host_offline.
		adminResp, err := readJSONEnvelope(subCtx, adminWS)
		if err != nil || adminResp.Type != protocol.FrameTypeError || adminResp.ID != reqID {
			t.Fatalf("expected host_offline error for %s, got %+v err=%v", reqID, adminResp, err)
		}
		var adminErr protocol.StructuredError
		if err := json.Unmarshal(adminResp.Payload, &adminErr); err != nil || adminErr.Code != protocol.ErrCodeHostOffline || !adminErr.Retryable {
			t.Fatalf("expected retryable host_offline, got %+v err=%v", adminErr, err)
		}

		// First revoke succeeds after unsupported_version finishes; repeat revoke is idempotent.
		var rev1 revokeResult
		select {
		case rev1 = <-revokeCh1:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for first revoke: %v", subCtx.Err())
		}
		if rev1.err != nil || rev1.status != http.StatusOK || !rev1.body.Revoked || rev1.body.HostID != hostID {
			t.Fatalf("unexpected first revoke result: %+v", rev1)
		}
		rev2 := <-postRevokeAsync(subCtx, ts, hostID)
		if rev2.err != nil || rev2.status != http.StatusOK || !rev2.body.Revoked || rev2.body.HostID != hostID {
			t.Fatalf("unexpected repeat idempotent revoke result: %+v", rev2)
		}
		if reg.HostLifecycleRefs(hostID) != 0 {
			t.Fatalf("expected HostLifecycleRefs == 0, got %d", reg.HostLifecycleRefs(hostID))
		}
	})

	t.Run("failed revoke SQLite write does not swallow normal unsupported_version handling", func(t *testing.T) {
		subCtx, subCancel := context.WithTimeout(ctx, 10*time.Second)
		defer subCancel()

		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(subCtx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)

		const hostID = "host_revoke_write_fail_01"
		const keyID = "key_revoke_write_fail_01"

		enteredWrite := make(chan struct{})
		releaseWrite := make(chan struct{})
		var releaseWriteOnce sync.Once
		releaseWriteFn := func() {
			releaseWriteOnce.Do(func() { close(releaseWrite) })
		}
		var failBarrierEarlyExit atomic.Bool
		var failOnce sync.Once

		hookedStore := &blockingActiveCheckStore{
			PairingStore: baseStore,
			onRevokeBeforeWrite: func(rCtx context.Context, id string) error {
				if id == hostID {
					var triggered bool
					failOnce.Do(func() {
						triggered = true
						close(enteredWrite)
						select {
						case <-releaseWrite:
						case <-subCtx.Done():
							failBarrierEarlyExit.Store(true)
						case <-time.After(5 * time.Second):
							failBarrierEarlyExit.Store(true)
						}
					})
					if triggered {
						return errors.New("simulated sqlite write failure")
					}
				}
				return nil
			},
		}
		rtr.SetHostStore(hookedStore)

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(hookedStore, sessionStore, reg, rtr, cfg, auditLogger))
		mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, hookedStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()
		defer func() {
			subCancel()
			releaseWriteFn()
		}()

		pubKey, privKey := seedClaimedHost(t, subCtx, baseStore, hostID, keyID)
		wsA, okA, err := dialChallengeAuthHost(t, subCtx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || wsA == nil || okA == nil || okA.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("wsA auth failed: %+v err=%v", okA, err)
		}
		defer wsA.Close(websocket.StatusNormalClosure, "done")

		wsAReadDone := make(chan terminalReadRes, 1)
		go func() {
			wsAReadDone <- readAllFramesUntilClose(subCtx, wsA)
		}()

		revokeCh := postRevokeAsync(subCtx, ts, hostID)
		select {
		case <-enteredWrite:
		case res := <-revokeCh:
			t.Fatalf("revoke finished before write barrier: %+v", res)
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for revoke write barrier: %v", subCtx.Err())
		}

		// Send v2 frame while failing RevokeHost holds LockHostLifecycle(hostID).
		if err := wsA.Write(subCtx, websocket.MessageText, []byte(`{"v":2,"type":"ping","id":"msg_v2_revoke_fails","sentAt":"2026-11-30T12:00:00Z","payload":{}}`)); err != nil {
			t.Fatalf("write v2 frame: %v", err)
		}
		waitForLifecycleRefs(t, subCtx, reg, hostID, 2)

		releaseWriteFn()
		if failBarrierEarlyExit.Load() {
			t.Fatal("failed revoke barrier exited early before explicit release")
		}

		var revRes revokeResult
		select {
		case revRes = <-revokeCh:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for failed revoke response: %v", subCtx.Err())
		}
		if revRes.err != nil || revRes.status != http.StatusInternalServerError {
			t.Fatalf("expected HTTP 500 on failed revoke write, got %+v", revRes)
		}

		var wsARes terminalReadRes
		select {
		case wsARes = <-wsAReadDone:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA unsupported_version after failed revoke: %v", subCtx.Err())
		}
		if wsARes.decodeErr != nil {
			t.Fatalf("unexpected decode error: %v", wsARes.decodeErr)
		}
		var ce websocket.CloseError
		if !errors.As(wsARes.closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "unsupported_version" {
			t.Fatalf("expected close 1008/unsupported_version, got closeErr=%v frames=%+v", wsARes.closeErr, wsARes.frames)
		}
		if len(wsARes.frames) != 1 || wsARes.frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected single unsupported_version error frame, got %+v", wsARes.frames)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(wsARes.frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeUnsupportedVersion || sErr.Retryable {
			t.Fatalf("expected non-retryable unsupported_version, got %+v err=%v", sErr, err)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("host must be offline after unsupported_version close")
		}

		// Host was NOT revoked in SQLite, so reconnecting succeeds with auth.ok.
		wsA2, okA2, err := dialChallengeAuthHost(t, subCtx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || wsA2 == nil || okA2 == nil || okA2.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected host reconnect to succeed after failed revoke write, got %+v err=%v", okA2, err)
		}
		_ = wsA2.Close(websocket.StatusNormalClosure, "done")
	})

	t.Run("replaced connection hitting unsupported_version does not disrupt replacement connection", func(t *testing.T) {
		subCtx, subCancel := context.WithTimeout(ctx, 10*time.Second)
		defer subCancel()

		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(subCtx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		enteredWs2Unsup := make(chan struct{})
		releaseWs2Unsup := make(chan struct{})
		var releaseWs2UnsupOnce sync.Once
		releaseWs2UnsupFn := func() {
			releaseWs2UnsupOnce.Do(func() { close(releaseWs2Unsup) })
		}
		defer releaseWs2UnsupFn()
		var ws2UnsupEarlyExit atomic.Bool
		ws2UnsupState := &unsupportedVersionHookState{
			enteredCh: enteredWs2Unsup,
			releaseCh: releaseWs2Unsup,
			doneCtx:   subCtx,
			earlyExit: &ws2UnsupEarlyExit,
		}
		logger := slog.New(&unsupportedVersionPauseHandler{
			inner: slog.NewJSONHandler(io.Discard, nil),
			state: ws2UnsupState,
		})
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)
		rtr.SetHostStore(baseStore)

		const hostID = "host_replace_vs_unsup_01"
		const keyID = "key_replace_vs_unsup_01"

		var connMu sync.Mutex
		var capturedConns []*wsconn.WSConn
		wsHandler := hostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger, func(hid string, c *wsconn.WSConn) {
			if hid == hostID {
				connMu.Lock()
				capturedConns = append(capturedConns, c)
				connMu.Unlock()
			}
		})

		var handlerMu sync.Mutex
		var hostHandlerDone []chan struct{}
		mux := http.NewServeMux()
		mux.HandleFunc("/v1/ws/host", func(w http.ResponseWriter, r *http.Request) {
			done := make(chan struct{})
			handlerMu.Lock()
			hostHandlerDone = append(hostHandlerDone, done)
			handlerMu.Unlock()
			defer close(done)
			wsHandler(w, r)
		})
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		pubKey, privKey := seedClaimedHost(t, subCtx, baseStore, hostID, keyID)
		adminWS := connectAndAuthAdmin(t, subCtx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		// Part A: ws1 hits unsupported_version first and holds LockHostLifecycle(hostID)
		// while ws2 connects; ws2 must serialize cleanly and come online once ws1 finishes.
		ws1, ok1, err := dialChallengeAuthHost(t, subCtx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ws1 == nil || ok1 == nil || ok1.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws1 auth failed: %+v err=%v", ok1, err)
		}
		defer ws1.Close(websocket.StatusNormalClosure, "done")

		connMu.Lock()
		ws1Server := capturedConns[0]
		connMu.Unlock()

		enteredBeforeWrite := make(chan struct{})
		releaseBeforeWrite := make(chan struct{})
		var releaseWriteOnce sync.Once
		releaseWriteFn := func() {
			releaseWriteOnce.Do(func() { close(releaseBeforeWrite) })
		}
		var writeHookOnce sync.Once
		defer func() {
			subCancel()
			releaseWriteFn()
		}()

		ws1Server.SetBeforeWriteHookForTest(func() {
			writeHookOnce.Do(func() {
				close(enteredBeforeWrite)
				select {
				case <-releaseBeforeWrite:
				case <-subCtx.Done():
				case <-time.After(5 * time.Second):
				}
			})
		})

		ws1Done := make(chan terminalReadRes, 1)
		go func() {
			ws1Done <- readAllFramesUntilClose(subCtx, ws1)
		}()

		const req1 = "req_ws1_before_replace_01"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: req1, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		select {
		case <-enteredBeforeWrite:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for ws1 writerLoop pause: %v", subCtx.Err())
		}

		if err := ws1.Write(subCtx, websocket.MessageText, []byte(`{"v":2,"type":"ping","id":"msg_v2_ws1_before_ws2","sentAt":"2026-11-30T12:00:00Z","payload":{}}`)); err != nil {
			t.Fatalf("write v2 on ws1: %v", err)
		}
		waitForLifecycleRefs(t, subCtx, reg, hostID, 1)

		type dialRes struct {
			ws    *websocket.Conn
			first *protocol.Envelope
			err   error
		}
		ws2DialCh := make(chan dialRes, 1)
		go func() {
			w, f, dErr := dialChallengeAuthHost(t, subCtx, ts, hostID, keyID, pubKey, privKey)
			ws2DialCh <- dialRes{ws: w, first: f, err: dErr}
		}()
		waitForLifecycleRefs(t, subCtx, reg, hostID, 2)

		releaseWriteFn()

		res1 := <-ws1Done
		var ce1 websocket.CloseError
		if !errors.As(res1.closeErr, &ce1) || ce1.Code != websocket.StatusPolicyViolation || ce1.Reason != "unsupported_version" {
			t.Fatalf("expected ws1 close 1008/unsupported_version, got closeErr=%v frames=%+v", res1.closeErr, res1.frames)
		}
		// Drain host_offline for req1 before using adminWS with ws2.
		if offlineEnv, err := readJSONEnvelope(subCtx, adminWS); err != nil || offlineEnv.ID != req1 {
			t.Fatalf("expected host_offline for %s, got %+v err=%v", req1, offlineEnv, err)
		}

		d2 := <-ws2DialCh
		if d2.err != nil || d2.ws == nil || d2.first == nil || d2.first.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws2 auth failed after ws1 unsupported_version: %+v err=%v", d2.first, d2.err)
		}
		ws2 := d2.ws
		defer ws2.Close(websocket.StatusNormalClosure, "done")

		// Part B: while ws2 is still online, ws2 sends v2 and pauses in the server-side
		// unsupported_version branch before sendHostUnsupportedVersionAndClose; ws3
		// replaces ws2 (same binding) and receives auth.ok, then ws2 resumes and
		// completes cleanup without disrupting ws3.
		connMu.Lock()
		if len(capturedConns) < 2 {
			connMu.Unlock()
			t.Fatalf("expected at least 2 captured host connections, got %d", len(capturedConns))
		}
		ws2Server := capturedConns[1]
		connMu.Unlock()

		handlerMu.Lock()
		if len(hostHandlerDone) < 2 {
			handlerMu.Unlock()
			t.Fatalf("expected at least 2 host handler tracking channels, got %d", len(hostHandlerDone))
		}
		ws2HandlerExited := hostHandlerDone[1]
		handlerMu.Unlock()

		ws2UnsupState.mu.Lock()
		ws2UnsupState.targetID = ws2Server.ID()
		ws2UnsupState.mu.Unlock()

		ws2Done := make(chan terminalReadRes, 1)
		go func() {
			ws2Done <- readAllFramesUntilClose(subCtx, ws2)
		}()

		if err := ws2.Write(subCtx, websocket.MessageText, []byte(`{"v":2,"type":"ping","id":"msg_v2_on_replaced","sentAt":"2026-11-30T12:00:00Z","payload":{}}`)); err != nil {
			t.Fatalf("write v2 on ws2: %v", err)
		}

		select {
		case <-enteredWs2Unsup:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for ws2 unsupported_version branch entry: %v", subCtx.Err())
		}
		if !reg.IsHostOnline(hostID) {
			t.Fatal("ws2 must still be online while paused before sendHostUnsupportedVersionAndClose")
		}
		if curConn, online := reg.GetHost(hostID); !online || curConn != ws2Server {
			t.Fatalf("expected ws2 (%s) to remain registered while paused, got online=%t curConn=%v", ws2Server.ID(), online, curConn)
		}
		select {
		case early := <-ws2Done:
			t.Fatalf("ws2 closed unexpectedly while paused before replacement: %+v", early)
		default:
		}

		ws3, ok3, err := dialChallengeAuthHost(t, subCtx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || ws3 == nil || ok3 == nil || ok3.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("ws3 auth failed: %+v err=%v", ok3, err)
		}
		defer ws3.Close(websocket.StatusNormalClosure, "done")

		connMu.Lock()
		if len(capturedConns) < 3 {
			connMu.Unlock()
			t.Fatalf("expected 3 captured host connections, got %d", len(capturedConns))
		}
		ws3Server := capturedConns[2]
		connMu.Unlock()

		select {
		case res2 := <-ws2Done:
			if res2.decodeErr != nil {
				t.Fatalf("unexpected ws2 decode error: %v", res2.decodeErr)
			}
			if len(res2.frames) != 0 {
				t.Fatalf("expected zero frames on replaced ws2, got %+v", res2.frames)
			}
			if status := websocket.CloseStatus(res2.closeErr); status != -1 && status != websocket.StatusPolicyViolation {
				t.Fatalf("expected EOF or StatusPolicyViolation on replaced ws2, got %d (err=%v)", status, res2.closeErr)
			}
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for ws2 replacement close: %v", subCtx.Err())
		}

		releaseWs2UnsupFn()
		if ws2UnsupEarlyExit.Load() {
			t.Fatal("ws2 unsupported_version barrier exited early before explicit release")
		}
		select {
		case <-ws2HandlerExited:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for ws2 handler exit after unsupported_version cleanup: %v", subCtx.Err())
		}
		select {
		case <-ws2Server.WriterDone():
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for ws2 writerLoop exit: %v", subCtx.Err())
		}

		if !reg.IsHostOnline(hostID) {
			t.Fatal("ws3 must remain online in registry")
		}
		if curConn, online := reg.GetHost(hostID); !online || curConn != ws3Server {
			t.Fatalf("expected ws3 (%s) to remain registered in registry, got online=%t curConn=%v", ws3Server.ID(), online, curConn)
		}
		const reqID = "req_ws3_healthy_01"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		if got, err := readJSONEnvelope(subCtx, ws3); err != nil || got.ID != reqID {
			t.Fatalf("expected ws3 to receive %s, got %+v err=%v", reqID, got, err)
		}
		if err := sendJSONEnvelope(subCtx, ws3, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_ws3_ok", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"requestId":"` + reqID + `","ok":true,"result":{"healthy":true}}`),
		}); err != nil {
			t.Fatal(err)
		}
		adminResp, err := readJSONEnvelope(subCtx, adminWS)
		if err != nil || adminResp.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response from ws3, got %+v err=%v", adminResp, err)
		}
		var rpcResp protocol.RpcResponsePayload
		if err := json.Unmarshal(adminResp.Payload, &rpcResp); err != nil || !rpcResp.Ok || rpcResp.RequestID != reqID {
			t.Fatalf("expected ok:true for %s, got %+v err=%v", reqID, rpcResp, err)
		}
		if reg.HostLifecycleRefs(hostID) != 0 {
			t.Fatalf("expected HostLifecycleRefs == 0, got %d", reg.HostLifecycleRefs(hostID))
		}
	})

	t.Run("normal unsupported_version retires registry and pending RPC before client observes terminal close", func(t *testing.T) {
		subCtx, subCancel := context.WithTimeout(ctx, 10*time.Second)
		defer subCancel()

		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if err := store.RunMigrations(subCtx, db.DB); err != nil {
			t.Fatal(err)
		}

		cfg := config.DefaultConfig()
		cfg.DevAuthMode = true
		cfg.DevAuthAdminToken = testDevAdminToken
		cfg.DevAuthHostToken = testDevHostToken
		cfg.RPCTimeout = 2 * time.Second

		logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)
		baseStore := store.NewPairingStore(db.DB)
		sessionStore := store.NewSessionStore(db.DB)
		rtr.SetHostStore(baseStore)

		const hostID = "host_unsup_offline_before_close_01"
		const keyID = "key_unsup_offline_before_close_01"

		var connMu sync.Mutex
		var capturedConn *wsconn.WSConn
		wsHandler := hostWSHandler(rtr, reg, baseStore, cfg, logger, auditLogger, func(hid string, c *wsconn.WSConn) {
			if hid == hostID {
				connMu.Lock()
				capturedConn = c
				connMu.Unlock()
			}
		})

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/ws/host", wsHandler)
		mux.HandleFunc("/v1/ws/admin", AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger))
		ts := httptest.NewTLSServer(mux)
		defer ts.Close()

		pubKey, privKey := seedClaimedHost(t, subCtx, baseStore, hostID, keyID)
		adminWS := connectAndAuthAdmin(t, subCtx, ts, testDevAdminToken)
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		wsA, okFrame, err := dialChallengeAuthHost(t, subCtx, ts, hostID, keyID, pubKey, privKey)
		if err != nil || wsA == nil || okFrame == nil || okFrame.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("wsA auth failed: %+v err=%v", okFrame, err)
		}
		defer wsA.Close(websocket.StatusNormalClosure, "done")

		connMu.Lock()
		serverConn := capturedConn
		connMu.Unlock()
		if serverConn == nil {
			t.Fatal("expected captured server wsconn")
		}

		enteredBeforeWrite := make(chan struct{})
		releaseBeforeWrite := make(chan struct{})
		var releaseWriteOnce sync.Once
		releaseWriteFn := func() {
			releaseWriteOnce.Do(func() { close(releaseBeforeWrite) })
		}
		var writeBarrierEarlyExit atomic.Bool
		var writeHookOnce sync.Once
		defer func() {
			subCancel()
			releaseWriteFn()
		}()

		serverConn.SetBeforeWriteHookForTest(func() {
			writeHookOnce.Do(func() {
				close(enteredBeforeWrite)
				select {
				case <-releaseBeforeWrite:
				case <-subCtx.Done():
					writeBarrierEarlyExit.Store(true)
				case <-time.After(5 * time.Second):
					writeBarrierEarlyExit.Store(true)
				}
			})
		})

		wsAReadDone := make(chan terminalReadRes, 1)
		go func() {
			wsAReadDone <- readAllFramesUntilClose(subCtx, wsA)
		}()

		const req1 = "req_unsup_inflight_01"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: req1, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		select {
		case <-enteredBeforeWrite:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for writerLoop beforeWrite pause: %v", subCtx.Err())
		}

		if err := wsA.Write(subCtx, websocket.MessageText, []byte(`{"v":2,"type":"ping","id":"msg_v2_retire_first","sentAt":"2026-11-30T12:00:00Z","payload":{}}`)); err != nil {
			t.Fatalf("write v2 frame: %v", err)
		}

		// Once OnHostDisconnect resolves req1 as host_offline while writerLoop is still paused
		// before writing unsupported_version, the host must already be offline and unroutable.
		adminResp1, err := readJSONEnvelope(subCtx, adminWS)
		if err != nil || adminResp1.Type != protocol.FrameTypeError || adminResp1.ID != req1 {
			t.Fatalf("expected host_offline for %s before terminal close, got %+v err=%v", req1, adminResp1, err)
		}
		var err1 protocol.StructuredError
		if err := json.Unmarshal(adminResp1.Payload, &err1); err != nil || err1.Code != protocol.ErrCodeHostOffline || !err1.Retryable {
			t.Fatalf("expected retryable host_offline for %s, got %+v err=%v", req1, err1, err)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("host must already be offline before unsupported_version terminal write completes")
		}
		if _, online := reg.GetHost(hostID); online {
			t.Fatal("GetHost must report offline before unsupported_version terminal write completes")
		}

		const req2 = "req_unsup_after_retire_02"
		if err := sendJSONEnvelope(subCtx, adminWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: req2, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		adminResp2, err := readJSONEnvelope(subCtx, adminWS)
		if err != nil || adminResp2.Type != protocol.FrameTypeError || adminResp2.ID != req2 {
			t.Fatalf("expected immediate host_offline for %s, got %+v err=%v", req2, adminResp2, err)
		}
		var err2 protocol.StructuredError
		if err := json.Unmarshal(adminResp2.Payload, &err2); err != nil || err2.Code != protocol.ErrCodeHostOffline || !err2.Retryable {
			t.Fatalf("expected retryable host_offline for %s, got %+v err=%v", req2, err2, err)
		}

		select {
		case early := <-wsAReadDone:
			t.Fatalf("wsA closed unexpectedly before writerLoop released: %+v", early)
		default:
		}

		releaseWriteFn()
		if writeBarrierEarlyExit.Load() {
			t.Fatal("writerLoop beforeWrite barrier exited early before explicit release")
		}

		var wsARes terminalReadRes
		select {
		case wsARes = <-wsAReadDone:
		case <-subCtx.Done():
			t.Fatalf("timed out waiting for wsA terminal close: %v", subCtx.Err())
		}
		if wsARes.decodeErr != nil {
			t.Fatalf("unexpected decode error: %v", wsARes.decodeErr)
		}
		var ce websocket.CloseError
		if !errors.As(wsARes.closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "unsupported_version" {
			t.Fatalf("expected close 1008/unsupported_version, got closeErr=%v frames=%+v", wsARes.closeErr, wsARes.frames)
		}
		if len(wsARes.frames) != 2 || wsARes.frames[0].Type != protocol.FrameTypeRpcRequest || wsARes.frames[0].ID != req1 || wsARes.frames[1].Type != protocol.FrameTypeError {
			t.Fatalf("expected [req1, error(unsupported_version)] without req2, got %+v", wsARes.frames)
		}
		if reg.IsHostOnline(hostID) {
			t.Fatal("host must remain offline after unsupported_version close")
		}
		deadline := time.NewTimer(3 * time.Second)
		defer deadline.Stop()
		ticker := time.NewTicker(time.Millisecond)
		defer ticker.Stop()
		for reg.HostLifecycleRefs(hostID) != 0 {
			select {
			case <-deadline.C:
				t.Fatalf("expected HostLifecycleRefs(%s) == 0, got %d", hostID, reg.HostLifecycleRefs(hostID))
			case <-subCtx.Done():
				t.Fatalf("context canceled waiting for refs cleanup: %v", subCtx.Err())
			case <-ticker.C:
			}
		}
	})
}

type unsupportedVersionHookState struct {
	mu        sync.Mutex
	targetID  string
	enteredCh chan struct{}
	releaseCh <-chan struct{}
	doneCtx   context.Context
	earlyExit *atomic.Bool
	once      sync.Once
}

type unsupportedVersionPauseHandler struct {
	inner slog.Handler
	state *unsupportedVersionHookState
}

func (h *unsupportedVersionPauseHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.inner.Enabled(ctx, level)
}

func (h *unsupportedVersionPauseHandler) Handle(ctx context.Context, r slog.Record) error {
	err := h.inner.Handle(ctx, r)
	if h.state != nil && r.Message == "host connection closed: unsupported protocol version" {
		var connID string
		r.Attrs(func(a slog.Attr) bool {
			if a.Key == "conn_id" {
				connID = a.Value.String()
				return false
			}
			return true
		})
		h.state.mu.Lock()
		targetID := h.state.targetID
		h.state.mu.Unlock()
		if targetID != "" && connID == targetID {
			h.state.once.Do(func() {
				close(h.state.enteredCh)
				select {
				case <-h.state.releaseCh:
				case <-h.state.doneCtx.Done():
					if h.state.earlyExit != nil {
						h.state.earlyExit.Store(true)
					}
				}
			})
		}
	}
	return err
}

func (h *unsupportedVersionPauseHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return &unsupportedVersionPauseHandler{inner: h.inner.WithAttrs(attrs), state: h.state}
}

func (h *unsupportedVersionPauseHandler) WithGroup(name string) slog.Handler {
	return &unsupportedVersionPauseHandler{inner: h.inner.WithGroup(name), state: h.state}
}
