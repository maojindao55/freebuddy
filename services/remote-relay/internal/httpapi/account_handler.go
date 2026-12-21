package httpapi

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

const maxHostNonceReplayEntries = 4096

type hostNonceReplayCache struct {
	mu      sync.Mutex
	entries map[string]time.Time
}

func newHostNonceReplayCache() *hostNonceReplayCache {
	return &hostNonceReplayCache{entries: make(map[string]time.Time)}
}

func (c *hostNonceReplayCache) CheckAndRecord(hostID, nonce string, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]time.Time)
	}
	for k, exp := range c.entries {
		if now.After(exp) {
			delete(c.entries, k)
		}
	}
	key := hostID + "\x00" + nonce
	if exp, exists := c.entries[key]; exists && !now.After(exp) {
		return false
	}
	if len(c.entries) >= maxHostNonceReplayEntries {
		var oldestKey string
		var oldestExp time.Time
		for k, exp := range c.entries {
			if oldestKey == "" || exp.Before(oldestExp) {
				oldestKey = k
				oldestExp = exp
			}
		}
		if oldestKey != "" {
			delete(c.entries, oldestKey)
		}
	}
	c.entries[key] = now.Add(2 * hostProfileClockSkew)
	return true
}

// Desktop tokens authorize account and IM actions only. They never enter
// admin_sessions, host authentication, or the remote control router.
type desktopAccounts struct {
	cfg      config.Config
	admins   store.SessionStore
	hosts    store.PairingStore
	profiles store.ProfileStore
	sessions store.DesktopSessions
	nonces   *hostNonceReplayCache
}

func accountFailure(w http.ResponseWriter) {
	writeStructuredError(w, 500, protocol.ErrCodeInternalError, "account service unavailable", true)
}

func (a desktopAccounts) start(w http.ResponseWriter, r *http.Request) {
	token, err := auth.GenerateOpaqueToken()
	if err != nil {
		accountFailure(w)
		return
	}
	scan, err := auth.GenerateOpaqueToken()
	if err != nil {
		accountFailure(w)
		return
	}
	now := time.Now()
	deadline := now.Add(2 * time.Minute)
	if err := a.sessions.Start(r.Context(), auth.HashToken(token, a.cfg.TokenHashPepper),
		auth.HashToken(scan, a.cfg.TokenHashPepper), now, deadline); err != nil {
		accountFailure(w)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSONAndFlush(w, 200, map[string]string{
		"token": token, "scan": scan, "expiresAt": deadline.UTC().Format(time.RFC3339),
	}, false)
}

func (a desktopAccounts) confirm(w http.ResponseWriter, r *http.Request) {
	session := hostAdminSession(r, a.admins, a.cfg)
	if session == nil || session.AdminSubject == auth.DevAdminSubject {
		writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "WeChat sign-in required", false)
		return
	}
	var req struct {
		Scan string `json:"scan"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1024)
	if !checkContentTypeJSON(r) || protocol.DecodeHTTPJSONBody(r.Body, &req) != nil || len(req.Scan) != 43 || protocol.ValidateOpaqueToken(req.Scan) != nil {
		writeStructuredError(w, 400, protocol.ErrCodeInvalidRequest, "invalid login request", false)
		return
	}
	if _, err := a.profiles.AccountID(r.Context(), session.AdminSubject); err != nil {
		accountFailure(w)
		return
	}
	now := time.Now()
	ok, err := a.sessions.Confirm(r.Context(), auth.HashToken(req.Scan, a.cfg.TokenHashPepper),
		session.AdminSubject, now, now.Add(30*24*time.Hour))
	if err != nil {
		accountFailure(w)
		return
	}
	if !ok {
		writeStructuredError(w, 409, protocol.ErrCodeConflict, "login expired or already used", false)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a desktopAccounts) desktopHash(r *http.Request) string {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || protocol.ValidateOpaqueToken(token) != nil {
		return ""
	}
	return auth.HashToken(token, a.cfg.TokenHashPepper)
}

func (a desktopAccounts) me(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	subject, uid, err := a.sessions.Lookup(r.Context(), a.desktopHash(r), time.Now())
	if errors.Is(err, sql.ErrNoRows) || (err == nil && subject != "" && !auth.SessionMatchesCurrentAdmin(a.cfg, &store.AdminSession{AdminSubject: subject})) {
		writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "invalid or expired desktop session", false)
		return
	}
	if err != nil {
		accountFailure(w)
		return
	}
	if subject == "" {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	rec, err := a.profiles.GetProfile(r.Context(), subject)
	if err != nil && !errors.Is(err, store.ErrProfileNotFound) {
		accountFailure(w)
		return
	}
	writeJSONAndFlush(w, 200, map[string]any{"uid": uid, "profile": toOwnerProfileDTO(rec, false)}, false)
}

func (a desktopAccounts) logout(w http.ResponseWriter, r *http.Request) {
	if err := a.sessions.Delete(r.Context(), a.desktopHash(r)); err != nil {
		accountFailure(w)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a desktopAccounts) fromHost(w http.ResponseWriter, r *http.Request) {
	if !checkContentTypeJSON(r) {
		writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "Content-Type must be application/json", false)
		return
	}
	if a.hosts == nil || a.profiles == nil {
		accountFailure(w)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)
	var req protocol.HostOwnerProfileRequest
	if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
		writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid json body or unknown fields", false)
		return
	}
	if err := req.Validate(); err != nil {
		writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, err.Error(), false)
		return
	}
	reqTime, err := time.Parse(time.RFC3339Nano, req.Timestamp)
	if err != nil {
		writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid timestamp", false)
		return
	}
	now := time.Now()
	skew := now.Sub(reqTime)
	if skew < -hostProfileClockSkew || skew > hostProfileClockSkew {
		writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "request timestamp out of window", false)
		return
	}
	host, err := a.hosts.GetHost(r.Context(), req.HostID)
	if err != nil {
		if errors.Is(err, store.ErrHostNotFound) {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "unknown host", false)
			return
		}
		accountFailure(w)
		return
	}
	if host.RevokedAt != nil {
		writeStructuredError(w, http.StatusForbidden, protocol.ErrCodeForbidden, "host is revoked", false)
		return
	}
	if host.KeyID != req.KeyID {
		writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid host key", false)
		return
	}
	canonical := protocol.BuildHostAccountSessionCanonicalPayload(req.HostID, req.KeyID, req.Timestamp, req.Nonce)
	ok, verifyErr := protocol.VerifyHostAuthSignature(host.PublicKey, req.Proof, canonical)
	if verifyErr != nil || !ok {
		writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid host proof", false)
		return
	}
	if a.nonces != nil && !a.nonces.CheckAndRecord(req.HostID, req.Nonce, now) {
		writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "replayed host proof", false)
		return
	}
	ownerSubject := host.OwnerSubject
	if ownerSubject == "" {
		if a.cfg.DevAuthMode {
			ownerSubject = auth.DevAdminSubject
		} else {
			ownerSubject = auth.ComputeAdminSubject(a.cfg.WeChatAppID, a.cfg.AdminOpenID)
		}
	}
	if ownerSubject == "" || ownerSubject == auth.DevAdminSubject {
		writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "WeChat sign-in required", false)
		return
	}
	if !auth.SessionMatchesCurrentAdmin(a.cfg, &store.AdminSession{AdminSubject: ownerSubject}) {
		writeStructuredError(w, http.StatusForbidden, protocol.ErrCodeForbidden, "host owner is not permitted", false)
		return
	}
	uid, err := a.profiles.AccountID(r.Context(), ownerSubject)
	if err != nil {
		accountFailure(w)
		return
	}
	token, err := auth.GenerateOpaqueToken()
	if err != nil {
		accountFailure(w)
		return
	}
	if err := a.sessions.CreateConfirmed(r.Context(), auth.HashToken(token, a.cfg.TokenHashPepper),
		ownerSubject, now, now.Add(30*24*time.Hour)); err != nil {
		accountFailure(w)
		return
	}
	rec, err := a.profiles.GetProfile(r.Context(), ownerSubject)
	if err != nil && !errors.Is(err, store.ErrProfileNotFound) {
		accountFailure(w)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSONAndFlush(w, http.StatusOK, map[string]any{
		"token":   token,
		"uid":     uid,
		"profile": toOwnerProfileDTO(rec, false),
	}, false)
}
