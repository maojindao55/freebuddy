package registry

import (
	"context"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/wsconn"
)

// Registry manages thread-safe tracking of online host and admin connections.
type Registry struct {
	mu          sync.RWMutex
	hosts       map[string]*connEntry // hostId -> connEntry
	admins      map[string]*connEntry // connId -> connEntry
	hostLockMu  sync.Mutex
	hostLocks   map[string]*lifecycleLockEntry
	adminLockMu sync.Mutex
	adminLocks  map[string]*lifecycleLockEntry
	draining    atomic.Bool
	logger      *slog.Logger
	auditLogger *audit.Logger
}

type connEntry struct {
	conn   *wsconn.WSConn
	active bool
}

type lifecycleLockEntry struct {
	mu   sync.Mutex
	refs int
}

// New creates a new Connection Registry.
func New(logger *slog.Logger, auditLogger *audit.Logger) *Registry {
	if logger == nil {
		logger = slog.Default()
	}
	if auditLogger == nil {
		auditLogger = audit.NewLogger(logger)
	}
	return &Registry{
		hosts:       make(map[string]*connEntry),
		admins:      make(map[string]*connEntry),
		hostLocks:   make(map[string]*lifecycleLockEntry),
		adminLocks:  make(map[string]*lifecycleLockEntry),
		logger:      logger,
		auditLogger: auditLogger,
	}
}

// RegisterHost registers an authenticated host connection as immediately active/routable.
// If an older connection for this hostId is already present, it is replaced and returned
// so that the caller can deterministically close the old connection.
func (r *Registry) RegisterHost(hostID string, conn *wsconn.WSConn) (oldConn *wsconn.WSConn) {
	return r.registerHost(hostID, conn, true)
}

// RegisterPendingHost registers a host connection as evictable during handshake
// without exposing it to GetHost/IsHostOnline/GetHosts until ActivateHost is called
// after auth.ok has been enqueued into conn's FIFO send queue.
func (r *Registry) RegisterPendingHost(hostID string, conn *wsconn.WSConn) (oldConn *wsconn.WSConn) {
	return r.registerHost(hostID, conn, false)
}

func (r *Registry) registerHost(hostID string, conn *wsconn.WSConn, active bool) (oldConn *wsconn.WSConn) {
	r.mu.Lock()
	if existing, found := r.hosts[hostID]; found {
		oldConn = existing.conn
	}
	r.hosts[hostID] = &connEntry{conn: conn, active: active}
	r.mu.Unlock()

	if oldConn != nil {
		r.logger.Info("replacing existing host connection with new connection",
			slog.String("host_id", hostID),
			slog.String("old_conn_id", oldConn.ID()),
			slog.String("new_conn_id", conn.ID()),
		)
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeHost,
			ActorID:    conn.ID(),
			Action:     audit.ActionHostReplaced,
			TargetType: "host",
			TargetID:   hostID,
			Outcome:    "ok",
		})
	}
	if active {
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeHost,
			ActorID:    conn.ID(),
			Action:     audit.ActionHostConnect,
			TargetType: "host",
			TargetID:   hostID,
			Outcome:    "ok",
		})
	}
	return oldConn
}

// ActivateHost transitions a pending host registration to active/routable only if
// hostID is still registered to conn and conn has not already been closed.
func (r *Registry) ActivateHost(hostID string, conn *wsconn.WSConn) bool {
	activated, err := r.ActivateHostWithFrame(hostID, conn, nil)
	return activated && err == nil
}

// ActivateHostWithFrame atomically enqueues frameBytes (auth.ok) into conn's FIFO
// send queue and activates the pending host registration under r.mu so that:
//   - auth.ok is never enqueued onto an evicted or replaced connection,
//   - no RPC/resume can be routed or enqueued ahead of auth.ok, and
//   - as soon as the host observes auth.ok, GetHost/IsHostOnline already observe active=true.
//
// Enqueuing is strictly non-blocking: on ErrBackpressure, the pending entry is
// removed under r.mu and closing the connection is left to the caller outside
// r.mu and any host lifecycle lock.
func (r *Registry) ActivateHostWithFrame(hostID string, conn *wsconn.WSConn, frameBytes []byte) (bool, error) {
	if conn == nil || conn.Context().Err() != nil {
		return false, wsconn.ErrClosed
	}

	newlyActivated := false
	r.mu.Lock()
	activated, err := activateConnWithFrame(r.hosts, hostID, conn, frameBytes, func() {
		newlyActivated = true
	})
	r.mu.Unlock()

	if newlyActivated {
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeHost,
			ActorID:    conn.ID(),
			Action:     audit.ActionHostConnect,
			TargetType: "host",
			TargetID:   hostID,
			Outcome:    "ok",
		})
	}
	return activated, err
}

func activateConnWithFrame(
	entries map[string]*connEntry,
	key string,
	conn *wsconn.WSConn,
	frameBytes []byte,
	onActivate func(),
) (bool, error) {
	entry, found := entries[key]
	if !found || entry.conn != conn {
		return false, nil
	}
	if len(frameBytes) > 0 {
		if err := conn.TrySendRawBytes(frameBytes); err != nil {
			delete(entries, key)
			return false, err
		}
	}
	if !entry.active {
		entry.active = true
		if onActivate != nil {
			onActivate()
		}
	}
	return true, nil
}

// UnregisterHost removes a host connection if it is currently registered.
// If a newer connection has already replaced it, this returns false and does nothing.
func (r *Registry) UnregisterHost(hostID string, conn *wsconn.WSConn) bool {
	var removed, wasActive bool
	r.mu.Lock()
	if current, found := r.hosts[hostID]; found && current.conn == conn {
		delete(r.hosts, hostID)
		removed = true
		wasActive = current.active
	}
	r.mu.Unlock()

	if !removed {
		return false
	}
	r.logger.Info("host connection unregistered",
		slog.String("host_id", hostID),
		slog.String("conn_id", conn.ID()),
	)
	if wasActive {
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeHost,
			ActorID:    conn.ID(),
			Action:     audit.ActionHostDisconnect,
			TargetType: "host",
			TargetID:   hostID,
			Outcome:    "ok",
		})
	}
	return true
}

// EvictHost atomically removes and returns the currently registered host
// connection (active or pending) for hostID, if any. Only the caller that removes
// the connection receives it, preventing duplicate eviction frames during concurrent revokes.
func (r *Registry) EvictHost(hostID string) *wsconn.WSConn {
	var evicted *wsconn.WSConn
	var wasActive bool
	r.mu.Lock()
	if entry, found := r.hosts[hostID]; found {
		delete(r.hosts, hostID)
		entry.conn.MarkRevoked()
		evicted = entry.conn
		wasActive = entry.active
	}
	r.mu.Unlock()

	if evicted == nil {
		return nil
	}
	r.logger.Info("host connection evicted",
		slog.String("host_id", hostID),
		slog.String("conn_id", evicted.ID()),
	)
	if wasActive {
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeHost,
			ActorID:    evicted.ID(),
			Action:     audit.ActionHostDisconnect,
			TargetType: "host",
			TargetID:   hostID,
			Outcome:    "ok",
		})
	}
	return evicted
}

// LockHostLifecycle serializes host WS admission/registration and host revocation
// eviction for a given hostID without holding r.mu across SQLite or WS I/O.
func (r *Registry) LockHostLifecycle(hostID string) func() {
	return acquireLifecycleLock(&r.hostLockMu, &r.hostLocks, hostID)
}

// HostLifecycleRefs returns the current reference count (holders + waiters) on
// hostID's lifecycle lock.
func (r *Registry) HostLifecycleRefs(hostID string) int {
	return lifecycleLockRefs(&r.hostLockMu, r.hostLocks, hostID)
}

// LockAdminSessionLifecycle serializes admin WS admission/activation and session
// revocation eviction for a given admin sessionID without holding r.mu across SQLite or WS I/O.
func (r *Registry) LockAdminSessionLifecycle(sessionID string) func() {
	return acquireLifecycleLock(&r.adminLockMu, &r.adminLocks, sessionID)
}

// AdminSessionLifecycleRefs returns the current reference count (holders + waiters) on
// sessionID's lifecycle lock.
func (r *Registry) AdminSessionLifecycleRefs(sessionID string) int {
	return lifecycleLockRefs(&r.adminLockMu, r.adminLocks, sessionID)
}

func acquireLifecycleLock(mapMu *sync.Mutex, locks *map[string]*lifecycleLockEntry, key string) func() {
	mapMu.Lock()
	if *locks == nil {
		*locks = make(map[string]*lifecycleLockEntry)
	}
	entry, ok := (*locks)[key]
	if !ok {
		entry = &lifecycleLockEntry{}
		(*locks)[key] = entry
	}
	entry.refs++
	mapMu.Unlock()

	entry.mu.Lock()
	var unlockOnce sync.Once
	return func() {
		unlockOnce.Do(func() {
			entry.mu.Unlock()
			mapMu.Lock()
			entry.refs--
			if entry.refs == 0 {
				delete(*locks, key)
			}
			mapMu.Unlock()
		})
	}
}

func lifecycleLockRefs(mapMu *sync.Mutex, locks map[string]*lifecycleLockEntry, key string) int {
	mapMu.Lock()
	defer mapMu.Unlock()
	if entry, ok := locks[key]; ok {
		return entry.refs
	}
	return 0
}

// GetHost returns the active connection for a host ID, if online.
// Pending connections awaiting auth.ok publication are not returned.
func (r *Registry) GetHost(hostID string) (*wsconn.WSConn, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()

	entry, found := r.hosts[hostID]
	if !found || !entry.active {
		return nil, false
	}
	return entry.conn, true
}

// IsHostOnline returns true if the host is currently registered, active, and connected.
func (r *Registry) IsHostOnline(hostID string) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()

	entry, found := r.hosts[hostID]
	return found && entry.active
}

// RegisterAdmin registers an authenticated admin connection as immediately active/routable.
func (r *Registry) RegisterAdmin(conn *wsconn.WSConn) {
	r.registerAdmin(conn, true)
}

// RegisterPendingAdmin registers an admin connection as evictable by session revocation
// or shutdown without exposing it to GetAdmins until ActivateAdminWithFrame succeeds.
func (r *Registry) RegisterPendingAdmin(conn *wsconn.WSConn) {
	r.registerAdmin(conn, false)
}

func (r *Registry) registerAdmin(conn *wsconn.WSConn, active bool) {
	r.mu.Lock()
	r.admins[conn.ID()] = &connEntry{conn: conn, active: active}
	r.mu.Unlock()

	if active {
		r.logger.Info("admin connection registered", slog.String("conn_id", conn.ID()))
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    conn.ID(),
			Action:     audit.ActionAdminConnect,
			TargetType: "relay",
			TargetID:   "admin_session",
			Outcome:    "ok",
		})
	}
}

// ActivateAdmin transitions a pending admin registration to active/routable only if
// conn is still registered and has not already been closed.
func (r *Registry) ActivateAdmin(conn *wsconn.WSConn) bool {
	activated, err := r.ActivateAdminWithFrame(conn, nil)
	return activated && err == nil
}

// ActivateAdminWithFrame atomically enqueues frameBytes (auth.ok) into conn's FIFO
// send queue and activates the pending admin registration under r.mu so that:
//   - auth.ok is never enqueued onto an evicted or closed connection,
//   - no outbound broadcast (event/snapshot/draining) can be enqueued ahead of auth.ok, and
//   - as soon as the admin observes auth.ok, GetAdmins already observes active=true.
//
// Enqueuing is strictly non-blocking: on ErrBackpressure or draining, the pending entry
// is removed under r.mu and closing the connection is left to the caller outside r.mu.
func (r *Registry) ActivateAdminWithFrame(conn *wsconn.WSConn, frameBytes []byte) (bool, error) {
	if conn == nil || conn.Context().Err() != nil {
		return false, wsconn.ErrClosed
	}

	newlyActivated := false
	r.mu.Lock()
	if r.draining.Load() {
		delete(r.admins, conn.ID())
		r.mu.Unlock()
		return false, wsconn.ErrClosed
	}
	activated, err := activateConnWithFrame(r.admins, conn.ID(), conn, frameBytes, func() {
		newlyActivated = true
	})
	r.mu.Unlock()

	if newlyActivated {
		r.logger.Info("admin connection registered", slog.String("conn_id", conn.ID()))
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    conn.ID(),
			Action:     audit.ActionAdminConnect,
			TargetType: "relay",
			TargetID:   "admin_session",
			Outcome:    "ok",
		})
	}
	return activated, err
}

// UnregisterAdmin removes an admin connection.
func (r *Registry) UnregisterAdmin(conn *wsconn.WSConn) bool {
	var removed, wasActive bool
	r.mu.Lock()
	if current, found := r.admins[conn.ID()]; found && current.conn == conn {
		delete(r.admins, conn.ID())
		removed = true
		wasActive = current.active
	}
	r.mu.Unlock()

	if !removed {
		return false
	}
	r.logger.Info("admin connection unregistered", slog.String("conn_id", conn.ID()))
	if wasActive {
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    conn.ID(),
			Action:     audit.ActionAdminDisconnect,
			TargetType: "relay",
			TargetID:   "admin_session",
			Outcome:    "ok",
		})
	}
	return true
}

// GetAdmins returns a snapshot list of all currently active admin connections.
// Pending connections awaiting auth.ok publication are not returned.
func (r *Registry) GetAdmins() []*wsconn.WSConn {
	r.mu.RLock()
	defer r.mu.RUnlock()

	list := make([]*wsconn.WSConn, 0, len(r.admins))
	for _, entry := range r.admins {
		if entry.active {
			list = append(list, entry.conn)
		}
	}
	return list
}

// GetHosts returns a snapshot list of all currently active host connections.
func (r *Registry) GetHosts() []*wsconn.WSConn {
	r.mu.RLock()
	defer r.mu.RUnlock()

	list := make([]*wsconn.WSConn, 0, len(r.hosts))
	for _, entry := range r.hosts {
		if entry.active {
			list = append(list, entry.conn)
		}
	}
	return list
}

// SetDraining marks the registry as entering draining / shutdown state.
func (r *Registry) SetDraining(draining bool) {
	r.draining.Store(draining)
}

// IsDraining returns true if server is draining connections.
func (r *Registry) IsDraining() bool {
	return r.draining.Load()
}

// CloseAll closes all registered host (active and pending) and admin (active and pending) connections cleanly.
func (r *Registry) CloseAll(reason string) {
	r.mu.Lock()
	toClose := make([]*wsconn.WSConn, 0, len(r.hosts)+len(r.admins))
	for hostID, entry := range r.hosts {
		entry.conn.DisableSend()
		toClose = append(toClose, entry.conn)
		delete(r.hosts, hostID)
	}
	for id, entry := range r.admins {
		entry.conn.DisableSend()
		toClose = append(toClose, entry.conn)
		delete(r.admins, id)
	}
	r.mu.Unlock()

	for _, conn := range toClose {
		conn.Close(websocket.StatusGoingAway, reason)
	}
}

type evictedAdminRecord struct {
	conn   *wsconn.WSConn
	active bool
}

// EvictAdminSession atomically removes and marks revoked all admin WebSocket
// connections (active or pending) associated with sessionID without performing
// blocking WebSocket close or logging I/O under r.mu. Callers are responsible for
// closing the returned connections after releasing locks.
func (r *Registry) EvictAdminSession(sessionID string) []*wsconn.WSConn {
	var records []evictedAdminRecord
	r.mu.Lock()
	for id, entry := range r.admins {
		if entry.conn.AdminID() == sessionID {
			entry.conn.MarkRevoked()
			delete(r.admins, id)
			records = append(records, evictedAdminRecord{conn: entry.conn, active: entry.active})
		}
	}
	r.mu.Unlock()

	if len(records) == 0 {
		return nil
	}
	toClose := make([]*wsconn.WSConn, 0, len(records))
	for _, rec := range records {
		toClose = append(toClose, rec.conn)
		r.logger.Info("admin connection closed by session invalidation",
			slog.String("session_id", sessionID),
			slog.String("conn_id", rec.conn.ID()),
		)
		if rec.active {
			r.auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeAdmin,
				ActorID:    rec.conn.ID(),
				Action:     audit.ActionAdminDisconnect,
				TargetType: "relay",
				TargetID:   "admin_session",
				Outcome:    "ok",
			})
		}
	}
	return toClose
}

// EvictAdminConn atomically removes and marks revoked a specific admin WebSocket
// connection (active or pending) if it is still registered. Returns true only
// to the single caller that wins eviction.
func (r *Registry) EvictAdminConn(conn *wsconn.WSConn) bool {
	if conn == nil {
		return false
	}
	var evicted, wasActive bool
	r.mu.Lock()
	if entry, found := r.admins[conn.ID()]; found && entry.conn == conn {
		entry.conn.MarkRevoked()
		delete(r.admins, conn.ID())
		evicted = true
		wasActive = entry.active
	}
	r.mu.Unlock()

	if !evicted {
		return false
	}
	r.logger.Info("admin connection evicted",
		slog.String("session_id", conn.AdminID()),
		slog.String("conn_id", conn.ID()),
	)
	if wasActive {
		r.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    conn.ID(),
			Action:     audit.ActionAdminDisconnect,
			TargetType: "relay",
			TargetID:   "admin_session",
			Outcome:    "ok",
		})
	}
	return true
}

// AdminSessionIDsForFamily returns the distinct non-empty session IDs of any
// currently registered (active or pending) admin connections in tokenFamilyID.
func (r *Registry) AdminSessionIDsForFamily(familyID string) []string {
	if familyID == "" {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()

	seen := make(map[string]struct{})
	var sessionIDs []string
	for _, entry := range r.admins {
		if entry.conn.TokenFamilyID() == familyID {
			if sid := entry.conn.AdminID(); sid != "" {
				if _, ok := seen[sid]; !ok {
					seen[sid] = struct{}{}
					sessionIDs = append(sessionIDs, sid)
				}
			}
		}
	}
	return sessionIDs
}

// EvictAdminFamily atomically removes and marks revoked all admin WebSocket
// connections (active or pending) belonging to tokenFamilyID without performing
// blocking WebSocket close or logging I/O under r.mu.
func (r *Registry) EvictAdminFamily(familyID string) []*wsconn.WSConn {
	if familyID == "" {
		return nil
	}
	var records []evictedAdminRecord
	r.mu.Lock()
	for id, entry := range r.admins {
		if entry.conn.TokenFamilyID() == familyID {
			entry.conn.MarkRevoked()
			delete(r.admins, id)
			records = append(records, evictedAdminRecord{conn: entry.conn, active: entry.active})
		}
	}
	r.mu.Unlock()

	if len(records) == 0 {
		return nil
	}
	toClose := make([]*wsconn.WSConn, 0, len(records))
	for _, rec := range records {
		toClose = append(toClose, rec.conn)
		r.logger.Info("admin connection closed by token family revocation",
			slog.String("token_family_id", familyID),
			slog.String("session_id", rec.conn.AdminID()),
			slog.String("conn_id", rec.conn.ID()),
		)
		if rec.active {
			r.auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeAdmin,
				ActorID:    rec.conn.ID(),
				Action:     audit.ActionAdminDisconnect,
				TargetType: "relay",
				TargetID:   "admin_session",
				Outcome:    "ok",
			})
		}
	}
	return toClose
}

// CloseAdminSession closes any admin WebSocket connections (active or pending)
// associated with sessionID outside r.mu so WS close I/O never holds the registry lock.
func (r *Registry) CloseAdminSession(sessionID string, reason string) {
	for _, conn := range r.EvictAdminSession(sessionID) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		conn.SendRevocationAndClose(ctx, nil, websocket.StatusNormalClosure, reason)
		cancel()
	}
}
