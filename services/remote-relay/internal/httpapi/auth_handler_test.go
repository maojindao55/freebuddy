package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

const (
	testAdminOpenID   = "wx_admin_openid_sole_admin_12345"
	testAppID         = "wx_appid_freebuddy_remote"
	testAppSecret     = "wx_secret_freebuddy_remote_xyz"
	testPepper        = "pepper_with_sufficient_length_and_entropy_123"
)

// setupFakeWeChatServer creates a mock WeChat code2Session HTTP endpoint.
func setupFakeWeChatServer(t *testing.T) *httptest.Server {
	t.Helper()

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/sns/jscode2session" {
			http.NotFound(w, r)
			return
		}
		q := r.URL.Query()
		if q.Get("appid") != testAppID || q.Get("secret") != testAppSecret {
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"errcode": 40125,
				"errmsg":  "invalid appsecret",
			})
			return
		}

		code := q.Get("js_code")
		switch code {
		case "code_valid_admin":
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"openid":      testAdminOpenID,
				"session_key": "discarded_session_key",
				"errcode":     0,
			})
		case "code_non_admin_user":
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"openid":      "wx_other_user_openid_67890",
				"session_key": "discarded_session_key",
				"errcode":     0,
			})
		case "code_expired_40029":
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"errcode": 40029,
				"errmsg":  "invalid code",
			})
		case "code_ratelimit_45011":
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"errcode": 45011,
				"errmsg":  "frequency limit",
			})
		case "code_server_error":
			w.WriteHeader(http.StatusInternalServerError)
		default:
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"errcode": 40013,
				"errmsg":  "invalid appid",
			})
		}
	}))
	t.Cleanup(func() { ts.Close() })
	return ts
}

// setupAuthTLSServer sets up a test server with WeChat auth configured.
func setupAuthTLSServer(t *testing.T, wechatURL string, devAuthMode bool) (*httptest.Server, *Server, config.Config) {
	t.Helper()

	cfg := config.DefaultConfig()
	cfg.DevAuthMode = devAuthMode
	cfg.WeChatAPIBaseURL = wechatURL
	cfg.WeChatAppID = testAppID
	cfg.WeChatAppSecret = testAppSecret
	cfg.AdminOpenID = testAdminOpenID
	cfg.TokenHashPepper = testPepper
	cfg.DevAuthAdminToken = "dev-admin-token-with-sufficient-length-32"
	cfg.DevAuthHostToken = "dev-host-token-with-sufficient-length-32"
	cfg.DevAuthHostID = "host_dev"
	cfg.TokenTTL = 24 * time.Hour
	cfg.RefreshTokenTTL = 30 * 24 * time.Hour

	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if err := store.RunMigrations(context.Background(), db.DB); err != nil {
		t.Fatalf("failed to run migrations: %v", err)
	}

	logger := slog.New(slog.NewJSONHandler(io.Discard, nil))
	srv := NewServer(cfg, db, logger)

	ts := httptest.NewTLSServer(srv.Handler())
	t.Cleanup(func() { ts.Close() })

	return ts, srv, cfg
}

func TestHTTP_WeChatAuth_HappyPathAndSchemaCompliance(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)
	ts, srv, _ := setupAuthTLSServer(t, wechatServer.URL, false)
	client := ts.Client()

	reqBody := `{"code": "code_valid_admin", "clientVersion": "1.0.0", "deviceLabel": "iPhone 15 Pro"}`
	resp, err := client.Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(reqBody))
	if err != nil {
		t.Fatalf("POST /v1/auth/wechat failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("expected status 200 OK, got %d: %s", resp.StatusCode, string(body))
	}

	ct := resp.Header.Get("Content-Type")
	if !strings.Contains(ct, "application/json") {
		t.Errorf("expected application/json, got %s", ct)
	}

	var authResp protocol.WeChatAuthResponse
	if err := protocol.DecodeHTTPJSONBody(resp.Body, &authResp); err != nil {
		t.Fatalf("failed to decode WeChatAuthResponse: %v", err)
	}

	if err := authResp.Validate(); err != nil {
		t.Fatalf("authResp validation failed against schema: %v", err)
	}

	if authResp.ExpiresIn != 86400 {
		t.Errorf("expected expiresIn 86400, got %d", authResp.ExpiresIn)
	}
	if authResp.RefreshExpiresIn != 2592000 {
		t.Errorf("expected refreshExpiresIn 2592000, got %d", authResp.RefreshExpiresIn)
	}

	// Verify database: only hashed tokens, no plaintext
	ctx := context.Background()
	tokenHash := auth.HashToken(authResp.AccessToken, testPepper)
	sess, err := srv.SessionStore().GetActiveSessionByTokenHash(ctx, tokenHash)
	if err != nil {
		t.Fatalf("session not found in sqlite: %v", err)
	}
	if sess.DeviceLabel != "iPhone 15 Pro" {
		t.Errorf("expected device label 'iPhone 15 Pro', got %s", sess.DeviceLabel)
	}

	// Verify that the plaintext access token can authenticate to WebSocket /v1/ws/admin
	ws, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
	if err != nil {
		t.Fatalf("failed to dial admin ws: %v", err)
	}
	defer ws.Close(websocket.StatusNormalClosure, "test_done")

	authEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeAdminAuth,
		ID:      protocol.GenerateMessageID(),
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"accessToken": %q, "clientVersion": "1.0.0", "protocolVersion": 1}`, authResp.AccessToken)),
	}
	if err := sendJSONEnvelope(ctx, ws, authEnv); err != nil {
		t.Fatalf("failed to send admin.auth envelope: %v", err)
	}

	resEnv, err := readJSONEnvelope(ctx, ws)
	if err != nil {
		t.Fatalf("failed to read envelope: %v", err)
	}
	if resEnv.Type != protocol.FrameTypeAuthOk {
		t.Fatalf("expected auth.ok frame, got %s", resEnv.Type)
	}
}

func TestHTTP_WeChatAuth_NonAdminOpenID_StrictForbidden(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)
	ts, _, _ := setupAuthTLSServer(t, wechatServer.URL, false)
	client := ts.Client()

	reqBody := `{"code": "code_non_admin_user", "clientVersion": "1.0.0"}`
	resp, err := client.Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(reqBody))
	if err != nil {
		t.Fatalf("POST /v1/auth/wechat failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected status 403 Forbidden, got %d", resp.StatusCode)
	}

	var errResp protocol.StructuredError
	if err := json.NewDecoder(resp.Body).Decode(&errResp); err != nil {
		t.Fatalf("failed to decode StructuredError: %v", err)
	}

	if errResp.Code != protocol.ErrCodeForbidden {
		t.Errorf("expected error code forbidden, got %s", errResp.Code)
	}
	if errResp.Retryable {
		t.Errorf("expected retryable false for forbidden, got true")
	}

	// Ensure no OpenID was leaked in the message or details
	if strings.Contains(errResp.Message, testAdminOpenID) || strings.Contains(errResp.Message, "wx_other_user_openid_67890") {
		t.Errorf("error message leaked OpenID: %s", errResp.Message)
	}
}

func TestHTTP_WeChatAuth_WeChatErrors(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)
	ts, _, _ := setupAuthTLSServer(t, wechatServer.URL, false)
	client := ts.Client()

	tests := []struct {
		name           string
		code           string
		expectedStatus int
		expectedCode   string
	}{
		{
			name:           "expired code (40029)",
			code:           "code_expired_40029",
			expectedStatus: http.StatusUnauthorized,
			expectedCode:   protocol.ErrCodeUnauthorized,
		},
		{
			name:           "rate limit (45011)",
			code:           "code_ratelimit_45011",
			expectedStatus: http.StatusUnauthorized,
			expectedCode:   protocol.ErrCodeUnauthorized,
		},
		{
			name:           "upstream server error",
			code:           "code_server_error",
			expectedStatus: http.StatusInternalServerError,
			expectedCode:   protocol.ErrCodeInternalError,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			body := fmt.Sprintf(`{"code": %q, "clientVersion": "1.0.0"}`, tt.code)
			resp, err := client.Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(body))
			if err != nil {
				t.Fatalf("request failed: %v", err)
			}
			defer resp.Body.Close()

			if resp.StatusCode != tt.expectedStatus {
				t.Errorf("expected status %d, got %d", tt.expectedStatus, resp.StatusCode)
			}

			var errResp protocol.StructuredError
			if err := json.NewDecoder(resp.Body).Decode(&errResp); err != nil {
				t.Fatalf("failed to decode StructuredError: %v", err)
			}
			if errResp.Code != tt.expectedCode {
				t.Errorf("expected code %s, got %s", tt.expectedCode, errResp.Code)
			}
		})
	}
}

func TestHTTP_WeChatAuth_ValidationRejections(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)
	ts, _, _ := setupAuthTLSServer(t, wechatServer.URL, false)
	client := ts.Client()

	tests := []struct {
		name           string
		method         string
		contentType    string
		body           string
		expectedStatus int
		expectedCode   string
	}{
		{
			name:           "GET method not allowed",
			method:         http.MethodGet,
			contentType:    "application/json",
			body:           "",
			expectedStatus: http.StatusMethodNotAllowed,
			expectedCode:   protocol.ErrCodeMethodNotAllowed,
		},
		{
			name:           "wrong content-type text/plain",
			method:         http.MethodPost,
			contentType:    "text/plain",
			body:           `{"code": "abc", "clientVersion": "1.0"}`,
			expectedStatus: http.StatusBadRequest,
			expectedCode:   protocol.ErrCodeInvalidRequest,
		},
		{
			name:           "unknown property in body (additionalProperties: false)",
			method:         http.MethodPost,
			contentType:    "application/json",
			body:           `{"code": "code_valid_admin", "clientVersion": "1.0.0", "unknownField": "bad"}`,
			expectedStatus: http.StatusBadRequest,
			expectedCode:   protocol.ErrCodeInvalidRequest,
		},
		{
			name:           "missing code",
			method:         http.MethodPost,
			contentType:    "application/json",
			body:           `{"clientVersion": "1.0.0"}`,
			expectedStatus: http.StatusBadRequest,
			expectedCode:   protocol.ErrCodeInvalidRequest,
		},
		{
			name:           "code exceeds 256 bytes",
			method:         http.MethodPost,
			contentType:    "application/json",
			body:           fmt.Sprintf(`{"code": %q, "clientVersion": "1.0.0"}`, strings.Repeat("c", 257)),
			expectedStatus: http.StatusBadRequest,
			expectedCode:   protocol.ErrCodeInvalidRequest,
		},
		{
			name:           "missing clientVersion",
			method:         http.MethodPost,
			contentType:    "application/json",
			body:           `{"code": "code_valid_admin"}`,
			expectedStatus: http.StatusBadRequest,
			expectedCode:   protocol.ErrCodeInvalidRequest,
		},
		{
			name:           "trailing json data",
			method:         http.MethodPost,
			contentType:    "application/json",
			body:           `{"code": "code_valid_admin", "clientVersion": "1.0.0"} trailing`,
			expectedStatus: http.StatusBadRequest,
			expectedCode:   protocol.ErrCodeInvalidRequest,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req, err := http.NewRequest(tt.method, ts.URL+"/v1/auth/wechat", strings.NewReader(tt.body))
			if err != nil {
				t.Fatalf("failed to build request: %v", err)
			}
			if tt.contentType != "" {
				req.Header.Set("Content-Type", tt.contentType)
			}

			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("request failed: %v", err)
			}
			defer resp.Body.Close()

			if resp.StatusCode != tt.expectedStatus {
				body, _ := io.ReadAll(resp.Body)
				t.Errorf("expected status %d, got %d: %s", tt.expectedStatus, resp.StatusCode, string(body))
			}

			var errResp protocol.StructuredError
			if err := json.NewDecoder(resp.Body).Decode(&errResp); err != nil {
				t.Fatalf("failed to decode error body: %v", err)
			}
			if errResp.Code != tt.expectedCode {
				t.Errorf("expected error code %s, got %s", tt.expectedCode, errResp.Code)
			}
		})
	}
}

func TestHTTP_TokenRefresh_RotationAndReplayMitigation(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)
	ts, srv, _ := setupAuthTLSServer(t, wechatServer.URL, false)
	client := ts.Client()

	// 1. Initial login
	loginReq := `{"code": "code_valid_admin", "clientVersion": "1.0.0"}`
	resp, err := client.Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(loginReq))
	if err != nil {
		t.Fatalf("login failed: %v", err)
	}
	defer resp.Body.Close()

	var authResp protocol.WeChatAuthResponse
	_ = protocol.DecodeHTTPJSONBody(resp.Body, &authResp)

	// 2. Perform valid token refresh
	refreshReq := fmt.Sprintf(`{"refreshToken": %q}`, authResp.RefreshToken)
	refreshResp, err := client.Post(ts.URL+"/v1/auth/refresh", "application/json", strings.NewReader(refreshReq))
	if err != nil {
		t.Fatalf("refresh failed: %v", err)
	}
	defer refreshResp.Body.Close()

	if refreshResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(refreshResp.Body)
		t.Fatalf("expected status 200 OK on refresh, got %d: %s", refreshResp.StatusCode, string(body))
	}

	var newTokens protocol.RefreshResponse
	_ = protocol.DecodeHTTPJSONBody(refreshResp.Body, &newTokens)
	if err := newTokens.Validate(); err != nil {
		t.Fatalf("new tokens validation failed: %v", err)
	}

	if newTokens.AccessToken == authResp.AccessToken {
		t.Errorf("expected new access token to differ from old access token")
	}
	if newTokens.RefreshToken == authResp.RefreshToken {
		t.Errorf("expected new refresh token to differ from old refresh token")
	}

	// 3. Verify old access token is revoked
	ctx := context.Background()
	oldTokenHash := auth.HashToken(authResp.AccessToken, testPepper)
	_, err = srv.SessionStore().GetActiveSessionByTokenHash(ctx, oldTokenHash)
	if err == nil {
		t.Errorf("expected old session to be inactive/revoked")
	}

	// 4. Verify new access token is active and can connect to WebSocket
	ws, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
	if err != nil {
		t.Fatalf("dial ws failed: %v", err)
	}
	defer ws.Close(websocket.StatusNormalClosure, "test_done")

	authEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeAdminAuth,
		ID:      protocol.GenerateMessageID(),
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"accessToken": %q, "clientVersion": "1.0.0", "protocolVersion": 1}`, newTokens.AccessToken)),
	}
	if err := sendJSONEnvelope(ctx, ws, authEnv); err != nil {
		t.Fatalf("failed to send admin.auth: %v", err)
	}
	resEnv, err := readJSONEnvelope(ctx, ws)
	if err != nil {
		t.Fatalf("failed to read auth response: %v", err)
	}
	if resEnv.Type != protocol.FrameTypeAuthOk {
		t.Fatalf("expected auth.ok frame, got %s", resEnv.Type)
	}

	// 5. Replay attack: present the SAME old refresh token again
	replayResp, err := client.Post(ts.URL+"/v1/auth/refresh", "application/json", strings.NewReader(refreshReq))
	if err != nil {
		t.Fatalf("replay request failed: %v", err)
	}
	defer replayResp.Body.Close()

	if replayResp.StatusCode != http.StatusUnauthorized {
		t.Errorf("expected status 401 Unauthorized on replay, got %d", replayResp.StatusCode)
	}

	// 6. Verify that the ENTIRE token family is now revoked!
	newTokenHash := auth.HashToken(newTokens.AccessToken, testPepper)
	_, err = srv.SessionStore().GetActiveSessionByTokenHash(ctx, newTokenHash)
	if err == nil {
		t.Errorf("expected new access token to be revoked following replay attack")
	}
}

func TestHTTP_Logout_RevocationAndWSClosure(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)
	ts, srv, _ := setupAuthTLSServer(t, wechatServer.URL, false)
	client := ts.Client()

	// 1. Login
	loginReq := `{"code": "code_valid_admin", "clientVersion": "1.0.0"}`
	resp, err := client.Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(loginReq))
	if err != nil {
		t.Fatalf("login failed: %v", err)
	}
	defer resp.Body.Close()

	var authResp protocol.WeChatAuthResponse
	_ = protocol.DecodeHTTPJSONBody(resp.Body, &authResp)

	// 2. Connect WebSocket with the access token
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	ws, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
	if err != nil {
		t.Fatalf("dial ws failed: %v", err)
	}
	defer ws.Close(websocket.StatusNormalClosure, "test_done")

	authEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeAdminAuth,
		ID:      protocol.GenerateMessageID(),
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"accessToken": %q, "clientVersion": "1.0.0", "protocolVersion": 1}`, authResp.AccessToken)),
	}
	if err := sendJSONEnvelope(ctx, ws, authEnv); err != nil {
		t.Fatalf("failed to send admin.auth: %v", err)
	}
	resEnv, err := readJSONEnvelope(ctx, ws)
	if err != nil || resEnv.Type != protocol.FrameTypeAuthOk {
		t.Fatalf("expected auth.ok frame, got %v (err: %v)", resEnv, err)
	}

	// 3. Call POST /v1/sessions/logout with access token
	logoutReq, err := http.NewRequest(http.MethodPost, ts.URL+"/v1/sessions/logout", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("failed to build logout request: %v", err)
	}
	logoutReq.Header.Set("Authorization", "Bearer "+authResp.AccessToken)
	logoutReq.Header.Set("Content-Type", "application/json")

	logoutResp, err := client.Do(logoutReq)
	if err != nil {
		t.Fatalf("logout request failed: %v", err)
	}
	defer logoutResp.Body.Close()

	if logoutResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(logoutResp.Body)
		t.Fatalf("expected status 200 OK on logout, got %d: %s", logoutResp.StatusCode, string(body))
	}

	// 4. Verify WebSocket connection is closed by server
	wsReadCtx, wsReadCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer wsReadCancel()
	_, _, err = ws.Read(wsReadCtx)
	if err == nil {
		t.Errorf("expected websocket to be closed following logout, but read succeeded")
	}

	// 5. Verify database session is revoked
	tokenHash := auth.HashToken(authResp.AccessToken, testPepper)
	_, err = srv.SessionStore().GetActiveSessionByTokenHash(context.Background(), tokenHash)
	if err == nil {
		t.Errorf("expected session to be revoked in database")
	}

	// 6. Calling logout again should fail with 401 Unauthorized
	logoutReq2, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/sessions/logout", strings.NewReader("{}"))
	logoutReq2.Header.Set("Authorization", "Bearer "+authResp.AccessToken)
	logoutResp2, err := client.Do(logoutReq2)
	if err != nil {
		t.Fatalf("second logout request failed: %v", err)
	}
	defer logoutResp2.Body.Close()

	if logoutResp2.StatusCode != http.StatusUnauthorized {
		t.Errorf("expected status 401 Unauthorized on repeated logout, got %d", logoutResp2.StatusCode)
	}
}

func TestHTTP_DevLoopbackIsolation(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)
	// Server with DEV_AUTH_MODE = true
	tsDev, _, devCfg := setupAuthTLSServer(t, wechatServer.URL, true)

	ctx := context.Background()

	// 1. Connect to dev server using DevAuthAdminToken -> succeeds via loopback
	wsDev, _, err := dialWS(ctx, tsDev, "/v1/ws/admin", nil)
	if err != nil {
		t.Fatalf("dial ws dev failed: %v", err)
	}
	defer wsDev.Close(websocket.StatusNormalClosure, "done")

	devAuthEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeAdminAuth,
		ID:      protocol.GenerateMessageID(),
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"accessToken": %q, "clientVersion": "1.0.0", "protocolVersion": 1}`, devCfg.DevAuthAdminToken)),
	}
	if err := sendJSONEnvelope(ctx, wsDev, devAuthEnv); err != nil {
		t.Fatalf("failed to send dev admin.auth: %v", err)
	}
	resEnv, err := readJSONEnvelope(ctx, wsDev)
	if err != nil || resEnv.Type != protocol.FrameTypeAuthOk {
		t.Fatalf("expected auth.ok for dev token on dev server, got %v (err: %v)", resEnv, err)
	}

	// 2. Server with DEV_AUTH_MODE = false (Production mode)
	tsProd, _, prodCfg := setupAuthTLSServer(t, wechatServer.URL, false)

	wsProd, _, err := dialWS(ctx, tsProd, "/v1/ws/admin", nil)
	if err != nil {
		t.Fatalf("dial ws prod failed: %v", err)
	}
	defer wsProd.Close(websocket.StatusNormalClosure, "done")

	// Sending dev token to prod server -> rejected!
	prodDevAuthEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeAdminAuth,
		ID:      protocol.GenerateMessageID(),
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"accessToken": %q, "clientVersion": "1.0.0", "protocolVersion": 1}`, prodCfg.DevAuthAdminToken)),
	}
	if err := sendJSONEnvelope(ctx, wsProd, prodDevAuthEnv); err != nil {
		t.Fatalf("failed to send admin.auth: %v", err)
	}
	errEnv, err := readJSONEnvelope(ctx, wsProd)
	if err != nil {
		t.Fatalf("failed to read envelope: %v", err)
	}
	if errEnv.Type != protocol.FrameTypeError {
		t.Fatalf("expected error frame rejecting dev token in prod, got %s", errEnv.Type)
	}
}

func TestHTTP_OversizedBodyRejection(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)
	ts, _, _ := setupAuthTLSServer(t, wechatServer.URL, false)
	client := ts.Client()

	// 300 KiB payload (exceeds 256 KiB limit)
	oversizedData := strings.Repeat("x", 300*1024)
	body := fmt.Sprintf(`{"code": %q, "clientVersion": "1.0.0"}`, oversizedData)

	resp, err := client.Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatalf("request failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("expected 400 Bad Request for oversized body, got %d", resp.StatusCode)
	}
}

func TestHTTP_AdminSessionSubject_TempSQLite_LifecycleSwitchAndLegacyRejection(t *testing.T) {
	const (
		appID1     = "wx_app_slice1_primary"
		appID2     = "wx_app_slice1_secondary"
		appSecret1 = "wx_secret_slice1_primary_123456"
		appSecret2 = "wx_secret_slice1_secondary_123456"
		openID1    = "wx_admin_openid_slice1_one"
		openID2    = "wx_admin_openid_slice1_two"
	)

	fakeWeChat := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/sns/jscode2session" {
			http.NotFound(w, r)
			return
		}
		q := r.URL.Query()
		code := q.Get("js_code")
		switch {
		case q.Get("appid") == appID1 && q.Get("secret") == appSecret1 && code == "code_admin_1":
			_ = json.NewEncoder(w).Encode(map[string]any{"openid": openID1, "session_key": "sk_1", "errcode": 0})
		case q.Get("appid") == appID2 && q.Get("secret") == appSecret2 && code == "code_admin_1":
			_ = json.NewEncoder(w).Encode(map[string]any{"openid": openID1, "session_key": "sk_2", "errcode": 0})
		case q.Get("appid") == appID1 && q.Get("secret") == appSecret1 && code == "code_admin_2":
			_ = json.NewEncoder(w).Encode(map[string]any{"openid": openID2, "session_key": "sk_3", "errcode": 0})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40029, "errmsg": "invalid code"})
		}
	}))
	defer fakeWeChat.Close()

	dbPath := filepath.Join(t.TempDir(), "relay_subject_slice.db")
	var logMu sync.Mutex
	var logBuf bytes.Buffer
	logWriter := &syncTestBuffer{mu: &logMu, buf: &logBuf}

	openRelay := func(appID, appSecret, adminOpenID string, devMode bool) (*httptest.Server, *Server, *store.DB) {
		cfg := config.DefaultConfig()
		cfg.SQLitePath = dbPath
		cfg.WeChatAPIBaseURL = fakeWeChat.URL
		cfg.WeChatAppID = appID
		cfg.WeChatAppSecret = appSecret
		cfg.AdminOpenID = adminOpenID
		cfg.TokenHashPepper = testPepper
		cfg.DevAuthMode = devMode
		if devMode {
			cfg.DevAuthAdminToken = "dev-admin-token-with-sufficient-length-32"
			cfg.DevAuthHostToken = "dev-host-token-with-sufficient-length-32"
		}
		cfg.TokenTTL = 24 * time.Hour
		cfg.RefreshTokenTTL = 30 * 24 * time.Hour

		db, err := store.Open(dbPath)
		if err != nil {
			t.Fatalf("open sqlite: %v", err)
		}
		if err := store.RunMigrations(context.Background(), db.DB); err != nil {
			_ = db.Close()
			t.Fatalf("run migrations: %v", err)
		}
		logger := slog.New(slog.NewJSONHandler(logWriter, nil))
		srv := NewServer(cfg, db, logger)
		ts := httptest.NewTLSServer(srv.Handler())
		return ts, srv, db
	}

	assertHTTPUnauthorized := func(t *testing.T, client *http.Client, url, bearer, body string) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, url, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST %s failed: %v", url, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			raw, _ := io.ReadAll(resp.Body)
			t.Fatalf("expected 401 from %s, got %d: %s", url, resp.StatusCode, string(raw))
		}
		var sErr protocol.StructuredError
		if err := json.NewDecoder(resp.Body).Decode(&sErr); err != nil || sErr.Code != protocol.ErrCodeUnauthorized {
			t.Fatalf("expected structured unauthorized error from %s, got %+v err=%v", url, sErr, err)
		}
	}

	assertAdminWSRejected := func(t *testing.T, ts *httptest.Server, accessToken string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		ws, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
		if err != nil {
			t.Fatalf("dial admin ws: %v", err)
		}
		defer ws.Close(websocket.StatusNormalClosure, "done")
		authEnv := &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeAdminAuth,
			ID:      protocol.GenerateMessageID(),
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"accessToken": %q, "clientVersion": "1.0.0", "protocolVersion": 1}`, accessToken)),
		}
		if err := sendJSONEnvelope(ctx, ws, authEnv); err != nil {
			t.Fatalf("send admin.auth: %v", err)
		}
		respEnv, err := readJSONEnvelope(ctx, ws)
		if err != nil || respEnv.Type != protocol.FrameTypeError {
			t.Fatalf("expected error frame rejecting admin.auth, got %v err=%v", respEnv, err)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(respEnv.Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeUnauthorized {
			t.Fatalf("expected unauthorized error frame, got %+v err=%v", sErr, err)
		}
	}

	assertAdminWSAccepted := func(t *testing.T, ts *httptest.Server, accessToken string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		ws, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
		if err != nil {
			t.Fatalf("dial admin ws: %v", err)
		}
		defer ws.Close(websocket.StatusNormalClosure, "done")
		authEnv := &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeAdminAuth,
			ID:      protocol.GenerateMessageID(),
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"accessToken": %q, "clientVersion": "1.0.0", "protocolVersion": 1}`, accessToken)),
		}
		if err := sendJSONEnvelope(ctx, ws, authEnv); err != nil {
			t.Fatalf("send admin.auth: %v", err)
		}
		respEnv, err := readJSONEnvelope(ctx, ws)
		if err != nil || respEnv.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected auth.ok frame, got %v err=%v", respEnv, err)
		}
	}

	assertAllAccessEntriesRejected := func(t *testing.T, ts *httptest.Server, accessToken string) {
		t.Helper()
		assertAdminWSRejected(t, ts, accessToken)
		assertHTTPUnauthorized(t, ts.Client(), ts.URL+"/v1/pairings/claim", accessToken, `{"pairingId":"pair_missing_01","secret":"dummy_pairing_secret_12345678901234567890"}`)
		assertHTTPUnauthorized(t, ts.Client(), ts.URL+"/v1/hosts/revoke", accessToken, `{"hostId":"host_missing_01"}`)
		assertHTTPUnauthorized(t, ts.Client(), ts.URL+"/v1/sessions/logout", accessToken, `{}`)
	}

	// 1. Login -> same-subject refresh -> re-login on temp SQLite.
	ts1, _, db1 := openRelay(appID1, appSecret1, openID1, false)
	loginResp1, err := ts1.Client().Post(ts1.URL+"/v1/auth/wechat", "application/json", strings.NewReader(`{"code":"code_admin_1","clientVersion":"1.0.0","deviceLabel":"Phone A"}`))
	if err != nil {
		t.Fatal(err)
	}
	var auth1 protocol.WeChatAuthResponse
	if err := protocol.DecodeHTTPJSONBody(loginResp1.Body, &auth1); err != nil {
		t.Fatal(err)
	}
	_ = loginResp1.Body.Close()

	refreshResp1, err := ts1.Client().Post(ts1.URL+"/v1/auth/refresh", "application/json", strings.NewReader(fmt.Sprintf(`{"refreshToken":%q}`, auth1.RefreshToken)))
	if err != nil {
		t.Fatal(err)
	}
	var ref1 protocol.RefreshResponse
	if err := protocol.DecodeHTTPJSONBody(refreshResp1.Body, &ref1); err != nil {
		t.Fatal(err)
	}
	_ = refreshResp1.Body.Close()
	if refreshResp1.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on same-subject refresh, got %d", refreshResp1.StatusCode)
	}

	// Re-login issues another session bound to the same subject.
	loginResp2, err := ts1.Client().Post(ts1.URL+"/v1/auth/wechat", "application/json", strings.NewReader(`{"code":"code_admin_1","clientVersion":"1.0.0","deviceLabel":"Phone B"}`))
	if err != nil {
		t.Fatal(err)
	}
	var auth2 protocol.WeChatAuthResponse
	if err := protocol.DecodeHTTPJSONBody(loginResp2.Body, &auth2); err != nil {
		t.Fatal(err)
	}
	_ = loginResp2.Body.Close()

	ts1.Close()
	_ = db1.Close()

	// 2. Reopen temp SQLite with same config: persisted subject stays valid across restart.
	ts2, _, db2 := openRelay(appID1, appSecret1, openID1, false)
	assertAdminWSAccepted(t, ts2, ref1.AccessToken)
	assertAdminWSAccepted(t, ts2, auth2.AccessToken)
	// Same-subject refresh across reopen succeeds.
	refreshResp2, err := ts2.Client().Post(ts2.URL+"/v1/auth/refresh", "application/json", strings.NewReader(fmt.Sprintf(`{"refreshToken":%q}`, ref1.RefreshToken)))
	if err != nil {
		t.Fatal(err)
	}
	var ref2 protocol.RefreshResponse
	if err := protocol.DecodeHTTPJSONBody(refreshResp2.Body, &ref2); err != nil {
		t.Fatal(err)
	}
	_ = refreshResp2.Body.Close()
	if refreshResp2.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on same-subject refresh after reopen, got %d", refreshResp2.StatusCode)
	}
	ts2.Close()
	_ = db2.Close()

	// 3. Reopen with switched ADMIN_OPENID: all 4 access entry points + refresh reject old-config session.
	tsSwitchOpenID, _, dbSwitchOpenID := openRelay(appID1, appSecret1, openID2, false)
	assertAllAccessEntriesRejected(t, tsSwitchOpenID, ref2.AccessToken)
	assertHTTPUnauthorized(t, tsSwitchOpenID.Client(), tsSwitchOpenID.URL+"/v1/auth/refresh", "", fmt.Sprintf(`{"refreshToken":%q}`, ref2.RefreshToken))

	// Re-login under new ADMIN_OPENID succeeds and works on WS.
	loginNewOpenID, err := tsSwitchOpenID.Client().Post(tsSwitchOpenID.URL+"/v1/auth/wechat", "application/json", strings.NewReader(`{"code":"code_admin_2","clientVersion":"1.0.0"}`))
	if err != nil {
		t.Fatal(err)
	}
	var authNewOpenID protocol.WeChatAuthResponse
	if err := protocol.DecodeHTTPJSONBody(loginNewOpenID.Body, &authNewOpenID); err != nil {
		t.Fatal(err)
	}
	_ = loginNewOpenID.Body.Close()
	if loginNewOpenID.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on re-login under new ADMIN_OPENID, got %d", loginNewOpenID.StatusCode)
	}
	assertAdminWSAccepted(t, tsSwitchOpenID, authNewOpenID.AccessToken)
	tsSwitchOpenID.Close()
	_ = dbSwitchOpenID.Close()

	// 4. Reopen with switched WECHAT_APP_ID: old-config sessions rejected at all 4 access entry points + refresh.
	tsSwitchAppID, _, dbSwitchAppID := openRelay(appID2, appSecret2, openID1, false)
	assertAllAccessEntriesRejected(t, tsSwitchAppID, auth2.AccessToken)
	assertHTTPUnauthorized(t, tsSwitchAppID.Client(), tsSwitchAppID.URL+"/v1/auth/refresh", "", fmt.Sprintf(`{"refreshToken":%q}`, auth2.RefreshToken))
	tsSwitchAppID.Close()
	_ = dbSwitchAppID.Close()

	// 5. Reopen with original config: rejected logout/refresh from switched configs did not mutate ref2/auth2.
	tsOrigCheck, _, dbOrigCheck := openRelay(appID1, appSecret1, openID1, false)
	assertAdminWSAccepted(t, tsOrigCheck, ref2.AccessToken)
	tsOrigCheck.Close()
	_ = dbOrigCheck.Close()

	// 6. Legacy DB row with empty admin_subject must require re-login and must never be treated as DEV.
	legacyAccessToken := "legacy_empty_subject_access_token_1234567890"
	legacyRefreshToken := "legacy_empty_subject_refresh_token_1234567890"
	dbLegacy, srvLegacy, tsLegacy := func() (*store.DB, *Server, *httptest.Server) {
		ts, srv, db := openRelay(appID1, appSecret1, openID1, false)
		now := time.Now().UTC()
		if err := srv.SessionStore().CreateSession(context.Background(), &store.AdminSession{
			ID:               "sess_legacy_empty_e2e",
			AdminSubject:     "",
			TokenHash:        auth.HashToken(legacyAccessToken, testPepper),
			RefreshHash:      auth.HashToken(legacyRefreshToken, testPepper),
			TokenFamilyID:    "fam_legacy_empty_e2e",
			DeviceLabel:      "Old Relay Session",
			CreatedAt:        now,
			LastUsedAt:       now,
			ExpiresAt:        now.Add(24 * time.Hour),
			RefreshExpiresAt: now.Add(30 * 24 * time.Hour),
		}); err != nil {
			t.Fatalf("seed legacy empty session: %v", err)
		}
		return db, srv, ts
	}()
	assertAllAccessEntriesRejected(t, tsLegacy, legacyAccessToken)
	assertHTTPUnauthorized(t, tsLegacy.Client(), tsLegacy.URL+"/v1/auth/refresh", "", fmt.Sprintf(`{"refreshToken":%q}`, legacyRefreshToken))
	_ = srvLegacy
	tsLegacy.Close()
	_ = dbLegacy.Close()

	// Even when DEV_AUTH_MODE=true, legacy empty production session is rejected, while explicit DEV token succeeds.
	tsDev, _, dbDev := openRelay("", "", "", true)
	assertAdminWSRejected(t, tsDev, legacyAccessToken)
	assertHTTPUnauthorized(t, tsDev.Client(), tsDev.URL+"/v1/pairings/claim", legacyAccessToken, `{"pairingId":"pair_missing_01","secret":"dummy_pairing_secret_12345678901234567890"}`)
	assertHTTPUnauthorized(t, tsDev.Client(), tsDev.URL+"/v1/hosts/revoke", legacyAccessToken, `{"hostId":"host_missing_01"}`)
	assertAdminWSAccepted(t, tsDev, "dev-admin-token-with-sufficient-length-32")
	tsDev.Close()
	_ = dbDev.Close()

	// 7. Data boundary: SQLite file and logs must never contain raw AppID, OpenID, AppSecret, or tokens.
	dbBytes, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("read sqlite file: %v", err)
	}
	persisted := string(dbBytes) + "\n" + logWriter.String()
	for _, secretOrRaw := range []string{
		appID1, appID2, appSecret1, appSecret2, openID1, openID2,
		auth1.AccessToken, auth1.RefreshToken, ref1.AccessToken, ref1.RefreshToken,
		ref2.AccessToken, ref2.RefreshToken, auth2.AccessToken, auth2.RefreshToken,
		legacyAccessToken, legacyRefreshToken,
	} {
		if strings.Contains(persisted, secretOrRaw) {
			t.Fatalf("SECURITY VIOLATION: raw identifier or token %q persisted in SQLite or logs", secretOrRaw)
		}
	}
}

func TestHTTP_AdminWS_SessionInvalidationOnRefreshOrExpiry(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)
	ts, srv, _ := setupAuthTLSServer(t, wechatServer.URL, false)
	client := ts.Client()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. Login and connect Admin WS
	resp, err := client.Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(`{"code":"code_valid_admin","clientVersion":"1.0.0"}`))
	if err != nil {
		t.Fatal(err)
	}
	var authResp protocol.WeChatAuthResponse
	if err := protocol.DecodeHTTPJSONBody(resp.Body, &authResp); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	ws, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close(websocket.StatusNormalClosure, "done")

	authEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeAdminAuth,
		ID:      protocol.GenerateMessageID(),
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"accessToken": %q, "clientVersion": "1.0.0", "protocolVersion": 1}`, authResp.AccessToken)),
	}
	if err := sendJSONEnvelope(ctx, ws, authEnv); err != nil {
		t.Fatal(err)
	}
	resEnv, err := readJSONEnvelope(ctx, ws)
	if err != nil || resEnv.Type != protocol.FrameTypeAuthOk {
		t.Fatalf("expected auth.ok, got %v err=%v", resEnv, err)
	}

	// 2. Rotate token via /v1/auth/refresh -> old access token is now revoked in SQLite
	// and the quiet old Admin WS is closed immediately with normal closure (no unauthorized frame).
	refResp, err := client.Post(ts.URL+"/v1/auth/refresh", "application/json", strings.NewReader(fmt.Sprintf(`{"refreshToken":%q}`, authResp.RefreshToken)))
	if err != nil {
		t.Fatal(err)
	}
	var rotatedTokens protocol.RefreshResponse
	if err := protocol.DecodeHTTPJSONBody(refResp.Body, &rotatedTokens); err != nil {
		_ = refResp.Body.Close()
		t.Fatal(err)
	}
	_ = refResp.Body.Close()
	if refResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from refresh, got %d", refResp.StatusCode)
	}

	// 3. Old WS must close cleanly without waiting for another client frame and without emitting unauthorized.
	_, _, closeErr := ws.Read(ctx)
	if closeErr == nil {
		t.Fatalf("expected old WS to close after refresh rotation")
	}
	var ce websocket.CloseError
	if !errors.As(closeErr, &ce) || ce.Code != websocket.StatusNormalClosure || ce.Reason != "session_refreshed" {
		t.Fatalf("expected normal closure 1000/session_refreshed, got %v", closeErr)
	}
	if len(srv.Registry().GetAdmins()) != 0 {
		t.Fatalf("expected replaced admin WS evicted from registry, got %d", len(srv.Registry().GetAdmins()))
	}
	// New credentials from refresh authenticate cleanly.
	wsNew := connectAndAuthAdmin(t, ctx, ts, rotatedTokens.AccessToken)
	_ = wsNew.Close(websocket.StatusNormalClosure, "done")

	// 4. Also verify an expired session on a quiet open WS closes proactively at expiry without client frames.
	tokenExp := "admin_access_expiring_ws_token_1234567890123"
	now := time.Now().UTC()
	if err := srv.SessionStore().CreateSession(ctx, &store.AdminSession{
		ID:               "sess_expiring_ws",
		AdminSubject:     auth.ComputeAdminSubject(testAppID, testAdminOpenID),
		TokenHash:        auth.HashToken(tokenExp, testPepper),
		RefreshHash:      auth.HashToken("admin_refresh_expiring_ws_token_123456789012", testPepper),
		TokenFamilyID:    "fam_expiring_ws",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(150 * time.Millisecond),
		RefreshExpiresAt: now.Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}

	wsExp, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer wsExp.Close(websocket.StatusNormalClosure, "done")
	if err := sendJSONEnvelope(ctx, wsExp, &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeAdminAuth,
		ID:      protocol.GenerateMessageID(),
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"accessToken": %q, "clientVersion": "1.0.0", "protocolVersion": 1}`, tokenExp)),
	}); err != nil {
		t.Fatal(err)
	}
	okEnv, err := readJSONEnvelope(ctx, wsExp)
	if err != nil || okEnv.Type != protocol.FrameTypeAuthOk {
		t.Fatalf("expected auth.ok before expiry, got %v err=%v", okEnv, err)
	}

	// Do not send any client frame: the quiet WS must receive unauthorized and close on expiry.
	expErrEnv, err := readJSONEnvelope(ctx, wsExp)
	if err != nil || expErrEnv.Type != protocol.FrameTypeError {
		t.Fatalf("expected error frame on quiet WS after session expiry, got %v err=%v", expErrEnv, err)
	}
	var expSErr protocol.StructuredError
	if err := json.Unmarshal(expErrEnv.Payload, &expSErr); err != nil || expSErr.Code != protocol.ErrCodeUnauthorized {
		t.Fatalf("expected unauthorized after expiry, got %+v err=%v", expSErr, err)
	}
	if _, _, err := wsExp.Read(ctx); err == nil {
		t.Fatalf("expected quiet WS to close after unauthorized expiry frame")
	}
}

type hookedSessionStore struct {
	store.SessionStore
	onAfterRevokeByHash func(tokenHash string)
}

func (h *hookedSessionStore) RevokeSessionByTokenHash(ctx context.Context, tokenHash string, now time.Time) (string, error) {
	fam, err := h.SessionStore.RevokeSessionByTokenHash(ctx, tokenHash, now)
	if err == nil && h.onAfterRevokeByHash != nil {
		h.onAfterRevokeByHash(tokenHash)
	}
	return fam, err
}

func TestHTTP_AdminWS_PendingIsolation_AuthOkFirst_And_LogoutWhilePending(t *testing.T) {
	wechatServer := setupFakeWeChatServer(t)

	type adminPauseControl struct {
		mu      sync.Mutex
		armed   bool
		entered chan struct{}
		release chan struct{}
		relOnce sync.Once
	}

	setupControlledRelay := func(t *testing.T, devAuthMode bool, onRevoke func(tokenHash string)) (*httptest.Server, *registry.Registry, *router.Router, store.SessionStore, *auth.Service, config.Config, *adminPauseControl, *syncTestBuffer) {
		t.Helper()
		cfg := config.DefaultConfig()
		cfg.DevAuthMode = devAuthMode
		cfg.WeChatAPIBaseURL = wechatServer.URL
		cfg.WeChatAppID = testAppID
		cfg.WeChatAppSecret = testAppSecret
		cfg.AdminOpenID = testAdminOpenID
		cfg.TokenHashPepper = testPepper
		cfg.DevAuthAdminToken = "dev-admin-token-with-sufficient-length-32"
		cfg.DevAuthHostToken = "dev-host-token-with-sufficient-length-32"
		cfg.DevAuthHostID = "host_pending_admin_01"
		cfg.TokenTTL = 24 * time.Hour
		cfg.RefreshTokenTTL = 30 * 24 * time.Hour

		db, err := store.Open(":memory:")
		if err != nil {
			t.Fatalf("open sqlite: %v", err)
		}
		t.Cleanup(func() { _ = db.Close() })
		if err := store.RunMigrations(context.Background(), db.DB); err != nil {
			t.Fatalf("run migrations: %v", err)
		}

		var logMu sync.Mutex
		var logBuf bytes.Buffer
		logWriter := &syncTestBuffer{mu: &logMu, buf: &logBuf}
		logger := slog.New(slog.NewJSONHandler(logWriter, nil))
		auditLogger := audit.NewLogger(logger)
		reg := registry.New(logger, auditLogger)
		rtr := router.New(cfg, reg, logger, auditLogger)

		baseSessStore := store.NewSessionStore(db.DB)
		wrappedSessStore := &hookedSessionStore{
			SessionStore:        baseSessStore,
			onAfterRevokeByHash: onRevoke,
		}
		authSvc := auth.NewService(cfg, wrappedSessStore, nil, logger, auditLogger)

		ctrl := &adminPauseControl{}
		mux := http.NewServeMux()
		mux.HandleFunc("/v1/auth/wechat", WeChatAuthHandler(authSvc, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/sessions/logout", LogoutHandler(authSvc, reg, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, nil, cfg, logger, auditLogger))
		mux.HandleFunc("/v1/ws/admin", adminWSHandler(rtr, reg, wrappedSessStore, cfg, logger, auditLogger, func(sessionID string, conn *wsconn.WSConn) {
			ctrl.mu.Lock()
			armed := ctrl.armed
			entered := ctrl.entered
			release := ctrl.release
			ctrl.mu.Unlock()
			if !armed {
				return
			}
			close(entered)
			<-release
		}))
		ts := httptest.NewTLSServer(mux)
		t.Cleanup(func() {
			ctrl.mu.Lock()
			rel := ctrl.release
			ctrl.mu.Unlock()
			if rel != nil {
				ctrl.relOnce.Do(func() { close(rel) })
			}
			ts.Close()
		})
		return ts, reg, rtr, wrappedSessStore, authSvc, cfg, ctrl, logWriter
	}

	armPause := func(ctrl *adminPauseControl) {
		ctrl.mu.Lock()
		ctrl.armed = true
		ctrl.entered = make(chan struct{})
		ctrl.release = make(chan struct{})
		ctrl.relOnce = sync.Once{}
		ctrl.mu.Unlock()
	}
	releasePause := func(ctrl *adminPauseControl) {
		ctrl.mu.Lock()
		ctrl.armed = false
		rel := ctrl.release
		ctrl.mu.Unlock()
		if rel != nil {
			ctrl.relOnce.Do(func() { close(rel) })
		}
	}

	t.Run("pending admin invisible to GetAdmins broadcasts and auth.ok always first frame", func(t *testing.T) {
		ts, reg, _, _, _, cfg, ctrl, logBuf := setupControlledRelay(t, true, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		// 1. Connect and auth a DEV host so router can emit host event & snapshot broadcasts.
		hostWS := connectAndAuthHost(t, ctx, ts, cfg.DevAuthHostID, cfg.DevAuthHostToken)
		defer hostWS.Close(websocket.StatusNormalClosure, "done")

		// 2. Login production admin.
		loginResp, err := ts.Client().Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(`{"code":"code_valid_admin","clientVersion":"1.0.0"}`))
		if err != nil {
			t.Fatal(err)
		}
		var authResp protocol.WeChatAuthResponse
		if err := protocol.DecodeHTTPJSONBody(loginResp.Body, &authResp); err != nil {
			t.Fatal(err)
		}
		_ = loginResp.Body.Close()

		// 3. Arm admission pause and dial admin WS.
		armPause(ctrl)
		adminWS, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer adminWS.Close(websocket.StatusNormalClosure, "done")

		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeAdminAuth,
			ID:      protocol.GenerateMessageID(),
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"accessToken":%q,"clientVersion":"1.0.0","protocolVersion":1}`, authResp.AccessToken)),
		}); err != nil {
			t.Fatal(err)
		}

		select {
		case <-ctrl.entered:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for admin pending pause: %v", ctx.Err())
		}

		// While pending: GetAdmins MUST be empty, and host event + snapshot MUST NOT reach pending admin.
		if admins := reg.GetAdmins(); len(admins) != 0 {
			t.Fatalf("pending admin must not be visible in GetAdmins, got %d", len(admins))
		}
		seq1 := int64(1)
		nowTS := time.Now().UTC().Format(time.RFC3339Nano)
		if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeEvent,
			ID:      "evt_while_pending",
			HostID:  cfg.DevAuthHostID,
			Seq:     &seq1,
			SentAt:  nowTS,
			Payload: json.RawMessage(`{"name":"run.stream","data":{"runId":"run_fixture_001","item":{"kind":"text","role":"assistant","content":"before_auth_ok"}}}`),
		}); err != nil {
			t.Fatal(err)
		}
		seq2 := int64(2)
		if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeSnapshot,
			ID:      "snap_while_pending",
			HostID:  cfg.DevAuthHostID,
			Seq:     &seq2,
			SentAt:  nowTS,
			Payload: json.RawMessage(fmt.Sprintf(`{"baseSeq":2,"host":{"hostId":%q,"online":true,"appVersion":"1.0.0","protocolVersion":1,"remoteEnabled":true,"activeRunCount":0,"pendingDecisionCount":0,"activeTerminalCount":0,"serverTime":%q}}`, cfg.DevAuthHostID, nowTS)),
		}); err != nil {
			t.Fatal(err)
		}

		// Wait for host reader loop to process both frames by sending a ping and awaiting pong on hostWS.
		if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypePing, ID: "host_sync_ping",
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"nonce":"sync"}`),
		}); err != nil {
			t.Fatal(err)
		}
		if pongEnv, err := readJSONEnvelope(ctx, hostWS); err != nil || pongEnv.Type != protocol.FrameTypePong {
			t.Fatalf("expected pong from host sync ping, got %+v err=%v", pongEnv, err)
		}
		if admins := reg.GetAdmins(); len(admins) != 0 {
			t.Fatalf("expected still 0 active admins, got %d", len(admins))
		}

		// 4. Release admin admission -> auth.ok must be atomically enqueued before any active broadcast.
		releasePause(ctrl)

		firstFrame, err := readJSONEnvelope(ctx, adminWS)
		if err != nil {
			t.Fatalf("read first admin frame: %v", err)
		}
		if firstFrame.Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected FIRST frame on admin WS to be auth.ok, got %s (%+v)", firstFrame.Type, firstFrame)
		}

		// 5. Post-activation host event arrives AFTER auth.ok.
		seq3 := int64(3)
		if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeEvent,
			ID:      "evt_after_active",
			HostID:  cfg.DevAuthHostID,
			Seq:     &seq3,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"name":"run.stream","data":{"runId":"run_fixture_001","item":{"kind":"text","role":"assistant","content":"after_auth_ok"}}}`),
		}); err != nil {
			t.Fatal(err)
		}
		secondFrame, err := readJSONEnvelope(ctx, adminWS)
		if err != nil {
			t.Fatalf("read second admin frame: %v", err)
		}
		if secondFrame.Type != protocol.FrameTypeEvent || secondFrame.ID != "evt_after_active" {
			t.Fatalf("expected post-activation event evt_after_active, got %+v", secondFrame)
		}

		// 6. Verify DEV admin reconnect still succeeds cleanly.
		devAdminWS := connectAndAuthAdmin(t, ctx, ts, cfg.DevAuthAdminToken)
		defer devAdminWS.Close(websocket.StatusNormalClosure, "done")
		if len(reg.GetAdmins()) != 2 {
			t.Fatalf("expected 2 active admins (prod + dev), got %d", len(reg.GetAdmins()))
		}

		// 7. Raw access token must never appear in logs.
		if strings.Contains(logBuf.String(), authResp.AccessToken) || strings.Contains(logBuf.String(), cfg.DevAuthAdminToken) {
			t.Fatalf("SECURITY VIOLATION: raw accessToken leaked in logs")
		}
	})

	t.Run("logout while pending before re-verify prevents activation", func(t *testing.T) {
		ts, reg, _, sessStore, _, cfg, ctrl, _ := setupControlledRelay(t, false, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		loginResp, err := ts.Client().Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(`{"code":"code_valid_admin","clientVersion":"1.0.0"}`))
		if err != nil {
			t.Fatal(err)
		}
		var authResp protocol.WeChatAuthResponse
		if err := protocol.DecodeHTTPJSONBody(loginResp.Body, &authResp); err != nil {
			t.Fatal(err)
		}
		_ = loginResp.Body.Close()

		sess, err := sessStore.GetActiveSessionByTokenHash(ctx, auth.HashToken(authResp.AccessToken, cfg.EffectivePepper()))
		if err != nil {
			t.Fatal(err)
		}

		armPause(ctrl)
		adminWS, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer adminWS.Close(websocket.StatusNormalClosure, "done")
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeAdminAuth,
			ID:      protocol.GenerateMessageID(),
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"accessToken":%q,"clientVersion":"1.0.0","protocolVersion":1}`, authResp.AccessToken)),
		}); err != nil {
			t.Fatal(err)
		}

		select {
		case <-ctrl.entered:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for admin pending pause: %v", ctx.Err())
		}

		// Start reading adminWS until close so the WS close handshake completes immediately.
		type adminReadAllResult struct {
			frames []*protocol.Envelope
			err    error
		}
		readAllAdminFrames := func(ws *websocket.Conn) <-chan adminReadAllResult {
			ch := make(chan adminReadAllResult, 1)
			go func() {
				var frames []*protocol.Envelope
				for {
					env, readErr := readJSONEnvelope(ctx, ws)
					if readErr != nil {
						ch <- adminReadAllResult{frames: frames, err: readErr}
						return
					}
					frames = append(frames, env)
				}
			}()
			return ch
		}
		adminReadCh := readAllAdminFrames(adminWS)

		// Logout while adminWS is pending: revokes session in SQLite and closes pending WS via EvictAdminSession.
		logoutReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/sessions/logout", strings.NewReader("{}"))
		logoutReq.Header.Set("Authorization", "Bearer "+authResp.AccessToken)
		logoutReq.Header.Set("Content-Type", "application/json")
		logoutResp, err := ts.Client().Do(logoutReq)
		if err != nil {
			t.Fatal(err)
		}
		_ = logoutResp.Body.Close()
		if logoutResp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 from logout, got %d", logoutResp.StatusCode)
		}

		releasePause(ctrl)

		// AdminWS must never receive auth.ok; reading must terminate with close/error.
		readRes := <-adminReadCh
		if readRes.err == nil {
			t.Fatalf("expected pending admin closed after logout")
		}
		for _, f := range readRes.frames {
			if f.Type == protocol.FrameTypeAuthOk {
				t.Fatalf("pending admin must never receive auth.ok after logout, got %+v", f)
			}
		}
		if admins := reg.GetAdmins(); len(admins) != 0 {
			t.Fatalf("expected 0 active admins after logout while pending, got %d", len(admins))
		}
		refDeadline := time.Now().Add(2 * time.Second)
		for reg.AdminSessionLifecycleRefs(sess.ID) != 0 {
			if time.Now().After(refDeadline) {
				t.Fatalf("expected 0 lifecycle lock refs, got %d", reg.AdminSessionLifecycleRefs(sess.ID))
			}
			time.Sleep(time.Millisecond)
		}
	})

	t.Run("logout holding lifecycle lock across commit and CloseAdminSession blocks pending activation", func(t *testing.T) {
		revokeEntered := make(chan struct{})
		revokeRelease := make(chan struct{})
		var relRevokeOnce sync.Once
		releaseRevoke := func() { relRevokeOnce.Do(func() { close(revokeRelease) }) }
		defer releaseRevoke()

		var armRevoke sync.Mutex
		revokeHookArmed := false

		ts, reg, _, sessStore, _, cfg, ctrl, _ := setupControlledRelay(t, false, func(tokenHash string) {
			armRevoke.Lock()
			armed := revokeHookArmed
			armRevoke.Unlock()
			if !armed {
				return
			}
			close(revokeEntered)
			<-revokeRelease
		})
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		loginResp, err := ts.Client().Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(`{"code":"code_valid_admin","clientVersion":"1.0.0"}`))
		if err != nil {
			t.Fatal(err)
		}
		var authResp protocol.WeChatAuthResponse
		if err := protocol.DecodeHTTPJSONBody(loginResp.Body, &authResp); err != nil {
			t.Fatal(err)
		}
		_ = loginResp.Body.Close()

		sess, err := sessStore.GetActiveSessionByTokenHash(ctx, auth.HashToken(authResp.AccessToken, cfg.EffectivePepper()))
		if err != nil {
			t.Fatal(err)
		}

		armPause(ctrl)
		adminWS, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer adminWS.Close(websocket.StatusNormalClosure, "done")
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeAdminAuth,
			ID:      protocol.GenerateMessageID(),
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"accessToken":%q,"clientVersion":"1.0.0","protocolVersion":1}`, authResp.AccessToken)),
		}); err != nil {
			t.Fatal(err)
		}

		select {
		case <-ctrl.entered:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for admin pending pause: %v", ctx.Err())
		}

		type adminReadAllResult struct {
			frames []*protocol.Envelope
			err    error
		}
		adminReadCh := make(chan adminReadAllResult, 1)
		go func() {
			var frames []*protocol.Envelope
			for {
				env, readErr := readJSONEnvelope(ctx, adminWS)
				if readErr != nil {
					adminReadCh <- adminReadAllResult{frames: frames, err: readErr}
					return
				}
				frames = append(frames, env)
			}
		}()

		armRevoke.Lock()
		revokeHookArmed = true
		armRevoke.Unlock()

		logoutStatusCh := make(chan int, 1)
		go func() {
			req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/sessions/logout", strings.NewReader("{}"))
			req.Header.Set("Authorization", "Bearer "+authResp.AccessToken)
			req.Header.Set("Content-Type", "application/json")
			resp, reqErr := ts.Client().Do(req)
			if reqErr != nil {
				logoutStatusCh <- 0
				return
			}
			_ = resp.Body.Close()
			logoutStatusCh <- resp.StatusCode
		}()

		select {
		case <-revokeEntered:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for logout commit barrier: %v", ctx.Err())
		}

		// Release pending admin so it contends on LockAdminSessionLifecycle(sess.ID).
		releasePause(ctrl)
		deadline := time.Now().Add(2 * time.Second)
		for reg.AdminSessionLifecycleRefs(sess.ID) < 2 {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for pending admin to contend on session lifecycle lock; refs=%d", reg.AdminSessionLifecycleRefs(sess.ID))
			}
			time.Sleep(time.Millisecond)
		}
		if len(reg.GetAdmins()) != 0 {
			t.Fatalf("pending admin must remain invisible while contending on lifecycle lock")
		}

		// Release logout so it runs EvictAdminSession and unlocks; admin must reject without auth.ok.
		releaseRevoke()
		if status := <-logoutStatusCh; status != http.StatusOK {
			t.Fatalf("expected 200 from logout, got %d", status)
		}

		readRes := <-adminReadCh
		if readRes.err == nil {
			t.Fatalf("expected contending admin closed after logout")
		}
		for _, f := range readRes.frames {
			if f.Type == protocol.FrameTypeAuthOk {
				t.Fatalf("contending admin must never receive auth.ok after logout, got %+v", f)
			}
		}
		if len(reg.GetAdmins()) != 0 {
			t.Fatalf("expected 0 active admins, got %d", len(reg.GetAdmins()))
		}
		if refs := reg.AdminSessionLifecycleRefs(sess.ID); refs != 0 {
			t.Fatalf("expected 0 lifecycle lock refs, got %d", refs)
		}
	})

	t.Run("shutdown while admin pending cleans up without sending server.draining before auth.ok", func(t *testing.T) {
		ts, reg, _, _, _, _, ctrl, _ := setupControlledRelay(t, true, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		armPause(ctrl)
		adminWS, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer adminWS.Close(websocket.StatusNormalClosure, "done")
		if err := sendJSONEnvelope(ctx, adminWS, &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeAdminAuth,
			ID:      protocol.GenerateMessageID(),
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(`{"accessToken":"dev-admin-token-with-sufficient-length-32","clientVersion":"1.0.0","protocolVersion":1}`),
		}); err != nil {
			t.Fatal(err)
		}

		select {
		case <-ctrl.entered:
		case <-ctx.Done():
			t.Fatalf("timed out waiting for pending pause: %v", ctx.Err())
		}

		type adminReadResult struct {
			env *protocol.Envelope
			err error
		}
		adminReadCh := make(chan adminReadResult, 1)
		go func() {
			env, readErr := readJSONEnvelope(ctx, adminWS)
			adminReadCh <- adminReadResult{env: env, err: readErr}
		}()

		// Simulate Server.Shutdown sequence on registry: SetDraining -> GetAdmins -> CloseAll.
		reg.SetDraining(true)
		if admins := reg.GetAdmins(); len(admins) != 0 {
			t.Fatalf("pending admin must not receive server.draining before auth.ok, got %d admins", len(admins))
		}
		reg.CloseAll("server_draining")

		releasePause(ctrl)

		readRes := <-adminReadCh
		if readRes.err == nil {
			t.Fatalf("expected pending admin closed on shutdown without frames, got %+v", readRes.env)
		}
		if len(reg.GetAdmins()) != 0 {
			t.Fatalf("expected 0 active admins after shutdown, got %d", len(reg.GetAdmins()))
		}
	})
}

func TestHTTP_AdminWS_QuietLifecycle_TempSQLite_RefreshReplayExpiryAndBarriers(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	wechatServer := setupFakeWeChatServer(t)
	dbPath := filepath.Join(t.TempDir(), "relay_admin_lifecycle_d6.db")
	db, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open temp sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := store.RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("run migrations: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.SQLitePath = dbPath
	cfg.WeChatAPIBaseURL = wechatServer.URL
	cfg.WeChatAppID = testAppID
	cfg.WeChatAppSecret = testAppSecret
	cfg.AdminOpenID = testAdminOpenID
	cfg.TokenHashPepper = testPepper
	cfg.DevAuthMode = true
	cfg.DevAuthAdminToken = "dev-admin-token-with-sufficient-length-32"
	cfg.DevAuthHostToken = "dev-host-token-with-sufficient-length-32"
	cfg.DevAuthHostID = "host_d6_lifecycle_01"
	cfg.TokenTTL = 24 * time.Hour
	cfg.RefreshTokenTTL = 30 * 24 * time.Hour

	var logMu sync.Mutex
	var logBuf bytes.Buffer
	logWriter := &syncTestBuffer{mu: &logMu, buf: &logBuf}
	logger := slog.New(slog.NewJSONHandler(logWriter, nil))
	auditLogger := audit.NewLogger(logger)
	reg := registry.New(logger, auditLogger)
	rtr := router.New(cfg, reg, logger, auditLogger)
	sessStore := store.NewSessionStore(db.DB)
	rtr.SetHostStore(store.NewPairingStore(db.DB))
	authSvc := auth.NewService(cfg, sessStore, nil, logger, auditLogger)

	var (
		mu             sync.Mutex
		pauseSessionID string
		pauseEntered   chan struct{}
		pauseRelease   chan struct{}
		pauseOnce      sync.Once
		connBySessID   = make(map[string]*wsconn.WSConn)
	)
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/auth/wechat", WeChatAuthHandler(authSvc, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/auth/refresh", RefreshAuthHandlerWithLifecycle(authSvc, reg, rtr, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/sessions/logout", LogoutHandlerWithRouter(authSvc, reg, rtr, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, nil, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/ws/admin", adminWSHandler(rtr, reg, sessStore, cfg, logger, auditLogger, func(sessionID string, conn *wsconn.WSConn) {
		mu.Lock()
		connBySessID[sessionID] = conn
		target := pauseSessionID
		entered := pauseEntered
		release := pauseRelease
		mu.Unlock()
		if target != "" && target == sessionID {
			close(entered)
			<-release
		}
	}))
	ts := httptest.NewTLSServer(mux)
	defer ts.Close()

	login := func(t *testing.T) protocol.WeChatAuthResponse {
		t.Helper()
		resp, err := ts.Client().Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(`{"code":"code_valid_admin","clientVersion":"1.0.0"}`))
		if err != nil {
			t.Fatalf("wechat login failed: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 login, got %d", resp.StatusCode)
		}
		var out protocol.WeChatAuthResponse
		if err := protocol.DecodeHTTPJSONBody(resp.Body, &out); err != nil {
			t.Fatalf("decode login response: %v", err)
		}
		return out
	}

	hostWS := connectAndAuthHost(t, ctx, ts, cfg.DevAuthHostID, cfg.DevAuthHostToken)
	defer hostWS.Close(websocket.StatusNormalClosure, "done")

	var seqCounter atomic.Int64
	const payloadSentinel = "SECRET_CHAT_PAYLOAD_MUST_NOT_LEAK_IN_RELAY"
	emitHostEvent := func(t *testing.T, id string) {
		t.Helper()
		seq := seqCounter.Add(1)
		if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
			V:       1,
			Type:    protocol.FrameTypeEvent,
			ID:      id,
			HostID:  cfg.DevAuthHostID,
			Seq:     &seq,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"name":"run.stream","data":{"runId":"run_d6","item":{"kind":"text","role":"assistant","content":%q}}}`, payloadSentinel+"_"+id)),
		}); err != nil {
			t.Fatalf("send host event %s: %v", id, err)
		}
	}
	syncHost := func(t *testing.T, nonce string) {
		t.Helper()
		if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypePing, ID: "host_sync_" + nonce,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(fmt.Sprintf(`{"nonce":%q}`, nonce)),
		}); err != nil {
			t.Fatalf("host ping: %v", err)
		}
		if pong, err := readJSONEnvelope(ctx, hostWS); err != nil || pong.Type != protocol.FrameTypePong {
			t.Fatalf("expected host pong, got %+v err=%v", pong, err)
		}
	}

	// 1. Establish two independent production logins (A and B) plus a DEV admin connection.
	authA := login(t)
	authB := login(t)
	sessA1, err := sessStore.GetActiveSessionByTokenHash(ctx, auth.HashToken(authA.AccessToken, testPepper))
	if err != nil {
		t.Fatal(err)
	}
	sessB1, err := sessStore.GetActiveSessionByTokenHash(ctx, auth.HashToken(authB.AccessToken, testPepper))
	if err != nil {
		t.Fatal(err)
	}

	wsA1 := connectAndAuthAdmin(t, ctx, ts, authA.AccessToken)
	defer wsA1.Close(websocket.StatusNormalClosure, "done")
	wsB1 := connectAndAuthAdmin(t, ctx, ts, authB.AccessToken)
	defer wsB1.Close(websocket.StatusNormalClosure, "done")
	wsDev := connectAndAuthAdmin(t, ctx, ts, cfg.DevAuthAdminToken)
	defer wsDev.Close(websocket.StatusNormalClosure, "done")

	if len(reg.GetAdmins()) != 3 {
		t.Fatalf("expected 3 active admins, got %d", len(reg.GetAdmins()))
	}

	emitHostEvent(t, "evt_initial_all")
	for _, pair := range []struct {
		name string
		ws   *websocket.Conn
	}{{"wsA1", wsA1}, {"wsB1", wsB1}, {"wsDev", wsDev}} {
		env, err := readJSONEnvelope(ctx, pair.ws)
		if err != nil || env.ID != "evt_initial_all" {
			t.Fatalf("expected %s to receive evt_initial_all, got %+v err=%v", pair.name, env, err)
		}
	}

	// 2. Successful refresh on quiet wsA1 with queued-but-not-started business frame barrier:
	//    only wsA1 is invalidated (normal closure 1000/session_refreshed), queued frames are dropped,
	//    while wsB1 and wsDev stay registered and unaffected.
	mu.Lock()
	serverConnA1 := connBySessID[sessA1.ID]
	mu.Unlock()
	if serverConnA1 == nil {
		t.Fatal("missing server WSConn for sessA1")
	}
	enteredWriteBarrier := make(chan struct{})
	releaseWriteBarrier := make(chan struct{})
	var barrierHookOnce sync.Once
	serverConnA1.SetBeforeWriteHookForTest(func() {
		barrierHookOnce.Do(func() {
			close(enteredWriteBarrier)
			select {
			case <-releaseWriteBarrier:
			case <-ctx.Done():
			}
		})
	})

	emitHostEvent(t, "evt_queued_before_refresh_1")
	select {
	case <-enteredWriteBarrier:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for wsA1 beforeWrite barrier: %v", ctx.Err())
	}
	emitHostEvent(t, "evt_queued_before_refresh_2")
	syncHost(t, "queued_before_refresh")

	// Drain those two events from wsB1 and wsDev (they remain active).
	for _, nameWS := range []struct {
		name string
		ws   *websocket.Conn
	}{{"wsB1", wsB1}, {"wsDev", wsDev}} {
		for _, wantID := range []string{"evt_queued_before_refresh_1", "evt_queued_before_refresh_2"} {
			env, err := readJSONEnvelope(ctx, nameWS.ws)
			if err != nil || env.ID != wantID {
				t.Fatalf("%s expected %s, got %+v err=%v", nameWS.name, wantID, env, err)
			}
		}
	}

	// Refresh Login A while wsA1 is completely quiet (no client frames).
	refResp, err := ts.Client().Post(ts.URL+"/v1/auth/refresh", "application/json", strings.NewReader(fmt.Sprintf(`{"refreshToken":%q}`, authA.RefreshToken)))
	if err != nil {
		t.Fatalf("refresh A failed: %v", err)
	}
	var authA2 protocol.RefreshResponse
	if err := protocol.DecodeHTTPJSONBody(refResp.Body, &authA2); err != nil {
		_ = refResp.Body.Close()
		t.Fatal(err)
	}
	_ = refResp.Body.Close()
	if refResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on refresh A, got %d", refResp.StatusCode)
	}

	// Deterministic barrier check: wsA1 has ALREADY left registry before any new host event.
	if admins := reg.GetAdmins(); len(admins) != 2 {
		t.Fatalf("expected 2 active admins (wsB1 + wsDev) immediately after refresh, got %d", len(admins))
	}
	if reg.EvictAdminConn(serverConnA1) {
		t.Fatal("wsA1 must already be removed from registry")
	}

	// Release beforeWrite barrier -> queued events must NOT be delivered to wsA1; wsA1 sees only clean normal close.
	close(releaseWriteBarrier)
	select {
	case <-serverConnA1.WriterDone():
	case <-ctx.Done():
		t.Fatalf("timed out waiting for serverConnA1 writerDone: %v", ctx.Err())
	}
	if frame, readErr := readJSONEnvelope(ctx, wsA1); readErr == nil {
		t.Fatalf("expected wsA1 to receive zero queued/unauthorized frames and close cleanly, got %+v", frame)
	} else {
		var ce websocket.CloseError
		if !errors.As(readErr, &ce) || ce.Code != websocket.StatusNormalClosure || ce.Reason != "session_refreshed" {
			t.Fatalf("expected normal closure 1000/session_refreshed on wsA1, got %v", readErr)
		}
	}

	// New host event after refresh is never seen by wsA1, while wsB1 & wsDev receive it.
	emitHostEvent(t, "evt_after_refresh_A")
	for _, nameWS := range []struct {
		name string
		ws   *websocket.Conn
	}{{"wsB1", wsB1}, {"wsDev", wsDev}} {
		env, err := readJSONEnvelope(ctx, nameWS.ws)
		if err != nil || env.ID != "evt_after_refresh_A" {
			t.Fatalf("%s expected evt_after_refresh_A, got %+v err=%v", nameWS.name, env, err)
		}
	}

	// Connect wsA2 with rotated credentials and verify it receives events normally.
	wsA2 := connectAndAuthAdmin(t, ctx, ts, authA2.AccessToken)
	defer wsA2.Close(websocket.StatusNormalClosure, "done")
	emitHostEvent(t, "evt_with_wsA2")
	for _, nameWS := range []struct {
		name string
		ws   *websocket.Conn
	}{{"wsA2", wsA2}, {"wsB1", wsB1}, {"wsDev", wsDev}} {
		env, err := readJSONEnvelope(ctx, nameWS.ws)
		if err != nil || env.ID != "evt_with_wsA2" {
			t.Fatalf("%s expected evt_with_wsA2, got %+v err=%v", nameWS.name, env, err)
		}
	}

	// 3. Atomic SQLite error on replay must NOT falsely report revocation or evict wsA2/wsB1/wsDev.
	triggerSQL := fmt.Sprintf(`
		CREATE TRIGGER abort_replay_http_test
		BEFORE UPDATE ON admin_sessions
		WHEN NEW.revoked_at IS NOT NULL AND OLD.token_family_id = '%s'
		BEGIN
			SELECT RAISE(ABORT, 'simulated_sqlite_replay_err');
		END;
	`, strings.ReplaceAll(sessA1.TokenFamilyID, "'", "''"))
	if _, err := db.DB.ExecContext(ctx, triggerSQL); err != nil {
		t.Fatalf("create replay abort trigger: %v", err)
	}
	replayErrResp, err := ts.Client().Post(ts.URL+"/v1/auth/refresh", "application/json", strings.NewReader(fmt.Sprintf(`{"refreshToken":%q}`, authA.RefreshToken)))
	if err != nil {
		t.Fatalf("replay request failed: %v", err)
	}
	_ = replayErrResp.Body.Close()
	if replayErrResp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 internal_error on atomic SQLite failure, got %d", replayErrResp.StatusCode)
	}
	if len(reg.GetAdmins()) != 3 {
		t.Fatalf("SQLite failure must not evict active admin connections, got %d", len(reg.GetAdmins()))
	}
	if _, err := db.DB.ExecContext(ctx, `DROP TRIGGER abort_replay_http_test`); err != nil {
		t.Fatalf("drop trigger: %v", err)
	}

	// 4. Real refresh replay revokes ONLY Login A's token family (evicting quiet wsA2);
	//    unrelated Login B (wsB1) and wsDev remain untouched!
	replayResp, err := ts.Client().Post(ts.URL+"/v1/auth/refresh", "application/json", strings.NewReader(fmt.Sprintf(`{"refreshToken":%q}`, authA.RefreshToken)))
	if err != nil {
		t.Fatalf("replay refresh request failed: %v", err)
	}
	_ = replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on replay, got %d", replayResp.StatusCode)
	}
	if len(reg.GetAdmins()) != 2 {
		t.Fatalf("expected only family A evicted (2 remaining: wsB1 + wsDev), got %d", len(reg.GetAdmins()))
	}
	replayErrFrame, err := readJSONEnvelope(ctx, wsA2)
	if err != nil || replayErrFrame.Type != protocol.FrameTypeError {
		t.Fatalf("expected unauthorized error frame on quiet wsA2 after replay, got %+v err=%v", replayErrFrame, err)
	}
	var replaySErr protocol.StructuredError
	if err := json.Unmarshal(replayErrFrame.Payload, &replaySErr); err != nil || replaySErr.Code != protocol.ErrCodeUnauthorized {
		t.Fatalf("expected unauthorized structured error on wsA2, got %+v err=%v", replaySErr, err)
	}
	if _, _, closeErr := wsA2.Read(ctx); closeErr == nil {
		t.Fatal("expected wsA2 to close after replay family revocation")
	}

	// Verify wsB1 (different family) and wsDev still receive events and wsB1 can still execute RPCs.
	emitHostEvent(t, "evt_after_replay_A")
	for _, nameWS := range []struct {
		name string
		ws   *websocket.Conn
	}{{"wsB1", wsB1}, {"wsDev", wsDev}} {
		env, err := readJSONEnvelope(ctx, nameWS.ws)
		if err != nil || env.ID != "evt_after_replay_A" {
			t.Fatalf("%s expected evt_after_replay_A, got %+v err=%v", nameWS.name, env, err)
		}
	}
	if err := sendJSONEnvelope(ctx, wsB1, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeRpcRequest, ID: "rpc_wsB1_alive", HostID: cfg.DevAuthHostID,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
	}); err != nil {
		t.Fatal(err)
	}
	if gotHostRPC, err := readJSONEnvelope(ctx, hostWS); err != nil || gotHostRPC.ID != "rpc_wsB1_alive" {
		t.Fatalf("expected host to receive wsB1 RPC, got %+v err=%v", gotHostRPC, err)
	}
	if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeRpcResponse, ID: protocol.GenerateMessageID(), HostID: cfg.DevAuthHostID,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"requestId":"rpc_wsB1_alive","ok":true,"result":{}}`),
	}); err != nil {
		t.Fatal(err)
	}
	if gotResp, err := readJSONEnvelope(ctx, wsB1); err != nil || gotResp.Type != protocol.FrameTypeRpcResponse {
		t.Fatalf("expected wsB1 to receive rpc.response, got %+v err=%v", gotResp, err)
	}

	// 5. Pending WS during refresh is evicted without auth.ok and releases lifecycle lock cleanly.
	authC := login(t)
	sessC1, err := sessStore.GetActiveSessionByTokenHash(ctx, auth.HashToken(authC.AccessToken, testPepper))
	if err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	pauseSessionID = sessC1.ID
	pauseEntered = make(chan struct{})
	pauseRelease = make(chan struct{})
	pauseOnce = sync.Once{}
	mu.Unlock()
	defer func() {
		pauseOnce.Do(func() { close(pauseRelease) })
	}()

	wsCPending, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer wsCPending.Close(websocket.StatusNormalClosure, "done")
	if err := sendJSONEnvelope(ctx, wsCPending, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeAdminAuth, ID: protocol.GenerateMessageID(),
		SentAt: time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"accessToken":%q,"clientVersion":"1.0.0","protocolVersion":1}`, authC.AccessToken)),
	}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-pauseEntered:
	case <-ctx.Done():
		t.Fatalf("timed out waiting for pending admin C pause: %v", ctx.Err())
	}

	pendingReadDone := make(chan error, 1)
	go func() {
		for {
			env, rErr := readJSONEnvelope(ctx, wsCPending)
			if rErr != nil {
				pendingReadDone <- rErr
				return
			}
			if env.Type == protocol.FrameTypeAuthOk {
				pendingReadDone <- errors.New("pending admin received forbidden auth.ok after refresh")
				return
			}
		}
	}()

	refCResp, err := ts.Client().Post(ts.URL+"/v1/auth/refresh", "application/json", strings.NewReader(fmt.Sprintf(`{"refreshToken":%q}`, authC.RefreshToken)))
	if err != nil {
		t.Fatal(err)
	}
	_ = refCResp.Body.Close()
	if refCResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 refreshing pending session C, got %d", refCResp.StatusCode)
	}
	pauseOnce.Do(func() { close(pauseRelease) })

	if pErr := <-pendingReadDone; pErr == nil {
		t.Fatal("expected pending wsC to close without auth.ok")
	} else {
		var ce websocket.CloseError
		if !errors.As(pErr, &ce) || ce.Code != websocket.StatusNormalClosure || ce.Reason != "session_refreshed" {
			t.Fatalf("expected normal closure 1000/session_refreshed on pending wsC, got %v", pErr)
		}
	}
	refCDeadline := time.Now().Add(2 * time.Second)
	for reg.AdminSessionLifecycleRefs(sessC1.ID) != 0 {
		if time.Now().After(refCDeadline) {
			t.Fatalf("expected 0 lifecycle lock refs for sessC1, got %d", reg.AdminSessionLifecycleRefs(sessC1.ID))
		}
		time.Sleep(time.Millisecond)
	}

	// 6. Access expiry on quiet Admin WS closes proactively at exact expiry boundary without client frames.
	expToken := "admin_access_d6_expiry_token_123456789012345"
	now := time.Now().UTC()
	if err := sessStore.CreateSession(ctx, &store.AdminSession{
		ID:               "sess_d6_expiring",
		AdminSubject:     auth.ComputeAdminSubject(testAppID, testAdminOpenID),
		TokenHash:        auth.HashToken(expToken, testPepper),
		RefreshHash:      auth.HashToken("admin_refresh_d6_expiry_token_12345678901234", testPepper),
		TokenFamilyID:    "fam_d6_expiring",
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(140 * time.Millisecond),
		RefreshExpiresAt: now.Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	wsExp := connectAndAuthAdmin(t, ctx, ts, expToken)
	defer wsExp.Close(websocket.StatusNormalClosure, "done")

	expErrFrame, err := readJSONEnvelope(ctx, wsExp)
	if err != nil || expErrFrame.Type != protocol.FrameTypeError {
		t.Fatalf("expected unauthorized error frame on quiet wsExp expiry, got %+v err=%v", expErrFrame, err)
	}
	var expSErr protocol.StructuredError
	if err := json.Unmarshal(expErrFrame.Payload, &expSErr); err != nil || expSErr.Code != protocol.ErrCodeUnauthorized {
		t.Fatalf("expected unauthorized on wsExp expiry, got %+v err=%v", expSErr, err)
	}
	if _, _, closeErr := wsExp.Read(ctx); closeErr == nil {
		t.Fatal("expected wsExp to close after expiry")
	}

	// Wait briefly if needed until wsExp is cleaned out of registry, then emit host event and verify only wsB1 + wsDev see it.
	deadline := time.Now().Add(time.Second)
	for len(reg.GetAdmins()) != 2 {
		if time.Now().After(deadline) {
			t.Fatalf("expected 2 remaining admins after wsExp expiry, got %d", len(reg.GetAdmins()))
		}
		time.Sleep(5 * time.Millisecond)
	}
	emitHostEvent(t, "evt_after_wsExp_expiry")
	for _, nameWS := range []struct {
		name string
		ws   *websocket.Conn
	}{{"wsB1", wsB1}, {"wsDev", wsDev}} {
		env, err := readJSONEnvelope(ctx, nameWS.ws)
		if err != nil || env.ID != "evt_after_wsExp_expiry" {
			t.Fatalf("%s expected evt_after_wsExp_expiry, got %+v err=%v", nameWS.name, env, err)
		}
	}

	// 7. Bounded cleanup & secret/payload hygiene checks.
	refCleanupDeadline := time.Now().Add(2 * time.Second)
	for reg.AdminSessionLifecycleRefs(sessA1.ID) != 0 || reg.AdminSessionLifecycleRefs(sessB1.ID) != 0 || reg.AdminSessionLifecycleRefs("sess_d6_expiring") != 0 {
		if time.Now().After(refCleanupDeadline) {
			t.Fatal("expected all session lifecycle lock refs to return to 0")
		}
		time.Sleep(time.Millisecond)
	}
	dbBytes, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("read temp sqlite file: %v", err)
	}
	persisted := string(dbBytes) + "\n" + logWriter.String()
	for _, forbidden := range []string{
		payloadSentinel,
		testAdminOpenID,
		testAppSecret,
		authA.AccessToken,
		authA.RefreshToken,
		authA2.AccessToken,
		authA2.RefreshToken,
		authB.AccessToken,
		authB.RefreshToken,
		authC.AccessToken,
		authC.RefreshToken,
		expToken,
		cfg.DevAuthAdminToken,
	} {
		if strings.Contains(persisted, forbidden) {
			t.Fatalf("SECURITY VIOLATION: raw secret/token/payload %q found in SQLite or logs", forbidden)
		}
	}
}

func TestHTTP_AdminWS_RefreshCommitToEvictionConcurrencyAndCommitFailure(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	wechatServer := setupFakeWeChatServer(t)
	dbPath := filepath.Join(t.TempDir(), "relay_d6_commit_concurrency.db")
	db, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := store.RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("run migrations: %v", err)
	}
	if _, err := db.DB.ExecContext(ctx, `PRAGMA foreign_keys = ON`); err != nil {
		t.Fatalf("enable foreign_keys: %v", err)
	}
	if _, err := db.DB.ExecContext(ctx, `
		CREATE TABLE http_commit_fail_parent (id INTEGER PRIMARY KEY);
		CREATE TABLE http_commit_fail_child (
			pid INTEGER REFERENCES http_commit_fail_parent(id) DEFERRABLE INITIALLY DEFERRED
		);
	`); err != nil {
		t.Fatalf("create deferred FK tables: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.SQLitePath = dbPath
	cfg.WeChatAPIBaseURL = wechatServer.URL
	cfg.WeChatAppID = testAppID
	cfg.WeChatAppSecret = testAppSecret
	cfg.AdminOpenID = testAdminOpenID
	cfg.TokenHashPepper = testPepper
	cfg.DevAuthMode = true
	cfg.DevAuthAdminToken = "dev-admin-token-with-sufficient-length-32"
	cfg.DevAuthHostToken = "dev-host-token-with-sufficient-length-32"
	cfg.DevAuthHostID = "host_d6_concurrency_01"
	cfg.TokenTTL = 24 * time.Hour
	cfg.RefreshTokenTTL = 30 * 24 * time.Hour

	var logMu sync.Mutex
	var logBuf bytes.Buffer
	logWriter := &syncTestBuffer{mu: &logMu, buf: &logBuf}
	logger := slog.New(slog.NewJSONHandler(logWriter, &slog.HandlerOptions{Level: slog.LevelDebug}))
	auditLogger := audit.NewLogger(logger)
	reg := registry.New(logger, auditLogger)
	rtr := router.New(cfg, reg, logger, auditLogger)
	sessStore := store.NewSessionStore(db.DB)
	rtr.SetHostStore(store.NewPairingStore(db.DB))
	authSvc := auth.NewService(cfg, sessStore, nil, logger, auditLogger)

	var (
		mu             sync.Mutex
		pauseSessionID string
		pauseEntered   chan struct{}
		pauseRelease   chan struct{}
	)
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/auth/wechat", WeChatAuthHandler(authSvc, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/auth/refresh", RefreshAuthHandlerWithLifecycle(authSvc, reg, rtr, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/ws/host", HostWSHandler(rtr, reg, nil, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/ws/admin", adminWSHandler(rtr, reg, sessStore, cfg, logger, auditLogger, func(sessionID string, _ *wsconn.WSConn) {
		mu.Lock()
		target := pauseSessionID
		entered := pauseEntered
		release := pauseRelease
		mu.Unlock()
		if target != "" && target == sessionID {
			close(entered)
			<-release
		}
	}))
	ts := httptest.NewTLSServer(mux)
	defer ts.Close()

	// 1. Concurrent pending AdminWSHandler contending on LockAdminSessionLifecycle while
	//    POST /v1/auth/refresh holds the lifecycle lock across RotateSession + EvictAdminSession.
	loginResp, err := ts.Client().Post(ts.URL+"/v1/auth/wechat", "application/json", strings.NewReader(`{"code":"code_valid_admin","clientVersion":"1.0.0"}`))
	if err != nil {
		t.Fatal(err)
	}
	var auth1 protocol.WeChatAuthResponse
	if err := protocol.DecodeHTTPJSONBody(loginResp.Body, &auth1); err != nil {
		_ = loginResp.Body.Close()
		t.Fatal(err)
	}
	_ = loginResp.Body.Close()

	sess1, err := sessStore.GetActiveSessionByTokenHash(ctx, auth.HashToken(auth1.AccessToken, testPepper))
	if err != nil {
		t.Fatal(err)
	}

	entered := make(chan struct{})
	release := make(chan struct{})
	var relOnce sync.Once
	defer relOnce.Do(func() { close(release) })
	mu.Lock()
	pauseSessionID = sess1.ID
	pauseEntered = entered
	pauseRelease = release
	mu.Unlock()

	wsPending, _, err := dialWS(ctx, ts, "/v1/ws/admin", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer wsPending.Close(websocket.StatusNormalClosure, "done")
	if err := sendJSONEnvelope(ctx, wsPending, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeAdminAuth, ID: protocol.GenerateMessageID(),
		SentAt: time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"accessToken":%q,"clientVersion":"1.0.0","protocolVersion":1}`, auth1.AccessToken)),
	}); err != nil {
		t.Fatal(err)
	}
	<-entered

	// Start refresh concurrently: it acquires LockAdminSessionLifecycle(sess1.ID), rotates in SQLite,
	// and evicts sess1 before unlocking. Release pending admin slightly after refresh starts so both contend.
	pendingFramesCh := make(chan error, 1)
	go func() {
		for {
			env, rErr := readJSONEnvelope(ctx, wsPending)
			if rErr != nil {
				pendingFramesCh <- rErr
				return
			}
			if env.Type == protocol.FrameTypeAuthOk {
				pendingFramesCh <- errors.New("contending pending admin received auth.ok after refresh commit")
				return
			}
		}
	}()

	type refreshRes struct {
		status int
		body   protocol.RefreshResponse
		err    error
	}
	refCh := make(chan refreshRes, 1)
	go func() {
		resp, rErr := ts.Client().Post(ts.URL+"/v1/auth/refresh", "application/json", strings.NewReader(fmt.Sprintf(`{"refreshToken":%q}`, auth1.RefreshToken)))
		if rErr != nil {
			refCh <- refreshRes{err: rErr}
			return
		}
		defer resp.Body.Close()
		var body protocol.RefreshResponse
		if resp.StatusCode == http.StatusOK {
			_ = protocol.DecodeHTTPJSONBody(resp.Body, &body)
		}
		refCh <- refreshRes{status: resp.StatusCode, body: body}
	}()

	time.Sleep(15 * time.Millisecond)
	relOnce.Do(func() { close(release) })

	refOut := <-refCh
	if refOut.err != nil || refOut.status != http.StatusOK {
		t.Fatalf("expected 200 from contending refresh, got status=%d err=%v", refOut.status, refOut.err)
	}
	if pErr := <-pendingFramesCh; pErr == nil {
		t.Fatal("expected pending admin to close without auth.ok")
	}
	if len(reg.GetAdmins()) != 0 {
		t.Fatalf("expected 0 active admins, got %d", len(reg.GetAdmins()))
	}

	// 2. Real COMMIT failure on replay (UPDATE succeeds, deferred FK fails COMMIT):
	//    must return 500 internal_error, keep active WS connected in registry, and deliver host events.
	hostWS := connectAndAuthHost(t, ctx, ts, cfg.DevAuthHostID, cfg.DevAuthHostToken)
	defer hostWS.Close(websocket.StatusNormalClosure, "done")
	wsActive := connectAndAuthAdmin(t, ctx, ts, refOut.body.AccessToken)
	defer wsActive.Close(websocket.StatusNormalClosure, "done")

	triggerSQL := fmt.Sprintf(`
		CREATE TRIGGER http_fail_commit_on_replay
		AFTER UPDATE ON admin_sessions
		WHEN NEW.revoked_at IS NOT NULL AND OLD.token_family_id = '%s'
		BEGIN
			INSERT INTO http_commit_fail_child(pid) VALUES (999999);
		END;
	`, strings.ReplaceAll(sess1.TokenFamilyID, "'", "''"))
	if _, err := db.DB.ExecContext(ctx, triggerSQL); err != nil {
		t.Fatalf("create http commit fail trigger: %v", err)
	}

	replayFailResp, err := ts.Client().Post(ts.URL+"/v1/auth/refresh", "application/json", strings.NewReader(fmt.Sprintf(`{"refreshToken":%q}`, auth1.RefreshToken)))
	if err != nil {
		t.Fatal(err)
	}
	_ = replayFailResp.Body.Close()
	if replayFailResp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("expected 500 internal_error on replay COMMIT failure, got %d", replayFailResp.StatusCode)
	}
	if len(reg.GetAdmins()) != 1 {
		t.Fatalf("COMMIT failure must keep active admin WS registered, got %d", len(reg.GetAdmins()))
	}

	seq := int64(1)
	if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeEvent, ID: "evt_after_commit_fail", HostID: cfg.DevAuthHostID, Seq: &seq,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"name":"run.stream","data":{"runId":"r1","item":{"kind":"text","role":"assistant","content":"still_alive"}}}`),
	}); err != nil {
		t.Fatal(err)
	}
	if gotEvt, err := readJSONEnvelope(ctx, wsActive); err != nil || gotEvt.ID != "evt_after_commit_fail" {
		t.Fatalf("expected active admin WS to remain functional after failed COMMIT, got %+v err=%v", gotEvt, err)
	}

	// 3. Malformed frame decode errors at Debug log level must NOT leak raw payload field values.
	const malformedSentinel = "SENSITIVE_ROLE_SENTINEL_MUST_NOT_LOG"
	if err := sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeEvent, ID: "evt_malformed", HostID: cfg.DevAuthHostID, Seq: &seq,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"name":"run.stream","data":{"runId":"r1","item":{"kind":"text","role":%q,"content":"hi"}}}`, malformedSentinel)),
	}); err != nil {
		t.Fatal(err)
	}
	// Sync hostWS to ensure server processed the malformed frame (closing hostWS or continuing).
	time.Sleep(30 * time.Millisecond)
	if strings.Contains(logWriter.String(), malformedSentinel) {
		t.Fatalf("SECURITY VIOLATION: malformed payload value leaked in debug logs")
	}
}
