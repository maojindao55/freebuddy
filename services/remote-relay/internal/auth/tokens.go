package auth

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"strings"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

const adminSubjectDomain = "freebuddy:remote-relay:admin_subject:v1\x00"

// GenerateOpaqueToken creates a cryptographically secure, high-entropy random token
// conforming to OpaqueToken in protocol/remote/v1/common.schema.json (32 bytes -> 43 base64url chars).
func GenerateOpaqueToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("failed to generate secure random bytes: %w", err)
	}
	token := base64.RawURLEncoding.EncodeToString(b)
	if err := protocol.ValidateOpaqueToken(token); err != nil {
		return "", fmt.Errorf("generated token failed protocol validation: %w", err)
	}
	return token, nil
}

// HashToken computes a keyed HMAC-SHA256 hash over the token string using the server pepper.
// Returns a 64-character lowercase hex string.
// Raw tokens must NEVER be stored or logged; only this hash may be persisted.
func HashToken(token, pepper string) string {
	if pepper == "" {
		pepper = "dev_fallback_token_pepper_value_32_chars"
	}
	mac := hmac.New(sha256.New, []byte(pepper))
	mac.Write([]byte(token))
	return hex.EncodeToString(mac.Sum(nil))
}

// ComputeAdminSubject derives a deterministic, domain-separated non-secret digest
// binding production admin sessions to the configured (WECHAT_APP_ID, ADMIN_OPENID).
// Returns "" if either value is blank so callers fail closed.
func ComputeAdminSubject(appID, adminOpenID string) string {
	if strings.TrimSpace(appID) == "" || strings.TrimSpace(adminOpenID) == "" {
		return ""
	}
	h := sha256.New()
	h.Write([]byte(adminSubjectDomain))
	var lenBuf [8]byte
	binary.BigEndian.PutUint64(lenBuf[:], uint64(len(appID)))
	h.Write(lenBuf[:])
	h.Write([]byte(appID))
	binary.BigEndian.PutUint64(lenBuf[:], uint64(len(adminOpenID)))
	h.Write(lenBuf[:])
	h.Write([]byte(adminOpenID))
	return hex.EncodeToString(h.Sum(nil))
}

// IsDevAdminToken reports whether DEV_AUTH_MODE is explicitly enabled and token
// matches the configured non-empty DevAuthAdminToken in constant time.
func IsDevAdminToken(cfg config.Config, token string) bool {
	if !cfg.DevAuthMode || cfg.DevAuthAdminToken == "" || token == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(token), []byte(cfg.DevAuthAdminToken)) == 1
}

// SessionMatchesCurrentAdmin reports whether sess is non-nil and bound to the
// current non-empty production admin subject derived from cfg.
func SessionMatchesCurrentAdmin(cfg config.Config, sess *store.AdminSession) bool {
	if sess == nil {
		return false
	}
	expected := ComputeAdminSubject(cfg.WeChatAppID, cfg.AdminOpenID)
	if expected == "" || sess.AdminSubject == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(sess.AdminSubject), []byte(expected)) == 1
}

// LookupActiveProductionSessionByHash resolves an active production admin session by
// its precomputed peppered token hash and verifies it is bound to the current
// configured admin subject.
func LookupActiveProductionSessionByHash(ctx context.Context, sessionStore store.SessionStore, cfg config.Config, tokenHash string) (*store.AdminSession, error) {
	if sessionStore == nil || tokenHash == "" {
		return nil, ErrUnauthorized
	}
	if ComputeAdminSubject(cfg.WeChatAppID, cfg.AdminOpenID) == "" {
		return nil, ErrUnauthorized
	}
	sess, err := sessionStore.GetActiveSessionByTokenHash(ctx, tokenHash)
	if err != nil || sess == nil {
		return nil, ErrUnauthorized
	}
	if !SessionMatchesCurrentAdmin(cfg, sess) {
		return nil, ErrUnauthorized
	}
	return sess, nil
}

// LookupActiveProductionSession resolves an active production admin session by opaque
// access token and verifies it is bound to the current configured admin subject.
func LookupActiveProductionSession(ctx context.Context, sessionStore store.SessionStore, cfg config.Config, accessToken string) (*store.AdminSession, error) {
	if err := protocol.ValidateOpaqueToken(accessToken); err != nil {
		return nil, ErrUnauthorized
	}
	tokenHash := HashToken(accessToken, cfg.EffectivePepper())
	return LookupActiveProductionSessionByHash(ctx, sessionStore, cfg, tokenHash)
}
