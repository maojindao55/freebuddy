package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/registry"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/wsconn"
)

const maxPendingRPCs = 10000

// PendingRPC tracks an in-flight RPC request awaiting host response.
type PendingRPC struct {
	RequestID    string
	Method       string
	AdminConn    *wsconn.WSConn
	HostID       string
	HostConn     *wsconn.WSConn
	BindingEpoch int64
	Deadline     time.Time
	CreatedAt    time.Time
	Timer        *time.Timer
	OnComplete   func(resp *protocol.RpcResponsePayload, errPayload *protocol.StructuredError)
}

// Router handles message routing between Admin and Host connections and manages RPC correlation.
type Router struct {
	cfg         config.Config
	registry    *registry.Registry
	logger      *slog.Logger
	auditLogger *audit.Logger
	hostStore   store.PairingStore

	pendingMu sync.Mutex
	pending   map[string]*PendingRPC
	afterFunc func(time.Duration, func()) *time.Timer
}

// SetHostStore enables persistent revoked-host checks on admin routing.
func (r *Router) SetHostStore(hostStore store.PairingStore) { r.hostStore = hostStore }

// New creates a new message Router.
func New(cfg config.Config, reg *registry.Registry, logger *slog.Logger, auditLogger *audit.Logger) *Router {
	if logger == nil {
		logger = slog.Default()
	}
	if auditLogger == nil {
		auditLogger = audit.NewLogger(logger)
	}

	return &Router{
		cfg:         cfg,
		registry:    reg,
		logger:      logger,
		auditLogger: auditLogger,
		pending:     make(map[string]*PendingRPC),
		afterFunc:   time.AfterFunc,
	}
}

// HandleAdminFrame handles incoming protocol frames from an authenticated Admin connection.
func (r *Router) HandleAdminFrame(conn *wsconn.WSConn, env *protocol.Envelope) error {
	if env == nil {
		return errors.New("nil envelope")
	}

	if conn != nil && (conn.IsRevoked() || conn.IsSessionExpired(time.Now().UTC())) {
		if conn.IsSessionExpired(time.Now().UTC()) {
			conn.TriggerExpired()
		}
		return wsconn.ErrClosed
	}

	if conn == nil || conn.Role() != protocol.RoleAdmin {
		r.logger.Warn("unauthenticated connection attempted to send admin frame",
			slog.String("conn_id", func() string {
				if conn != nil {
					return conn.ID()
				}
				return ""
			}()),
		)
		if conn != nil {
			errEnv := protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeUnauthorized, "connection is not an authenticated admin", false, nil)
			_ = conn.SendEnvelope(errEnv)
		}
		return errors.New("unauthenticated admin connection")
	}

	switch env.Type {
	case protocol.FrameTypePing:
		var p protocol.PingPayload
		if len(env.Payload) > 0 {
			_ = json.Unmarshal(env.Payload, &p)
		}
		pong := protocol.NewPongEnvelope(protocol.GenerateConnectionID(), p.Nonce)
		return conn.SendEnvelope(pong)

	case protocol.FrameTypePong:
		return nil

	case protocol.FrameTypeRpcRequest:
		return r.handleAdminRpcRequest(conn, env)

	case protocol.FrameTypeResume:
		return r.handleAdminResume(conn, env)

	case protocol.FrameTypeError:
		r.logger.Info("admin reported protocol error", slog.String("conn_id", conn.ID()))
		return nil

	default:
		errEnv := protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeInvalidRequest, fmt.Sprintf("unexpected frame type %q from admin", env.Type), false, nil)
		_ = conn.SendEnvelope(errEnv)
		return fmt.Errorf("unexpected frame type %q from admin", env.Type)
	}
}

func (r *Router) adminHostState(conn *wsconn.WSConn, hostID string) (allowed, revoked bool, err error) {
	if r.hostStore == nil {
		return !r.cfg.WeChatPublicSignIn, false, nil
	}
	host, err := r.hostStore.GetHost(conn.Context(), hostID)
	if errors.Is(err, store.ErrHostNotFound) {
		return !r.cfg.WeChatPublicSignIn, false, nil
	}
	if err != nil {
		return false, false, err
	}
	return auth.CanAccessHost(r.cfg, conn.AccountSubject(), host.OwnerSubject), host.RevokedAt != nil, nil
}

func (r *Router) handleAdminRpcRequest(conn *wsconn.WSConn, env *protocol.Envelope) error {
	// 1. Validate target host ID
	if env.HostID == "" {
		errEnv := protocol.NewErrorEnvelope(env.ID, "", protocol.ErrCodeInvalidRequest, "rpc.request missing hostId", false, nil)
		_ = conn.SendEnvelope(errEnv)
		return nil
	}

	// 2. Check request expiration
	if env.ExpiresAt != "" {
		expiresAt, err := time.Parse(time.RFC3339Nano, env.ExpiresAt)
		if err == nil && time.Now().UTC().After(expiresAt) {
			r.logger.Debug("admin rpc request expired before routing",
				slog.String("request_id", env.ID),
				slog.String("host_id", env.HostID),
			)
			errEnv := protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeRequestExpired, "request expired", false, nil)
			_ = conn.SendEnvelope(errEnv)
			return nil
		}
	}

	// Revocation is authoritative in SQLite, including after a Relay restart.
	if allowed, revoked, err := r.adminHostState(conn, env.HostID); err != nil {
		_ = conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeInternalError, "host status unavailable", true, nil))
		return nil
	} else if !allowed {
		return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeNotFound, "host not found", false, nil))
	} else if revoked {
		_ = conn.SendEnvelope(newHostRevokedRpcResponse(env.ID, env.HostID))
		return nil
	}
	// 3. Check if target host is online
	hostConn, online := r.registry.GetHost(env.HostID)
	if !online {
		if revoked, err := r.isHostRevoked(conn.Context(), env.HostID); err != nil {
			_ = conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeInternalError, "host status unavailable", true, nil))
			return nil
		} else if revoked {
			_ = conn.SendEnvelope(newHostRevokedRpcResponse(env.ID, env.HostID))
			return nil
		}
		r.logger.Debug("target host is offline for rpc request",
			slog.String("request_id", env.ID),
			slog.String("host_id", env.HostID),
		)
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    conn.ID(),
			Action:     audit.ActionRpcRejected,
			TargetType: "host",
			TargetID:   env.HostID,
			Outcome:    "error",
			RequestID:  env.ID,
			ErrorCode:  protocol.ErrCodeHostOffline,
		})
		errEnv := protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeHostOffline, "target host is offline", true, nil)
		_ = conn.SendEnvelope(errEnv)
		return nil
	}
	if !auth.CanAccessHost(r.cfg, conn.AccountSubject(), hostConn.AccountSubject()) {
		return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeNotFound, "host not found", false, nil))
	}

	var req protocol.RpcRequestPayload
	if err := json.Unmarshal(env.Payload, &req); err != nil {
		return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeInvalidRequest, "invalid RPC request", false, nil))
	}
	if req.Method == "attachment.transfer" {
		return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeMethodNotAllowed, "attachment.transfer is reserved for Relay transfer coordination", false, nil))
	}
	if req.Method == "conversation.send" || req.Method == "scheduledSend.set" {
		var sendParams struct {
			AttachmentIDs []string `json:"attachmentIds"`
		}
		if json.Unmarshal(req.Params, &sendParams) == nil && len(sendParams.AttachmentIDs) > 0 && !hostConn.SupportsAttachments() {
			return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeMethodNotAllowed, "this host does not support remote attachments", false, nil))
		}
	}
	if gate, gated := versionGatedMethods[req.Method]; gated {
		version := hostConn.HostAppVersion()
		if version == "" {
			return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeConflict, "host status has not been received yet", true, nil))
		}
		if !hostAppVersionAtLeast(version, gate.minVersion) {
			return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeMethodNotAllowed, gate.unsupportedMessage, false, nil))
		}
	}

	// 4. Calculate RPC deadline
	deadline := time.Now().Add(r.cfg.RPCTimeout)
	if env.ExpiresAt != "" {
		if exp, err := time.Parse(time.RFC3339Nano, env.ExpiresAt); err == nil && exp.Before(deadline) {
			deadline = exp
		}
	}

	timeoutDuration := time.Until(deadline)
	if timeoutDuration <= 0 {
		errEnv := protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeRequestExpired, "request expired", false, nil)
		_ = conn.SendEnvelope(errEnv)
		return nil
	}

	// 5. Register in bounded pending RPC map
	r.pendingMu.Lock()
	if len(r.pending) >= maxPendingRPCs {
		r.pendingMu.Unlock()
		r.logger.Warn("pending rpc capacity reached, dropping request", slog.String("request_id", env.ID))
		errEnv := protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeBackpressure, "relay rpc capacity exceeded", true, nil)
		_ = conn.SendEnvelope(errEnv)
		return nil
	}

	reqID := env.ID
	if _, exists := r.pending[reqID]; exists {
		r.pendingMu.Unlock()
		r.logger.Warn("duplicate active request ID rejected", slog.String("request_id", reqID))
		errEnv := protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeDuplicateRequest, "duplicate active request ID", false, nil)
		_ = conn.SendEnvelope(errEnv)
		return nil
	}

	pRPC := &PendingRPC{
		RequestID:    reqID,
		Method:       req.Method,
		AdminConn:    conn,
		HostID:       env.HostID,
		HostConn:     hostConn,
		BindingEpoch: hostConn.BindingEpoch(),
		Deadline:     deadline,
		CreatedAt:    time.Now(),
	}

	afterFn := r.afterFunc
	if afterFn == nil {
		afterFn = time.AfterFunc
	}
	pRPC.Timer = afterFn(timeoutDuration, func() {
		r.handleRPCTimeout(reqID, pRPC)
	})

	r.pending[reqID] = pRPC
	r.pendingMu.Unlock()

	// Re-check binding validity after pending registration so concurrent revoke
	// or revoke+rebind either fails here or is cleaned up by OnHostRevoked /
	// completeClaimedPending without forwarding to an old connection or ever
	// returning host_offline.
	if invalidated, err := r.isBindingInvalidated(conn.Context(), env.HostID, pRPC.BindingEpoch); invalidated || err != nil {
		if claimed, ok := r.claimPending(reqID, pRPC); ok {
			if err != nil {
				_ = conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeInternalError, "host status unavailable", true, nil))
			} else {
				r.failPendingAsRevoked(claimed)
			}
		}
		return nil
	}

	if conn.IsRevoked() || conn.IsSessionExpired(time.Now().UTC()) {
		if conn.IsSessionExpired(time.Now().UTC()) {
			conn.TriggerExpired()
		}
		_, _ = r.claimPending(reqID, pRPC)
		return nil
	}

	// 6. Forward envelope to host connection
	if err := hostConn.SendEnvelope(env); err != nil {
		claimed, ok := r.claimPending(reqID, pRPC)
		if !ok {
			return nil
		}
		r.completeClaimedPending(claimed, func(p *PendingRPC) {
			r.logger.Warn("failed to forward rpc request to host",
				slog.String("request_id", env.ID),
				slog.String("host_id", env.HostID),
				slog.String("error", err.Error()),
			)
			notifyPendingError(p, env.ID, env.HostID, protocol.ErrCodeHostOffline, "failed to send rpc to host", true)
		})
		return nil
	}

	r.auditLogger.Log(audit.Event{
		ActorType:  audit.ActorTypeAdmin,
		ActorID:    conn.ID(),
		Action:     audit.ActionRpcForwarded,
		TargetType: "host",
		TargetID:   env.HostID,
		Outcome:    "ok",
		RequestID:  env.ID,
	})

	return nil
}

func (r *Router) handleAdminResume(conn *wsconn.WSConn, env *protocol.Envelope) error {
	if env.HostID == "" {
		errEnv := protocol.NewErrorEnvelope(env.ID, "", protocol.ErrCodeInvalidRequest, "resume missing hostId", false, nil)
		_ = conn.SendEnvelope(errEnv)
		return nil
	}

	if allowed, revoked, err := r.adminHostState(conn, env.HostID); err != nil {
		return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeInternalError, "host status unavailable", true, nil))
	} else if !allowed || revoked {
		return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeNotFound, "host not found", false, nil))
	}

	hostConn, online := r.registry.GetHost(env.HostID)
	if !online {
		if revoked, err := r.isHostRevoked(conn.Context(), env.HostID); err != nil {
			_ = conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeInternalError, "host status unavailable", true, nil))
			return nil
		} else if revoked {
			_ = conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeNotFound, "Host is revoked", false, nil))
			return nil
		}
		errEnv := protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeHostOffline, "target host is offline", true, nil)
		_ = conn.SendEnvelope(errEnv)
		return nil
	}
	if !auth.CanAccessHost(r.cfg, conn.AccountSubject(), hostConn.AccountSubject()) {
		return conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeNotFound, "host not found", false, nil))
	}

	bindingEpoch := hostConn.BindingEpoch()
	if invalidated, err := r.isBindingInvalidated(conn.Context(), env.HostID, bindingEpoch); err != nil {
		_ = conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeInternalError, "host status unavailable", true, nil))
		return nil
	} else if invalidated {
		_ = conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeNotFound, "Host is revoked", false, nil))
		return nil
	}

	if conn.IsRevoked() || conn.IsSessionExpired(time.Now().UTC()) {
		if conn.IsSessionExpired(time.Now().UTC()) {
			conn.TriggerExpired()
		}
		return nil
	}

	if err := hostConn.SendEnvelope(env); err != nil {
		if invalidated, checkErr := r.isBindingInvalidated(conn.Context(), env.HostID, bindingEpoch); checkErr != nil {
			_ = conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeInternalError, "host status unavailable", true, nil))
			return nil
		} else if invalidated {
			_ = conn.SendEnvelope(protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeNotFound, "Host is revoked", false, nil))
			return nil
		}
		errEnv := protocol.NewErrorEnvelope(env.ID, env.HostID, protocol.ErrCodeHostOffline, "failed to send resume to host", true, nil)
		_ = conn.SendEnvelope(errEnv)
		return nil
	}

	return nil
}

// HandleHostFrame handles incoming protocol frames from an authenticated Host connection.
func (r *Router) HandleHostFrame(conn *wsconn.WSConn, env *protocol.Envelope) error {
	if env == nil {
		return errors.New("nil envelope")
	}

	// 1. Connection authentication invariant: connection must be an authenticated host
	if conn == nil || conn.Role() != protocol.RoleHost || conn.HostID() == "" {
		r.logger.Warn("unauthenticated connection attempted to send host frame",
			slog.String("conn_id", func() string {
				if conn != nil {
					return conn.ID()
				}
				return ""
			}()),
		)
		if conn != nil {
			errEnv := protocol.NewErrorEnvelope(env.ID, "", protocol.ErrCodeUnauthorized, "connection is not an authenticated host", false, nil)
			_ = conn.SendEnvelope(errEnv)
		}
		return errors.New("unauthenticated host connection")
	}

	// 2. Identity anti-spoofing invariant: if envelope specifies a hostId, it MUST match the bound hostId
	if env.HostID != "" && env.HostID != conn.HostID() {
		r.logger.Warn("host attempted to send frame with spoofed hostId",
			slog.String("bound_host_id", conn.HostID()),
			slog.String("envelope_host_id", env.HostID),
			slog.String("frame_type", env.Type),
		)
		errEnv := protocol.NewErrorEnvelope(env.ID, conn.HostID(), protocol.ErrCodeForbidden, "hostId in envelope does not match authenticated host", false, nil)
		_ = conn.SendEnvelope(errEnv)
		return errors.New("hostId in envelope does not match authenticated host")
	}

	// 3. Schema conformity invariant: ping and pong frames must NOT carry hostId per protocol/remote/v1
	if (env.Type == protocol.FrameTypePing || env.Type == protocol.FrameTypePong) && env.HostID != "" {
		r.logger.Warn("host attempted to send ping/pong frame with prohibited hostId",
			slog.String("bound_host_id", conn.HostID()),
			slog.String("envelope_host_id", env.HostID),
			slog.String("frame_type", env.Type),
		)
		errEnv := protocol.NewErrorEnvelope(env.ID, conn.HostID(), protocol.ErrCodeInvalidRequest, "hostId is not permitted on ping/pong frame", false, nil)
		_ = conn.SendEnvelope(errEnv)
		return errors.New("hostId is not permitted on ping/pong frame")
	}

	// 4. Host-bound frame invariant: rpc.response, event, and snapshot MUST carry matching hostId
	switch env.Type {
	case protocol.FrameTypeRpcResponse, protocol.FrameTypeEvent, protocol.FrameTypeSnapshot:
		if env.HostID != conn.HostID() {
			r.logger.Warn("host-bound frame missing or mismatched hostId",
				slog.String("bound_host_id", conn.HostID()),
				slog.String("envelope_host_id", env.HostID),
				slog.String("frame_type", env.Type),
			)
			errEnv := protocol.NewErrorEnvelope(env.ID, conn.HostID(), protocol.ErrCodeForbidden, "hostId in envelope does not match authenticated host", false, nil)
			_ = conn.SendEnvelope(errEnv)
			return errors.New("hostId in envelope does not match authenticated host")
		}
	}

	// 5. Invariant: verify connection is the active host in registry.
	// Stale/replaced host connection frames must be safely discarded.
	curHost, online := r.registry.GetHost(conn.HostID())
	if !online || curHost != conn {
		r.logger.Debug("stale or unregistered host frame safely discarded",
			slog.String("host_id", conn.HostID()),
			slog.String("conn_id", conn.ID()),
			slog.String("frame_type", env.Type),
		)
		return nil
	}

	switch env.Type {
	case protocol.FrameTypePing:
		var p protocol.PingPayload
		if len(env.Payload) > 0 {
			_ = json.Unmarshal(env.Payload, &p)
		}
		pong := protocol.NewPongEnvelope(protocol.GenerateConnectionID(), p.Nonce)
		return conn.SendEnvelope(pong)

	case protocol.FrameTypePong:
		return nil

	case protocol.FrameTypeRpcResponse:
		return r.handleHostRpcResponse(conn, env)

	case protocol.FrameTypeEvent:
		return r.handleHostEvent(conn, env)

	case protocol.FrameTypeSnapshot:
		return r.handleHostSnapshot(conn, env)

	case protocol.FrameTypeError:
		return r.handleHostError(conn, env)

	default:
		errEnv := protocol.NewErrorEnvelope(env.ID, conn.HostID(), protocol.ErrCodeInvalidRequest, fmt.Sprintf("unexpected frame type %q from host", env.Type), false, nil)
		_ = conn.SendEnvelope(errEnv)
		return fmt.Errorf("unexpected frame type %q from host", env.Type)
	}
}

func (r *Router) handleHostRpcResponse(conn *wsconn.WSConn, env *protocol.Envelope) error {
	curHost, online := r.registry.GetHost(conn.HostID())
	if !online || curHost != conn {
		r.logger.Debug("stale host rpc.response discarded",
			slog.String("host_id", conn.HostID()),
			slog.String("conn_id", conn.ID()),
		)
		return nil
	}

	var resp protocol.RpcResponsePayload
	if err := json.Unmarshal(env.Payload, &resp); err != nil {
		return fmt.Errorf("failed to unmarshal rpc.response payload: %w", err)
	}

	pRPC, found := r.claimPendingForHost(resp.RequestID, conn.HostID(), conn)
	if !found {
		r.logger.Debug("unmatched, late, or wrong-host rpc.response from host dropped",
			slog.String("request_id", resp.RequestID),
			slog.String("host_id", conn.HostID()),
			slog.String("conn_id", conn.ID()),
		)
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeHost,
			ActorID:    conn.ID(),
			Action:     audit.ActionUnmatchedResponse,
			TargetType: "relay",
			TargetID:   "pending_rpc",
			Outcome:    "error",
			RequestID:  resp.RequestID,
			ErrorCode:  "unmatched_response",
		})
		return nil
	}

	// Linearize completion with any committed host revocation before forwarding
	// a host response: if RevokeHost committed in SQLite before this check, fail
	// once as rpc.response not_found (retryable: false) instead of forwarding.
	r.completeClaimedPending(pRPC, func(p *PendingRPC) {
		if resp.Ok {
			switch p.Method {
			case "host.status":
				r.recordHostStatus(conn, resp.Result)
			case "sync.snapshot":
				r.recordSnapshotHostStatus(conn, resp.Result)
			}
		}

		duration := time.Since(p.CreatedAt)
		if p.OnComplete != nil {
			p.OnComplete(&resp, nil)
		} else if p.AdminConn != nil {
			if err := p.AdminConn.SendEnvelope(env); err != nil {
				r.logger.Debug("failed to send rpc response to admin",
					slog.String("request_id", resp.RequestID),
					slog.String("error", err.Error()),
				)
			}
		}

		targetID := "relay_internal"
		if p.AdminConn != nil {
			targetID = p.AdminConn.ID()
		}
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeHost,
			ActorID:    conn.ID(),
			Action:     audit.ActionRpcCompleted,
			TargetType: "admin",
			TargetID:   targetID,
			Outcome:    "ok",
			RequestID:  resp.RequestID,
			Duration:   duration,
		})
	})

	return nil
}

func (r *Router) handleHostEvent(conn *wsconn.WSConn, env *protocol.Envelope) error {
	curHost, online := r.registry.GetHost(conn.HostID())
	if !online || curHost != conn {
		r.logger.Debug("stale host event discarded",
			slog.String("host_id", conn.HostID()),
			slog.String("conn_id", conn.ID()),
		)
		return nil
	}

	var event protocol.EventPayload
	if json.Unmarshal(env.Payload, &event) == nil && event.Name == "host.status.changed" {
		r.recordHostStatus(conn, event.Data)
	}
	r.sendToHostAccount(conn, env)
	return nil
}

func (r *Router) handleHostSnapshot(conn *wsconn.WSConn, env *protocol.Envelope) error {
	curHost, online := r.registry.GetHost(conn.HostID())
	if !online || curHost != conn {
		r.logger.Debug("stale host snapshot discarded",
			slog.String("host_id", conn.HostID()),
			slog.String("conn_id", conn.ID()),
		)
		return nil
	}

	r.recordSnapshotHostStatus(conn, env.Payload)
	r.sendToHostAccount(conn, env)
	return nil
}

func (r *Router) recordSnapshotHostStatus(conn *wsconn.WSConn, raw json.RawMessage) {
	var snapshot struct {
		Host json.RawMessage `json:"host"`
	}
	if json.Unmarshal(raw, &snapshot) == nil {
		r.recordHostStatus(conn, snapshot.Host)
	}
}

func (r *Router) recordHostStatus(conn *wsconn.WSConn, raw json.RawMessage) {
	var status protocol.HostStatus
	if json.Unmarshal(raw, &status) == nil && status.HostID == conn.HostID() && protocol.ValidateHostStatus(status) == nil {
		conn.SetHostAppVersion(status.AppVersion)
		name := strings.TrimSpace(status.DisplayName)
		if name == "" || conn.HostDisplayName() == name {
			return
		}
		if r.hostStore != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			err := r.hostStore.UpdateHostDisplayName(ctx, conn.HostID(), name, conn.BindingEpoch())
			cancel()
			if err != nil {
				r.logger.Warn("failed to update host display name",
					slog.String("host_id", conn.HostID()),
					slog.String("error", err.Error()),
				)
				return
			}
		}
		conn.SetHostDisplayName(name)
	}
}

var versionGatedMethods = map[string]struct {
	minVersion         [3]uint64
	unsupportedMessage string
}{
	"usage.summary": {
		minVersion:         [3]uint64{0, 11, 5},
		unsupportedMessage: "this host does not support usage summaries",
	},
	"conversation.yearSummary": {
		minVersion:         [3]uint64{0, 11, 24},
		unsupportedMessage: "this host does not support annual conversation summaries",
	},
	"conversation.digest": {
		minVersion:         [3]uint64{0, 11, 8},
		unsupportedMessage: "this host does not support conversation digests",
	},
	"brief.list": {
		minVersion:         [3]uint64{0, 11, 9},
		unsupportedMessage: "this host does not support daily work briefs",
	},
	"brief.get": {
		minVersion:         [3]uint64{0, 11, 9},
		unsupportedMessage: "this host does not support daily work briefs",
	},
	"brief.generate": {
		minVersion:         [3]uint64{0, 11, 9},
		unsupportedMessage: "this host does not support daily work briefs",
	},
	"butler.overview": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.inbox.list": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.dispatch.list": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.worktree.inspect": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.memory.list": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.session.ensure": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.inbox.resolve": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.dispatch.cancel": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.worktree.apply": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.worktree.cleanup": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.memory.upsert": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.memory.delete": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"butler.settings.set": {
		minVersion:         [3]uint64{0, 11, 15},
		unsupportedMessage: "this host does not support ButlerBuddy remote controls",
	},
	"scheduledSend.list": {
		minVersion:         [3]uint64{0, 11, 19},
		unsupportedMessage: "this host does not support remote scheduled sends",
	},
	"scheduledSend.set": {
		minVersion:         [3]uint64{0, 11, 19},
		unsupportedMessage: "this host does not support remote scheduled sends",
	},
	"scheduledSend.cancel": {
		minVersion:         [3]uint64{0, 11, 19},
		unsupportedMessage: "this host does not support remote scheduled sends",
	},
	"scheduledSend.sendNow": {
		minVersion:         [3]uint64{0, 11, 19},
		unsupportedMessage: "this host does not support remote scheduled sends",
	},
}

func hostAppVersionAtLeast(appVersion string, min [3]uint64) bool {
	// Older desktop parsers close the connection on unknown RPCs. The shipped
	// host.auth clientVersion is hard-coded and cannot identify these builds.
	core, _, _ := strings.Cut(strings.TrimPrefix(appVersion, "v"), "+")
	parts := strings.Split(core, ".")
	var version [3]uint64
	if len(parts) != len(version) {
		return false
	}
	for i, part := range parts {
		number, err := strconv.ParseUint(part, 10, 64)
		if err != nil {
			return false
		}
		version[i] = number
	}
	return slices.Compare(version[:], min[:]) >= 0
}

func supportsUsageSummary(appVersion string) bool {
	return hostAppVersionAtLeast(appVersion, [3]uint64{0, 11, 5})
}

func supportsConversationDigest(appVersion string) bool {
	return hostAppVersionAtLeast(appVersion, [3]uint64{0, 11, 8})
}

func (r *Router) sendToHostAccount(host *wsconn.WSConn, env *protocol.Envelope) {
	for _, admin := range r.registry.GetAdmins() {
		if auth.CanAccessHost(r.cfg, admin.AccountSubject(), host.AccountSubject()) {
			_ = admin.SendEnvelope(env)
		}
	}
}

func (r *Router) handleHostError(conn *wsconn.WSConn, env *protocol.Envelope) error {
	curHost, online := r.registry.GetHost(conn.HostID())
	if !online || curHost != conn {
		r.logger.Debug("stale host error discarded",
			slog.String("host_id", conn.HostID()),
			slog.String("conn_id", conn.ID()),
		)
		return nil
	}

	if env.ID != "" {
		if pRPC, found := r.claimPendingForHost(env.ID, conn.HostID(), conn); found {
			r.completeClaimedPending(pRPC, func(p *PendingRPC) {
				if p.OnComplete != nil {
					var structured protocol.StructuredError
					if err := json.Unmarshal(env.Payload, &structured); err != nil || structured.Code == "" {
						structured = protocol.StructuredError{
							Code:      protocol.ErrCodeInternalError,
							Message:   "host reported an invalid error frame",
							Retryable: false,
						}
					}
					p.OnComplete(nil, &structured)
					return
				}
				if p.AdminConn != nil {
					_ = p.AdminConn.SendEnvelope(env)
				}
			})
			return nil
		}
	}
	return nil
}

func (r *Router) handleRPCTimeout(reqID string, expected *PendingRPC) {
	pRPC, found := r.claimPending(reqID, expected)
	if !found {
		return
	}

	r.completeClaimedPending(pRPC, func(p *PendingRPC) {
		r.logger.Debug("rpc timeout waiting for host response",
			slog.String("request_id", reqID),
			slog.String("host_id", p.HostID),
		)

		targetID := "relay_internal"
		if p.AdminConn != nil {
			targetID = p.AdminConn.ID()
		}
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeSystem,
			ActorID:    "relay",
			Action:     audit.ActionRpcTimeout,
			TargetType: "admin",
			TargetID:   targetID,
			Outcome:    "error",
			RequestID:  reqID,
			ErrorCode:  protocol.ErrCodeRpcTimeout,
			Duration:   time.Since(p.CreatedAt),
		})

		notifyPendingError(p, reqID, p.HostID, protocol.ErrCodeRpcTimeout, "rpc request timed out waiting for host response", true)
	})
}

// OnHostRevoked fails all in-flight pending RPCs for a revoked host with
// protocol-compliant rpc.response not_found (retryable: false).
func (r *Router) OnHostRevoked(hostID string) {
	r.pendingMu.Lock()
	var revokedRPCs []*PendingRPC
	for reqID, pRPC := range r.pending {
		if pRPC.HostID == hostID {
			if pRPC.Timer != nil {
				pRPC.Timer.Stop()
			}
			delete(r.pending, reqID)
			revokedRPCs = append(revokedRPCs, pRPC)
		}
	}
	r.pendingMu.Unlock()

	for _, pRPC := range revokedRPCs {
		r.failPendingAsRevoked(pRPC)
	}
}

// OnHostDisconnect cleans up pending RPCs targeting this specific host connection.
func (r *Router) OnHostDisconnect(hostID string, conn *wsconn.WSConn) {
	r.pendingMu.Lock()
	var orphaned []*PendingRPC
	for reqID, pRPC := range r.pending {
		if pRPC.HostID == hostID && (conn == nil || pRPC.HostConn == nil || pRPC.HostConn == conn) {
			if pRPC.Timer != nil {
				pRPC.Timer.Stop()
			}
			delete(r.pending, reqID)
			orphaned = append(orphaned, pRPC)
		}
	}
	r.pendingMu.Unlock()

	for _, pRPC := range orphaned {
		r.completeClaimedPending(pRPC, func(p *PendingRPC) {
			r.logger.Debug("host disconnected; returning host_offline for pending rpc",
				slog.String("request_id", p.RequestID),
				slog.String("host_id", hostID),
			)

			notifyPendingError(p, p.RequestID, hostID, protocol.ErrCodeHostOffline, "target host disconnected", true)
		})
	}
}

func (r *Router) claimPending(reqID string, expected *PendingRPC) (*PendingRPC, bool) {
	r.pendingMu.Lock()
	defer r.pendingMu.Unlock()
	cur, ok := r.pending[reqID]
	if !ok || (expected != nil && cur != expected) {
		return nil, false
	}
	if cur.Timer != nil {
		cur.Timer.Stop()
	}
	delete(r.pending, reqID)
	return cur, true
}

func (r *Router) claimPendingForHost(reqID, hostID string, conn *wsconn.WSConn) (*PendingRPC, bool) {
	r.pendingMu.Lock()
	defer r.pendingMu.Unlock()
	pRPC, found := r.pending[reqID]
	if !found || pRPC.HostID != hostID || (pRPC.HostConn != nil && pRPC.HostConn != conn) {
		return nil, false
	}
	if pRPC.Timer != nil {
		pRPC.Timer.Stop()
	}
	delete(r.pending, reqID)
	return pRPC, true
}

// completeClaimedPending performs the shared post-claim linearization check
// against committed SQLite host revocation and binding epoch before executing
// the normal completion callback. Because the caller has already removed pRPC
// from r.pending, at most one completion path (normal, timeout, disconnect, or
// OnHostRevoked) can ever emit a terminal frame for pRPC. Any store error
// fails closed so an unverified response cannot be forwarded.
func (r *Router) completeClaimedPending(pRPC *PendingRPC, normalFn func(*PendingRPC)) {
	var ctx context.Context
	if pRPC.AdminConn != nil {
		ctx = pRPC.AdminConn.Context()
	}
	invalidated, err := r.isBindingInvalidated(ctx, pRPC.HostID, pRPC.BindingEpoch)
	if err != nil {
		r.logger.Warn("host binding check failed; failing closed",
			slog.String("request_id", pRPC.RequestID),
			slog.String("host_id", pRPC.HostID),
			slog.String("error", err.Error()),
		)
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeSystem,
			ActorID:    "relay",
			Action:     audit.ActionRpcRejected,
			TargetType: "host",
			TargetID:   pRPC.HostID,
			Outcome:    "error",
			RequestID:  pRPC.RequestID,
			ErrorCode:  protocol.ErrCodeInternalError,
		})
		notifyPendingError(pRPC, pRPC.RequestID, pRPC.HostID, protocol.ErrCodeInternalError, "host status unavailable", true)
		return
	}
	if invalidated {
		r.failPendingAsRevoked(pRPC)
		return
	}
	normalFn(pRPC)
}

func (r *Router) failPendingAsRevoked(pRPC *PendingRPC) {
	r.logger.Debug("host revoked; returning not_found rpc.response for pending rpc",
		slog.String("request_id", pRPC.RequestID),
		slog.String("host_id", pRPC.HostID),
	)
	r.auditLogger.Log(audit.Event{
		ActorType:  audit.ActorTypeSystem,
		ActorID:    "relay",
		Action:     audit.ActionRpcRejected,
		TargetType: "host",
		TargetID:   pRPC.HostID,
		Outcome:    "error",
		RequestID:  pRPC.RequestID,
		ErrorCode:  protocol.ErrCodeNotFound,
	})
	if pRPC.OnComplete != nil {
		pRPC.OnComplete(&protocol.RpcResponsePayload{
			RequestID: pRPC.RequestID,
			Ok:        false,
			Error: &protocol.StructuredError{
				Code:      protocol.ErrCodeNotFound,
				Message:   "Host is revoked",
				Retryable: false,
			},
		}, nil)
		return
	}
	if pRPC.AdminConn != nil {
		_ = pRPC.AdminConn.SendEnvelope(newHostRevokedRpcResponse(pRPC.RequestID, pRPC.HostID))
	}
}

func notifyPendingError(pRPC *PendingRPC, reqID, hostID, code, message string, retryable bool) {
	if pRPC.OnComplete != nil {
		pRPC.OnComplete(nil, &protocol.StructuredError{
			Code:      code,
			Message:   message,
			Retryable: retryable,
		})
		return
	}
	if pRPC.AdminConn != nil {
		_ = pRPC.AdminConn.SendEnvelope(protocol.NewErrorEnvelope(reqID, hostID, code, message, retryable, nil))
	}
}

func (r *Router) adminHostStateForSubject(ctx context.Context, adminSubject, hostID string) (allowed, revoked bool, err error) {
	if r.hostStore == nil {
		return !r.cfg.WeChatPublicSignIn, false, nil
	}
	host, err := r.hostStore.GetHost(ctx, hostID)
	if errors.Is(err, store.ErrHostNotFound) {
		return !r.cfg.WeChatPublicSignIn, false, nil
	}
	if err != nil {
		return false, false, err
	}
	return auth.CanAccessHost(r.cfg, adminSubject, host.OwnerSubject), host.RevokedAt != nil, nil
}

// CheckAdminHostOwnership verifies whether adminSubject owns hostID and that it is not revoked.
func (r *Router) CheckAdminHostOwnership(ctx context.Context, adminSubject, hostID string) *protocol.StructuredError {
	if err := protocol.ValidateRemoteID(hostID); err != nil {
		return &protocol.StructuredError{Code: protocol.ErrCodeInvalidRequest, Message: "invalid hostId", Retryable: false}
	}
	allowed, revoked, err := r.adminHostStateForSubject(ctx, adminSubject, hostID)
	if err != nil {
		return &protocol.StructuredError{Code: protocol.ErrCodeInternalError, Message: "host status unavailable", Retryable: true}
	}
	if !allowed || revoked {
		return &protocol.StructuredError{Code: protocol.ErrCodeNotFound, Message: "host not found", Retryable: false}
	}
	return nil
}

// CheckAdminHostAttachmentSupport checks ownership, non-revocation, online status, and attachment capability.
func (r *Router) CheckAdminHostAttachmentSupport(ctx context.Context, adminSubject, hostID string) (*wsconn.WSConn, *protocol.StructuredError) {
	if errStruct := r.CheckAdminHostOwnership(ctx, adminSubject, hostID); errStruct != nil {
		return nil, errStruct
	}
	hostConn, online := r.registry.GetHost(hostID)
	if !online {
		if revoked, err := r.isHostRevoked(ctx, hostID); err != nil {
			return nil, &protocol.StructuredError{Code: protocol.ErrCodeInternalError, Message: "host status unavailable", Retryable: true}
		} else if revoked {
			return nil, &protocol.StructuredError{Code: protocol.ErrCodeNotFound, Message: "Host is revoked", Retryable: false}
		}
		return nil, &protocol.StructuredError{Code: protocol.ErrCodeHostOffline, Message: "target host is offline", Retryable: true}
	}
	if !auth.CanAccessHost(r.cfg, adminSubject, hostConn.AccountSubject()) {
		return nil, &protocol.StructuredError{Code: protocol.ErrCodeNotFound, Message: "host not found", Retryable: false}
	}
	if !hostConn.SupportsAttachments() {
		return nil, &protocol.StructuredError{Code: protocol.ErrCodeMethodNotAllowed, Message: "this host does not support remote attachments", Retryable: false}
	}
	return hostConn, nil
}

// InvokeHostRPC dispatches an internal Relay-originated RPC request to a connected host and awaits its response.
func (r *Router) InvokeHostRPC(
	ctx context.Context,
	adminSubject, hostID, method string,
	params any,
	timeout time.Duration,
) (*protocol.RpcResponsePayload, *protocol.StructuredError) {
	hostConn, accessErr := r.CheckAdminHostAttachmentSupport(ctx, adminSubject, hostID)
	if accessErr != nil {
		return nil, accessErr
	}
	rawParams, err := json.Marshal(params)
	if err != nil {
		return nil, &protocol.StructuredError{Code: protocol.ErrCodeInvalidRequest, Message: "invalid RPC parameters", Retryable: false}
	}
	if err := protocol.ValidateRPCRequestParams(method, rawParams); err != nil {
		return nil, &protocol.StructuredError{Code: protocol.ErrCodeInvalidRequest, Message: err.Error(), Retryable: false}
	}
	reqID := protocol.GenerateMessageID()
	payloadBytes, err := json.Marshal(protocol.RpcRequestPayload{
		Method: method,
		Params: rawParams,
	})
	if err != nil {
		return nil, &protocol.StructuredError{Code: protocol.ErrCodeInternalError, Message: "failed to encode RPC payload", Retryable: false}
	}
	now := time.Now().UTC()
	if timeout <= 0 {
		timeout = r.cfg.RPCTimeout
	}
	if dl, hasDeadline := ctx.Deadline(); hasDeadline {
		if rem := time.Until(dl); rem < timeout {
			timeout = rem
		}
	}
	if timeout <= 0 {
		return nil, &protocol.StructuredError{Code: protocol.ErrCodeRpcTimeout, Message: "request timed out", Retryable: true}
	}
	env := &protocol.Envelope{
		V:       protocol.ProtocolVersion,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  now.Format(time.RFC3339Nano),
		Payload: payloadBytes,
	}

	type rpcOutcome struct {
		resp *protocol.RpcResponsePayload
		err  *protocol.StructuredError
	}
	doneCh := make(chan rpcOutcome, 1)
	var once sync.Once
	finish := func(resp *protocol.RpcResponsePayload, errPayload *protocol.StructuredError) {
		once.Do(func() {
			doneCh <- rpcOutcome{resp: resp, err: errPayload}
		})
	}

	r.pendingMu.Lock()
	if len(r.pending) >= maxPendingRPCs {
		r.pendingMu.Unlock()
		return nil, &protocol.StructuredError{Code: protocol.ErrCodeBackpressure, Message: "relay rpc capacity exceeded", Retryable: true}
	}
	pRPC := &PendingRPC{
		RequestID:    reqID,
		Method:       method,
		AdminConn:    nil,
		HostID:       hostID,
		HostConn:     hostConn,
		BindingEpoch: hostConn.BindingEpoch(),
		Deadline:     now.Add(timeout),
		CreatedAt:    now,
		OnComplete:   finish,
	}
	afterFn := r.afterFunc
	if afterFn == nil {
		afterFn = time.AfterFunc
	}
	pRPC.Timer = afterFn(timeout, func() {
		r.handleRPCTimeout(reqID, pRPC)
	})
	r.pending[reqID] = pRPC
	r.pendingMu.Unlock()

	if invalidated, err := r.isBindingInvalidated(ctx, hostID, pRPC.BindingEpoch); invalidated || err != nil {
		if claimed, ok := r.claimPending(reqID, pRPC); ok {
			if err != nil {
				notifyPendingError(claimed, reqID, hostID, protocol.ErrCodeInternalError, "host status unavailable", true)
			} else {
				r.failPendingAsRevoked(claimed)
			}
		}
		out := <-doneCh
		return out.resp, out.err
	}

	if err := hostConn.SendEnvelope(env); err != nil {
		if claimed, ok := r.claimPending(reqID, pRPC); ok {
			r.completeClaimedPending(claimed, func(p *PendingRPC) {
				notifyPendingError(p, reqID, hostID, protocol.ErrCodeHostOffline, "failed to send rpc to host", true)
			})
		}
		out := <-doneCh
		return out.resp, out.err
	}

	select {
	case out := <-doneCh:
		return out.resp, out.err
	case <-ctx.Done():
		if claimed, ok := r.claimPending(reqID, pRPC); ok {
			notifyPendingError(claimed, reqID, hostID, protocol.ErrCodeRpcTimeout, "request cancelled or timed out", true)
		}
		out := <-doneCh
		return out.resp, out.err
	}
}

func (r *Router) isHostRevoked(ctx context.Context, hostID string) (bool, error) {
	return r.isBindingInvalidated(ctx, hostID, 0)
}

func (r *Router) isBindingInvalidated(ctx context.Context, hostID string, expectedEpoch int64) (bool, error) {
	if r.hostStore == nil || hostID == "" {
		return false, nil
	}
	if ctx == nil || ctx.Err() != nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
	}
	host, err := r.hostStore.GetHost(ctx, hostID)
	if err != nil {
		if errors.Is(err, store.ErrHostNotFound) {
			if expectedEpoch > 0 {
				return true, nil
			}
			return false, nil
		}
		return false, err
	}
	if host.RevokedAt != nil {
		return true, nil
	}
	if expectedEpoch > 0 && host.BindingEpoch != expectedEpoch {
		return true, nil
	}
	return false, nil
}

func newHostRevokedRpcResponse(requestID, hostID string) *protocol.Envelope {
	payload, _ := json.Marshal(protocol.RpcResponsePayload{
		RequestID: requestID,
		Ok:        false,
		Error: &protocol.StructuredError{
			Code:      protocol.ErrCodeNotFound,
			Message:   "Host is revoked",
			Retryable: false,
		},
	})
	return &protocol.Envelope{
		V:       protocol.ProtocolVersion,
		Type:    protocol.FrameTypeRpcResponse,
		ID:      protocol.GenerateMessageID(),
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: payload,
	}
}

// OnAdminDisconnect cleans up pending RPCs initiated by this admin connection.
func (r *Router) OnAdminDisconnect(conn *wsconn.WSConn) {
	r.pendingMu.Lock()
	defer r.pendingMu.Unlock()

	for reqID, pRPC := range r.pending {
		if conn != nil && pRPC.AdminConn == conn {
			if pRPC.Timer != nil {
				pRPC.Timer.Stop()
			}
			delete(r.pending, reqID)
		}
	}
}
