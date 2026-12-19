package httpapi

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

// Desktop tokens authorize account and IM actions only. They never enter
// admin_sessions, host authentication, or the remote control router.
type desktopAccounts struct {
	cfg      config.Config
	admins   store.SessionStore
	profiles store.ProfileStore
	sessions store.DesktopSessions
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
