package wsconn

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
)

var (
	ErrBackpressure = errors.New("send queue full: slow consumer disconnected")
	ErrClosed       = errors.New("connection closed")
)

// WSConn encapsulates a WebSocket connection with isolated reader/writer loops,
// bounded send queues, and graceful/backpressure closure semantics.
type WSConn struct {
	accountSubject string
	id             string
	role           string
	hostID         string
	adminID        string
	tokenFamilyID  string
	remoteAddr     string

	ws            *websocket.Conn
	sendQueue     chan []byte
	maxFrameBytes int64
	writeTimeout  time.Duration
	logger        *slog.Logger

	ctx              context.Context
	cancel           context.CancelFunc
	closed           atomic.Bool
	sendDisabled     atomic.Bool
	revoked          atomic.Bool
	suppressedTerm   atomic.Bool
	bindingEpoch        atomic.Int64
	hostAppVersion      atomic.Pointer[string]
	hostDisplayName     atomic.Pointer[string]
	supportsAttachments atomic.Bool
	sessionExpiresAt atomic.Pointer[time.Time]
	onExpired        atomic.Pointer[func()]
	expiredOnce      sync.Once
	closeOnce        sync.Once
	heartbeatOnce    sync.Once
	stopWriterOnce   sync.Once
	terminalMu       sync.Mutex
	terminalDone     bool
	writeStateMu     sync.Mutex
	beforeWrite      atomic.Pointer[func()]
	writeFnForTest   atomic.Pointer[func(context.Context, []byte) error]
	stopWriter       chan struct{}
	writerDone       chan struct{}
}

// Config provides configuration parameters for a WSConn.
type Config struct {
	MaxFrameBytes    int64
	MaxSendQueueSize int
	WriteTimeout     time.Duration
	Logger           *slog.Logger
	RemoteAddr       string
}

// NewWSConn wraps an accepted websocket.Conn into a managed WSConn.
func NewWSConn(ws *websocket.Conn, cfg Config) *WSConn {
	if cfg.MaxFrameBytes <= 0 {
		cfg.MaxFrameBytes = protocol.MaxAllowedFrameBytes
	}
	if cfg.MaxSendQueueSize <= 0 {
		cfg.MaxSendQueueSize = 256
	}
	if cfg.WriteTimeout <= 0 {
		cfg.WriteTimeout = 10 * time.Second
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}

	ctx, cancel := context.WithCancel(context.Background())

	connID := GenerateConnectionID()

	c := &WSConn{
		id:            connID,
		role:          "unauthenticated",
		remoteAddr:    cfg.RemoteAddr,
		ws:            ws,
		sendQueue:     make(chan []byte, cfg.MaxSendQueueSize),
		maxFrameBytes: cfg.MaxFrameBytes,
		writeTimeout:  cfg.WriteTimeout,
		logger:        cfg.Logger.With(slog.String("conn_id", connID)),
		ctx:           ctx,
		cancel:        cancel,
		stopWriter:    make(chan struct{}),
		writerDone:    make(chan struct{}),
	}

	if ws != nil {
		// coder/websocket defaults to a 32 KiB read limit, which prematurely disconnects valid
		// protocol v1 frames (32 KiB..256 KiB). Allow maxFrameBytes + 1 so ReadEnvelope's
		// LimitReader observes and explicitly rejects oversized frames cleanly.
		ws.SetReadLimit(c.maxFrameBytes + 1)
		go c.writerLoop()
	} else {
		close(c.writerDone)
	}

	return c
}

// ID returns the unique connection ID.
func (c *WSConn) ID() string {
	return c.id
}

// Role returns the authenticated role ("host", "admin", or "unauthenticated").
func (c *WSConn) Role() string {
	return c.role
}

// SetRole sets the authenticated role on this connection.
func (c *WSConn) SetRole(role string) {
	c.role = role
}

// HostID returns the bound host ID if authenticated as host.
func (c *WSConn) HostID() string {
	return c.hostID
}

// SetHostID binds a hostId permanently to this connection upon authentication.
func (c *WSConn) SetHostID(hostID string) {
	c.hostID = hostID
}

// HostAppVersion returns the app version observed on this host connection.
func (c *WSConn) HostAppVersion() string {
	if version := c.hostAppVersion.Load(); version != nil {
		return *version
	}
	return ""
}

func (c *WSConn) SetHostAppVersion(version string) {
	c.hostAppVersion.Store(&version)
}

// HostDisplayName returns the display name observed on this host connection.
func (c *WSConn) HostDisplayName() string {
	if name := c.hostDisplayName.Load(); name != nil {
		return *name
	}
	return ""
}

// SetHostDisplayName caches the latest display name observed on this host connection.
func (c *WSConn) SetHostDisplayName(name string) {
	c.hostDisplayName.Store(&name)
}

// SupportsAttachments reports whether this host advertised attachment capability (`att1`).
func (c *WSConn) SupportsAttachments() bool {
	return c.supportsAttachments.Load()
}

// SetSupportsAttachments marks whether this host supports attachment RPCs and streams.
func (c *WSConn) SetSupportsAttachments(supported bool) {
	c.supportsAttachments.Store(supported)
}

// BindingEpoch returns the host binding epoch bound to this connection, or 0 if unset.
func (c *WSConn) BindingEpoch() int64 {
	return c.bindingEpoch.Load()
}

// SetBindingEpoch records the authenticated host binding epoch on this connection.
func (c *WSConn) SetBindingEpoch(epoch int64) {
	c.bindingEpoch.Store(epoch)
}

// DisableSend prevents further frames from being queued via SendEnvelope, SendRawBytes, or TrySendRawBytes.
func (c *WSConn) DisableSend() {
	c.sendDisabled.Store(true)
}

// MarkRevoked marks the connection as revoked, disables further queued sends,
// and stops writerLoop from starting writes for any queued frames so both
// queued writes and non-revocation closes yield to revocation eviction.
func (c *WSConn) MarkRevoked() {
	c.writeStateMu.Lock()
	c.revoked.Store(true)
	c.DisableSend()
	if c.stopWriter != nil {
		c.stopWriterOnce.Do(func() {
			close(c.stopWriter)
		})
	}
	c.writeStateMu.Unlock()
}

// IsRevoked reports whether the connection has been marked revoked.
func (c *WSConn) IsRevoked() bool {
	return c.revoked.Load()
}

// SuppressedNonRevocationTerminal reports whether a non-revocation terminal close
// yielded to a prior revocation mark on this connection.
func (c *WSConn) SuppressedNonRevocationTerminal() bool {
	return c.suppressedTerm.Load()
}

// WriterDone returns a channel that is closed when writerLoop exits.
func (c *WSConn) WriterDone() <-chan struct{} {
	return c.writerDone
}

// SetBeforeWriteHookForTest installs an optional hook invoked in writerLoop
// immediately before each ws.Write call (for deterministic concurrency tests).
func (c *WSConn) SetBeforeWriteHookForTest(fn func()) {
	if fn == nil {
		c.beforeWrite.Store(nil)
		return
	}
	c.beforeWrite.Store(&fn)
}

// SetWriteFnForTest overrides the underlying frame write in writerLoop for deterministic
// in-flight write blocking and timeout tests.
func (c *WSConn) SetWriteFnForTest(fn func(context.Context, []byte) error) {
	if fn == nil {
		c.writeFnForTest.Store(nil)
		return
	}
	c.writeFnForTest.Store(&fn)
}

// AdminID returns the admin session ID if authenticated as admin.
func (c *WSConn) AdminID() string {
	return c.adminID
}

// SetAdminID binds an admin ID to this connection.
func (c *WSConn) SetAdminID(adminID string) {
	c.adminID = adminID
}

// SetAccountSubject sets the authenticated account before the connection is registered.
// For hosts it is the owner of the authenticated binding.
func (c *WSConn) SetAccountSubject(subject string) { c.accountSubject = subject }

func (c *WSConn) AccountSubject() string { return c.accountSubject }

// TokenFamilyID returns the admin session token family ID if authenticated as admin.
func (c *WSConn) TokenFamilyID() string {
	return c.tokenFamilyID
}

// SetTokenFamilyID binds an admin token family ID to this connection.
func (c *WSConn) SetTokenFamilyID(familyID string) {
	c.tokenFamilyID = familyID
}

// SetSessionExpiresAt records the exact UTC session expiry deadline for this connection.
// A zero time clears any expiry bound (e.g. for DEV mode connections).
func (c *WSConn) SetSessionExpiresAt(expiresAt time.Time) {
	if expiresAt.IsZero() {
		c.sessionExpiresAt.Store(nil)
		return
	}
	t := expiresAt.UTC()
	c.sessionExpiresAt.Store(&t)
}

// SessionExpiresAt returns the configured session expiry deadline, if any.
func (c *WSConn) SessionExpiresAt() (time.Time, bool) {
	tp := c.sessionExpiresAt.Load()
	if tp == nil {
		return time.Time{}, false
	}
	return *tp, true
}

// IsSessionExpired reports whether this connection has a session expiry deadline
// that is at or before now (exact expiry boundary: now >= expiresAt).
func (c *WSConn) IsSessionExpired(now time.Time) bool {
	tp := c.sessionExpiresAt.Load()
	if tp == nil {
		return false
	}
	return !tp.After(now.UTC())
}

// SetOnExpired registers an optional callback invoked once when an expired boundary is observed.
func (c *WSConn) SetOnExpired(fn func()) {
	if fn == nil {
		c.onExpired.Store(nil)
		return
	}
	c.onExpired.Store(&fn)
}

// TriggerExpired invokes the registered onExpired callback at most once.
func (c *WSConn) TriggerExpired() {
	if fnPtr := c.onExpired.Load(); fnPtr != nil && *fnPtr != nil {
		c.expiredOnce.Do(*fnPtr)
	}
}

// Context returns the connection lifetime context.
func (c *WSConn) Context() context.Context {
	return c.ctx
}

// SendQueue returns the receive-only channel of the send queue for testing and monitoring.
func (c *WSConn) SendQueue() <-chan []byte {
	return c.sendQueue
}

// SendEnvelope encodes and enqueues an envelope for sending.
// If the send queue is full, the slow consumer connection is immediately isolated and closed.
func (c *WSConn) SendEnvelope(env *protocol.Envelope) error {
	if c.closed.Load() || c.sendDisabled.Load() {
		return ErrClosed
	}
	if c.IsSessionExpired(time.Now().UTC()) {
		c.TriggerExpired()
		return ErrClosed
	}

	data, err := protocol.EncodeEnvelope(env)
	if err != nil {
		return fmt.Errorf("failed to encode envelope: %w", err)
	}

	select {
	case <-c.ctx.Done():
		return ErrClosed
	case c.sendQueue <- data:
		return nil
	default:
		// Send queue is full -> Slow consumer backpressure trigger
		c.logger.Warn("slow consumer detected: send queue full, closing connection with backpressure",
			slog.String("role", c.role),
			slog.String("host_id", c.hostID),
		)
		c.CloseWithBackpressure()
		return ErrBackpressure
	}
}

// SendEnvelopeSync directly writes an envelope synchronously to the websocket.
// This is used for handshake/auth responses or immediate error notifications before connection termination.
func (c *WSConn) SendEnvelopeSync(ctx context.Context, env *protocol.Envelope) error {
	c.terminalMu.Lock()
	defer c.terminalMu.Unlock()

	if c.closed.Load() || c.terminalDone || c.revoked.Load() {
		return ErrClosed
	}

	return c.writeEnvelopeSync(ctx, env)
}

func (c *WSConn) writeEnvelopeSync(ctx context.Context, env *protocol.Envelope) error {
	if c.closed.Load() {
		return ErrClosed
	}

	data, err := protocol.EncodeEnvelope(env)
	if err != nil {
		return fmt.Errorf("failed to encode envelope: %w", err)
	}

	if c.ws == nil {
		return nil
	}

	return c.ws.Write(ctx, websocket.MessageText, data)
}

// TrySendRawBytes non-blockingly enqueues raw pre-encoded JSON frame bytes for sending
// without closing the connection on backpressure. Callers holding locks can use this
// and close the connection after releasing locks if ErrBackpressure is returned.
func (c *WSConn) TrySendRawBytes(data []byte) error {
	if c.closed.Load() || c.sendDisabled.Load() {
		return ErrClosed
	}
	if c.IsSessionExpired(time.Now().UTC()) {
		c.TriggerExpired()
		return ErrClosed
	}

	select {
	case <-c.ctx.Done():
		return ErrClosed
	case c.sendQueue <- data:
		return nil
	default:
		return ErrBackpressure
	}
}

// SendRawBytes enqueues raw pre-encoded JSON frame bytes for sending.
// If the send queue is full, the slow consumer connection is immediately isolated and closed.
func (c *WSConn) SendRawBytes(data []byte) error {
	err := c.TrySendRawBytes(data)
	if errors.Is(err, ErrBackpressure) {
		c.CloseWithBackpressure()
	}
	return err
}

// ReadEnvelope reads and strictly validates the next WebSocket text frame.
func (c *WSConn) ReadEnvelope(ctx context.Context) (*protocol.Envelope, error) {
	if c.closed.Load() {
		return nil, ErrClosed
	}

	msgType, reader, err := c.ws.Reader(ctx)
	if err != nil {
		return nil, err
	}

	if msgType != websocket.MessageText {
		return nil, errors.New("binary frames are not supported in remote protocol v1")
	}

	// Read up to maxFrameBytes + 1 to detect oversized frames
	limitReader := io.LimitReader(reader, c.maxFrameBytes+1)
	data, err := io.ReadAll(limitReader)
	if err != nil {
		return nil, fmt.Errorf("failed to read frame data: %w", err)
	}

	if int64(len(data)) > c.maxFrameBytes {
		return nil, fmt.Errorf("frame size exceeds limit of %d bytes", c.maxFrameBytes)
	}

	return protocol.DecodeEnvelope(data)
}

// SendRevocationAndClose marks the connection revoked, stops queued background
// writes, waits for any in-flight writerLoop write within ctx, writes env as the
// final application frame, and closes the WebSocket with code and reason.
func (c *WSConn) SendRevocationAndClose(ctx context.Context, env *protocol.Envelope, code websocket.StatusCode, reason string) {
	c.MarkRevoked()
	c.sendTerminalEnvelopeAndClose(ctx, env, code, reason, true)
}

// SendTerminalEnvelopeAndClose stops queued background writes, waits for any
// in-flight writerLoop write to complete within ctx, synchronously writes env as
// the final application frame (when writerLoop exited before ctx expired), and
// closes the WebSocket with code and reason. If the connection was already marked
// revoked, this yields without writing or closing.
func (c *WSConn) SendTerminalEnvelopeAndClose(ctx context.Context, env *protocol.Envelope, code websocket.StatusCode, reason string) {
	c.sendTerminalEnvelopeAndClose(ctx, env, code, reason, false)
}

func (c *WSConn) sendTerminalEnvelopeAndClose(ctx context.Context, env *protocol.Envelope, code websocket.StatusCode, reason string, isRevocation bool) {
	c.terminalMu.Lock()
	defer c.terminalMu.Unlock()

	if c.terminalDone || c.closed.Load() {
		return
	}
	if !isRevocation && c.revoked.Load() {
		c.suppressedTerm.Store(true)
		return
	}

	c.writeStateMu.Lock()
	c.terminalDone = true
	c.DisableSend()
	if c.stopWriter != nil {
		c.stopWriterOnce.Do(func() {
			close(c.stopWriter)
		})
	}
	c.writeStateMu.Unlock()
	writerStopped := false
	if c.writerDone == nil {
		writerStopped = true
	} else {
		select {
		case <-c.writerDone:
			writerStopped = true
		case <-ctx.Done():
		}
	}
	if writerStopped {
		if env != nil {
			_ = c.writeEnvelopeSync(ctx, env)
		}
		// Close the WebSocket before canceling c.ctx so an active ReadEnvelope(c.ctx)
		// does not abort the underlying connection before the close frame is written.
		c.closeOnce.Do(func() {
			c.closed.Store(true)
			if c.ws != nil {
				_ = c.ws.Close(code, reason)
			}
			c.cancel()
		})
		return
	}
	c.closeInternalOnWriteTimeout()
}

func (c *WSConn) closeInternalOnWriteTimeout() {
	c.closeOnce.Do(func() {
		c.closed.Store(true)
		c.cancel()
		if c.writerDone != nil {
			select {
			case <-c.writerDone:
			case <-time.After(250 * time.Millisecond):
				if c.ws != nil {
					_ = c.ws.CloseNow()
				}
				<-c.writerDone
			}
		}
		if c.ws != nil {
			_ = c.ws.CloseNow()
		}
	})
}

// writerLoop consumes the sendQueue and writes messages to the underlying WebSocket.
func (c *WSConn) writerLoop() {
	defer close(c.writerDone)

	for {
		if c.revoked.Load() {
			return
		}
		if c.IsSessionExpired(time.Now().UTC()) {
			c.TriggerExpired()
			return
		}
		select {
		case <-c.ctx.Done():
			return
		case <-c.stopWriter:
			return
		default:
		}

		select {
		case <-c.ctx.Done():
			return
		case <-c.stopWriter:
			return
		case data, ok := <-c.sendQueue:
			if !ok {
				return
			}
			if hookPtr := c.beforeWrite.Load(); hookPtr != nil && *hookPtr != nil {
				(*hookPtr)()
			}

			c.writeStateMu.Lock()
			if c.revoked.Load() || c.closed.Load() {
				c.writeStateMu.Unlock()
				return
			}
			if c.IsSessionExpired(time.Now().UTC()) {
				c.writeStateMu.Unlock()
				c.TriggerExpired()
				return
			}
			select {
			case <-c.ctx.Done():
				c.writeStateMu.Unlock()
				return
			default:
			}
			writeCtx, writeCancel := context.WithTimeout(c.ctx, c.writeTimeout)
			c.writeStateMu.Unlock()

			var err error
			if writePtr := c.writeFnForTest.Load(); writePtr != nil && *writePtr != nil {
				err = (*writePtr)(writeCtx, data)
			} else {
				err = c.ws.Write(writeCtx, websocket.MessageText, data)
			}
			writeCancel()

			if err != nil {
				if !c.closed.Load() {
					c.logger.Debug("websocket write error", slog.String("error", err.Error()))
				}
				if !c.revoked.Load() {
					go c.Close(websocket.StatusGoingAway, "write_error")
				}
				return
			}
		}
	}
}

// Ping sends a native WebSocket ping frame.
func (c *WSConn) Ping(ctx context.Context) error {
	if c.ws == nil {
		return nil
	}
	return c.ws.Ping(ctx)
}

// StartHeartbeat starts an automatic periodic WebSocket ping/watchdog in the background.
// If a pong is not received within the timeout duration, the connection is closed with
// reason "heartbeat_timeout".
func (c *WSConn) StartHeartbeat(interval, timeout time.Duration) {
	if interval <= 0 || timeout <= 0 || c.ws == nil || c.closed.Load() {
		return
	}
	c.heartbeatOnce.Do(func() {
		go c.heartbeatLoop(interval, timeout)
	})
}

func (c *WSConn) heartbeatLoop(interval, timeout time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-c.ctx.Done():
			return
		case <-ticker.C:
			if c.closed.Load() {
				return
			}

			pingCtx, pingCancel := context.WithTimeout(c.ctx, timeout)
			err := c.Ping(pingCtx)
			pingCancel()

			if err != nil {
				if !c.closed.Load() && !c.IsRevoked() && !errors.Is(err, context.Canceled) && c.ctx.Err() == nil {
					c.logger.Warn("heartbeat ping failed or timed out",
						slog.String("role", c.role),
						slog.String("host_id", c.hostID),
						slog.String("error", err.Error()),
					)
					c.Close(websocket.StatusGoingAway, "heartbeat_timeout")
				}
				return
			}
		}
	}
}

func (c *WSConn) closeInternal(code websocket.StatusCode, reason string) {
	c.closeOnce.Do(func() {
		c.closed.Store(true)
		c.cancel()

		if c.writerDone != nil {
			select {
			case <-c.writerDone:
			case <-time.After(250 * time.Millisecond):
				if c.ws != nil {
					_ = c.ws.CloseNow()
				}
				<-c.writerDone
				return
			}
		}

		// Attempt clean closure on the websocket connection
		if c.ws != nil {
			_ = c.ws.Close(code, reason)
		}
	})
}

// Close closes the connection gracefully with the specified status code and reason.
// If a terminal send/close or revocation takeover has already claimed the connection,
// Close yields without preempting the terminal frame or close handshake.
func (c *WSConn) Close(code websocket.StatusCode, reason string) {
	c.terminalMu.Lock()
	defer c.terminalMu.Unlock()

	if c.terminalDone || c.closed.Load() || c.revoked.Load() {
		return
	}
	c.writeStateMu.Lock()
	c.terminalDone = true
	c.DisableSend()
	if c.stopWriter != nil {
		c.stopWriterOnce.Do(func() {
			close(c.stopWriter)
		})
	}
	c.writeStateMu.Unlock()
	c.closeInternal(code, reason)
}

// CloseWithBackpressure closes the connection when the send queue is full.
func (c *WSConn) CloseWithBackpressure() {
	c.Close(websocket.StatusPolicyViolation, "backpressure: send queue full")
}

// GenerateConnectionID generates a high-entropy connection ID (e.g. conn_...).
func GenerateConnectionID() string {
	var buf [16]byte
	_, _ = rand.Read(buf[:])
	return "conn_" + hex.EncodeToString(buf[:])
}
