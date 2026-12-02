package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"strings"

	"github.com/coder/websocket"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/registry"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/router"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/wsconn"
)

// writeStructuredError writes a structured JSON error response conforming to protocol/remote/v1 errors.json.
func writeStructuredError(w http.ResponseWriter, httpStatus int, code string, msg string, retryable bool) {
	writeJSONAndFlush(w, httpStatus, protocol.StructuredError{
		Code:      code,
		Message:   msg,
		Retryable: retryable,
	}, false)
}

func writeJSONAndFlush(w http.ResponseWriter, httpStatus int, body any, flush bool) {
	raw, err := json.Marshal(body)
	if err != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(httpStatus)
		return
	}
	raw = append(raw, '\n')
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.WriteHeader(httpStatus)
	_, _ = w.Write(raw)
	if flush {
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
	}
}

func checkContentTypeJSON(r *http.Request) bool {
	ct := r.Header.Get("Content-Type")
	if ct == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(ct)
	return err == nil && mediaType == "application/json"
}

// WeChatAuthHandler handles POST /v1/auth/wechat.
func WeChatAuthHandler(authService *auth.Service, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed: must be POST", false)
			return
		}

		if !checkContentTypeJSON(r) {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "Content-Type must be application/json", false)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)

		var req protocol.WeChatAuthRequest
		if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid json body or unknown fields", false)
			return
		}

		if err := req.Validate(); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, err.Error(), false)
			return
		}

		resp, err := authService.AuthenticateWeChat(r.Context(), &req, r.RemoteAddr)
		if err != nil {
			if errors.Is(err, auth.ErrForbidden) {
				writeStructuredError(w, http.StatusForbidden, protocol.ErrCodeForbidden, "admin authentication forbidden", false)
				return
			}
			if errors.Is(err, auth.ErrInternal) {
				writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "wechat upstream service error", true)
				return
			}
			if errors.Is(err, auth.ErrUnauthorized) {
				writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "wechat authentication failed", false)
				return
			}
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "internal server error", true)
			return
		}

		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(resp)
	}
}

// RefreshAuthHandler handles POST /v1/auth/refresh without WS registry eviction.
func RefreshAuthHandler(authService *auth.Service, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return RefreshAuthHandlerWithLifecycle(authService, nil, nil, cfg, logger, auditLogger)
}

// RefreshAuthHandlerWithLifecycle handles POST /v1/auth/refresh and evicts active/pending
// admin WebSocket connections for the replaced session on success or the confirmed-revoked
// token family on refresh replay.
func RefreshAuthHandlerWithLifecycle(authService *auth.Service, reg *registry.Registry, rtr *router.Router, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed: must be POST", false)
			return
		}

		if !checkContentTypeJSON(r) {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "Content-Type must be application/json", false)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)

		var req protocol.RefreshRequest
		if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid json body or unknown fields", false)
			return
		}

		if err := req.Validate(); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, err.Error(), false)
			return
		}

		var evictedReplacedConns []*wsconn.WSConn
		var evictedReplayConns []*wsconn.WSConn
		var hooks *auth.RefreshLifecycleHooks
		if reg != nil {
			hooks = &auth.RefreshLifecycleHooks{
				LockSession:           reg.LockAdminSessionLifecycle,
				ExtraFamilySessionIDs: reg.AdminSessionIDsForFamily,
				OnRotated: func(replacedSessionID string) {
					conns := reg.EvictAdminSession(replacedSessionID)
					if rtr != nil {
						for _, c := range conns {
							rtr.OnAdminDisconnect(c)
						}
					}
					evictedReplacedConns = conns
				},
				OnReplayRevoked: func(familyID string, revokedSessionIDs []string) {
					for _, sid := range revokedSessionIDs {
						if sid == "" {
							continue
						}
						conns := reg.EvictAdminSession(sid)
						if rtr != nil {
							for _, c := range conns {
								rtr.OnAdminDisconnect(c)
							}
						}
						evictedReplayConns = append(evictedReplayConns, conns...)
					}
					for _, c := range reg.EvictAdminFamily(familyID) {
						if rtr != nil {
							rtr.OnAdminDisconnect(c)
						}
						evictedReplayConns = append(evictedReplayConns, c)
					}
				},
			}
		}

		resp, err := authService.RefreshTokenWithLifecycle(r.Context(), &req, r.RemoteAddr, hooks)
		if err != nil {
			if errors.Is(err, auth.ErrInternal) {
				writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "token refresh failed", true)
				return
			}
			writeJSONAndFlush(w, http.StatusUnauthorized, protocol.StructuredError{
				Code:      protocol.ErrCodeUnauthorized,
				Message:   "invalid or expired refresh token",
				Retryable: false,
			}, len(evictedReplayConns) > 0)
			for _, conn := range evictedReplayConns {
				sendRevocationErrorAndClose(conn, "", "", protocol.ErrCodeUnauthorized, "admin session revoked", "session_revoked", cfg.HTTPWriteTimeout)
			}
			return
		}

		// Flush HTTP 200 with the rotated credentials before closing the replaced WS
		// with normal closure so the client reconnects with the new access token
		// without triggering an extra refresh cycle.
		writeJSONAndFlush(w, http.StatusOK, resp, len(evictedReplacedConns) > 0)
		if len(evictedReplacedConns) > 0 {
			timeout := boundedCloseTimeout(cfg.HTTPWriteTimeout)
			for _, conn := range evictedReplacedConns {
				sendCtx, cancel := context.WithTimeout(context.Background(), timeout)
				conn.SendRevocationAndClose(sendCtx, nil, websocket.StatusNormalClosure, "session_refreshed")
				cancel()
			}
		}
	}
}

// LogoutHandler handles POST /v1/sessions/logout.
func LogoutHandler(authService *auth.Service, reg *registry.Registry, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return LogoutHandlerWithRouter(authService, reg, nil, cfg, logger, auditLogger)
}

// LogoutHandlerWithRouter handles POST /v1/sessions/logout and clears any pending RPCs
// for evicted admin connections.
func LogoutHandlerWithRouter(authService *auth.Service, reg *registry.Registry, rtr *router.Router, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed: must be POST", false)
			return
		}

		authHeader := r.Header.Get("Authorization")
		if !strings.HasPrefix(authHeader, "Bearer ") {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "missing or invalid authorization header", false)
			return
		}
		token := strings.TrimPrefix(authHeader, "Bearer ")
		if err := protocol.ValidateOpaqueToken(token); err != nil {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid access token", false)
			return
		}

		// Strictly validate body: if present and non-empty, must match empty object {}
		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)
		var bodyBytes [1]byte
		n, _ := io.ReadFull(r.Body, bodyBytes[:])
		if n > 0 {
			var req protocol.LogoutRequest
			combined := io.MultiReader(strings.NewReader(string(bodyBytes[:n])), r.Body)
			if err := protocol.DecodeHTTPJSONBody(combined, &req); err != nil {
				writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid json body or unknown fields", false)
				return
			}
		}

		var lockFn func(string) func()
		var afterRevokeFn func(string)
		var evictedConns []*wsconn.WSConn
		if reg != nil {
			lockFn = reg.LockAdminSessionLifecycle
			afterRevokeFn = func(sessionID string) {
				evictedConns = reg.EvictAdminSession(sessionID)
				if rtr != nil {
					for _, conn := range evictedConns {
						rtr.OnAdminDisconnect(conn)
					}
				}
			}
		}
		_, err := authService.LogoutWithLifecycle(r.Context(), token, r.RemoteAddr, lockFn, afterRevokeFn)
		if err != nil {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid or already revoked session", false)
			return
		}

		raw := []byte("{}\n")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(raw)
		if len(evictedConns) > 0 {
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			timeout := boundedCloseTimeout(cfg.HTTPWriteTimeout)
			for _, conn := range evictedConns {
				sendCtx, cancel := context.WithTimeout(context.Background(), timeout)
				conn.SendRevocationAndClose(sendCtx, nil, websocket.StatusNormalClosure, "logout")
				cancel()
			}
		}
	}
}
