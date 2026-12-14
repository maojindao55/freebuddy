package auth

import (
	"strings"
	"testing"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func TestGenerateOpaqueToken(t *testing.T) {
	tokens := make(map[string]struct{})
	for i := 0; i < 100; i++ {
		tok, err := GenerateOpaqueToken()
		if err != nil {
			t.Fatalf("GenerateOpaqueToken failed: %v", err)
		}
		if len(tok) < 32 || len(tok) > 512 {
			t.Errorf("token length %d out of bounds (32-512)", len(tok))
		}
		if err := protocol.ValidateOpaqueToken(tok); err != nil {
			t.Errorf("token failed protocol validation: %v", err)
		}
		if _, exists := tokens[tok]; exists {
			t.Fatalf("duplicate token generated: %s", tok)
		}
		tokens[tok] = struct{}{}
	}
}

func TestHashToken(t *testing.T) {
	pepper := "test-pepper-1234567890"
	token := "valid_opaque_token_string_12345678"

	h1 := HashToken(token, pepper)
	h2 := HashToken(token, pepper)
	if h1 != h2 {
		t.Errorf("expected deterministic hashing: %s != %s", h1, h2)
	}
	if len(h1) != 64 {
		t.Errorf("expected 64 character hex hash, got %d", len(h1))
	}

	// Different token should have different hash
	h3 := HashToken("different_token_string_12345678", pepper)
	if h1 == h3 {
		t.Errorf("hash collision for different tokens: %s", h1)
	}

	// Different pepper should have different hash
	h4 := HashToken(token, "different-pepper-9876543210")
	if h1 == h4 {
		t.Errorf("hash collision for different peppers: %s", h1)
	}

	// Never contain raw token
	if strings.Contains(h1, token) {
		t.Errorf("hash contains raw token")
	}
}

func TestComputeAdminSubject(t *testing.T) {
	if s := ComputeAdminSubject("", "openid_1"); s != "" {
		t.Fatalf("expected empty subject for empty appID, got %q", s)
	}
	if s := ComputeAdminSubject("wx_app_1", "   "); s != "" {
		t.Fatalf("expected empty subject for blank openID, got %q", s)
	}

	s1 := ComputeAdminSubject("wx_app_1", "admin_openid_1")
	s2 := ComputeAdminSubject("wx_app_1", "admin_openid_1")
	if s1 == "" || s1 != s2 {
		t.Fatalf("expected non-empty deterministic subject, got %q vs %q", s1, s2)
	}
	if strings.Contains(s1, "wx_app_1") || strings.Contains(s1, "admin_openid_1") {
		t.Fatalf("subject must not expose raw appID or openid: %q", s1)
	}

	// Switching either AppID or AdminOpenID produces a different subject.
	if sDiffApp := ComputeAdminSubject("wx_app_2", "admin_openid_1"); sDiffApp == s1 {
		t.Fatalf("expected different subject when AppID changes")
	}
	if sDiffOpenID := ComputeAdminSubject("wx_app_1", "admin_openid_2"); sDiffOpenID == s1 {
		t.Fatalf("expected different subject when AdminOpenID changes")
	}

	// Domain-separated length framing prevents boundary collisions ("ab"+"c" vs "a"+"bc").
	if ComputeAdminSubject("ab", "c") == ComputeAdminSubject("a", "bc") {
		t.Fatalf("expected domain-separated framing to avoid concatenation collision")
	}
}

func TestSessionMatchesCurrentAdmin_And_IsDevAdminToken(t *testing.T) {
	cfg := config.DefaultConfig()
	cfg.WeChatAppID = "wx_app_1"
	cfg.AdminOpenID = "admin_openid_1"

	expected := ComputeAdminSubject(cfg.WeChatAppID, cfg.AdminOpenID)
	if !SessionMatchesCurrentAdmin(cfg, &store.AdminSession{AdminSubject: expected}) {
		t.Fatalf("expected matching subject to succeed")
	}
	if SessionMatchesCurrentAdmin(cfg, &store.AdminSession{AdminSubject: ""}) {
		t.Fatalf("expected empty session subject to fail closed")
	}
	if SessionMatchesCurrentAdmin(cfg, &store.AdminSession{AdminSubject: ComputeAdminSubject("wx_app_1", "other")}) {
		t.Fatalf("expected mismatched session subject to fail")
	}
	if SessionMatchesCurrentAdmin(config.DefaultConfig(), &store.AdminSession{AdminSubject: ""}) {
		t.Fatalf("expected unconfigured server to never match empty session subject")
	}

	devCfg := config.DefaultConfig()
	devCfg.DevAuthMode = true
	devCfg.DevAuthAdminToken = "dev-admin-token-with-sufficient-length-32"
	if !IsDevAdminToken(devCfg, devCfg.DevAuthAdminToken) {
		t.Fatalf("expected explicit dev admin token to match")
	}
	if IsDevAdminToken(config.DefaultConfig(), devCfg.DevAuthAdminToken) {
		t.Fatalf("expected dev token rejected when DEV_AUTH_MODE=false")
	}
	misconfiguredDev := config.DefaultConfig()
	misconfiguredDev.DevAuthMode = true
	if IsDevAdminToken(misconfiguredDev, "") {
		t.Fatalf("expected empty token rejected even when DEV_AUTH_MODE=true")
	}
}
