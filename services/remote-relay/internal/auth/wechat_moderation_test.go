package auth

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func TestWeChatClient_StableTokenAndModeration(t *testing.T) {
	var tokenCalls atomic.Int32
	var forceRefreshSeen atomic.Int32

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cgi-bin/stable_token":
			n := tokenCalls.Add(1)
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatalf("decode stable_token: %v", err)
			}
			if body["force_refresh"] == true {
				forceRefreshSeen.Add(1)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "wx_stable_tok_" + string(rune('0'+n)),
				"expires_in":   7200,
			})
		case "/wxa/msg_sec_check":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatalf("decode msg_sec_check: %v", err)
			}
			tok := r.URL.Query().Get("access_token")
			if tok == "wx_stable_tok_1" && body["content"] == "retry_token" {
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40001, "errmsg": "expired"})
				return
			}
			suggest := "pass"
			if body["content"] == "bad_nick" {
				suggest = "risky"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"result":  map[string]any{"suggest": suggest, "label": 100},
			})
		case "/wxa/media_check_async":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Fatalf("decode media_check_async: %v", err)
			}
			if body["media_url"] == "https://fb.okrd.cn/v1/wechat/media/tok_1" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"errcode":  0,
					"trace_id": "trace_media_001",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40007, "errmsg": "bad media"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer ts.Close()

	client := NewWeChatClient(WeChatClientConfig{
		BaseURL:    ts.URL,
		AppID:      "wx_appid_test",
		AppSecret:  "wx_secret_test",
		HTTPClient: ts.Client(),
	})
	ctx := context.Background()

	if err := client.MsgSecCheck(ctx, "openid_1", "Alice"); err != nil {
		t.Fatalf("MsgSecCheck pass failed: %v", err)
	}
	// Cached token should be reused without calling stable_token a second time.
	if err := client.MsgSecCheck(ctx, "openid_1", "bad_nick"); !errors.Is(err, ErrWeChatContentRisky) {
		t.Fatalf("expected ErrWeChatContentRisky, got %v", err)
	}
	if got := tokenCalls.Load(); got != 1 {
		t.Fatalf("expected 1 stable_token call before force refresh, got %d", got)
	}

	// 40001 should force refresh and succeed on retry.
	if err := client.MsgSecCheck(ctx, "openid_1", "retry_token"); err != nil {
		t.Fatalf("MsgSecCheck retry failed: %v", err)
	}
	if forceRefreshSeen.Load() != 1 || tokenCalls.Load() != 2 {
		t.Fatalf("expected force_refresh=true retry, tokenCalls=%d forceRefresh=%d", tokenCalls.Load(), forceRefreshSeen.Load())
	}

	traceID, err := client.MediaCheckAsync(ctx, "openid_1", "https://fb.okrd.cn/v1/wechat/media/tok_1")
	if err != nil || traceID != "trace_media_001" {
		t.Fatalf("MediaCheckAsync failed: traceID=%q err=%v", traceID, err)
	}
}

func TestService_ResolveOpenIDForSubject(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/sns/jscode2session" {
			http.NotFound(w, r)
			return
		}
		code := r.URL.Query().Get("js_code")
		switch code {
		case "code_user_a":
			_ = json.NewEncoder(w).Encode(map[string]any{"openid": "openid_a", "session_key": "sk_a", "errcode": 0})
		case "code_user_b":
			_ = json.NewEncoder(w).Encode(map[string]any{"openid": "openid_b", "session_key": "sk_b", "errcode": 0})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40029, "errmsg": "invalid"})
		}
	}))
	defer ts.Close()

	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	if err := store.RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("RunMigrations: %v", err)
	}

	cfg := config.DefaultConfig()
	cfg.WeChatAppID = "wx_app_public"
	cfg.WeChatAppSecret = "wx_secret_public"
	cfg.WeChatPublicSignIn = true
	cfg.TokenHashPepper = "0123456789abcdef0123456789abcdef"

	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	svc := NewService(cfg, store.NewSessionStore(db.DB), NewWeChatClient(WeChatClientConfig{
		BaseURL:    ts.URL,
		AppID:      cfg.WeChatAppID,
		AppSecret:  cfg.WeChatAppSecret,
		HTTPClient: ts.Client(),
	}), slog.Default(), audit.NewLogger(slog.Default()))
	svc.now = func() time.Time { return now }

	authResp, err := svc.AuthenticateWeChat(ctx, &protocol.WeChatAuthRequest{
		Code:          "code_user_a",
		ClientVersion: "1.0.0",
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("AuthenticateWeChat: %v", err)
	}
	sess, err := LookupActiveProductionSession(ctx, svc.SessionStore(), cfg, authResp.AccessToken)
	if err != nil {
		t.Fatalf("LookupActiveProductionSession: %v", err)
	}

	// Memory hit within TTL
	oid, err := svc.ResolveOpenIDForSubject(ctx, sess.AdminSubject, "")
	if err != nil || oid != "openid_a" {
		t.Fatalf("expected cached openid_a, got oid=%q err=%v", oid, err)
	}

	// Expired memory entry requires fresh code
	now = now.Add(3 * time.Hour)
	if _, err := svc.ResolveOpenIDForSubject(ctx, sess.AdminSubject, ""); !errors.Is(err, ErrWeChatOpenIDUnavailable) {
		t.Fatalf("expected ErrWeChatOpenIDUnavailable after expiry, got %v", err)
	}

	// Mismatched code for another user is rejected with ErrForbidden
	if _, err := svc.ResolveOpenIDForSubject(ctx, sess.AdminSubject, "code_user_b"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for mismatched user code, got %v", err)
	}

	// Matching fresh code succeeds and re-populates memory cache
	oid, err = svc.ResolveOpenIDForSubject(ctx, sess.AdminSubject, "code_user_a")
	if err != nil || oid != "openid_a" {
		t.Fatalf("expected refreshed openid_a, got oid=%q err=%v", oid, err)
	}
}
