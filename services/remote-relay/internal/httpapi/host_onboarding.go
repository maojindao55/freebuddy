package httpapi

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/registry"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func hostAdminSession(r *http.Request, sessions store.SessionStore, cfg config.Config) *store.AdminSession {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || protocol.ValidateOpaqueToken(token) != nil {
		return nil
	}
	if auth.IsDevAdminToken(cfg, token) {
		return &store.AdminSession{ID: auth.DevAdminSubject, AdminSubject: auth.DevAdminSubject}
	}
	session, _ := auth.LookupActiveProductionSession(r.Context(), sessions, cfg, token)
	return session
}

func ListHostsHandler(hosts store.PairingStore, sessions store.SessionStore, reg *registry.Registry, cfg config.Config) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeStructuredError(w, 405, protocol.ErrCodeMethodNotAllowed, "method not allowed", false)
			return
		}
		session := hostAdminSession(r, sessions, cfg)
		if session == nil {
			writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "invalid or expired access token", false)
			return
		}
		if hosts == nil {
			writeStructuredError(w, 500, protocol.ErrCodeInternalError, "host store unavailable", true)
			return
		}
		owner := session.AdminSubject
		if !cfg.WeChatPublicSignIn && owner == auth.DevAdminSubject {
			owner = ""
		}
		list, err := hosts.ListOwnedHosts(r.Context(), owner)
		if err != nil {
			writeStructuredError(w, 500, protocol.ErrCodeInternalError, "unable to list computers", true)
			return
		}
		response := protocol.OwnedHostsResponse{Hosts: make([]protocol.OwnedHost, 0, len(list))}
		for _, host := range list {
			online := false
			if reg != nil {
				if live, ok := reg.GetHost(host.ID); ok && auth.CanAccessHost(cfg, session.AdminSubject, live.AccountSubject()) {
					online = true
				}
			}
			response.Hosts = append(response.Hosts, protocol.OwnedHost{
				HostID: host.ID, DisplayName: host.DisplayName,
				Online: online,
			})
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(response)
	}
}

func PairingPreviewHandler(pairings store.PairingStore, sessions store.SessionStore, cfg config.Config) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeStructuredError(w, 405, protocol.ErrCodeMethodNotAllowed, "method not allowed", false)
			return
		}
		if hostAdminSession(r, sessions, cfg) == nil {
			writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "invalid or expired access token", false)
			return
		}
		if pairings == nil {
			writeStructuredError(w, 500, protocol.ErrCodeInternalError, "pairing store unavailable", true)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)
		var req protocol.PairingClaimRequest
		if !checkContentTypeJSON(r) || protocol.DecodeHTTPJSONBody(r.Body, &req) != nil || req.Validate() != nil {
			writeStructuredError(w, 400, protocol.ErrCodeInvalidRequest, "invalid pairing request", false)
			return
		}
		p, err := pairings.GetPairing(r.Context(), req.PairingID)
		if err != nil && !errors.Is(err, store.ErrPairingNotFound) {
			writeStructuredError(w, 500, protocol.ErrCodeInternalError, "pairing unavailable", true)
			return
		}
		now := time.Now().UTC()
		if p == nil || p.CancelledAt != nil || !now.Before(p.ExpiresAt) ||
			subtle.ConstantTimeCompare([]byte(p.SecretHash), []byte(protocol.ComputePairingSecretHash(req.Secret))) != 1 {
			writeStructuredError(w, 404, protocol.ErrCodeNotFound, "pairing not found or expired", false)
			return
		}
		if p.ClaimedAt != nil {
			writeStructuredError(w, 409, protocol.ErrCodeConflict, "pairing already claimed", false)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(protocol.PairingPreviewResponse{HostID: p.HostID, DisplayName: p.DisplayName, ExpiresAt: p.ExpiresAt.UTC().Format(time.RFC3339Nano)})
	}
}
