package registry

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/wsconn"
)

func TestRegistry_HostLifecycleAndReplacement(t *testing.T) {
	logger := slog.Default()
	auditLog := audit.NewLogger(logger)
	reg := New(logger, auditLog)

	hostID := "host_test_001"

	// Mock connections
	c1 := wsconn.NewWSConn(nil, wsconn.Config{})
	c1.SetRole("host")
	c1.SetHostID(hostID)

	c2 := wsconn.NewWSConn(nil, wsconn.Config{})
	c2.SetRole("host")
	c2.SetHostID(hostID)

	// 1. Initial registration
	old := reg.RegisterHost(hostID, c1)
	if old != nil {
		t.Fatalf("expected nil old connection on first register, got %v", old)
	}
	if !reg.IsHostOnline(hostID) {
		t.Fatalf("expected host %s to be online", hostID)
	}
	retrieved, ok := reg.GetHost(hostID)
	if !ok || retrieved != c1 {
		t.Fatalf("expected retrieved host connection to match c1")
	}

	// 2. Replacement
	old = reg.RegisterHost(hostID, c2)
	if old != c1 {
		t.Fatalf("expected old connection to be c1, got %v", old)
	}
	retrieved, ok = reg.GetHost(hostID)
	if !ok || retrieved != c2 {
		t.Fatalf("expected retrieved host connection to match c2")
	}

	// 3. Stale unregister of c1 should NOT remove c2
	unreg := reg.UnregisterHost(hostID, c1)
	if unreg {
		t.Fatalf("expected unregister of old c1 to return false")
	}
	if !reg.IsHostOnline(hostID) {
		t.Fatalf("expected host %s to still be online with c2", hostID)
	}

	// 4. Proper unregister of c2
	unreg = reg.UnregisterHost(hostID, c2)
	if !unreg {
		t.Fatalf("expected unregister of c2 to return true")
	}
	if reg.IsHostOnline(hostID) {
		t.Fatalf("expected host %s to be offline after unregister", hostID)
	}
}

func TestRegistry_AdminLifecycle(t *testing.T) {
	logger := slog.Default()
	reg := New(logger, nil)

	c1 := wsconn.NewWSConn(nil, wsconn.Config{})
	c2 := wsconn.NewWSConn(nil, wsconn.Config{})

	reg.RegisterAdmin(c1)
	reg.RegisterAdmin(c2)

	admins := reg.GetAdmins()
	if len(admins) != 2 {
		t.Fatalf("expected 2 admins, got %d", len(admins))
	}

	reg.UnregisterAdmin(c1)
	admins = reg.GetAdmins()
	if len(admins) != 1 || admins[0] != c2 {
		t.Fatalf("expected 1 admin (c2), got %d", len(admins))
	}
}

func TestRegistry_ConcurrentAccess(t *testing.T) {
	logger := slog.Default()
	reg := New(logger, nil)

	var wg sync.WaitGroup
	const numGoroutines = 50

	for i := 0; i < numGoroutines; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			conn := wsconn.NewWSConn(nil, wsconn.Config{})
			hostID := "host_concurrent"

			old := reg.RegisterHost(hostID, conn)
			_ = old

			_ = reg.IsHostOnline(hostID)
			_, _ = reg.GetHost(hostID)

			reg.RegisterAdmin(conn)
			_ = reg.GetAdmins()

			reg.UnregisterAdmin(conn)
			reg.UnregisterHost(hostID, conn)
		}(i)
	}

	wg.Wait()
}

func TestRegistry_EvictHost_ExclusiveOwnership(t *testing.T) {
	reg := New(slog.Default(), nil)
	const hostID = "host_evict_01"

	c1 := wsconn.NewWSConn(nil, wsconn.Config{})
	c1.SetRole("host")
	c1.SetHostID(hostID)
	reg.RegisterHost(hostID, c1)

	const callers = 12
	start := make(chan struct{})
	var wg sync.WaitGroup
	won := make(chan *wsconn.WSConn, callers)

	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if evicted := reg.EvictHost(hostID); evicted != nil {
				won <- evicted
			}
		}()
	}

	close(start)
	wg.Wait()
	close(won)

	var evictedConns []*wsconn.WSConn
	for c := range won {
		evictedConns = append(evictedConns, c)
	}
	if len(evictedConns) != 1 || evictedConns[0] != c1 {
		t.Fatalf("expected exactly 1 caller to win eviction of c1, got %d (%v)", len(evictedConns), evictedConns)
	}
	if reg.IsHostOnline(hostID) {
		t.Fatal("expected host to be offline after EvictHost")
	}
	if reg.UnregisterHost(hostID, c1) {
		t.Fatal("expected UnregisterHost after EvictHost to return false")
	}
}

func TestRegistry_LockHostLifecycle_SerializesAndCleansUp(t *testing.T) {
	reg := New(slog.Default(), nil)
	const hostID = "host_lock_01"

	const workers = 16
	start := make(chan struct{})
	var wg sync.WaitGroup
	var activeInCritical int
	var overlapDetected bool
	var checkMu sync.Mutex

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			unlock := reg.LockHostLifecycle(hostID)
			checkMu.Lock()
			if activeInCritical != 0 {
				overlapDetected = true
			}
			activeInCritical++
			checkMu.Unlock()

			checkMu.Lock()
			activeInCritical--
			checkMu.Unlock()
			unlock()
		}()
	}

	close(start)
	wg.Wait()

	if overlapDetected {
		t.Fatal("detected concurrent overlap inside LockHostLifecycle")
	}

	reg.hostLockMu.Lock()
	remaining := len(reg.hostLocks)
	reg.hostLockMu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected hostLocks map to be cleaned up, got %d entries", remaining)
	}
}

func TestRegistry_PendingHostAndActivation(t *testing.T) {
	reg := New(slog.Default(), nil)
	const hostID = "host_pending_01"

	activeOld := wsconn.NewWSConn(nil, wsconn.Config{})
	activeOld.SetRole("host")
	activeOld.SetHostID(hostID)
	reg.RegisterHost(hostID, activeOld)

	pending := wsconn.NewWSConn(nil, wsconn.Config{})
	pending.SetRole("host")
	pending.SetHostID(hostID)

	// RegisterPendingHost replaces old connection for eviction/closure, but stays invisible to routing/online queries.
	replaced := reg.RegisterPendingHost(hostID, pending)
	if replaced != activeOld {
		t.Fatalf("expected activeOld replaced by pending, got %v", replaced)
	}
	if reg.IsHostOnline(hostID) {
		t.Fatal("pending host must not report IsHostOnline=true before ActivateHost")
	}
	if got, ok := reg.GetHost(hostID); ok || got != nil {
		t.Fatalf("pending host must not be returned by GetHost, got (%v, %t)", got, ok)
	}
	if hosts := reg.GetHosts(); len(hosts) != 0 {
		t.Fatalf("pending host must not be listed in GetHosts, got %d", len(hosts))
	}

	// EvictHost removes a pending host once; ActivateHost then fails.
	evicted := reg.EvictHost(hostID)
	if evicted != pending {
		t.Fatalf("expected EvictHost to return pending connection, got %v", evicted)
	}
	if second := reg.EvictHost(hostID); second != nil {
		t.Fatalf("expected idempotent second EvictHost to return nil, got %v", second)
	}
	if reg.ActivateHost(hostID, pending) {
		t.Fatal("expected ActivateHost to fail after eviction")
	}

	// Replaced pending connection cannot activate over newer connection.
	p1 := wsconn.NewWSConn(nil, wsconn.Config{})
	p2 := wsconn.NewWSConn(nil, wsconn.Config{})
	reg.RegisterPendingHost(hostID, p1)
	if old := reg.RegisterPendingHost(hostID, p2); old != p1 {
		t.Fatalf("expected p1 replaced by p2, got %v", old)
	}
	if reg.ActivateHost(hostID, p1) {
		t.Fatal("stale p1 must not activate over p2")
	}
	if !reg.ActivateHost(hostID, p2) {
		t.Fatal("expected current p2 to activate")
	}
	if !reg.IsHostOnline(hostID) {
		t.Fatal("expected host online after ActivateHost(p2)")
	}
	if got, ok := reg.GetHost(hostID); !ok || got != p2 {
		t.Fatalf("expected GetHost to return (p2, true), got (%v, %t)", got, ok)
	}
	if hosts := reg.GetHosts(); len(hosts) != 1 || hosts[0] != p2 {
		t.Fatalf("expected GetHosts to return [p2], got %v", hosts)
	}

	// Closed pending connection cannot activate, and CloseAll closes pending entries too.
	p3 := wsconn.NewWSConn(nil, wsconn.Config{})
	reg.RegisterPendingHost(hostID, p3)
	p3.Close(1000, "closed_before_activate")
	if reg.ActivateHost(hostID, p3) {
		t.Fatal("closed pending host must not activate")
	}
	if !reg.UnregisterHost(hostID, p3) {
		t.Fatal("expected UnregisterHost to clean up unactivated p3")
	}

	p4 := wsconn.NewWSConn(nil, wsconn.Config{})
	reg.RegisterPendingHost(hostID, p4)
	reg.CloseAll("shutdown")
	if p4.Context().Err() == nil {
		t.Fatal("expected CloseAll to close pending host connection")
	}
	if reg.ActivateHost(hostID, p4) {
		t.Fatal("expected ActivateHost to fail after CloseAll")
	}

	// ActivateHostWithFrame atomically enqueues frameBytes and activates only when still owned and sendable.
	p5 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	reg.RegisterPendingHost(hostID, p5)
	if activated, err := reg.ActivateHostWithFrame(hostID, p5, []byte(`{"type":"auth.ok"}`)); err != nil || !activated {
		t.Fatalf("expected ActivateHostWithFrame to succeed, activated=%t err=%v", activated, err)
	}
	if !reg.IsHostOnline(hostID) {
		t.Fatal("expected host online after ActivateHostWithFrame")
	}
	select {
	case got := <-p5.SendQueue():
		if string(got) != `{"type":"auth.ok"}` {
			t.Fatalf("unexpected queued frame: %s", string(got))
		}
	default:
		t.Fatal("expected auth.ok bytes enqueued atomically in SendQueue")
	}

	// Send failure on ActivateHostWithFrame cleans up pending entry and leaves host offline.
	p6 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	reg.RegisterPendingHost(hostID, p6)
	p6.DisableSend()
	if activated, err := reg.ActivateHostWithFrame(hostID, p6, []byte(`{"type":"auth.ok"}`)); err == nil || activated {
		t.Fatalf("expected ActivateHostWithFrame failure when send disabled, activated=%t err=%v", activated, err)
	}
	if reg.IsHostOnline(hostID) || reg.EvictHost(hostID) != nil {
		t.Fatal("expected failed ActivateHostWithFrame to remove pending entry")
	}
}

func TestRegistry_ActivateHostWithFrame_BackpressureNonBlockingAndCleanup(t *testing.T) {
	reg := New(slog.Default(), nil)
	const hostA = "host_bp_a"
	const hostB = "host_bp_b"

	pA := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 1})
	reg.RegisterPendingHost(hostA, pA)
	if err := pA.TrySendRawBytes([]byte(`{"type":"ping"}`)); err != nil {
		t.Fatalf("prefill send queue: %v", err)
	}

	activated, err := reg.ActivateHostWithFrame(hostA, pA, []byte(`{"type":"auth.ok"}`))
	if activated || !errors.Is(err, wsconn.ErrBackpressure) {
		t.Fatalf("expected (false, ErrBackpressure), got (%t, %v)", activated, err)
	}
	// Connection close is left to the caller outside r.mu / lifecycle locks.
	if pA.Context().Err() != nil {
		t.Fatalf("expected ActivateHostWithFrame not to close conn under lock, ctx err=%v", pA.Context().Err())
	}
	if reg.IsHostOnline(hostA) || reg.EvictHost(hostA) != nil {
		t.Fatal("expected backpressure failure to remove pending hostA entry")
	}
	pA.CloseWithBackpressure()
	if pA.Context().Err() == nil {
		t.Fatal("expected caller CloseWithBackpressure to cancel conn context")
	}

	// Unrelated hostB activates normally.
	pB := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 2})
	reg.RegisterPendingHost(hostB, pB)
	if okB, errB := reg.ActivateHostWithFrame(hostB, pB, []byte(`{"type":"auth.ok"}`)); errB != nil || !okB {
		t.Fatalf("expected hostB activation to succeed, ok=%t err=%v", okB, errB)
	}
	if !reg.IsHostOnline(hostB) {
		t.Fatal("expected hostB online")
	}
}

func TestRegistry_LockAdminSessionLifecycle_SerializesAndCleansUp(t *testing.T) {
	reg := New(slog.Default(), nil)
	const sessID = "sess_lock_01"

	const workers = 16
	start := make(chan struct{})
	var wg sync.WaitGroup
	var activeInCritical int
	var overlapDetected bool
	var checkMu sync.Mutex

	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			unlock := reg.LockAdminSessionLifecycle(sessID)
			checkMu.Lock()
			if activeInCritical != 0 {
				overlapDetected = true
			}
			activeInCritical++
			checkMu.Unlock()

			checkMu.Lock()
			activeInCritical--
			checkMu.Unlock()
			unlock()
		}()
	}

	close(start)
	wg.Wait()

	if overlapDetected {
		t.Fatal("detected concurrent overlap inside LockAdminSessionLifecycle")
	}
	if refs := reg.AdminSessionLifecycleRefs(sessID); refs != 0 {
		t.Fatalf("expected adminLocks refs to be cleaned up, got %d", refs)
	}
}

func TestRegistry_PendingAdminAndActivation(t *testing.T) {
	reg := New(slog.Default(), nil)
	const sessID = "sess_pending_admin_01"

	// 1. RegisterPendingAdmin stays invisible to GetAdmins, while CloseAdminSession evicts it.
	p1 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	p1.SetRole("admin")
	p1.SetAdminID(sessID)
	reg.RegisterPendingAdmin(p1)
	if admins := reg.GetAdmins(); len(admins) != 0 {
		t.Fatalf("pending admin must not be returned by GetAdmins, got %d", len(admins))
	}
	reg.CloseAdminSession(sessID, "logout")
	if p1.Context().Err() == nil {
		t.Fatal("expected CloseAdminSession to close pending admin connection")
	}
	if activated, err := reg.ActivateAdminWithFrame(p1, []byte(`{"type":"auth.ok"}`)); activated || err == nil {
		t.Fatalf("expected ActivateAdminWithFrame to fail after CloseAdminSession, activated=%t err=%v", activated, err)
	}
	if admins := reg.GetAdmins(); len(admins) != 0 {
		t.Fatalf("expected 0 active admins after revocation of pending admin, got %d", len(admins))
	}

	// 2. UnregisterAdmin cleans up unactivated pending entry.
	p2 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	p2.SetAdminID(sessID)
	reg.RegisterPendingAdmin(p2)
	if !reg.UnregisterAdmin(p2) {
		t.Fatal("expected UnregisterAdmin to clean up pending p2")
	}
	if reg.ActivateAdmin(p2) {
		t.Fatal("expected ActivateAdmin to fail after UnregisterAdmin")
	}

	// 3. ActivateAdminWithFrame atomically enqueues auth.ok and activates p3.
	p3 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	p3.SetAdminID(sessID)
	reg.RegisterPendingAdmin(p3)
	if activated, err := reg.ActivateAdminWithFrame(p3, []byte(`{"type":"auth.ok"}`)); err != nil || !activated {
		t.Fatalf("expected ActivateAdminWithFrame to succeed, activated=%t err=%v", activated, err)
	}
	if admins := reg.GetAdmins(); len(admins) != 1 || admins[0] != p3 {
		t.Fatalf("expected GetAdmins to return [p3], got %v", admins)
	}
	select {
	case got := <-p3.SendQueue():
		if string(got) != `{"type":"auth.ok"}` {
			t.Fatalf("unexpected queued frame: %s", string(got))
		}
	default:
		t.Fatal("expected auth.ok bytes enqueued atomically in SendQueue")
	}

	// 4. CloseAll closes pending admin connections cleanly and SetDraining blocks activation.
	p4 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	p4.SetAdminID("sess_pending_admin_02")
	reg.RegisterPendingAdmin(p4)
	reg.CloseAll("shutdown")
	if p4.Context().Err() == nil {
		t.Fatal("expected CloseAll to close pending admin connection")
	}
	if reg.ActivateAdmin(p4) {
		t.Fatal("expected ActivateAdmin to fail after CloseAll")
	}

	p5 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	p5.SetAdminID("sess_pending_admin_03")
	reg.RegisterPendingAdmin(p5)
	reg.SetDraining(true)
	if activated, err := reg.ActivateAdminWithFrame(p5, []byte(`{"type":"auth.ok"}`)); activated || !errors.Is(err, wsconn.ErrClosed) {
		t.Fatalf("expected draining ActivateAdminWithFrame to fail with ErrClosed, activated=%t err=%v", activated, err)
	}
	if reg.UnregisterAdmin(p5) {
		t.Fatal("expected draining failure to already remove pending p5")
	}
}

func TestRegistry_ActivateAdminWithFrame_BackpressureNonBlockingAndCleanup(t *testing.T) {
	reg := New(slog.Default(), nil)
	p := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 1})
	p.SetAdminID("sess_bp")
	reg.RegisterPendingAdmin(p)
	if err := p.TrySendRawBytes([]byte(`{"type":"ping"}`)); err != nil {
		t.Fatalf("prefill send queue: %v", err)
	}

	activated, err := reg.ActivateAdminWithFrame(p, []byte(`{"type":"auth.ok"}`))
	if activated || !errors.Is(err, wsconn.ErrBackpressure) {
		t.Fatalf("expected (false, ErrBackpressure), got (%t, %v)", activated, err)
	}
	if p.Context().Err() != nil {
		t.Fatalf("expected ActivateAdminWithFrame not to close conn under lock, ctx err=%v", p.Context().Err())
	}
	if len(reg.GetAdmins()) != 0 || reg.UnregisterAdmin(p) {
		t.Fatal("expected backpressure failure to remove pending admin entry")
	}
	p.CloseWithBackpressure()
	if p.Context().Err() == nil {
		t.Fatal("expected caller CloseWithBackpressure to cancel conn context")
	}
}

func TestRegistry_AdminFamilyAndSingleConnEviction(t *testing.T) {
	reg := New(slog.Default(), nil)

	cFamA1 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	cFamA1.SetRole("admin")
	cFamA1.SetAdminID("sess_a1")
	cFamA1.SetTokenFamilyID("fam_a")
	reg.RegisterAdmin(cFamA1)

	cFamA2Pending := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	cFamA2Pending.SetRole("admin")
	cFamA2Pending.SetAdminID("sess_a2")
	cFamA2Pending.SetTokenFamilyID("fam_a")
	reg.RegisterPendingAdmin(cFamA2Pending)

	cFamB := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	cFamB.SetRole("admin")
	cFamB.SetAdminID("sess_b1")
	cFamB.SetTokenFamilyID("fam_b")
	reg.RegisterAdmin(cFamB)

	famASessions := reg.AdminSessionIDsForFamily("fam_a")
	if len(famASessions) != 2 {
		t.Fatalf("expected 2 sessions in fam_a, got %v", famASessions)
	}

	// Single-connection eviction wins at most once and does not touch other sessions.
	if !reg.EvictAdminConn(cFamA1) {
		t.Fatal("expected first EvictAdminConn(cFamA1) to succeed")
	}
	if reg.EvictAdminConn(cFamA1) {
		t.Fatal("expected second EvictAdminConn(cFamA1) to return false")
	}
	if !cFamA1.IsRevoked() {
		t.Fatal("expected EvictAdminConn to mark cFamA1 revoked")
	}

	// EvictAdminFamily evicts remaining fam_a entries (including pending) while keeping fam_b active.
	evicted := reg.EvictAdminFamily("fam_a")
	if len(evicted) != 1 || evicted[0] != cFamA2Pending || !cFamA2Pending.IsRevoked() {
		t.Fatalf("expected only cFamA2Pending evicted from fam_a, got %v", evicted)
	}
	admins := reg.GetAdmins()
	if len(admins) != 1 || admins[0] != cFamB {
		t.Fatalf("expected cFamB to remain active in GetAdmins, got %v", admins)
	}
	if len(reg.AdminSessionIDsForFamily("fam_a")) != 0 {
		t.Fatalf("expected no remaining fam_a sessions in registry")
	}
}

type blockingLogHandler struct {
	mu      sync.Mutex
	armed   bool
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (h *blockingLogHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h *blockingLogHandler) Handle(_ context.Context, r slog.Record) error {
	h.mu.Lock()
	armed := h.armed
	entered := h.entered
	release := h.release
	h.mu.Unlock()
	if armed && r.Message == "admin connection closed by session invalidation" {
		h.once.Do(func() { close(entered) })
		<-release
	}
	return nil
}
func (h *blockingLogHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *blockingLogHandler) WithGroup(string) slog.Handler      { return h }

func TestRegistry_BlockingLoggerDoesNotHoldGlobalLock(t *testing.T) {
	handler := &blockingLogHandler{
		armed:   true,
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	defer handler.once.Do(func() { close(handler.release) })

	logger := slog.New(handler)
	reg := New(logger, audit.NewLogger(logger))

	c1 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	c1.SetRole("admin")
	c1.SetAdminID("sess_blocking_log")
	c1.SetTokenFamilyID("fam_blocking_log")
	reg.RegisterAdmin(c1)

	cOther := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
	cOther.SetRole("admin")
	cOther.SetAdminID("sess_other_unblocked")
	cOther.SetTokenFamilyID("fam_other")
	reg.RegisterAdmin(cOther)

	evictDone := make(chan []*wsconn.WSConn, 1)
	go func() {
		evictDone <- reg.EvictAdminSession("sess_blocking_log")
	}()

	select {
	case <-handler.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for blocking logger inside EvictAdminSession")
	}

	// While EvictAdminSession is blocked inside logger.Info, unrelated registry
	// reads and registrations MUST proceed immediately without blocking on r.mu.
	opDone := make(chan struct{})
	go func() {
		defer close(opDone)
		admins := reg.GetAdmins()
		if len(admins) != 1 || admins[0] != cOther {
			t.Errorf("expected only cOther active while evict logs, got %v", admins)
		}
		cNew := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 4})
		cNew.SetRole("admin")
		cNew.SetAdminID("sess_new_concurrent")
		reg.RegisterAdmin(cNew)
	}()

	select {
	case <-opDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("registry operations blocked while EvictAdminSession logged")
	}

	close(handler.release)
	evicted := <-evictDone
	if len(evicted) != 1 || evicted[0] != c1 {
		t.Fatalf("expected c1 evicted, got %v", evicted)
	}
}
