package auth

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func setupTestAuthService(t *testing.T, adminOpenID string, wechatHandler http.HandlerFunc) (*Service, store.SessionStore, *httptest.Server) {
	t.Helper()

	ts := httptest.NewServer(wechatHandler)
	t.Cleanup(func() { ts.Close() })

	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("failed to open memory db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := store.RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("failed to run migrations: %v", err)
	}

	sessionStore := store.NewSessionStore(db.DB)

	cfg := config.DefaultConfig()
	cfg.WeChatAppID = "test_appid"
	cfg.WeChatAppSecret = "test_appsecret"
	cfg.AdminOpenID = adminOpenID
	cfg.TokenHashPepper = "test_pepper_with_sufficient_length_123"
	cfg.TokenTTL = 24 * time.Hour
	cfg.RefreshTokenTTL = 30 * 24 * time.Hour

	wechatClient := NewWeChatClient(WeChatClientConfig{
		BaseURL:    ts.URL,
		AppID:      cfg.WeChatAppID,
		AppSecret:  cfg.WeChatAppSecret,
		HTTPClient: ts.Client(),
	})

	srv := NewService(cfg, sessionStore, wechatClient, nil, nil)
	return srv, sessionStore, ts
}

func TestAuthService_AuthenticateWeChat_AdminMatch(t *testing.T) {
	adminOpenID := "admin_real_openid_12345"

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"openid":      adminOpenID,
			"session_key": "discard_key",
			"errcode":     0,
		})
	})

	svc, sStore, _ := setupTestAuthService(t, adminOpenID, handler)
	ctx := context.Background()

	req := &protocol.WeChatAuthRequest{
		Code:          "valid_code",
		ClientVersion: "1.0.0",
		DeviceLabel:   "iPhone 15",
	}

	resp, err := svc.AuthenticateWeChat(ctx, req, "127.0.0.1")
	if err != nil {
		t.Fatalf("AuthenticateWeChat failed: %v", err)
	}

	if err := resp.Validate(); err != nil {
		t.Errorf("response validation failed: %v", err)
	}

	// Verify session in DB
	pepper := "test_pepper_with_sufficient_length_123"
	tokenHash := HashToken(resp.AccessToken, pepper)
	sess, err := sStore.GetActiveSessionByTokenHash(ctx, tokenHash)
	if err != nil {
		t.Fatalf("session not found in DB: %v", err)
	}
	if sess.DeviceLabel != "iPhone 15" {
		t.Errorf("expected DeviceLabel 'iPhone 15', got %s", sess.DeviceLabel)
	}
	expectedSubject := ComputeAdminSubject("test_appid", adminOpenID)
	if sess.AdminSubject != expectedSubject || sess.AdminSubject == "" {
		t.Errorf("expected non-empty AdminSubject %q, got %q", expectedSubject, sess.AdminSubject)
	}
	if strings.Contains(sess.AdminSubject, "test_appid") || strings.Contains(sess.AdminSubject, adminOpenID) {
		t.Errorf("AdminSubject leaked raw config identifier: %q", sess.AdminSubject)
	}
}

func TestAuthService_AuthenticateWeChat_ForbiddenMismatch(t *testing.T) {
	adminOpenID := "admin_real_openid_12345"
	attackerOpenID := "attacker_openid_99999"

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"openid":      attackerOpenID,
			"session_key": "discard_key",
			"errcode":     0,
		})
	})

	svc, _, _ := setupTestAuthService(t, adminOpenID, handler)
	ctx := context.Background()

	req := &protocol.WeChatAuthRequest{
		Code:          "attacker_code",
		ClientVersion: "1.0.0",
	}

	_, err := svc.AuthenticateWeChat(ctx, req, "127.0.0.1")
	if !errors.Is(err, ErrForbidden) {
		t.Errorf("expected ErrForbidden for non-admin openid, got %v", err)
	}
}

func TestAuthService_RefreshAndReplayDetection(t *testing.T) {
	adminOpenID := "admin_openid_12345"

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"openid":      adminOpenID,
			"session_key": "discard_key",
			"errcode":     0,
		})
	})

	svc, sStore, _ := setupTestAuthService(t, adminOpenID, handler)
	ctx := context.Background()

	// 1. Initial login
	authResp, err := svc.AuthenticateWeChat(ctx, &protocol.WeChatAuthRequest{
		Code:          "initial_code",
		ClientVersion: "1.0.0",
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("AuthenticateWeChat failed: %v", err)
	}

	// 2. Refresh token rotation
	refreshReq := &protocol.RefreshRequest{
		RefreshToken: authResp.RefreshToken,
	}
	refResp1, err := svc.RefreshToken(ctx, refreshReq, "127.0.0.1")
	if err != nil {
		t.Fatalf("first RefreshToken failed: %v", err)
	}
	if err := refResp1.Validate(); err != nil {
		t.Errorf("refResp1 validation failed: %v", err)
	}

	// Verify old access token is revoked
	pepper := "test_pepper_with_sufficient_length_123"
	oldTokenHash := HashToken(authResp.AccessToken, pepper)
	_, err = sStore.GetActiveSessionByTokenHash(ctx, oldTokenHash)
	if !errors.Is(err, store.ErrSessionRevoked) {
		t.Errorf("expected old access token to be revoked, got %v", err)
	}

	// Verify new access token is active
	newTokenHash := HashToken(refResp1.AccessToken, pepper)
	_, err = sStore.GetActiveSessionByTokenHash(ctx, newTokenHash)
	if err != nil {
		t.Errorf("expected new access token to be active, got %v", err)
	}

	// 3. Replay attack: present the same old refresh token again!
	_, err = svc.RefreshToken(ctx, refreshReq, "127.0.0.1")
	if !errors.Is(err, ErrUnauthorized) {
		t.Errorf("expected ErrUnauthorized on replay attack, got %v", err)
	}

	// 4. Verify family revocation: even the newly issued access token must now be revoked!
	_, err = sStore.GetActiveSessionByTokenHash(ctx, newTokenHash)
	if !errors.Is(err, store.ErrSessionRevoked) {
		t.Errorf("expected entire family to be revoked following replay attack, got %v", err)
	}
}

func TestAuthService_Logout(t *testing.T) {
	adminOpenID := "admin_openid_12345"

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"openid":      adminOpenID,
			"session_key": "discard_key",
			"errcode":     0,
		})
	})

	svc, sStore, _ := setupTestAuthService(t, adminOpenID, handler)
	ctx := context.Background()

	authResp, err := svc.AuthenticateWeChat(ctx, &protocol.WeChatAuthRequest{
		Code:          "initial_code",
		ClientVersion: "1.0.0",
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("AuthenticateWeChat failed: %v", err)
	}

	// Logout
	sessID, err := svc.Logout(ctx, authResp.AccessToken, "127.0.0.1")
	if err != nil {
		t.Fatalf("Logout failed: %v", err)
	}
	if sessID == "" {
		t.Errorf("expected non-empty session ID from logout")
	}

	// Access token should now be revoked
	pepper := "test_pepper_with_sufficient_length_123"
	tokenHash := HashToken(authResp.AccessToken, pepper)
	_, err = sStore.GetActiveSessionByTokenHash(ctx, tokenHash)
	if !errors.Is(err, store.ErrSessionRevoked) {
		t.Errorf("expected session to be revoked after logout, got %v", err)
	}

	// Second logout should fail with ErrUnauthorized
	_, err = svc.Logout(ctx, authResp.AccessToken, "127.0.0.1")
	if !errors.Is(err, ErrUnauthorized) {
		t.Errorf("expected ErrUnauthorized on second logout, got %v", err)
	}
}

func TestAuthService_SubjectBindingAcrossRefreshLogoutAndConfigSwitch(t *testing.T) {
	adminOpenID := "admin_openid_orig"
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"openid":      adminOpenID,
			"session_key": "discard_key",
			"errcode":     0,
		})
	})

	svc, sStore, ts := setupTestAuthService(t, adminOpenID, handler)
	ctx := context.Background()

	authResp, err := svc.AuthenticateWeChat(ctx, &protocol.WeChatAuthRequest{
		Code:          "valid_code",
		ClientVersion: "1.0.0",
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("AuthenticateWeChat failed: %v", err)
	}

	// Same-subject refresh preserves AdminSubject.
	refResp, err := svc.RefreshToken(ctx, &protocol.RefreshRequest{RefreshToken: authResp.RefreshToken}, "127.0.0.1")
	if err != nil {
		t.Fatalf("same-subject RefreshToken failed: %v", err)
	}
	expectedOrig := ComputeAdminSubject("test_appid", adminOpenID)
	rotatedSess, err := sStore.GetActiveSessionByTokenHash(ctx, HashToken(refResp.AccessToken, svc.cfg.EffectivePepper()))
	if err != nil || rotatedSess.AdminSubject != expectedOrig {
		t.Fatalf("expected rotated session to keep AdminSubject %q, got %+v err=%v", expectedOrig, rotatedSess, err)
	}

	// Switch ADMIN_OPENID on a new Service sharing the same SessionStore.
	switchedOpenIDCfg := svc.cfg
	switchedOpenIDCfg.AdminOpenID = "admin_openid_new"
	svcSwitchedOpenID := NewService(switchedOpenIDCfg, sStore, NewWeChatClient(WeChatClientConfig{
		BaseURL: ts.URL, AppID: switchedOpenIDCfg.WeChatAppID, AppSecret: switchedOpenIDCfg.WeChatAppSecret, HTTPClient: ts.Client(),
	}), nil, nil)

	if _, err := svcSwitchedOpenID.RefreshToken(ctx, &protocol.RefreshRequest{RefreshToken: refResp.RefreshToken}, "127.0.0.1"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on refresh after ADMIN_OPENID switch, got %v", err)
	}
	if _, err := svcSwitchedOpenID.Logout(ctx, refResp.AccessToken, "127.0.0.1"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on logout after ADMIN_OPENID switch, got %v", err)
	}
	if _, err := LookupActiveProductionSession(ctx, sStore, switchedOpenIDCfg, refResp.AccessToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on access lookup after ADMIN_OPENID switch, got %v", err)
	}

	// Switch WECHAT_APP_ID as well.
	switchedAppCfg := svc.cfg
	switchedAppCfg.WeChatAppID = "test_appid_other"
	svcSwitchedApp := NewService(switchedAppCfg, sStore, nil, nil, nil)
	if _, err := svcSwitchedApp.RefreshToken(ctx, &protocol.RefreshRequest{RefreshToken: refResp.RefreshToken}, "127.0.0.1"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on refresh after WECHAT_APP_ID switch, got %v", err)
	}
	if _, err := LookupActiveProductionSession(ctx, sStore, switchedAppCfg, refResp.AccessToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on access lookup after WECHAT_APP_ID switch, got %v", err)
	}

	// Original config can still validate, refresh, and logout the un-mutated session.
	if _, err := LookupActiveProductionSession(ctx, sStore, svc.cfg, refResp.AccessToken); err != nil {
		t.Fatalf("expected original config lookup to still succeed after rejected switch checks, got %v", err)
	}
	if _, err := LookupActiveProductionSessionByHash(ctx, sStore, svc.cfg, HashToken(refResp.AccessToken, svc.cfg.EffectivePepper())); err != nil {
		t.Fatalf("expected hash lookup to succeed for active session, got %v", err)
	}
	if _, err := LookupActiveProductionSessionByHash(ctx, sStore, switchedOpenIDCfg, HashToken(refResp.AccessToken, svc.cfg.EffectivePepper())); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on hash lookup after ADMIN_OPENID switch, got %v", err)
	}
	if _, err := LookupActiveProductionSessionByHash(ctx, sStore, switchedAppCfg, HashToken(refResp.AccessToken, svc.cfg.EffectivePepper())); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on hash lookup after WECHAT_APP_ID switch, got %v", err)
	}
	if _, err := LookupActiveProductionSessionByHash(ctx, sStore, svc.cfg, ""); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on empty hash lookup, got %v", err)
	}
	if _, err := svc.Logout(ctx, refResp.AccessToken, "127.0.0.1"); err != nil {
		t.Fatalf("expected original config logout to succeed, got %v", err)
	}
	if _, err := LookupActiveProductionSessionByHash(ctx, sStore, svc.cfg, HashToken(refResp.AccessToken, svc.cfg.EffectivePepper())); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on hash lookup after logout, got %v", err)
	}
}

type failingReplaySessionStore struct {
	store.SessionStore
	err error
}

func (f *failingReplaySessionStore) RotateSessionWithInvalidation(ctx context.Context, oldRefreshHash string, newSession *store.AdminSession) (*store.SessionRotationResult, error) {
	return nil, f.err
}

func TestAuthService_RefreshTokenWithLifecycle_OutcomesAndStoreErrorIsolation(t *testing.T) {
	adminOpenID := "admin_openid_lifecycle_01"
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"openid":      adminOpenID,
			"session_key": "discard_key",
			"errcode":     0,
		})
	})

	svc, sStore, _ := setupTestAuthService(t, adminOpenID, handler)
	ctx := context.Background()

	authResp, err := svc.AuthenticateWeChat(ctx, &protocol.WeChatAuthRequest{
		Code:          "valid_code",
		ClientVersion: "1.0.0",
	}, "127.0.0.1")
	if err != nil {
		t.Fatalf("AuthenticateWeChat failed: %v", err)
	}
	origSess, err := sStore.GetActiveSessionByTokenHash(ctx, HashToken(authResp.AccessToken, svc.cfg.EffectivePepper()))
	if err != nil {
		t.Fatalf("lookup original session: %v", err)
	}

	var rotatedID string
	var replayFamily string
	var replayIDs []string
	refResp, err := svc.RefreshTokenWithLifecycle(ctx, &protocol.RefreshRequest{RefreshToken: authResp.RefreshToken}, "127.0.0.1", &RefreshLifecycleHooks{
		OnRotated: func(replacedSessionID string) {
			rotatedID = replacedSessionID
		},
		OnReplayRevoked: func(familyID string, revokedSessionIDs []string) {
			replayFamily = familyID
			replayIDs = revokedSessionIDs
		},
	})
	if err != nil {
		t.Fatalf("RefreshTokenWithLifecycle failed: %v", err)
	}
	if rotatedID != origSess.ID || replayFamily != "" || len(replayIDs) != 0 {
		t.Fatalf("unexpected rotation hooks: rotatedID=%q replayFamily=%q replayIDs=%v", rotatedID, replayFamily, replayIDs)
	}

	newSess, err := sStore.GetActiveSessionByTokenHash(ctx, HashToken(refResp.AccessToken, svc.cfg.EffectivePepper()))
	if err != nil {
		t.Fatalf("lookup new session: %v", err)
	}

	// Replay triggers OnReplayRevoked with exact family and active session ID.
	rotatedID = ""
	_, err = svc.RefreshTokenWithLifecycle(ctx, &protocol.RefreshRequest{RefreshToken: authResp.RefreshToken}, "127.0.0.1", &RefreshLifecycleHooks{
		OnRotated: func(replacedSessionID string) {
			rotatedID = replacedSessionID
		},
		OnReplayRevoked: func(familyID string, revokedSessionIDs []string) {
			replayFamily = familyID
			replayIDs = revokedSessionIDs
		},
	})
	if !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on replay, got %v", err)
	}
	if rotatedID != "" || replayFamily != origSess.TokenFamilyID || len(replayIDs) != 1 || replayIDs[0] != newSess.ID {
		t.Fatalf("unexpected replay hooks: rotatedID=%q replayFamily=%q replayIDs=%v", rotatedID, replayFamily, replayIDs)
	}

	// Store error (non-replay) returns ErrInternal and never triggers OnRotated or OnReplayRevoked.
	errSvc := NewService(svc.cfg, &failingReplaySessionStore{SessionStore: sStore, err: errors.New("sqlite busy")}, nil, nil, nil)
	rotatedID = ""
	replayFamily = ""
	replayIDs = nil
	_, err = errSvc.RefreshTokenWithLifecycle(ctx, &protocol.RefreshRequest{RefreshToken: refResp.RefreshToken}, "127.0.0.1", &RefreshLifecycleHooks{
		OnRotated: func(replacedSessionID string) {
			rotatedID = replacedSessionID
		},
		OnReplayRevoked: func(familyID string, revokedSessionIDs []string) {
			replayFamily = familyID
			replayIDs = revokedSessionIDs
		},
	})
	if !errors.Is(err, ErrInternal) {
		t.Fatalf("expected ErrInternal on store error, got %v", err)
	}
	if rotatedID != "" || replayFamily != "" || len(replayIDs) != 0 {
		t.Fatalf("store error must not fire lifecycle hooks: rotatedID=%q replayFamily=%q replayIDs=%v", rotatedID, replayFamily, replayIDs)
	}
}

func TestAuthService_WeChatPublicSignIn_MultiUserAndAdminPreservation(t *testing.T) {
	configuredAdminOpenID := "admin_legacy_openid"
	userAOpenID := "public_user_a_openid"
	userBOpenID := "public_user_b_openid"

	codeToOpenID := map[string]string{
		"code_admin": configuredAdminOpenID,
		"code_a":     userAOpenID,
		"code_b":     userBOpenID,
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		jsCode := r.URL.Query().Get("js_code")
		openID := codeToOpenID[jsCode]
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"openid":      openID,
			"session_key": "discard_key",
			"errcode":     0,
		})
	})

	baseSvc, sStore, ts := setupTestAuthService(t, configuredAdminOpenID, handler)
	publicCfg := baseSvc.cfg
	publicCfg.WeChatPublicSignIn = true
	publicSvc := NewService(publicCfg, sStore, NewWeChatClient(WeChatClientConfig{
		BaseURL:    ts.URL,
		AppID:      publicCfg.WeChatAppID,
		AppSecret:  publicCfg.WeChatAppSecret,
		HTTPClient: ts.Client(),
	}), nil, nil)

	ctx := context.Background()
	pepper := publicCfg.EffectivePepper()

	respAdmin, err := publicSvc.AuthenticateWeChat(ctx, &protocol.WeChatAuthRequest{Code: "code_admin", ClientVersion: "1.0.0"}, "127.0.0.1")
	if err != nil {
		t.Fatalf("configured admin auth failed: %v", err)
	}
	respA, err := publicSvc.AuthenticateWeChat(ctx, &protocol.WeChatAuthRequest{Code: "code_a", ClientVersion: "1.0.0"}, "127.0.0.1")
	if err != nil {
		t.Fatalf("user A auth failed: %v", err)
	}
	respB, err := publicSvc.AuthenticateWeChat(ctx, &protocol.WeChatAuthRequest{Code: "code_b", ClientVersion: "1.0.0"}, "127.0.0.1")
	if err != nil {
		t.Fatalf("user B auth failed: %v", err)
	}

	sessAdmin, err := LookupActiveProductionSession(ctx, sStore, publicCfg, respAdmin.AccessToken)
	if err != nil {
		t.Fatalf("admin lookup failed: %v", err)
	}
	sessA, err := LookupActiveProductionSession(ctx, sStore, publicCfg, respA.AccessToken)
	if err != nil {
		t.Fatalf("user A lookup failed: %v", err)
	}
	sessB, err := LookupActiveProductionSession(ctx, sStore, publicCfg, respB.AccessToken)
	if err != nil {
		t.Fatalf("user B lookup failed: %v", err)
	}

	// Configured admin retains exact unprefixed subject for seamless continuity.
	expectedAdminSubject := ComputeAdminSubject(publicCfg.WeChatAppID, configuredAdminOpenID)
	if sessAdmin.AdminSubject != expectedAdminSubject {
		t.Fatalf("expected configured admin subject %q, got %q", expectedAdminSubject, sessAdmin.AdminSubject)
	}
	if sessA.AdminSubject == "" || sessB.AdminSubject == "" || sessA.AdminSubject == sessB.AdminSubject || sessA.AdminSubject == sessAdmin.AdminSubject {
		t.Fatalf("expected distinct non-empty subjects, got admin=%q a=%q b=%q", sessAdmin.AdminSubject, sessA.AdminSubject, sessB.AdminSubject)
	}

	// Refresh preserves each user's distinct subject.
	refA, err := publicSvc.RefreshToken(ctx, &protocol.RefreshRequest{RefreshToken: respA.RefreshToken}, "127.0.0.1")
	if err != nil {
		t.Fatalf("user A refresh failed: %v", err)
	}
	refASess, err := sStore.GetActiveSessionByTokenHash(ctx, HashToken(refA.AccessToken, pepper))
	if err != nil || refASess.AdminSubject != sessA.AdminSubject {
		t.Fatalf("user A refresh did not preserve subject: got %+v err=%v", refASess, err)
	}
	// User B remains unaffected and refreshes independently.
	refB, err := publicSvc.RefreshToken(ctx, &protocol.RefreshRequest{RefreshToken: respB.RefreshToken}, "127.0.0.1")
	if err != nil {
		t.Fatalf("user B refresh failed: %v", err)
	}
	refBSess, err := sStore.GetActiveSessionByTokenHash(ctx, HashToken(refB.AccessToken, pepper))
	if err != nil || refBSess.AdminSubject != sessB.AdminSubject {
		t.Fatalf("user B refresh did not preserve subject: got %+v err=%v", refBSess, err)
	}

	// Switching WECHAT_PUBLIC_SIGNIN back to false rejects public subjects while keeping configured admin valid.
	if _, err := LookupActiveProductionSession(ctx, sStore, baseSvc.cfg, refA.AccessToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected public user A rejected when WECHAT_PUBLIC_SIGNIN=false, got %v", err)
	}
	if _, err := baseSvc.RefreshToken(ctx, &protocol.RefreshRequest{RefreshToken: refA.RefreshToken}, "127.0.0.1"); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected public user A refresh rejected when WECHAT_PUBLIC_SIGNIN=false, got %v", err)
	}
	if _, err := LookupActiveProductionSession(ctx, sStore, baseSvc.cfg, respAdmin.AccessToken); err != nil {
		t.Fatalf("expected configured admin still accepted when WECHAT_PUBLIC_SIGNIN=false, got %v", err)
	}

	// Logout user A does not revoke user B.
	if _, err := publicSvc.Logout(ctx, refA.AccessToken, "127.0.0.1"); err != nil {
		t.Fatalf("user A logout failed: %v", err)
	}
	if _, err := LookupActiveProductionSession(ctx, sStore, publicCfg, refA.AccessToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected user A revoked after logout, got %v", err)
	}
	if _, err := LookupActiveProductionSession(ctx, sStore, publicCfg, refB.AccessToken); err != nil {
		t.Fatalf("expected user B active after user A logout, got %v", err)
	}
}
