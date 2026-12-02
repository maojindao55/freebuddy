package httpapi

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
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

func PairingCancelHandler(pairingStore store.PairingStore, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			writeStructuredError(w, 405, protocol.ErrCodeMethodNotAllowed, "method not allowed", false)
			return
		}
		if pairingStore == nil {
			writeStructuredError(w, 500, protocol.ErrCodeInternalError, "pairing store unavailable", true)
			return
		}
		if !checkContentTypeJSON(r) {
			writeStructuredError(w, 400, protocol.ErrCodeInvalidRequest, "Content-Type must be application/json", false)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)
		var req protocol.PairingCancelRequest
		if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
			writeStructuredError(w, 400, protocol.ErrCodeInvalidRequest, "invalid json body", false)
			return
		}
		if err := req.Validate(); err != nil {
			writeStructuredError(w, 400, protocol.ErrCodeInvalidRequest, "invalid cancellation", false)
			return
		}
		p, err := pairingStore.GetPairing(r.Context(), req.PairingID)
		if errors.Is(err, store.ErrPairingNotFound) {
			writeStructuredError(w, 404, protocol.ErrCodeNotFound, "pairing not found", false)
			return
		}
		if err != nil {
			writeStructuredError(w, 500, protocol.ErrCodeInternalError, "pairing unavailable", true)
			return
		}
		if !time.Now().UTC().Before(p.ExpiresAt) {
			writeStructuredError(w, 404, protocol.ErrCodeNotFound, "pairing not found", false)
			return
		}
		// The store repeats both comparisons inside the claim/cancel transaction.
		if subtle.ConstantTimeCompare([]byte(p.HostID), []byte(req.HostID)) != 1 || subtle.ConstantTimeCompare([]byte(p.SecretHash), []byte(req.SecretHash)) != 1 {
			writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "invalid cancellation proof", false)
			return
		}
		canonical := protocol.BuildPairingCancelCanonicalPayload(p.HostID, p.ID, p.SecretHash)
		valid, err := protocol.VerifyHostAuthSignature(p.PublicKey, req.Proof, canonical)
		if err != nil || !valid {
			writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "invalid cancellation proof", false)
			return
		}
		err = pairingStore.CancelPairing(r.Context(), p.ID, req.HostID, req.SecretHash, time.Now().UTC())
		switch {
		case errors.Is(err, store.ErrPairingNotFound), errors.Is(err, store.ErrPairingExpired):
			writeStructuredError(w, 404, protocol.ErrCodeNotFound, "pairing not found", false)
			return
		case errors.Is(err, store.ErrPairingAlreadyClaimed):
			writeStructuredError(w, 409, protocol.ErrCodeConflict, "pairing already claimed", false)
			return
		case errors.Is(err, store.ErrPairingInvalidSecret):
			writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "invalid cancellation proof", false)
			return
		case err != nil:
			logger.Error("pairing cancellation failed", slog.String("error", err.Error()))
			writeStructuredError(w, 500, protocol.ErrCodeInternalError, "cancellation failed", true)
			return
		}
		auditLogger.Log(audit.Event{ActorType: audit.ActorTypeHost, ActorID: p.HostID, Action: "pairing_cancel", TargetType: "pairing", TargetID: p.ID, Outcome: "ok"})
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(protocol.PairingCancelResponse{PairingID: p.ID, Cancelled: true})
	}
}

func HostRevokeHandler(pairingStore store.PairingStore, sessionStore store.SessionStore, reg *registry.Registry, rtr *router.Router, cfg config.Config, auditLogger *audit.Logger) http.HandlerFunc {
	return hostRevokeHandler(pairingStore, sessionStore, reg, rtr, cfg, auditLogger, nil)
}

func hostRevokeHandler(
	pairingStore store.PairingStore,
	sessionStore store.SessionStore,
	reg *registry.Registry,
	rtr *router.Router,
	cfg config.Config,
	auditLogger *audit.Logger,
	onAfterEvict func(hostID string),
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			writeStructuredError(w, 405, protocol.ErrCodeMethodNotAllowed, "method not allowed", false)
			return
		}
		if pairingStore == nil {
			writeStructuredError(w, 500, protocol.ErrCodeInternalError, "host store unavailable", true)
			return
		}
		header := r.Header.Get("Authorization")
		if !strings.HasPrefix(header, "Bearer ") {
			writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "missing authorization", false)
			return
		}
		token := strings.TrimPrefix(header, "Bearer ")
		if protocol.ValidateOpaqueToken(token) != nil {
			writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "invalid authorization", false)
			return
		}
		authenticated := auth.IsDevAdminToken(cfg, token)
		if !authenticated {
			sess, err := auth.LookupActiveProductionSession(r.Context(), sessionStore, cfg, token)
			authenticated = err == nil && sess != nil
		}
		if !authenticated {
			writeStructuredError(w, 401, protocol.ErrCodeUnauthorized, "unauthorized", false)
			return
		}
		if !checkContentTypeJSON(r) {
			writeStructuredError(w, 400, protocol.ErrCodeInvalidRequest, "Content-Type must be application/json", false)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)
		var req protocol.HostRevokeRequest
		if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
			writeStructuredError(w, 400, protocol.ErrCodeInvalidRequest, "invalid json body", false)
			return
		}
		if err := req.Validate(); err != nil {
			writeStructuredError(w, 400, protocol.ErrCodeInvalidRequest, "invalid hostId", false)
			return
		}
		// Hold the per-host lifecycle lock across DB revocation, registry eviction,
		// pending RPC invalidation, and WS forbidden closure so re-binding claims
		// and host WS admissions serialize cleanly around the old/new binding boundary.
		var unlockHost func()
		if reg != nil {
			unlockHost = reg.LockHostLifecycle(req.HostID)
		}
		if err := pairingStore.RevokeHost(r.Context(), req.HostID, time.Now().UTC()); err != nil {
			if unlockHost != nil {
				unlockHost()
			}
			if errors.Is(err, store.ErrHostNotFound) {
				writeStructuredError(w, 404, protocol.ErrCodeNotFound, "host not found", false)
				return
			}
			writeStructuredError(w, 500, protocol.ErrCodeInternalError, "host revocation failed", true)
			return
		}
		var liveConn *wsconn.WSConn
		if reg != nil {
			liveConn = reg.EvictHost(req.HostID)
		}
		if rtr != nil {
			rtr.OnHostRevoked(req.HostID)
		}
		if onAfterEvict != nil {
			onAfterEvict(req.HostID)
		}
		if liveConn != nil {
			writeTimeout := cfg.HTTPWriteTimeout
			if writeTimeout <= 0 || writeTimeout > 5*time.Second {
				writeTimeout = 5 * time.Second
			}
			sendCtx, cancel := context.WithTimeout(context.Background(), writeTimeout)
			liveConn.SendRevocationAndClose(
				sendCtx,
				protocol.NewErrorEnvelope(protocol.GenerateMessageID(), req.HostID, protocol.ErrCodeForbidden, "Host is revoked", false, nil),
				websocket.StatusPolicyViolation,
				"host_revoked",
			)
			cancel()
		}
		if unlockHost != nil {
			unlockHost()
		}
		auditLogger.Log(audit.Event{ActorType: audit.ActorTypeAdmin, ActorID: "admin_primary", Action: "host_revoke", TargetType: "host", TargetID: req.HostID, Outcome: "ok"})
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(protocol.HostRevokeResponse{HostID: req.HostID, Revoked: true})
	}
}
