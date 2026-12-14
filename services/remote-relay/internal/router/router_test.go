package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/registry"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/wsconn"
)

func setupTestRouter(t *testing.T) (*Router, *registry.Registry) {
	t.Helper()
	cfg := config.DefaultConfig()
	cfg.RPCTimeout = 200 * time.Millisecond
	logger := slog.Default()
	auditLogger := audit.NewLogger(logger)
	reg := registry.New(logger, auditLogger)
	rtr := New(cfg, reg, logger, auditLogger)
	return rtr, reg
}

func TestRouter_HandleAdminPing(t *testing.T) {
	rtr, _ := setupTestRouter(t)
	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	pingEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypePing,
		ID:      "ping_001",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"nonce":"nonce123"}`),
	}

	err := rtr.HandleAdminFrame(adminConn, pingEnv)
	if err != nil {
		t.Fatalf("expected ping handling to succeed, got %v", err)
	}
}

func TestRouter_AdminRpcRequest_TargetHostOffline(t *testing.T) {
	rtr, _ := setupTestRouter(t)
	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	rpcEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      "req_test_001",
		HostID:  "host_offline_id",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.list","params":{}}`),
	}

	err := rtr.HandleAdminFrame(adminConn, rpcEnv)
	if err != nil {
		t.Fatalf("expected handler to complete, got %v", err)
	}

	// Should not have registered in pending
	rtr.pendingMu.Lock()
	_, found := rtr.pending["req_test_001"]
	rtr.pendingMu.Unlock()
	if found {
		t.Fatal("expected no pending RPC for offline host")
	}
}

func TestRouter_AdminRpcRequest_Expired(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_online_id"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	expiredTime := time.Now().Add(-5 * time.Second).UTC().Format(time.RFC3339Nano)
	rpcEnv := &protocol.Envelope{
		V:              1,
		Type:           protocol.FrameTypeRpcRequest,
		ID:             "req_test_expired",
		HostID:         hostID,
		SentAt:         time.Now().UTC().Format(time.RFC3339Nano),
		ExpiresAt:      expiredTime,
		IdempotencyKey: "idempotency_key_test_12345678",
		Payload:        json.RawMessage(`{"method":"conversation.create","params":{}}`),
	}

	err := rtr.HandleAdminFrame(adminConn, rpcEnv)
	if err != nil {
		t.Fatalf("expected handler to complete, got %v", err)
	}

	rtr.pendingMu.Lock()
	_, found := rtr.pending["req_test_expired"]
	rtr.pendingMu.Unlock()
	if found {
		t.Fatal("expected expired RPC not to be registered in pending")
	}
}

func TestRouter_AdminRpcRequest_SuccessAndResponse(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_active_01"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	reqID := "req_roundtrip_001"
	rpcReqEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.list","params":{}}`),
	}

	err := rtr.HandleAdminFrame(adminConn, rpcReqEnv)
	if err != nil {
		t.Fatalf("expected handleAdminRpcRequest to succeed, got %v", err)
	}

	rtr.pendingMu.Lock()
	pRPC, found := rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if !found || pRPC == nil {
		t.Fatal("expected pending RPC to be registered")
	}

	// Host sends back rpc.response
	rpcRespEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcResponse,
		ID:      "msg_resp_001",
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"requestId":"req_roundtrip_001","ok":true,"result":{"conversations":[]}}`),
	}

	err = rtr.HandleHostFrame(hostConn, rpcRespEnv)
	if err != nil {
		t.Fatalf("expected HandleHostFrame to succeed, got %v", err)
	}

	rtr.pendingMu.Lock()
	_, found = rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if found {
		t.Fatal("expected pending RPC to be deleted after response")
	}
}

func TestRouter_RPCTimeout(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	rtr.cfg.RPCTimeout = 50 * time.Millisecond

	hostID := "host_timeout_01"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	reqID := "req_will_timeout_001"
	rpcReqEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.list","params":{}}`),
	}

	_ = rtr.HandleAdminFrame(adminConn, rpcReqEnv)

	// Wait for timeout
	time.Sleep(120 * time.Millisecond)

	rtr.pendingMu.Lock()
	_, found := rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if found {
		t.Fatal("expected pending RPC to be cleaned up after timeout")
	}
}

func TestRouter_OnHostDisconnect_CleansPending(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_disconnect_01"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	reqID := "req_host_disc_001"
	rpcReqEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.list","params":{}}`),
	}

	_ = rtr.HandleAdminFrame(adminConn, rpcReqEnv)

	// Disconnect host
	rtr.OnHostDisconnect(hostID, hostConn)

	rtr.pendingMu.Lock()
	_, found := rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if found {
		t.Fatal("expected pending RPC to be cleaned up on host disconnect")
	}
}

func TestRouter_OnAdminDisconnect_CleansPending(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_admin_disc_01"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	reqID := "req_admin_disc_001"
	rpcReqEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.list","params":{}}`),
	}

	_ = rtr.HandleAdminFrame(adminConn, rpcReqEnv)

	// Disconnect admin
	rtr.OnAdminDisconnect(adminConn)

	rtr.pendingMu.Lock()
	_, found := rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if found {
		t.Fatal("expected pending RPC to be cleaned up on admin disconnect")
	}
}

func TestRouter_HandleHostFrame_SpoofedHostID(t *testing.T) {
	rtr, _ := setupTestRouter(t)
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID("host_real_01")

	spoofedEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypePing,
		ID:      "msg_spoof_001",
		HostID:  "host_fake_01",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{}`),
	}

	err := rtr.HandleHostFrame(hostConn, spoofedEnv)
	if err == nil {
		t.Fatal("expected error on spoofed hostId")
	}
}

func TestRouter_HandleHostEvent_Broadcast(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_event_src"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	admin1 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	admin1.SetRole(protocol.RoleAdmin)
	admin2 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	admin2.SetRole(protocol.RoleAdmin)

	reg.RegisterAdmin(admin1)
	reg.RegisterAdmin(admin2)

	seq := int64(1)
	eventEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeEvent,
		ID:      "ev_001",
		HostID:  hostID,
		Seq:     &seq,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"name":"message.created","data":{"messageId":"m1"}}`),
	}

	err := rtr.HandleHostFrame(hostConn, eventEnv)
	if err != nil {
		t.Fatalf("expected host event handling to succeed, got %v", err)
	}
}

func TestRouter_HandleAdminUnexpectedFrame(t *testing.T) {
	rtr, _ := setupTestRouter(t)
	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	seq := int64(1)
	illegalEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeEvent,
		ID:      "ev_from_admin",
		HostID:  "host_01",
		Seq:     &seq,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"name":"message.created","data":{}}`),
	}

	err := rtr.HandleAdminFrame(adminConn, illegalEnv)
	if err == nil {
		t.Fatal("expected error when admin sends event frame")
	}
}

func TestRouter_AdminRpcRequest_DuplicateActiveID_Rejected(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_active_01"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	admin1 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	admin1.SetRole(protocol.RoleAdmin)
	admin2 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	admin2.SetRole(protocol.RoleAdmin)

	reqID := "req_dup_unit_001"
	req1 := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.list","params":{}}`),
	}

	err := rtr.HandleAdminFrame(admin1, req1)
	if err != nil {
		t.Fatalf("first rpc request should succeed, got %v", err)
	}

	// Second request with same reqID from another admin
	req2 := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.get","params":{}}`),
	}
	err = rtr.HandleAdminFrame(admin2, req2)
	if err != nil {
		t.Fatalf("handler should complete without crashing, got %v", err)
	}

	// First pending RPC should still be intact and point to admin1
	rtr.pendingMu.Lock()
	pRPC, found := rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if !found || pRPC.AdminConn != admin1 {
		t.Fatalf("expected original pending RPC to remain bound to admin1")
	}
}

func TestRouter_HandleHostFrame_StaleConnectionDiscarded(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_replaced_01"

	oldConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	oldConn.SetRole(protocol.RoleHost)
	oldConn.SetHostID(hostID)
	reg.RegisterHost(hostID, oldConn)

	newConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	newConn.SetRole(protocol.RoleHost)
	newConn.SetHostID(hostID)
	reg.RegisterHost(hostID, newConn)

	// oldConn attempts to send an event
	seq := int64(10)
	staleEvent := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeEvent,
		ID:      "ev_stale",
		HostID:  hostID,
		Seq:     &seq,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"name":"test","data":{}}`),
	}

	err := rtr.HandleHostFrame(oldConn, staleEvent)
	if err != nil {
		t.Fatalf("expected stale frame to be discarded cleanly, got %v", err)
	}
}

func TestRouter_HostReplacement_OldDisconnectDoesNotCleanNewHostPending(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_swap_01"

	host1 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	host1.SetRole(protocol.RoleHost)
	host1.SetHostID(hostID)
	reg.RegisterHost(hostID, host1)

	// Host 2 connects and replaces Host 1
	host2 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	host2.SetRole(protocol.RoleHost)
	host2.SetHostID(hostID)
	reg.RegisterHost(hostID, host2)

	// Admin sends RPC to Host 2
	admin := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	admin.SetRole(protocol.RoleAdmin)

	reqID := "req_for_host2"
	req := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.list","params":{}}`),
	}
	_ = rtr.HandleAdminFrame(admin, req)

	// Host 1 terminates and cleans up
	rtr.OnHostDisconnect(hostID, host1)

	// The pending RPC for host 2 MUST still exist!
	rtr.pendingMu.Lock()
	pRPC, found := rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if !found || pRPC.HostConn != host2 {
		t.Fatalf("pending RPC on host2 must not be cleaned up by host1 exit")
	}

	// Host 2 responds successfully
	resp := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcResponse,
		ID:      "resp_001",
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{}}`, reqID)),
	}
	err := rtr.HandleHostFrame(host2, resp)
	if err != nil {
		t.Fatalf("expected host2 response to succeed, got %v", err)
	}

	// Now pending map is clean
	rtr.pendingMu.Lock()
	_, found = rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if found {
		t.Fatal("expected pending RPC to be deleted after host2 response")
	}
}

func TestRouter_HandleHostFrame_StaleConnectionAllFrameTypesDiscarded(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_stale_all_01"

	admin := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	admin.SetRole(protocol.RoleAdmin)
	reg.RegisterAdmin(admin)

	oldConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	oldConn.SetRole(protocol.RoleHost)
	oldConn.SetHostID(hostID)
	reg.RegisterHost(hostID, oldConn)

	newConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	newConn.SetRole(protocol.RoleHost)
	newConn.SetHostID(hostID)
	reg.RegisterHost(hostID, newConn)

	// Admin sends RPC targeted to active host (newConn)
	reqID := "req_for_new_host"
	req := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.list","params":{}}`),
	}
	_ = rtr.HandleAdminFrame(admin, req)

	// 1. oldConn sends rpc.response -> must be discarded and NOT satisfy reqID
	staleResp := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcResponse,
		ID:      "resp_stale",
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{"stale":true}}`, reqID)),
	}
	err := rtr.HandleHostFrame(oldConn, staleResp)
	if err != nil {
		t.Fatalf("expected stale rpc.response to be discarded without error, got %v", err)
	}
	rtr.pendingMu.Lock()
	pRPC, found := rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if !found || pRPC.HostConn != newConn {
		t.Fatal("pending RPC on new host must not be modified or removed by stale rpc.response")
	}

	// 2. oldConn sends event -> must be discarded
	seq := int64(1)
	staleEvent := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeEvent,
		ID:      "ev_stale",
		HostID:  hostID,
		Seq:     &seq,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"name":"test.event","data":{}}`),
	}
	err = rtr.HandleHostFrame(oldConn, staleEvent)
	if err != nil {
		t.Fatalf("expected stale event to be discarded without error, got %v", err)
	}

	// 3. oldConn sends snapshot -> must be discarded
	staleSnapshot := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeSnapshot,
		ID:      "snap_stale",
		HostID:  hostID,
		Seq:     &seq,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"snapshotId":"s1"}`),
	}
	err = rtr.HandleHostFrame(oldConn, staleSnapshot)
	if err != nil {
		t.Fatalf("expected stale snapshot to be discarded without error, got %v", err)
	}

	// 4. oldConn sends error -> must be discarded and NOT cancel pending RPC
	staleErr := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeError,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"code":"internal_error","message":"stale error","retryable":false}`),
	}
	err = rtr.HandleHostFrame(oldConn, staleErr)
	if err != nil {
		t.Fatalf("expected stale error to be discarded without error, got %v", err)
	}
	rtr.pendingMu.Lock()
	_, found = rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if !found {
		t.Fatal("pending RPC on new host must not be cancelled by stale error frame")
	}
}

func TestRouter_HostReplacement_OldDisconnectCleansOldPendingAndKeepsNewPending(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_swap_02"

	host1 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	host1.SetRole(protocol.RoleHost)
	host1.SetHostID(hostID)
	reg.RegisterHost(hostID, host1)

	admin := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	admin.SetRole(protocol.RoleAdmin)
	reg.RegisterAdmin(admin)

	// Admin sends reqOld targeted to host1
	reqOldID := "req_for_host1"
	reqOld := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqOldID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.list","params":{}}`),
	}
	_ = rtr.HandleAdminFrame(admin, reqOld)

	// Host 2 connects and replaces Host 1
	host2 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	host2.SetRole(protocol.RoleHost)
	host2.SetHostID(hostID)
	reg.RegisterHost(hostID, host2)

	// Admin sends reqNew targeted to host2
	reqNewID := "req_for_host2"
	reqNew := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqNewID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"conversation.get","params":{"id":"c1"}}`),
	}
	_ = rtr.HandleAdminFrame(admin, reqNew)

	// Host 1 terminates and cleans up
	rtr.OnHostDisconnect(hostID, host1)

	// reqOld MUST be cleaned up from pending
	rtr.pendingMu.Lock()
	_, oldFound := rtr.pending[reqOldID]
	pRPCNew, newFound := rtr.pending[reqNewID]
	rtr.pendingMu.Unlock()

	if oldFound {
		t.Fatalf("reqOld targeting host1 should have been cleaned up on host1 disconnect")
	}
	if !newFound || pRPCNew.HostConn != host2 {
		t.Fatalf("reqNew targeting host2 must remain active in pending")
	}

	// Host 2 responds successfully for reqNew
	respNew := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcResponse,
		ID:      "resp_new_01",
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{"done":true}}`, reqNewID)),
	}
	err := rtr.HandleHostFrame(host2, respNew)
	if err != nil {
		t.Fatalf("expected host2 response to succeed, got %v", err)
	}

	// Pending map should now be completely clean
	rtr.pendingMu.Lock()
	_, finalFound := rtr.pending[reqNewID]
	rtr.pendingMu.Unlock()
	if finalFound {
		t.Fatal("expected pending RPC reqNew to be deleted after host2 response")
	}
}

func TestRouter_HandleHostPing_Success(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_ping_001"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	nonce := "nonce_host_12345"
	pingEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypePing,
		ID:      "msg_ping_001",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"nonce":%q}`, nonce)),
	}

	err := rtr.HandleHostFrame(hostConn, pingEnv)
	if err != nil {
		t.Fatalf("expected host ping to succeed, got %v", err)
	}

	// Verify pong frame received by hostConn
	select {
	case rawPong := <-hostConn.SendQueue():
		pongEnv, err := protocol.DecodeEnvelope(rawPong)
		if err != nil {
			t.Fatalf("failed to decode pong envelope: %v", err)
		}
		if pongEnv.Type != protocol.FrameTypePong {
			t.Fatalf("expected frame type pong, got %s", pongEnv.Type)
		}
		if pongEnv.HostID != "" {
			t.Fatalf("expected pong to have no hostId per protocol, got %q", pongEnv.HostID)
		}
		var payload protocol.PongPayload
		if err := json.Unmarshal(pongEnv.Payload, &payload); err != nil {
			t.Fatalf("failed to unmarshal pong payload: %v", err)
		}
		if payload.Nonce != nonce {
			t.Fatalf("expected pong nonce %s, got %s", nonce, payload.Nonce)
		}
		if payload.ServerTime == "" {
			t.Fatal("expected non-empty serverTime in pong payload")
		}
	default:
		t.Fatal("expected pong envelope in host send queue")
	}
}

func TestRouter_HandleHostPong_Success(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_pong_001"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	pongEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypePong,
		ID:      "msg_pong_001",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"nonce":"n1","serverTime":"2026-09-01T10:00:00.000Z"}`),
	}

	err := rtr.HandleHostFrame(hostConn, pongEnv)
	if err != nil {
		t.Fatalf("expected host pong to succeed without error, got %v", err)
	}
}

func TestRouter_HandleHostFrame_Unauthenticated_Rejected(t *testing.T) {
	rtr, _ := setupTestRouter(t)
	unauthConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	// conn.Role is "unauthenticated", hostID is ""

	pingEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypePing,
		ID:      "msg_unauth_ping",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"nonce":"n1"}`),
	}

	err := rtr.HandleHostFrame(unauthConn, pingEnv)
	if err == nil {
		t.Fatal("expected error for unauthenticated host connection")
	}

	// Verify unauthorized error envelope was sent
	select {
	case rawErr := <-unauthConn.SendQueue():
		errEnv, err := protocol.DecodeEnvelope(rawErr)
		if err != nil {
			t.Fatalf("failed to decode error envelope: %v", err)
		}
		if errEnv.Type != protocol.FrameTypeError {
			t.Fatalf("expected error frame, got %s", errEnv.Type)
		}
		var errPayload protocol.StructuredError
		if err := json.Unmarshal(errEnv.Payload, &errPayload); err != nil {
			t.Fatalf("failed to unmarshal structured error: %v", err)
		}
		if errPayload.Code != protocol.ErrCodeUnauthorized {
			t.Fatalf("expected unauthorized error code, got %s", errPayload.Code)
		}
	default:
		t.Fatal("expected error envelope in send queue")
	}
}

func TestRouter_HandleHostFrame_StaleConnectionPing_Discarded(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_stale_ping_01"

	oldConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	oldConn.SetRole(protocol.RoleHost)
	oldConn.SetHostID(hostID)
	reg.RegisterHost(hostID, oldConn)

	newConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	newConn.SetRole(protocol.RoleHost)
	newConn.SetHostID(hostID)
	reg.RegisterHost(hostID, newConn)

	pingEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypePing,
		ID:      "msg_stale_ping",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"nonce":"stale_nonce"}`),
	}

	err := rtr.HandleHostFrame(oldConn, pingEnv)
	if err != nil {
		t.Fatalf("expected stale frame to be discarded cleanly without error, got %v", err)
	}

	// Old connection must NOT have received any pong
	select {
	case rawPong := <-oldConn.SendQueue():
		t.Fatalf("expected no pong on stale connection, got %s", string(rawPong))
	default:
		// Clean discard confirmed
	}
}

func TestRouter_HandleHostFrame_HostBoundFrames_MissingHostID_Rejected(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_bound_01"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	testCases := []struct {
		name      string
		frameType string
		payload   string
	}{
		{
			name:      "rpc.response missing hostId",
			frameType: protocol.FrameTypeRpcResponse,
			payload:   `{"requestId":"req_1","ok":true}`,
		},
		{
			name:      "event missing hostId",
			frameType: protocol.FrameTypeEvent,
			payload:   `{"name":"message.created","data":{"messageId":"m1"}}`,
		},
		{
			name:      "snapshot missing hostId",
			frameType: protocol.FrameTypeSnapshot,
			payload:   `{"host":{"hostId":"host_bound_01","displayName":"Desktop"},"conversations":[],"tasks":[],"workflows":[],"activeRuns":[]}`,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			seq := int64(1)
			env := &protocol.Envelope{
				V:       1,
				Type:    tc.frameType,
				ID:      "msg_test",
				HostID:  "", // missing hostId on host-bound frame
				SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
				Payload: json.RawMessage(tc.payload),
			}
			if tc.frameType == protocol.FrameTypeEvent || tc.frameType == protocol.FrameTypeSnapshot {
				env.Seq = &seq
			}

			err := rtr.HandleHostFrame(hostConn, env)
			if err == nil {
				t.Fatalf("expected error for %s with missing hostId, got nil", tc.frameType)
			}
		})
	}
}

func TestRouter_HandleHostFrame_HostBoundFrames_SpoofedHostID_Rejected(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_bound_02"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	testCases := []struct {
		name      string
		frameType string
		payload   string
	}{
		{
			name:      "rpc.response spoofed hostId",
			frameType: protocol.FrameTypeRpcResponse,
			payload:   `{"requestId":"req_1","ok":true}`,
		},
		{
			name:      "event spoofed hostId",
			frameType: protocol.FrameTypeEvent,
			payload:   `{"name":"message.created","data":{"messageId":"m1"}}`,
		},
		{
			name:      "snapshot spoofed hostId",
			frameType: protocol.FrameTypeSnapshot,
			payload:   `{"host":{"hostId":"host_spoofed","displayName":"Desktop"},"conversations":[],"tasks":[],"workflows":[],"activeRuns":[]}`,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			seq := int64(1)
			env := &protocol.Envelope{
				V:       1,
				Type:    tc.frameType,
				ID:      "msg_test",
				HostID:  "host_attacker_999", // spoofed hostId
				SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
				Payload: json.RawMessage(tc.payload),
			}
			if tc.frameType == protocol.FrameTypeEvent || tc.frameType == protocol.FrameTypeSnapshot {
				env.Seq = &seq
			}

			err := rtr.HandleHostFrame(hostConn, env)
			if err == nil {
				t.Fatalf("expected error for %s with spoofed hostId, got nil", tc.frameType)
			}
		})
	}
}

func TestRouter_HandleHostFrame_PingWithProhibitedHostID_Rejected(t *testing.T) {
	rtr, reg := setupTestRouter(t)
	hostID := "host_prohibited_ping"
	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	// Ping with self hostId (prohibited by protocol)
	pingEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypePing,
		ID:      "msg_ping_with_hostid",
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"nonce":"n1"}`),
	}

	err := rtr.HandleHostFrame(hostConn, pingEnv)
	if err == nil {
		t.Fatal("expected error for ping carrying prohibited hostId, got nil")
	}
}

func TestRouter_HandleAdminFrame_Unauthenticated_Rejected(t *testing.T) {
	rtr, _ := setupTestRouter(t)
	unauthConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	// conn.Role is "unauthenticated"

	pingEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypePing,
		ID:      "msg_unauth_admin_ping",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"nonce":"n1"}`),
	}

	err := rtr.HandleAdminFrame(unauthConn, pingEnv)
	if err == nil {
		t.Fatal("expected error for unauthenticated admin connection")
	}
}

func TestRouter_AdminResume_RevokedHost_Rejected(t *testing.T) {
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	ctx := context.Background()
	if err := store.RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("run migrations: %v", err)
	}
	pStore := store.NewPairingStore(db.DB)
	now := time.Now().UTC()
	const hostID = "host_revoked_resume"
	if err := pStore.CreatePairing(ctx, &store.Pairing{
		ID: "pair_revoked_resume", HostID: hostID, KeyID: "key_revoked_resume",
		PublicKey: "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o", DisplayName: "Revoked Host",
		SecretHash: "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g", CreatedAt: now, ExpiresAt: now.Add(time.Minute),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := pStore.ClaimPairing(ctx, "pair_revoked_resume", "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g", now); err != nil {
		t.Fatal(err)
	}
	if err := pStore.RevokeHost(ctx, hostID, now); err != nil {
		t.Fatal(err)
	}

	rtr, _ := setupTestRouter(t)
	rtr.SetHostStore(pStore)
	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	resumeEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeResume,
		ID:      "msg_resume_revoked",
		HostID:  hostID,
		SentAt:  now.Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"resumeFrom":1}`),
	}
	if err := rtr.HandleAdminFrame(adminConn, resumeEnv); err != nil {
		t.Fatalf("HandleAdminFrame failed: %v", err)
	}

	select {
	case raw := <-adminConn.SendQueue():
		env, err := protocol.DecodeEnvelope(raw)
		if err != nil {
			t.Fatalf("decode error envelope: %v", err)
		}
		if env.Type != protocol.FrameTypeError {
			t.Fatalf("expected error frame, got %s", env.Type)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(env.Payload, &sErr); err != nil {
			t.Fatalf("unmarshal error: %v", err)
		}
		if sErr.Code != protocol.ErrCodeNotFound {
			t.Fatalf("expected not_found for revoked host resume, got %s", sErr.Code)
		}
	default:
		t.Fatal("expected error envelope in admin send queue")
	}
}

func setupRouterWithClaimedHost(t *testing.T, hostID string) (*Router, *registry.Registry, store.PairingStore) {
	t.Helper()
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	ctx := context.Background()
	if err := store.RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("run migrations: %v", err)
	}
	pStore := store.NewPairingStore(db.DB)
	now := time.Now().UTC()
	if err := pStore.CreatePairing(ctx, &store.Pairing{
		ID:          "pair_" + hostID,
		HostID:      hostID,
		KeyID:       "key_" + hostID,
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Router Test Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}); err != nil {
		t.Fatalf("create pairing: %v", err)
	}
	if _, err := pStore.ClaimPairing(ctx, "pair_"+hostID, "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g", now); err != nil {
		t.Fatalf("claim pairing: %v", err)
	}
	rtr, reg := setupTestRouter(t)
	rtr.SetHostStore(pStore)
	return rtr, reg, pStore
}

func TestRouter_OnHostRevoked_FailsInFlightRPCWithNotFoundAndCleansPending(t *testing.T) {
	const hostID = "host_inflight_rev_01"
	rtr, reg, pStore := setupRouterWithClaimedHost(t, hostID)
	rtr.cfg.RPCTimeout = 150 * time.Millisecond

	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	reg.RegisterHost(hostID, hostConn)

	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	const reqID = "req_inflight_rev_01"
	reqEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcRequest,
		ID:      reqID,
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
	}
	if err := rtr.HandleAdminFrame(adminConn, reqEnv); err != nil {
		t.Fatalf("HandleAdminFrame failed: %v", err)
	}

	// Confirm the RPC was actually forwarded to the host and is in-flight.
	select {
	case rawHost := <-hostConn.SendQueue():
		fwd, err := protocol.DecodeEnvelope(rawHost)
		if err != nil || fwd.ID != reqID {
			t.Fatalf("unexpected forwarded frame: %v err=%v", fwd, err)
		}
	default:
		t.Fatal("expected rpc.request in host send queue")
	}

	// Revoke host in store, unregister host, and notify router.
	if err := pStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
		t.Fatalf("RevokeHost failed: %v", err)
	}
	reg.UnregisterHost(hostID, hostConn)
	rtr.OnHostRevoked(hostID)

	// Admin must receive v1 rpc.response with not_found, retryable: false.
	select {
	case rawAdmin := <-adminConn.SendQueue():
		respEnv, err := protocol.DecodeEnvelope(rawAdmin)
		if err != nil {
			t.Fatalf("decode admin response: %v", err)
		}
		if respEnv.Type != protocol.FrameTypeRpcResponse || respEnv.HostID != hostID {
			t.Fatalf("expected rpc.response for %s, got type=%s hostId=%s", hostID, respEnv.Type, respEnv.HostID)
		}
		var rpcResp protocol.RpcResponsePayload
		if err := json.Unmarshal(respEnv.Payload, &rpcResp); err != nil {
			t.Fatalf("unmarshal rpc.response: %v", err)
		}
		if rpcResp.RequestID != reqID || rpcResp.Ok || rpcResp.Error == nil || rpcResp.Error.Code != protocol.ErrCodeNotFound || rpcResp.Error.Retryable {
			t.Fatalf("expected non-retryable not_found rpc.response for %s, got %+v", reqID, rpcResp)
		}
	default:
		t.Fatal("expected rpc.response in admin send queue on host revoke")
	}

	// Pending map must be clean.
	rtr.pendingMu.Lock()
	_, found := rtr.pending[reqID]
	rtr.pendingMu.Unlock()
	if found {
		t.Fatal("expected pending RPC to be cleaned after OnHostRevoked")
	}

	// Subsequent OnHostDisconnect and late host response must not emit duplicate or host_offline frames,
	// and stopped timer must not emit rpc_timeout.
	rtr.OnHostDisconnect(hostID, hostConn)
	_ = rtr.HandleHostFrame(hostConn, &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeRpcResponse,
		ID:      "msg_late_resp",
		HostID:  hostID,
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{}}`, reqID)),
	})
	time.Sleep(200 * time.Millisecond)

	select {
	case extra := <-adminConn.SendQueue():
		t.Fatalf("expected no duplicate/timeout/host_offline frame after revoke cleanup, got %s", string(extra))
	default:
	}
}

func TestRouter_OnHostDisconnect_RevokedVsNormal(t *testing.T) {
	t.Run("normal disconnect still returns host_offline", func(t *testing.T) {
		const hostID = "host_normal_disc_01"
		rtr, reg, _ := setupRouterWithClaimedHost(t, hostID)

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_normal_disc_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}

		reg.UnregisterHost(hostID, hostConn)
		rtr.OnHostDisconnect(hostID, hostConn)

		raw := <-adminConn.SendQueue()
		env, err := protocol.DecodeEnvelope(raw)
		if err != nil {
			t.Fatal(err)
		}
		if env.Type != protocol.FrameTypeError {
			t.Fatalf("expected error frame on normal disconnect, got %s", env.Type)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(env.Payload, &sErr); err != nil {
			t.Fatal(err)
		}
		if sErr.Code != protocol.ErrCodeHostOffline || !sErr.Retryable {
			t.Fatalf("expected retryable host_offline, got %+v", sErr)
		}
	})

	t.Run("disconnect after revoke commit returns rpc.response not_found", func(t *testing.T) {
		const hostID = "host_rev_disc_01"
		rtr, reg, pStore := setupRouterWithClaimedHost(t, hostID)

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_rev_disc_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}

		if err := pStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		// Simulate HostWSHandler defer racing ahead of OnHostRevoked.
		reg.UnregisterHost(hostID, hostConn)
		rtr.OnHostDisconnect(hostID, hostConn)

		raw := <-adminConn.SendQueue()
		env, err := protocol.DecodeEnvelope(raw)
		if err != nil {
			t.Fatal(err)
		}
		if env.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("expected rpc.response on disconnect after revoke commit, got %s", env.Type)
		}
		var rpcResp protocol.RpcResponsePayload
		if err := json.Unmarshal(env.Payload, &rpcResp); err != nil {
			t.Fatal(err)
		}
		if rpcResp.RequestID != reqID || rpcResp.Ok || rpcResp.Error == nil || rpcResp.Error.Code != protocol.ErrCodeNotFound || rpcResp.Error.Retryable {
			t.Fatalf("expected non-retryable not_found rpc.response, got %+v", rpcResp)
		}
	})
}

func TestRouter_HandleAdminRpcRequest_ConcurrentRevokeRace(t *testing.T) {
	for iter := 0; iter < 25; iter++ {
		hostID := fmt.Sprintf("host_race_%02d", iter)
		rtr, reg, pStore := setupRouterWithClaimedHost(t, hostID)

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		reqID := fmt.Sprintf("req_race_%02d", iter)
		reqEnv := &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_ = rtr.HandleAdminFrame(adminConn, reqEnv)
		}()
		go func() {
			defer wg.Done()
			<-start
			if err := pStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
				t.Errorf("RevokeHost error: %v", err)
			}
			reg.UnregisterHost(hostID, hostConn)
			rtr.OnHostRevoked(hostID)
		}()
		close(start)
		wg.Wait()

		var got []byte
		select {
		case got = <-adminConn.SendQueue():
		default:
			t.Fatalf("iter %d: expected exactly 1 response for admin, got 0", iter)
		}
		select {
		case extra := <-adminConn.SendQueue():
			t.Fatalf("iter %d: expected exactly 1 response for admin, got duplicate: %s", iter, string(extra))
		default:
		}

		env, err := protocol.DecodeEnvelope(got)
		if err != nil {
			t.Fatalf("iter %d: decode response: %v", iter, err)
		}
		if env.Type != protocol.FrameTypeRpcResponse {
			t.Fatalf("iter %d: expected rpc.response (never host_offline error), got %s: %s", iter, env.Type, string(env.Payload))
		}
		var rpcResp protocol.RpcResponsePayload
		if err := json.Unmarshal(env.Payload, &rpcResp); err != nil {
			t.Fatalf("iter %d: unmarshal rpc.response: %v", iter, err)
		}
		if rpcResp.RequestID != reqID || rpcResp.Ok || rpcResp.Error == nil || rpcResp.Error.Code != protocol.ErrCodeNotFound || rpcResp.Error.Retryable {
			t.Fatalf("iter %d: expected non-retryable not_found rpc.response, got %+v", iter, rpcResp)
		}

		rtr.pendingMu.Lock()
		remaining := len(rtr.pending)
		rtr.pendingMu.Unlock()
		if remaining != 0 {
			t.Fatalf("iter %d: expected clean pending map, got %d entries", iter, remaining)
		}
	}
}

type hookedPairingStore struct {
	store.PairingStore
	onGetHost func(ctx context.Context, id string)
}

func (h *hookedPairingStore) GetHost(ctx context.Context, id string) (*store.Host, error) {
	if h.onGetHost != nil {
		h.onGetHost(ctx, id)
	}
	return h.PairingStore.GetHost(ctx, id)
}

func assertSingleNotFoundRPCResponse(t *testing.T, adminConn *wsconn.WSConn, wantReqID, wantHostID string) {
	t.Helper()
	var got []byte
	select {
	case got = <-adminConn.SendQueue():
	default:
		t.Fatalf("expected exactly 1 frame in admin send queue, got 0")
	}
	select {
	case extra := <-adminConn.SendQueue():
		t.Fatalf("expected no duplicate frame in admin send queue, got extra: %s", string(extra))
	default:
	}

	env, err := protocol.DecodeEnvelope(got)
	if err != nil {
		t.Fatalf("decode response envelope: %v", err)
	}
	if env.V != protocol.ProtocolVersion || env.Type != protocol.FrameTypeRpcResponse || env.HostID != wantHostID {
		t.Fatalf("expected v1 rpc.response for %s, got v=%d type=%s hostId=%s", wantHostID, env.V, env.Type, env.HostID)
	}
	var rpcResp protocol.RpcResponsePayload
	if err := json.Unmarshal(env.Payload, &rpcResp); err != nil {
		t.Fatalf("unmarshal rpc.response: %v", err)
	}
	if rpcResp.RequestID != wantReqID || rpcResp.Ok || rpcResp.Error == nil || rpcResp.Error.Code != protocol.ErrCodeNotFound || rpcResp.Error.Retryable {
		t.Fatalf("expected non-retryable not_found rpc.response for %s, got %+v", wantReqID, rpcResp)
	}
}

func assertSingleSuccessRPCResponse(t *testing.T, adminConn *wsconn.WSConn, wantReqID, wantHostID string) {
	t.Helper()
	var got []byte
	select {
	case got = <-adminConn.SendQueue():
	default:
		t.Fatalf("expected exactly 1 success frame in admin send queue, got 0")
	}
	select {
	case extra := <-adminConn.SendQueue():
		t.Fatalf("expected no duplicate frame after success, got extra: %s", string(extra))
	default:
	}

	env, err := protocol.DecodeEnvelope(got)
	if err != nil {
		t.Fatalf("decode response envelope: %v", err)
	}
	if env.V != protocol.ProtocolVersion || env.Type != protocol.FrameTypeRpcResponse || env.HostID != wantHostID {
		t.Fatalf("expected v1 rpc.response for %s, got v=%d type=%s hostId=%s", wantHostID, env.V, env.Type, env.HostID)
	}
	var rpcResp protocol.RpcResponsePayload
	if err := json.Unmarshal(env.Payload, &rpcResp); err != nil {
		t.Fatalf("unmarshal rpc.response: %v", err)
	}
	if rpcResp.RequestID != wantReqID || !rpcResp.Ok || rpcResp.Error != nil {
		t.Fatalf("expected ok:true rpc.response for %s, got %+v", wantReqID, rpcResp)
	}
}

func assertSingleErrorFrame(t *testing.T, adminConn *wsconn.WSConn, wantReqID, wantCode string, wantRetryable bool) {
	t.Helper()
	var got []byte
	select {
	case got = <-adminConn.SendQueue():
	default:
		t.Fatalf("expected exactly 1 error frame in admin send queue, got 0")
	}
	select {
	case extra := <-adminConn.SendQueue():
		t.Fatalf("expected no duplicate frame after error, got extra: %s", string(extra))
	default:
	}

	env, err := protocol.DecodeEnvelope(got)
	if err != nil {
		t.Fatalf("decode error envelope: %v", err)
	}
	if env.V != protocol.ProtocolVersion || env.Type != protocol.FrameTypeError || env.ID != wantReqID {
		t.Fatalf("expected v1 error frame id=%s, got v=%d type=%s id=%s", wantReqID, env.V, env.Type, env.ID)
	}
	var sErr protocol.StructuredError
	if err := json.Unmarshal(env.Payload, &sErr); err != nil {
		t.Fatalf("unmarshal structured error: %v", err)
	}
	if sErr.Code != wantCode || sErr.Retryable != wantRetryable {
		t.Fatalf("expected code=%s retryable=%t, got %+v", wantCode, wantRetryable, sErr)
	}
}

func TestRouter_RevocationRace_ResponseAfterRevokeCommitBeforeRouteCleanup(t *testing.T) {
	t.Run("sequential response after SQLite commit and before OnHostRevoked", func(t *testing.T) {
		const hostID = "host_resp_after_commit_01"
		rtr, reg, pStore := setupRouterWithClaimedHost(t, hostID)

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_resp_after_commit_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn.SendQueue()

		// 1. Commit revocation in SQLite, BEFORE registry eviction or router.OnHostRevoked runs.
		if err := pStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}

		// 2. Host tries to complete the RPC with an ok:true response before OnHostRevoked runs.
		if err := rtr.HandleHostFrame(hostConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_resp_after_commit", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{"stale":true}}`, reqID)),
		}); err != nil {
			t.Fatal(err)
		}

		// 3. Complete route cleanup; must not emit a duplicate frame.
		reg.EvictHost(hostID)
		rtr.OnHostRevoked(hostID)

		assertSingleNotFoundRPCResponse(t, adminConn, reqID, hostID)
		rtr.pendingMu.Lock()
		remaining := len(rtr.pending)
		rtr.pendingMu.Unlock()
		if remaining != 0 {
			t.Fatalf("expected clean pending map, got %d", remaining)
		}
	})

	t.Run("deterministic barrier: response claims pending then RevokeHost commits before check", func(t *testing.T) {
		const hostID = "host_resp_barrier_01"
		rtr, reg, baseStore := setupRouterWithClaimedHost(t, hostID)

		var hookActive sync.Mutex
		enabled := false
		enteredGetHost := make(chan struct{})
		releaseGetHost := make(chan struct{})
		hook := &hookedPairingStore{
			PairingStore: baseStore,
			onGetHost: func(ctx context.Context, id string) {
				hookActive.Lock()
				on := enabled
				if on {
					enabled = false
				}
				hookActive.Unlock()
				if on {
					close(enteredGetHost)
					<-releaseGetHost
				}
			},
		}
		rtr.SetHostStore(hook)

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_resp_barrier_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn.SendQueue()

		// Arm the hook only for the post-claim GetHost call inside handleHostRpcResponse.
		hookActive.Lock()
		enabled = true
		hookActive.Unlock()

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = rtr.HandleHostFrame(hostConn, &protocol.Envelope{
				V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_resp_barrier", HostID: hostID,
				SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
				Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{"stale":true}}`, reqID)),
			})
		}()

		<-enteredGetHost
		// Response has already removed pRPC from r.pending, and is paused right at the
		// linearization check. Commit RevokeHost and run OnHostRevoked now.
		if err := baseStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		reg.EvictHost(hostID)
		rtr.OnHostRevoked(hostID)
		close(releaseGetHost)
		wg.Wait()

		assertSingleNotFoundRPCResponse(t, adminConn, reqID, hostID)
	})
}

func TestRouter_RevocationRace_TimeoutAfterRevokeCommitBeforeRouteCleanup(t *testing.T) {
	t.Run("sequential timeout callback after SQLite commit and before OnHostRevoked", func(t *testing.T) {
		const hostID = "host_timeout_after_commit_01"
		rtr, reg, pStore := setupRouterWithClaimedHost(t, hostID)

		var capturedMu sync.Mutex
		var capturedTimeout func()
		rtr.afterFunc = func(_ time.Duration, fn func()) *time.Timer {
			capturedMu.Lock()
			capturedTimeout = fn
			capturedMu.Unlock()
			return time.NewTimer(time.Hour)
		}

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_timeout_after_commit_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn.SendQueue()

		// 1. Commit revocation in SQLite before OnHostRevoked runs.
		if err := pStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}

		// 2. Timer callback fires before OnHostRevoked runs.
		capturedMu.Lock()
		timeoutFn := capturedTimeout
		capturedMu.Unlock()
		if timeoutFn == nil {
			t.Fatal("expected timeout callback to be captured")
		}
		timeoutFn()

		// 3. Complete route cleanup; must not emit a duplicate frame.
		reg.EvictHost(hostID)
		rtr.OnHostRevoked(hostID)

		assertSingleNotFoundRPCResponse(t, adminConn, reqID, hostID)
		rtr.pendingMu.Lock()
		remaining := len(rtr.pending)
		rtr.pendingMu.Unlock()
		if remaining != 0 {
			t.Fatalf("expected clean pending map, got %d", remaining)
		}
	})

	t.Run("deterministic barrier: timeout claims pending then RevokeHost commits before check", func(t *testing.T) {
		const hostID = "host_timeout_barrier_01"
		rtr, reg, baseStore := setupRouterWithClaimedHost(t, hostID)

		var capturedMu sync.Mutex
		var capturedTimeout func()
		rtr.afterFunc = func(_ time.Duration, fn func()) *time.Timer {
			capturedMu.Lock()
			capturedTimeout = fn
			capturedMu.Unlock()
			return time.NewTimer(time.Hour)
		}

		var hookActive sync.Mutex
		enabled := false
		enteredGetHost := make(chan struct{})
		releaseGetHost := make(chan struct{})
		rtr.SetHostStore(&hookedPairingStore{
			PairingStore: baseStore,
			onGetHost: func(ctx context.Context, id string) {
				hookActive.Lock()
				on := enabled
				if on {
					enabled = false
				}
				hookActive.Unlock()
				if on {
					close(enteredGetHost)
					<-releaseGetHost
				}
			},
		})

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_timeout_barrier_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn.SendQueue()

		hookActive.Lock()
		enabled = true
		hookActive.Unlock()

		capturedMu.Lock()
		timeoutFn := capturedTimeout
		capturedMu.Unlock()

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			timeoutFn()
		}()

		<-enteredGetHost
		if err := baseStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		reg.EvictHost(hostID)
		rtr.OnHostRevoked(hostID)
		close(releaseGetHost)
		wg.Wait()

		assertSingleNotFoundRPCResponse(t, adminConn, reqID, hostID)
	})
}

func TestRouter_RevocationRace_CompetitorsBeforeCommitPreserveNormalSemantics(t *testing.T) {
	t.Run("response before revoke preserves ok:true once", func(t *testing.T) {
		const hostID = "host_resp_before_revoke_01"
		rtr, reg, pStore := setupRouterWithClaimedHost(t, hostID)

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_resp_before_revoke_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn.SendQueue()

		if err := rtr.HandleHostFrame(hostConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_ok_before_revoke", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{"ok":true}}`, reqID)),
		}); err != nil {
			t.Fatal(err)
		}

		if err := pStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		reg.EvictHost(hostID)
		rtr.OnHostRevoked(hostID)

		assertSingleSuccessRPCResponse(t, adminConn, reqID, hostID)
	})

	t.Run("timeout before revoke preserves rpc_timeout once", func(t *testing.T) {
		const hostID = "host_timeout_before_revoke_01"
		rtr, reg, pStore := setupRouterWithClaimedHost(t, hostID)

		var capturedTimeout func()
		rtr.afterFunc = func(_ time.Duration, fn func()) *time.Timer {
			capturedTimeout = fn
			return time.NewTimer(time.Hour)
		}

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_timeout_before_revoke_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn.SendQueue()

		capturedTimeout()

		if err := pStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		reg.EvictHost(hostID)
		rtr.OnHostRevoked(hostID)

		assertSingleErrorFrame(t, adminConn, reqID, protocol.ErrCodeRpcTimeout, true)
	})

	t.Run("normal disconnect without revoke still emits host_offline once", func(t *testing.T) {
		const hostID = "host_disc_without_revoke_01"
		rtr, reg, _ := setupRouterWithClaimedHost(t, hostID)

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_disc_without_revoke_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn.SendQueue()

		reg.UnregisterHost(hostID, hostConn)
		rtr.OnHostDisconnect(hostID, hostConn)

		assertSingleErrorFrame(t, adminConn, reqID, protocol.ErrCodeHostOffline, true)
	})
}

func TestRouter_RevocationRace_ThreeWayConcurrentCompetitors_ExactlyOnce(t *testing.T) {
	for iter := 0; iter < 30; iter++ {
		hostID := fmt.Sprintf("host_three_way_%02d", iter)
		rtr, reg, pStore := setupRouterWithClaimedHost(t, hostID)

		var capturedMu sync.Mutex
		var capturedTimeout func()
		rtr.afterFunc = func(_ time.Duration, fn func()) *time.Timer {
			capturedMu.Lock()
			capturedTimeout = fn
			capturedMu.Unlock()
			return time.NewTimer(time.Hour)
		}

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		reqID := fmt.Sprintf("req_three_way_%02d", iter)
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn.SendQueue()

		if err := pStore.RevokeHost(context.Background(), hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}

		capturedMu.Lock()
		timeoutFn := capturedTimeout
		capturedMu.Unlock()

		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			_ = rtr.HandleHostFrame(hostConn, &protocol.Envelope{
				V: 1, Type: protocol.FrameTypeRpcResponse, ID: fmt.Sprintf("msg_r_%02d", iter), HostID: hostID,
				SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
				Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{}}`, reqID)),
			})
		}()
		go func() {
			defer wg.Done()
			<-start
			timeoutFn()
		}()
		go func() {
			defer wg.Done()
			<-start
			reg.EvictHost(hostID)
			rtr.OnHostRevoked(hostID)
		}()
		close(start)
		wg.Wait()

		assertSingleNotFoundRPCResponse(t, adminConn, reqID, hostID)
		rtr.pendingMu.Lock()
		remaining := len(rtr.pending)
		rtr.pendingMu.Unlock()
		if remaining != 0 {
			t.Fatalf("iter %d: expected clean pending map, got %d", iter, remaining)
		}
	}
}

type failingGetHostStore struct {
	store.PairingStore
	failNext atomic.Bool
}

func (f *failingGetHostStore) GetHost(ctx context.Context, id string) (*store.Host, error) {
	if f.failNext.Swap(false) {
		return nil, errors.New("simulated sqlite failure")
	}
	return f.PairingStore.GetHost(ctx, id)
}

func rebindHostSameKey(t *testing.T, ctx context.Context, pStore store.PairingStore, hostID, pairingID string) int64 {
	t.Helper()
	now := time.Now().UTC()
	p := &store.Pairing{
		ID:          pairingID,
		HostID:      hostID,
		KeyID:       "key_" + hostID,
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Rebound Host",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}
	if err := pStore.CreatePairing(ctx, p); err != nil {
		t.Fatalf("create rebind pairing: %v", err)
	}
	h, err := pStore.ClaimPairing(ctx, p.ID, p.SecretHash, now)
	if err != nil {
		t.Fatalf("claim rebind pairing: %v", err)
	}
	return h.BindingEpoch
}

func TestRouter_RebindingBoundary_OldCompletedRPCStaysNotFound(t *testing.T) {
	ctx := context.Background()

	runCompletedPath := func(t *testing.T, mode string) {
		t.Helper()
		hostID := "host_rebind_" + mode
		rtr, reg, baseStore := setupRouterWithClaimedHost(t, hostID)

		var capturedMu sync.Mutex
		var capturedTimeout func()
		if mode == "timeout" {
			rtr.afterFunc = func(_ time.Duration, fn func()) *time.Timer {
				capturedMu.Lock()
				capturedTimeout = fn
				capturedMu.Unlock()
				return time.NewTimer(time.Hour)
			}
		}

		var hookActive sync.Mutex
		enabled := false
		enteredGetHost := make(chan struct{})
		releaseGetHost := make(chan struct{})
		rtr.SetHostStore(&hookedPairingStore{
			PairingStore: baseStore,
			onGetHost: func(ctx context.Context, id string) {
				hookActive.Lock()
				on := enabled
				if on {
					enabled = false
				}
				hookActive.Unlock()
				if on {
					close(enteredGetHost)
					<-releaseGetHost
				}
			},
		})

		hostConn1 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn1.SetRole(protocol.RoleHost)
		hostConn1.SetHostID(hostID)
		hostConn1.SetBindingEpoch(1)
		reg.RegisterHost(hostID, hostConn1)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		reqOld := "req_old_" + mode
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqOld, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn1.SendQueue()

		// Arm hook for completeClaimedPending after completion rights are claimed.
		hookActive.Lock()
		enabled = true
		hookActive.Unlock()

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			switch mode {
			case "response":
				_ = rtr.HandleHostFrame(hostConn1, &protocol.Envelope{
					V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_resp_old", HostID: hostID,
					SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
					Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{"stale":true}}`, reqOld)),
				})
			case "timeout":
				capturedMu.Lock()
				fn := capturedTimeout
				capturedMu.Unlock()
				fn()
			case "disconnect":
				rtr.OnHostDisconnect(hostID, hostConn1)
			}
		}()

		<-enteredGetHost

		// While the old RPC holds completion rights (already removed from r.pending),
		// revoke binding 1, evict, and re-bind the SAME hostId with the SAME key!
		if err := baseStore.RevokeHost(ctx, hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		reg.EvictHost(hostID)
		rtr.OnHostRevoked(hostID)

		newEpoch := rebindHostSameKey(t, ctx, baseStore, hostID, "pair_rebind_"+mode)
		if newEpoch != 2 {
			t.Fatalf("expected newEpoch=2, got %d", newEpoch)
		}
		hostConn2 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn2.SetRole(protocol.RoleHost)
		hostConn2.SetHostID(hostID)
		hostConn2.SetBindingEpoch(newEpoch)
		reg.RegisterHost(hostID, hostConn2)

		// Release the paused completion check: must see epoch 1 != 2 and emit not_found once!
		close(releaseGetHost)
		wg.Wait()

		assertSingleNotFoundRPCResponse(t, adminConn, reqOld, hostID)

		// New binding RPC must work normally!
		reqNew := "req_new_" + mode
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqNew, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn2.SendQueue()
		if err := rtr.HandleHostFrame(hostConn2, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_resp_new", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{"ok":true}}`, reqNew)),
		}); err != nil {
			t.Fatal(err)
		}
		assertSingleSuccessRPCResponse(t, adminConn, reqNew, hostID)
	}

	t.Run("response", func(t *testing.T) { runCompletedPath(t, "response") })
	t.Run("timeout", func(t *testing.T) { runCompletedPath(t, "timeout") })
	t.Run("disconnect", func(t *testing.T) { runCompletedPath(t, "disconnect") })

	t.Run("forwarding check catches old binding after revoke and same-key rebind", func(t *testing.T) {
		const hostID = "host_rebind_fwd_01"
		rtr, reg, baseStore := setupRouterWithClaimedHost(t, hostID)

		var hookMu sync.Mutex
		calls := 0
		enteredSecondCheck := make(chan struct{})
		releaseSecondCheck := make(chan struct{})
		rtr.SetHostStore(&hookedPairingStore{
			PairingStore: baseStore,
			onGetHost: func(ctx context.Context, id string) {
				hookMu.Lock()
				calls++
				c := calls
				hookMu.Unlock()
				// Call #1 is pre-pending isHostRevoked; call #2 is post-pending isBindingInvalidated.
				if c == 2 {
					close(enteredSecondCheck)
					<-releaseSecondCheck
				}
			},
		})

		hostConn1 := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn1.SetRole(protocol.RoleHost)
		hostConn1.SetHostID(hostID)
		hostConn1.SetBindingEpoch(1)
		reg.RegisterHost(hostID, hostConn1)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_rebind_fwd_01"
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
				V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
				SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
			})
		}()

		<-enteredSecondCheck
		if err := baseStore.RevokeHost(ctx, hostID, time.Now().UTC()); err != nil {
			t.Fatal(err)
		}
		reg.EvictHost(hostID)
		rtr.OnHostRevoked(hostID)
		rebindHostSameKey(t, ctx, baseStore, hostID, "pair_rebind_fwd_2")
		close(releaseSecondCheck)
		wg.Wait()

		assertSingleNotFoundRPCResponse(t, adminConn, reqID, hostID)
		select {
		case raw := <-hostConn1.SendQueue():
			t.Fatalf("revoked hostConn1 must not receive forwarded rpc.request, got %s", string(raw))
		default:
		}
	})

	t.Run("completeClaimedPending fails closed on store error", func(t *testing.T) {
		const hostID = "host_fail_closed_01"
		rtr, reg, baseStore := setupRouterWithClaimedHost(t, hostID)
		failStore := &failingGetHostStore{PairingStore: baseStore}
		rtr.SetHostStore(failStore)

		hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		hostConn.SetRole(protocol.RoleHost)
		hostConn.SetHostID(hostID)
		hostConn.SetBindingEpoch(1)
		reg.RegisterHost(hostID, hostConn)

		adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
		adminConn.SetRole(protocol.RoleAdmin)

		const reqID = "req_fail_closed_01"
		if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: reqID, HostID: hostID,
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}); err != nil {
			t.Fatal(err)
		}
		<-hostConn.SendQueue()

		failStore.failNext.Store(true)
		if err := rtr.HandleHostFrame(hostConn, &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcResponse, ID: "msg_resp_fail_closed", HostID: hostID,
			SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
			Payload: json.RawMessage(fmt.Sprintf(`{"requestId":%q,"ok":true,"result":{"ok":true}}`, reqID)),
		}); err != nil {
			t.Fatal(err)
		}

		assertSingleErrorFrame(t, adminConn, reqID, protocol.ErrCodeInternalError, true)
	})
}

func TestRouter_PendingHostNotRoutableUntilActivated(t *testing.T) {
	const hostID = "host_pending_router_01"
	rtr, reg, _ := setupRouterWithClaimedHost(t, hostID)

	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	hostConn.SetBindingEpoch(1)
	reg.RegisterPendingHost(hostID, hostConn)

	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)

	// Before ActivateHost, both rpc.request and resume must fail with host_offline and enqueue nothing to hostConn.
	if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeRpcRequest, ID: "req_pending_1", HostID: hostID,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
	}); err != nil {
		t.Fatal(err)
	}
	assertSingleErrorFrame(t, adminConn, "req_pending_1", protocol.ErrCodeHostOffline, true)

	if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeResume, ID: "res_pending_1", HostID: hostID,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"resumeFrom":0}`),
	}); err != nil {
		t.Fatal(err)
	}
	assertSingleErrorFrame(t, adminConn, "res_pending_1", protocol.ErrCodeHostOffline, true)

	select {
	case raw := <-hostConn.SendQueue():
		t.Fatalf("pending host must not receive any business frame before ActivateHost, got %s", string(raw))
	default:
	}

	// Simulate auth.ok enqueued into FIFO before ActivateHost.
	authOk := protocol.NewAuthOkEnvelope("msg_auth_ok", hostConn.ID(), protocol.RoleHost, hostID, protocol.NewConnectionLimits(30*time.Second, 60*time.Second, 15*time.Second))
	if err := hostConn.SendEnvelope(authOk); err != nil {
		t.Fatal(err)
	}
	if !reg.ActivateHost(hostID, hostConn) {
		t.Fatal("expected ActivateHost to succeed")
	}

	// After activation, rpc.request and resume enqueue strictly behind auth.ok in FIFO order.
	if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeRpcRequest, ID: "req_active_1", HostID: hostID,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
	}); err != nil {
		t.Fatal(err)
	}
	if err := rtr.HandleAdminFrame(adminConn, &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeResume, ID: "res_active_1", HostID: hostID,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"resumeFrom":0}`),
	}); err != nil {
		t.Fatal(err)
	}

	readQueuedType := func(wantType, wantID string) {
		t.Helper()
		select {
		case raw := <-hostConn.SendQueue():
			env, err := protocol.DecodeEnvelope(raw)
			if err != nil {
				t.Fatalf("decode queued envelope: %v", err)
			}
			if env.Type != wantType || (wantID != "" && env.ID != wantID) {
				t.Fatalf("expected %s (%s), got %s (%s)", wantType, wantID, env.Type, env.ID)
			}
		default:
			t.Fatalf("expected queued %s frame", wantType)
		}
	}
	readQueuedType(protocol.FrameTypeAuthOk, "")
	readQueuedType(protocol.FrameTypeRpcRequest, "req_active_1")
	readQueuedType(protocol.FrameTypeResume, "res_active_1")
}

func TestRouter_HostStatusChangedUpdatesStoredDisplayNameAndForwards(t *testing.T) {
	const hostID = "host_rename_router_01"
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	ctx := context.Background()
	if err := store.RunMigrations(ctx, db.DB); err != nil {
		t.Fatalf("run migrations: %v", err)
	}
	pStore := store.NewPairingStore(db.DB)
	now := time.Now().UTC()
	if err := pStore.CreatePairing(ctx, &store.Pairing{
		ID:          "pair_" + hostID,
		HostID:      hostID,
		KeyID:       "key_" + hostID,
		PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
		DisplayName: "Old Desktop",
		SecretHash:  "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g",
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}); err != nil {
		t.Fatalf("create pairing: %v", err)
	}
	claimed, err := pStore.ClaimPairingForOwner(ctx, "pair_"+hostID, "qgeEI70okEszmn4i2gOEyYGCheOGTlxBG1o4eOmOC8g", "owner_router_rename", now)
	if err != nil {
		t.Fatalf("claim pairing: %v", err)
	}

	rtr, reg := setupTestRouter(t)
	rtr.SetHostStore(pStore)

	hostConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	hostConn.SetRole(protocol.RoleHost)
	hostConn.SetHostID(hostID)
	hostConn.SetAccountSubject("owner_router_rename")
	hostConn.SetBindingEpoch(claimed.BindingEpoch)
	reg.RegisterHost(hostID, hostConn)

	adminConn := wsconn.NewWSConn(nil, wsconn.Config{MaxSendQueueSize: 10})
	adminConn.SetRole(protocol.RoleAdmin)
	adminConn.SetAccountSubject("owner_router_rename")
	adminConn.SetHostID(hostID)
	reg.RegisterAdmin(adminConn)

	seq := int64(0)
	sentAt := now.Add(time.Second).Format(time.RFC3339Nano)
	statusData, err := json.Marshal(protocol.HostStatus{
		HostID:               hostID,
		DisplayName:          "mac-book-dev",
		Online:               true,
		AppVersion:           "0.11.5",
		ProtocolVersion:      1,
		RemoteEnabled:        true,
		ActiveRunCount:       0,
		PendingDecisionCount: 0,
		ActiveTerminalCount:  0,
		ServerTime:           sentAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	eventPayload, err := json.Marshal(protocol.EventPayload{
		Name: "host.status.changed",
		Data: statusData,
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := rtr.HandleHostFrame(hostConn, &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypeEvent,
		ID:      "msg_rename_evt_1",
		HostID:  hostID,
		SentAt:  sentAt,
		Seq:     &seq,
		Payload: eventPayload,
	}); err != nil {
		t.Fatalf("HandleHostFrame: %v", err)
	}

	got, err := pStore.GetHost(ctx, hostID)
	if err != nil {
		t.Fatalf("GetHost: %v", err)
	}
	if got.DisplayName != "mac-book-dev" {
		t.Fatalf("expected updated host displayName mac-book-dev, got %q", got.DisplayName)
	}
	owned, err := pStore.ListOwnedHosts(ctx, "owner_router_rename")
	if err != nil || len(owned) != 1 || owned[0].DisplayName != "mac-book-dev" {
		t.Fatalf("unexpected ListOwnedHosts: err=%v, owned=%+v", err, owned)
	}
	if hostConn.HostDisplayName() != "mac-book-dev" {
		t.Fatalf("expected cached HostDisplayName mac-book-dev, got %q", hostConn.HostDisplayName())
	}

	select {
	case raw := <-adminConn.SendQueue():
		env, err := protocol.DecodeEnvelope(raw)
		if err != nil {
			t.Fatalf("decode forwarded event: %v", err)
		}
		if env.Type != protocol.FrameTypeEvent || env.ID != "msg_rename_evt_1" {
			t.Fatalf("unexpected forwarded frame: %+v", env)
		}
	default:
		t.Fatal("expected host.status.changed event forwarded to adminConn")
	}
}
