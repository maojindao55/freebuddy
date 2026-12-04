package httpapi

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/registry"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

// PairingStartHandler handles POST /v1/pairings/start.
// FreeBuddy Desktop Host calls this during bootstrap with an Ed25519 proof binding its publicKey to secretHash.
// Plaintext secret is NEVER sent, received, logged, or stored.
func PairingStartHandler(pairingStore store.PairingStore, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed: must be POST", false)
			return
		}
		if pairingStore == nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "pairing store unavailable", true)
			return
		}

		if !checkContentTypeJSON(r) {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "Content-Type must be application/json", false)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)

		var req protocol.PairingStartRequest
		if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid json body or unknown fields", false)
			return
		}

		if err := req.Validate(); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, err.Error(), false)
			return
		}

		// Rebuild canonical string and verify Ed25519 proof
		canonical := protocol.BuildPairingStartCanonicalPayload(req.HostID, req.KeyID, req.PublicKey, req.SecretHash)
		ok, err := protocol.VerifyPairingStartProof(req.PublicKey, req.Proof, canonical)
		if err != nil || !ok {
			logger.Warn("pairing start proof verification failed",
				slog.String("host_id", req.HostID),
				slog.String("remote_addr", r.RemoteAddr),
			)
			auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeHost,
				ActorID:    req.HostID,
				Action:     audit.ActionAuthFailure,
				TargetType: "pairing",
				TargetID:   "start",
				Outcome:    "error",
				ErrorCode:  protocol.ErrCodeUnauthorized,
			})
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid pairing start proof", false)
			return
		}

		// Check if host already exists and is active
		active, err := pairingStore.IsHostActive(r.Context(), req.HostID)
		if err != nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "database query error", true)
			return
		}
		if active {
			writeStructuredError(w, http.StatusConflict, protocol.ErrCodeConflict, "host already paired", false)
			return
		}

		pairingID := protocol.GeneratePairingID()
		displayCode := protocol.GenerateDisplayCode()
		now := time.Now().UTC()
		expiresAt := now.Add(cfg.PairingTTL)
		expiresAtStr := expiresAt.Format("2006-01-02T15:04:05.000Z")

		p := &store.Pairing{
			ID:          pairingID,
			HostID:      req.HostID,
			KeyID:       req.KeyID,
			PublicKey:   req.PublicKey,
			DisplayName: req.DisplayName,
			SecretHash:  req.SecretHash,
			CreatedAt:   now,
			ExpiresAt:   expiresAt,
		}
		if err := pairingStore.CreatePairing(r.Context(), p); err != nil {
			if errors.Is(err, store.ErrHostColliding) {
				writeStructuredError(w, http.StatusConflict, protocol.ErrCodeConflict, "host already paired", false)
				return
			}
			if errors.Is(err, store.ErrOwnerHostLimitReached) {
				writeStructuredError(w, http.StatusTooManyRequests, protocol.ErrCodeBackpressure, "maximum active paired computers reached for this account", false)
				return
			}
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to persist pairing", true)
			return
		}

		auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeHost,
			ActorID:    req.HostID,
			Action:     "pairing_start",
			TargetType: "pairing",
			TargetID:   pairingID,
			Outcome:    "ok",
		})

		resp := protocol.PairingStartResponse{
			PairingID:   pairingID,
			DisplayCode: displayCode,
			ExpiresAt:   expiresAtStr,
		}

		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(resp)
	}
}

// PairingClaimHandler handles POST /v1/pairings/claim.
// Unique administrator calls this to claim a host pairing using access token and secret.
// Secret plaintext is never logged or persisted.
func PairingClaimHandler(pairingStore store.PairingStore, sessionStore store.SessionStore, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return PairingClaimHandlerWithRegistry(pairingStore, sessionStore, nil, cfg, logger, auditLogger)
}

// PairingClaimHandlerWithRegistry handles POST /v1/pairings/claim and serializes
// host re-binding against concurrent host revocations and WS admissions via reg.
func PairingClaimHandlerWithRegistry(pairingStore store.PairingStore, sessionStore store.SessionStore, reg *registry.Registry, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed: must be POST", false)
			return
		}

		session := hostAdminSession(r, sessionStore, cfg)
		if session == nil {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid or expired access token", false)
			return
		}

		if !checkContentTypeJSON(r) {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "Content-Type must be application/json", false)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)

		var req protocol.PairingClaimRequest
		if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid json body or unknown fields", false)
			return
		}

		if err := req.Validate(); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, err.Error(), false)
			return
		}

		if pairingStore == nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "pairing store unavailable", true)
			return
		}

		secretHash := protocol.ComputePairingSecretHash(req.Secret)
		pairing, err := pairingStore.GetPairing(r.Context(), req.PairingID)
		if err != nil {
			if errors.Is(err, store.ErrPairingNotFound) {
				writeStructuredError(w, http.StatusNotFound, protocol.ErrCodeNotFound, "pairing not found or expired", false)
				return
			}
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to look up pairing", true)
			return
		}
		if pairing.HostID == "" {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "invalid pairing host identity", true)
			return
		}

		// Serialize claim with revoke and host WS admission on the pairing's immutable hostId.
		// ClaimPairing re-verifies TTL, secretHash, claim/cancel state, and host collision
		// inside its SQLite transaction after acquiring the lock.
		if reg != nil {
			unlockHost := reg.LockHostLifecycle(pairing.HostID)
			defer unlockHost()
		}

		now := time.Now().UTC()
		var host *store.Host
		if session.AdminSubject == auth.DevAdminSubject {
			host, err = pairingStore.ClaimPairing(r.Context(), req.PairingID, secretHash, now)
		} else if cfg.MaxHostsPerOwner > 0 {
			host, err = pairingStore.ClaimPairingForOwnerWithLimit(r.Context(), req.PairingID, secretHash, session.AdminSubject, cfg.MaxHostsPerOwner, now)
		} else {
			host, err = pairingStore.ClaimPairingForOwner(r.Context(), req.PairingID, secretHash, session.AdminSubject, now)
		}
		if err != nil {
			if errors.Is(err, store.ErrPairingNotFound) {
				writeStructuredError(w, http.StatusNotFound, protocol.ErrCodeNotFound, "pairing not found or expired", false)
				return
			}
			if errors.Is(err, store.ErrPairingExpired) {
				writeStructuredError(w, http.StatusNotFound, protocol.ErrCodeNotFound, "pairing not found", false)
				return
			}
			if errors.Is(err, store.ErrPairingAlreadyClaimed) {
				writeStructuredError(w, http.StatusConflict, protocol.ErrCodeConflict, "pairing already claimed", false)
				return
			}
			if errors.Is(err, store.ErrPairingInvalidSecret) {
				writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid pairing secret", false)
				return
			}
			if errors.Is(err, store.ErrHostColliding) {
				writeStructuredError(w, http.StatusConflict, protocol.ErrCodeConflict, "host already paired", false)
				return
			}
			if errors.Is(err, store.ErrOwnerHostLimitReached) {
				writeStructuredError(w, http.StatusTooManyRequests, protocol.ErrCodeBackpressure, "maximum active paired computers reached for this account", false)
				return
			}
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to claim pairing", true)
			return
		}

		auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    session.ID,
			Action:     "pairing_claim",
			TargetType: "host",
			TargetID:   host.ID,
			Outcome:    "ok",
		})

		resp := protocol.PairingClaimResponse{
			HostID:      host.ID,
			KeyID:       host.KeyID,
			DisplayName: host.DisplayName,
		}

		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(resp)
	}
}
