package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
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

const defaultAuthTimeout = 5 * time.Second

// AdminWSHandler handles WebSocket connections from the Admin client (/v1/ws/admin).
func AdminWSHandler(rtr *router.Router, reg *registry.Registry, sessionStore store.SessionStore, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return adminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger, nil)
}

func adminWSHandler(
	rtr *router.Router,
	reg *registry.Registry,
	sessionStore store.SessionStore,
	cfg config.Config,
	logger *slog.Logger,
	auditLogger *audit.Logger,
	onAfterAdminAdmission func(sessionID string, conn *wsconn.WSConn),
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if reg.IsDraining() {
			http.Error(w, "Server is draining", http.StatusServiceUnavailable)
			return
		}

		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			InsecureSkipVerify: true,
		})
		if err != nil {
			logger.Warn("admin websocket upgrade failed", slog.String("error", err.Error()))
			return
		}

		conn := wsconn.NewWSConn(ws, wsconn.Config{
			MaxFrameBytes:    cfg.MaxFrameBytes,
			MaxSendQueueSize: cfg.MaxSendQueueSize,
			WriteTimeout:     cfg.HTTPWriteTimeout,
			Logger:           logger,
			RemoteAddr:       r.RemoteAddr,
		})
		var expiryWG sync.WaitGroup
		defer expiryWG.Wait()
		defer func() {
			if conn.IsRevoked() {
				waitTimeout := cfg.HTTPWriteTimeout
				if waitTimeout <= 0 || waitTimeout > 5*time.Second {
					waitTimeout = 5 * time.Second
				}
				select {
				case <-conn.Context().Done():
				case <-time.After(waitTimeout):
				}
			}
			conn.Close(websocket.StatusNormalClosure, "handler_exit")
		}()

		// 1. Authenticate Admin within timeout
		authCtx, authCancel := context.WithTimeout(conn.Context(), defaultAuthTimeout)
		defer authCancel()

		var accessToken string

		// Check handshake headers for dev token if dev mode is enabled
		if cfg.DevAuthMode {
			authHeader := r.Header.Get("Authorization")
			if strings.HasPrefix(authHeader, "Bearer ") {
				accessToken = strings.TrimPrefix(authHeader, "Bearer ")
			} else if devToken := r.Header.Get("X-Dev-Admin-Token"); devToken != "" {
				accessToken = devToken
			}
		}

		// If no header token or header token did not match, read admin.auth frame
		if accessToken == "" || (cfg.DevAuthMode && !auth.IsDevAdminToken(cfg, accessToken)) {
			env, err := conn.ReadEnvelope(authCtx)
			if err != nil {
				if errors.Is(err, protocol.ErrUnsupportedVersion) {
					logger.Warn("admin connection rejected: unsupported protocol version", slog.String("conn_id", conn.ID()))
					auditLogger.Log(audit.Event{
						ActorType:  audit.ActorTypeAdmin,
						ActorID:    conn.ID(),
						Action:     audit.ActionAuthFailure,
						TargetType: "relay",
						TargetID:   "admin_auth",
						Outcome:    "error",
						ErrorCode:  protocol.ErrCodeUnsupportedVersion,
					})
					sendUnsupportedVersionAndClose(conn, "", cfg.HTTPWriteTimeout)
					return
				}
				logger.Debug("failed to read admin.auth envelope", slog.String("conn_id", conn.ID()), slog.String("error_kind", classifyWSError(err)))
				errEnv := protocol.NewErrorEnvelope(protocol.GenerateConnectionID(), "", protocol.ErrCodeUnauthorized, "authentication timeout or invalid frame", false, nil)
				_ = conn.SendEnvelopeSync(authCtx, errEnv)
				return
			}

			if env.Type != protocol.FrameTypeAdminAuth {
				errEnv := protocol.NewErrorEnvelope(env.ID, "", protocol.ErrCodeUnauthorized, "first frame must be admin.auth", false, nil)
				_ = conn.SendEnvelopeSync(authCtx, errEnv)
				return
			}

			var p protocol.AdminAuthPayload
			if err := json.Unmarshal(env.Payload, &p); err != nil {
				errEnv := protocol.NewErrorEnvelope(env.ID, "", protocol.ErrCodeUnauthorized, "invalid admin.auth payload", false, nil)
				_ = conn.SendEnvelopeSync(authCtx, errEnv)
				return
			}
			accessToken = p.AccessToken
			p.AccessToken = ""
		}

		// Verify token and discard raw accessToken immediately; retain only session ID,
		// token family ID, expiry deadline, and peppered token hash for lifecycle control.
		authenticated := false
		isDevSession := false
		adminSessionID := "admin_primary"
		adminSubject := ""
		adminTokenFamilyID := ""
		adminTokenHash := ""
		adminExpiresAt := time.Time{}
		if auth.IsDevAdminToken(cfg, accessToken) {
			authenticated = true
			isDevSession = true
			adminSessionID = auth.DevAdminSubject
			adminSubject = auth.DevAdminSubject
		} else if sess, err := auth.LookupActiveProductionSession(authCtx, sessionStore, cfg, accessToken); err == nil {
			authenticated = true
			adminSessionID = sess.ID
			adminSubject = sess.AdminSubject
			adminTokenFamilyID = sess.TokenFamilyID
			adminTokenHash = sess.TokenHash
			adminExpiresAt = sess.ExpiresAt
			if adminTokenHash == "" {
				adminTokenHash = auth.HashToken(accessToken, cfg.EffectivePepper())
			}
			_ = sessionStore.TouchSession(authCtx, sess.ID, time.Now().UTC())
		}
		accessToken = ""

		if !authenticated {
			logger.Warn("admin authentication failed: invalid credentials", slog.String("conn_id", conn.ID()))
			auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeAdmin,
				ActorID:    conn.ID(),
				Action:     audit.ActionAuthFailure,
				TargetType: "relay",
				TargetID:   "admin_auth",
				Outcome:    "error",
				ErrorCode:  protocol.ErrCodeUnauthorized,
			})
			errEnv := protocol.NewErrorEnvelope(protocol.GenerateConnectionID(), "", protocol.ErrCodeUnauthorized, "invalid admin token", false, nil)
			_ = conn.SendEnvelopeSync(authCtx, errEnv)
			return
		}

		// Authentication successful
		conn.SetRole(protocol.RoleAdmin)
		conn.SetAdminID(adminSessionID)
		conn.SetAccountSubject(adminSubject)
		conn.SetTokenFamilyID(adminTokenFamilyID)

		limits := protocol.NewConnectionLimits(cfg.HeartbeatInterval, cfg.ChallengeTTL, cfg.RPCTimeout)
		authOk := protocol.NewAuthOkEnvelope(
			protocol.GenerateConnectionID(),
			conn.ID(),
			protocol.RoleAdmin,
			"",
			limits,
		)
		authOkBytes, err := protocol.EncodeEnvelope(authOk)
		if err != nil {
			return
		}

		// Register as pending/evictable so concurrent session revocation or shutdown
		// can close this connection, while keeping it invisible to GetAdmins()
		// outbound broadcasts until auth.ok is atomically enqueued into its FIFO.
		reg.RegisterPendingAdmin(conn)
		defer func() {
			reg.UnregisterAdmin(conn)
			rtr.OnAdminDisconnect(conn)
		}()

		if onAfterAdminAdmission != nil {
			onAfterAdminAdmission(adminSessionID, conn)
		}

		expireNowCh := make(chan struct{}, 1)
		evictInvalidated := func(msgID, hostID, message, closeReason string) {
			if conn.IsRevoked() {
				return
			}
			unlock := reg.LockAdminSessionLifecycle(adminSessionID)
			evicted := reg.EvictAdminConn(conn)
			if evicted && rtr != nil {
				rtr.OnAdminDisconnect(conn)
			}
			unlock()
			if evicted {
				sendRevocationErrorAndClose(conn, msgID, hostID, protocol.ErrCodeUnauthorized, message, closeReason, cfg.HTTPWriteTimeout)
			}
		}

		// Re-verify production session and atomically enqueue auth.ok + activate under
		// the per-session lifecycle lock so a concurrent logout/refresh/expiry that
		// committed cannot leave an active WS connection or deliver auth.ok after invalidation.
		var unlockSession func()
		if !isDevSession {
			unlockSession = reg.LockAdminSessionLifecycle(adminSessionID)
			if conn.IsRevoked() {
				unlockSession()
				return
			}
			sess, err := auth.LookupActiveProductionSessionByHash(authCtx, sessionStore, cfg, adminTokenHash)
			if err != nil || sess.ID != adminSessionID {
				unlockSession()
				logger.Warn("admin authentication invalidated before auth.ok", slog.String("conn_id", conn.ID()))
				auditLogger.Log(audit.Event{
					ActorType:  audit.ActorTypeAdmin,
					ActorID:    conn.ID(),
					Action:     audit.ActionAuthFailure,
					TargetType: "relay",
					TargetID:   "admin_auth",
					Outcome:    "error",
					ErrorCode:  protocol.ErrCodeUnauthorized,
				})
				errEnv := protocol.NewErrorEnvelope(protocol.GenerateConnectionID(), "", protocol.ErrCodeUnauthorized, "admin session expired or revoked", false, nil)
				_ = conn.SendEnvelopeSync(authCtx, errEnv)
				return
			}
			adminExpiresAt = sess.ExpiresAt
			conn.SetOnExpired(func() {
				select {
				case expireNowCh <- struct{}{}:
				default:
				}
			})
			conn.SetSessionExpiresAt(adminExpiresAt)
		}
		activated, err := reg.ActivateAdminWithFrame(conn, authOkBytes)
		if unlockSession != nil {
			unlockSession()
		}
		if err != nil || !activated {
			if errors.Is(err, wsconn.ErrBackpressure) {
				conn.CloseWithBackpressure()
			} else if !isDevSession && conn.IsSessionExpired(time.Now().UTC()) && !conn.IsRevoked() {
				errEnv := protocol.NewErrorEnvelope(protocol.GenerateConnectionID(), "", protocol.ErrCodeUnauthorized, "admin session expired or revoked", false, nil)
				_ = conn.SendEnvelopeSync(authCtx, errEnv)
			}
			return
		}

		if !isDevSession {
			expiryWG.Add(1)
			go func(expiresAt time.Time) {
				defer expiryWG.Done()
				waitDur := time.Until(expiresAt)
				if waitDur < 0 {
					waitDur = 0
				}
				timer := time.NewTimer(waitDur)
				defer timer.Stop()
				for {
					select {
					case <-conn.Context().Done():
						return
					case <-expireNowCh:
						now := time.Now().UTC()
						if !now.Before(expiresAt) {
							logger.Warn("admin connection closed: access session expired", slog.String("conn_id", conn.ID()))
							evictInvalidated("", "", "admin session expired", "session_expired")
							return
						}
					case <-timer.C:
						now := time.Now().UTC()
						if now.Before(expiresAt) {
							timer.Reset(expiresAt.Sub(now))
							continue
						}
						logger.Warn("admin connection closed: access session expired", slog.String("conn_id", conn.ID()))
						evictInvalidated("", "", "admin session expired", "session_expired")
						return
					}
				}
			}(adminExpiresAt)
		}

		conn.StartHeartbeat(cfg.HeartbeatInterval, cfg.HeartbeatTimeout)

		auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    conn.ID(),
			Action:     audit.ActionAuthSuccess,
			TargetType: "relay",
			TargetID:   "admin_session",
			Outcome:    "ok",
		})

		// 2. Main Reader Loop
		for {
			env, err := conn.ReadEnvelope(conn.Context())
			if err != nil {
				if errors.Is(err, protocol.ErrUnsupportedVersion) {
					logger.Warn("admin connection closed: unsupported protocol version", slog.String("conn_id", conn.ID()))
					sendUnsupportedVersionAndClose(conn, "", cfg.HTTPWriteTimeout)
					break
				}
				if !errors.Is(err, context.Canceled) && !errors.Is(err, wsconn.ErrClosed) {
					logger.Debug("admin connection read ended", slog.String("conn_id", conn.ID()), slog.String("error_kind", classifyWSError(err)))
				}
				break
			}

			if conn.IsRevoked() {
				break
			}
			if !isDevSession && conn.IsSessionExpired(time.Now().UTC()) {
				logger.Warn("admin connection closed: access session expired", slog.String("conn_id", conn.ID()))
				evictInvalidated(env.ID, env.HostID, "admin session expired", "session_expired")
				break
			}

			if !isDevSession && env.Type != protocol.FrameTypePong && env.Type != protocol.FrameTypeError {
				if sess, err := auth.LookupActiveProductionSessionByHash(conn.Context(), sessionStore, cfg, adminTokenHash); err != nil || sess.ID != adminSessionID {
					if conn.Context().Err() != nil || conn.IsRevoked() {
						break
					}
					logger.Warn("admin connection closed: session expired or revoked", slog.String("conn_id", conn.ID()))
					evictInvalidated(env.ID, env.HostID, "admin session expired or revoked", "session_invalidated")
					break
				}
			}

			if err := rtr.HandleAdminFrame(conn, env); err != nil {
				logger.Debug("error handling admin frame", slog.String("conn_id", conn.ID()), slog.String("frame_type", env.Type), slog.String("error_kind", classifyWSError(err)))
			}
		}
	}
}

// HostWSHandler handles WebSocket connections from FreeBuddy Desktop Host (/v1/ws/host).
func HostWSHandler(rtr *router.Router, reg *registry.Registry, pairingStore store.PairingStore, cfg config.Config, logger *slog.Logger, auditLogger *audit.Logger) http.HandlerFunc {
	return hostWSHandler(rtr, reg, pairingStore, cfg, logger, auditLogger, nil)
}

func hostWSHandler(
	rtr *router.Router,
	reg *registry.Registry,
	pairingStore store.PairingStore,
	cfg config.Config,
	logger *slog.Logger,
	auditLogger *audit.Logger,
	onAfterHostAdmission func(hostID string, conn *wsconn.WSConn),
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if reg.IsDraining() {
			http.Error(w, "Server is draining", http.StatusServiceUnavailable)
			return
		}

		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			InsecureSkipVerify: true,
		})
		if err != nil {
			logger.Warn("host websocket upgrade failed", slog.String("error", err.Error()))
			return
		}

		conn := wsconn.NewWSConn(ws, wsconn.Config{
			MaxFrameBytes:    cfg.MaxFrameBytes,
			MaxSendQueueSize: cfg.MaxSendQueueSize,
			WriteTimeout:     cfg.HTTPWriteTimeout,
			Logger:           logger,
			RemoteAddr:       r.RemoteAddr,
		})
		var expiryWG sync.WaitGroup
		defer expiryWG.Wait()
		defer func() {
			if conn.IsRevoked() {
				waitTimeout := cfg.HTTPWriteTimeout
				if waitTimeout <= 0 || waitTimeout > 5*time.Second {
					waitTimeout = 5 * time.Second
				}
				select {
				case <-conn.Context().Done():
				case <-time.After(waitTimeout):
				}
			}
			conn.Close(websocket.StatusNormalClosure, "handler_exit")
		}()

		authCtx, authCancel := context.WithTimeout(conn.Context(), cfg.ChallengeTTL)
		defer authCancel()

		// The temporary header token is accepted only in explicit DEV mode.
		// A connection without that header must prove a previously claimed key.
		authHeader := r.Header.Get("Authorization")
		var tokenProvided string
		if strings.HasPrefix(authHeader, "Bearer ") {
			tokenProvided = strings.TrimPrefix(authHeader, "Bearer ")
		} else if devToken := r.Header.Get("X-Dev-Host-Token"); devToken != "" {
			tokenProvided = devToken
		}
		var hostID string
		var hostClientVersion string
		var verifiedBindingEpoch int64
		var verifiedKeyID string
		var verifiedPublicKey string
		revokedHost := false
		if tokenProvided != "" && cfg.DevAuthMode && !cfg.WeChatPublicSignIn && tokenProvided == cfg.DevAuthHostToken {
			hostID = cfg.DevAuthHostID
		} else if tokenProvided == "" && pairingStore != nil {
			var challengeBytes [32]byte
			if _, err := rand.Read(challengeBytes[:]); err == nil {
				issued := time.Now().UTC()
				expires := issued.Add(cfg.ChallengeTTL)
				challenge := base64.RawURLEncoding.EncodeToString(challengeBytes[:])
				frame := protocol.NewChallengeEnvelope(protocol.GenerateMessageID(), conn.ID(), challenge, issued.Format(time.RFC3339Nano), expires.Format(time.RFC3339Nano))
				if conn.SendEnvelopeSync(authCtx, frame) == nil {
					response, readErr := conn.ReadEnvelope(authCtx)
					if errors.Is(readErr, protocol.ErrUnsupportedVersion) {
						logger.Warn("host connection rejected: unsupported protocol version", slog.String("conn_id", conn.ID()))
						auditLogger.Log(audit.Event{
							ActorType:  audit.ActorTypeHost,
							ActorID:    conn.ID(),
							Action:     audit.ActionAuthFailure,
							TargetType: "relay",
							TargetID:   "host_auth",
							Outcome:    "error",
							ErrorCode:  protocol.ErrCodeUnsupportedVersion,
						})
						sendUnsupportedVersionAndClose(conn, "", cfg.HTTPWriteTimeout)
						return
					}
					if readErr == nil && response.Type == protocol.FrameTypeHostAuth && time.Now().Before(expires) {
						var proof protocol.HostAuthPayload
						if json.Unmarshal(response.Payload, &proof) == nil && proof.HostID == response.HostID {
							storedHost, lookupErr := pairingStore.GetHost(authCtx, proof.HostID)
							if lookupErr == nil && storedHost.RevokedAt != nil {
								revokedHost = true
							}
							if lookupErr == nil && storedHost.RevokedAt == nil && storedHost.KeyID == proof.KeyID && storedHost.PublicKey == proof.PublicKey {
								canonical := protocol.BuildHostAuthCanonicalPayload(proof.HostID, challenge, conn.ID(), issued.Format(time.RFC3339Nano))
								if valid, verifyErr := protocol.VerifyHostAuthSignature(storedHost.PublicKey, proof.Signature, canonical); verifyErr == nil && valid {
									hostID = proof.HostID
									hostClientVersion = proof.ClientVersion
									verifiedBindingEpoch = storedHost.BindingEpoch
									verifiedKeyID = storedHost.KeyID
									verifiedPublicKey = storedHost.PublicKey
								}
							}
						}
					}
				}
			}
		}
		if hostID == "" {
			if revokedHost {
				errEnv := protocol.NewErrorEnvelope(protocol.GenerateMessageID(), "", protocol.ErrCodeForbidden, "Host is revoked", false, nil)
				_ = conn.SendEnvelopeSync(authCtx, errEnv)
				return
			}
			logger.Warn("host authentication failed", slog.String("conn_id", conn.ID()))
			auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeHost,
				ActorID:    conn.ID(),
				Action:     audit.ActionAuthFailure,
				TargetType: "relay",
				TargetID:   "host_auth",
				Outcome:    "error",
				ErrorCode:  protocol.ErrCodeUnauthorized,
			})
			errEnv := protocol.NewErrorEnvelope(protocol.GenerateMessageID(), "", protocol.ErrCodeUnauthorized, "invalid host credentials", false, nil)
			_ = conn.SendEnvelopeSync(authCtx, errEnv)
			return
		}

		// Enforce stable host identity bound to DevAuthHostID.
		// Refuse mismatched or custom self-reported hostId.
		hdrHostID := r.Header.Get("X-Host-Id")
		queryHostID := r.URL.Query().Get("host_id")
		if (hdrHostID != "" && hdrHostID != hostID) || (queryHostID != "" && queryHostID != hostID) {
			reported := hdrHostID
			if reported == "" {
				reported = queryHostID
			}
			logger.Warn("host authentication failed: mismatched self-reported hostId",
				slog.String("conn_id", conn.ID()),
				slog.String("expected_host_id", hostID),
				slog.String("reported_host_id", reported),
			)
			auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeHost,
				ActorID:    conn.ID(),
				Action:     audit.ActionAuthFailure,
				TargetType: "host",
				TargetID:   reported,
				Outcome:    "error",
				ErrorCode:  protocol.ErrCodeUnauthorized,
			})
			errEnv := protocol.NewErrorEnvelope(protocol.GenerateConnectionID(), reported, protocol.ErrCodeUnauthorized, "mismatched host identity", false, nil)
			_ = conn.SendEnvelopeSync(authCtx, errEnv)
			return
		}

		conn.SetRole(protocol.RoleHost)
		conn.SetHostID(hostID)
		if hasCapabilityToken(r.Header.Get("X-FreeBuddy-Capabilities"), "att1") || strings.Contains(hostClientVersion, "+att1") {
			conn.SetSupportsAttachments(true)
		}
		// Linearize host admission against concurrent HostRevokeHandler eviction and
		// PairingClaimHandler re-binding: verify inside the lock that the host is
		// still active AND still on the exact binding epoch/key that verified the
		// challenge signature, so an old handshake cannot obtain auth.ok or replace
		// a new binding's connection after revoke + re-bind (even with the same key).
		// Also invalidate and close any replaced connection inside the same critical
		// section so revoke/rebind cannot observe the new entry while the old socket
		// is still open, and a later auth.ok send failure cannot leak the old socket.
		unlockHost := reg.LockHostLifecycle(hostID)
		if tokenProvided == "" {
			currentHost, err := pairingStore.GetHost(authCtx, hostID)
			if err != nil {
				unlockHost()
				if errors.Is(err, store.ErrHostNotFound) {
					_ = conn.SendEnvelopeSync(authCtx, protocol.NewErrorEnvelope(protocol.GenerateMessageID(), hostID, protocol.ErrCodeForbidden, "Host is revoked", false, nil))
					return
				}
				_ = conn.SendEnvelopeSync(authCtx, protocol.NewErrorEnvelope(protocol.GenerateMessageID(), hostID, protocol.ErrCodeInternalError, "host status unavailable", true, nil))
				return
			}
			if currentHost.RevokedAt != nil || (cfg.WeChatPublicSignIn && currentHost.OwnerSubject == "") ||
				currentHost.BindingEpoch != verifiedBindingEpoch ||
				currentHost.KeyID != verifiedKeyID ||
				currentHost.PublicKey != verifiedPublicKey {
				unlockHost()
				_ = conn.SendEnvelopeSync(authCtx, protocol.NewErrorEnvelope(protocol.GenerateMessageID(), hostID, protocol.ErrCodeForbidden, "Host is revoked", false, nil))
				return
			}
			conn.SetBindingEpoch(verifiedBindingEpoch)
			conn.SetAccountSubject(currentHost.OwnerSubject)
		}
		// Register as pending/evictable inside the lifecycle lock and deterministically
		// close any replaced connection, while keeping the new connection invisible
		// to GetHost/IsHostOnline/routing until auth.ok is enqueued into its FIFO.
		oldConn := reg.RegisterPendingHost(hostID, conn)
		if oldConn != nil {
			oldConn.DisableSend()
			oldConn.Close(websocket.StatusPolicyViolation, "replaced_by_new_connection")
		}
		unlockHost()
		defer func() {
			reg.UnregisterHost(hostID, conn)
			rtr.OnHostDisconnect(hostID, conn)
		}()

		if onAfterHostAdmission != nil {
			onAfterHostAdmission(hostID, conn)
		}

		limits := protocol.NewConnectionLimits(cfg.HeartbeatInterval, cfg.ChallengeTTL, cfg.RPCTimeout)

		authOk := protocol.NewAuthOkEnvelope(
			protocol.GenerateConnectionID(),
			conn.ID(),
			protocol.RoleHost,
			hostID,
			limits,
		)
		authOkBytes, err := protocol.EncodeEnvelope(authOk)
		if err != nil {
			return
		}
		// Serialize activation with HostRevokeHandler's SQLite commit + EvictHost
		// section so a pending connection can never enqueue auth.ok or become
		// active after RevokeHost commits, while keeping frame encoding and any
		// backpressure socket close outside both LockHostLifecycle and r.mu.
		unlockActivate := reg.LockHostLifecycle(hostID)
		activated, err := reg.ActivateHostWithFrame(hostID, conn, authOkBytes)
		unlockActivate()
		if err != nil || !activated {
			if errors.Is(err, wsconn.ErrBackpressure) {
				conn.CloseWithBackpressure()
			}
			return
		}

		conn.StartHeartbeat(cfg.HeartbeatInterval, cfg.HeartbeatTimeout)

		auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeHost,
			ActorID:    conn.ID(),
			Action:     audit.ActionAuthSuccess,
			TargetType: "host",
			TargetID:   hostID,
			Outcome:    "ok",
		})

		// Main Reader Loop
		for {
			env, err := conn.ReadEnvelope(conn.Context())
			if err != nil {
				if errors.Is(err, protocol.ErrUnsupportedVersion) {
					logger.Warn("host connection closed: unsupported protocol version", slog.String("host_id", hostID), slog.String("conn_id", conn.ID()))
					sendHostUnsupportedVersionAndClose(rtr, reg, conn, hostID, cfg.HTTPWriteTimeout)
					break
				}
				if !errors.Is(err, context.Canceled) && !errors.Is(err, wsconn.ErrClosed) {
					logger.Debug("host connection read ended", slog.String("host_id", hostID), slog.String("conn_id", conn.ID()), slog.String("error_kind", classifyWSError(err)))
				}
				break
			}

			if err := rtr.HandleHostFrame(conn, env); err != nil {
				logger.Debug("error handling host frame", slog.String("host_id", hostID), slog.String("conn_id", conn.ID()), slog.String("frame_type", env.Type), slog.String("error_kind", classifyWSError(err)))
			}
		}
	}
}

func sendHostUnsupportedVersionAndClose(rtr *router.Router, reg *registry.Registry, conn *wsconn.WSConn, hostID string, writeTimeout time.Duration) {
	if conn.IsRevoked() {
		// EvictHost already marked this connection revoked under LockHostLifecycle;
		// preserve suppressed-terminal tracking without blocking on post-evict barriers.
		sendUnsupportedVersionAndClose(conn, hostID, writeTimeout)
		return
	}
	if reg != nil && hostID != "" {
		unlockHost := reg.LockHostLifecycle(hostID)
		defer unlockHost()
		if conn.IsRevoked() {
			sendUnsupportedVersionAndClose(conn, hostID, writeTimeout)
			return
		}
		// Revocation has not claimed terminal state on this connection; make it
		// unavailable for business sends, registry queries, and pending RPCs before
		// letting the client observe the unsupported_version terminal frame/close.
		conn.DisableSend()
		reg.UnregisterHost(hostID, conn)
		if rtr != nil {
			rtr.OnHostDisconnect(hostID, conn)
		}
	} else if rtr != nil && hostID != "" {
		conn.DisableSend()
		rtr.OnHostDisconnect(hostID, conn)
	}
	sendUnsupportedVersionAndClose(conn, hostID, writeTimeout)
}

func sendUnsupportedVersionAndClose(conn *wsconn.WSConn, hostID string, writeTimeout time.Duration) {
	sendTerminalErrorAndClose(conn, "", hostID, protocol.ErrCodeUnsupportedVersion, "unsupported protocol version", "unsupported_version", writeTimeout)
}

func classifyWSError(err error) string {
	switch {
	case err == nil:
		return "none"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, wsconn.ErrClosed):
		return "conn_closed"
	case errors.Is(err, wsconn.ErrBackpressure):
		return "backpressure"
	case errors.Is(err, protocol.ErrUnsupportedVersion):
		return "unsupported_version"
	case websocket.CloseStatus(err) != -1:
		return "ws_close"
	default:
		return "frame_or_io_error"
	}
}

func boundedCloseTimeout(writeTimeout time.Duration) time.Duration {
	if writeTimeout <= 0 || writeTimeout > defaultAuthTimeout {
		return defaultAuthTimeout
	}
	return writeTimeout
}

func hasCapabilityToken(headerValue, token string) bool {
	for _, part := range strings.Split(headerValue, ",") {
		for _, item := range strings.Fields(part) {
			if item == token {
				return true
			}
		}
	}
	return false
}

func sendTerminalErrorAndClose(conn *wsconn.WSConn, msgID, hostID, errCode, message, closeReason string, writeTimeout time.Duration) {
	writeTimeout = boundedCloseTimeout(writeTimeout)
	if msgID == "" {
		msgID = protocol.GenerateMessageID()
	}
	sendCtx, cancel := context.WithTimeout(conn.Context(), writeTimeout)
	defer cancel()
	conn.SendTerminalEnvelopeAndClose(
		sendCtx,
		protocol.NewErrorEnvelope(
			msgID,
			hostID,
			errCode,
			message,
			false,
			nil,
		),
		websocket.StatusPolicyViolation,
		closeReason,
	)
}

func sendRevocationErrorAndClose(conn *wsconn.WSConn, msgID, hostID, errCode, message, closeReason string, writeTimeout time.Duration) {
	writeTimeout = boundedCloseTimeout(writeTimeout)
	if msgID == "" {
		msgID = protocol.GenerateMessageID()
	}
	sendCtx, cancel := context.WithTimeout(context.Background(), writeTimeout)
	defer cancel()
	conn.SendRevocationAndClose(
		sendCtx,
		protocol.NewErrorEnvelope(
			msgID,
			hostID,
			errCode,
			message,
			false,
			nil,
		),
		websocket.StatusPolicyViolation,
		closeReason,
	)
}
