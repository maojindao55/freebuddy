package wsconn

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
)

func TestWSConn_SendQueueAndBackpressure(t *testing.T) {
	logger := slog.Default()
	queueSize := 4

	c := NewWSConn(nil, Config{
		MaxSendQueueSize: queueSize,
		Logger:           logger,
	})

	dummyEnv := &protocol.Envelope{
		V:       1,
		Type:    protocol.FrameTypePing,
		ID:      "msg_test_001",
		SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{}`),
	}

	// Send up to queue size
	for i := 0; i < queueSize; i++ {
		if err := c.SendEnvelope(dummyEnv); err != nil {
			t.Fatalf("expected send %d to succeed, got %v", i, err)
		}
	}

	// Sending one more must trigger backpressure and fail
	err := c.SendEnvelope(dummyEnv)
	if err == nil || !errors.Is(err, ErrBackpressure) {
		t.Fatalf("expected ErrBackpressure on queue overflow, got %v", err)
	}

	// Connection context must now be canceled
	select {
	case <-c.Context().Done():
		// OK
	case <-time.After(100 * time.Millisecond):
		t.Fatal("expected connection context to be canceled on backpressure")
	}
}

func TestWSConn_IDGeneration(t *testing.T) {
	id1 := GenerateConnectionID()
	id2 := GenerateConnectionID()
	if id1 == id2 {
		t.Fatalf("expected unique connection IDs, got %s and %s", id1, id2)
	}
	if len(id1) < 10 {
		t.Fatalf("connection ID too short: %s", id1)
	}
}

func TestWSConn_StartHeartbeat_EdgeCases(t *testing.T) {
	logger := slog.Default()

	// 1. Nil websocket conn
	c := NewWSConn(nil, Config{Logger: logger})
	c.StartHeartbeat(10*time.Millisecond, 5*time.Millisecond) // Should safely do nothing
	c.StartHeartbeat(0, 0)                                    // Invalid intervals

	// 2. Closed connection
	c2 := NewWSConn(nil, Config{Logger: logger})
	c2.Close(1000, "normal")
	c2.StartHeartbeat(10*time.Millisecond, 5*time.Millisecond) // Should not start on closed
}

func TestWSConn_TrySendRawBytes_NonBlockingOnBackpressure(t *testing.T) {
	c := NewWSConn(nil, Config{
		MaxSendQueueSize: 2,
		Logger:           slog.Default(),
	})

	if err := c.TrySendRawBytes([]byte(`{"seq":1}`)); err != nil {
		t.Fatalf("expected first TrySendRawBytes to succeed, got %v", err)
	}
	if err := c.TrySendRawBytes([]byte(`{"seq":2}`)); err != nil {
		t.Fatalf("expected second TrySendRawBytes to succeed, got %v", err)
	}

	// Queue overflow returns ErrBackpressure without closing the connection.
	if err := c.TrySendRawBytes([]byte(`{"seq":3}`)); !errors.Is(err, ErrBackpressure) {
		t.Fatalf("expected ErrBackpressure on full queue, got %v", err)
	}
	if c.Context().Err() != nil {
		t.Fatalf("expected TrySendRawBytes not to close connection on backpressure, ctx err=%v", c.Context().Err())
	}

	// Draining one frame allows subsequent TrySendRawBytes to succeed.
	<-c.SendQueue()
	if err := c.TrySendRawBytes([]byte(`{"seq":4}`)); err != nil {
		t.Fatalf("expected TrySendRawBytes after drain to succeed, got %v", err)
	}

	// SendRawBytes preserves immediate CloseWithBackpressure behavior on overflow.
	if err := c.SendRawBytes([]byte(`{"seq":5}`)); !errors.Is(err, ErrBackpressure) {
		t.Fatalf("expected ErrBackpressure on SendRawBytes overflow, got %v", err)
	}
	if c.Context().Err() == nil {
		t.Fatal("expected SendRawBytes overflow to close connection context")
	}

	c3 := NewWSConn(nil, Config{MaxSendQueueSize: 2, Logger: slog.Default()})
	c3.DisableSend()
	if err := c3.TrySendRawBytes([]byte(`{"seq":1}`)); !errors.Is(err, ErrClosed) {
		t.Fatalf("expected ErrClosed when send disabled, got %v", err)
	}
}

func TestWSConn_SendTerminalEnvelopeAndClose_FinalFrameOrdering(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	for iter := 0; iter < 25; iter++ {
		acceptedCh := make(chan *WSConn, 1)
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			conn := NewWSConn(ws, Config{
				MaxSendQueueSize: 16,
				WriteTimeout:     2 * time.Second,
				Logger:           slog.Default(),
			})
			acceptedCh <- conn
			<-conn.Context().Done()
		}))

		wsURL := "wss://" + srv.Listener.Addr().String()
		clientWS, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: srv.Client()})
		if err != nil {
			srv.Close()
			t.Fatalf("iter %d dial: %v", iter, err)
		}

		serverConn := <-acceptedCh
		authOkEnv := protocol.NewAuthOkEnvelope("msg_auth_ok", serverConn.ID(), protocol.RoleHost, "host_1", protocol.NewConnectionLimits(time.Second, time.Second, time.Second))
		authOkBytes, err := protocol.EncodeEnvelope(authOkEnv)
		if err != nil {
			t.Fatal(err)
		}
		if err := serverConn.TrySendRawBytes(authOkBytes); err != nil {
			t.Fatalf("iter %d enqueue auth.ok: %v", iter, err)
		}

		// Immediately invoke terminal revocation send+close while writerLoop may be idle or writing auth.ok.
		forbiddenEnv := protocol.NewErrorEnvelope("msg_forb", "host_1", protocol.ErrCodeForbidden, "Host is revoked", false, nil)
		go func() {
			sendCtx, sendCancel := context.WithTimeout(ctx, 2*time.Second)
			defer sendCancel()
			serverConn.SendTerminalEnvelopeAndClose(sendCtx, forbiddenEnv, websocket.StatusPolicyViolation, "host_revoked")
		}()

		var frames []*protocol.Envelope
		var readErr error
		for {
			msgType, data, err := clientWS.Read(ctx)
			if err != nil {
				readErr = err
				break
			}
			if msgType != websocket.MessageText {
				t.Fatalf("iter %d: unexpected non-text frame %v", iter, msgType)
			}
			env, decErr := protocol.DecodeEnvelope(data)
			if decErr != nil {
				t.Fatalf("iter %d: decode error %v", iter, decErr)
			}
			frames = append(frames, env)
		}

		_ = clientWS.Close(websocket.StatusNormalClosure, "done")
		srv.Close()

		if websocket.CloseStatus(readErr) != websocket.StatusPolicyViolation {
			t.Fatalf("iter %d: expected StatusPolicyViolation close, got status=%d err=%v", iter, websocket.CloseStatus(readErr), readErr)
		}
		if len(frames) < 1 || len(frames) > 2 {
			t.Fatalf("iter %d: expected 1 or 2 frames ([forbidden] or [auth.ok, forbidden]), got %d: %+v", iter, len(frames), frames)
		}
		if len(frames) == 2 && frames[0].Type != protocol.FrameTypeAuthOk {
			t.Fatalf("iter %d: expected first frame to be auth.ok when 2 frames arrive, got %s", iter, frames[0].Type)
		}
		last := frames[len(frames)-1]
		if last.Type != protocol.FrameTypeError {
			t.Fatalf("iter %d: expected last application frame to be error(forbidden), got %s", iter, last.Type)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(last.Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("iter %d: expected non-retryable forbidden as last frame, got %+v err=%v", iter, sErr, err)
		}
	}
}

func TestWSConn_SendRevocationAndClose_ArbitratesWithUnsupportedVersionAndQueuedAuthOk(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	readAllUntilClose := func(ws *websocket.Conn) ([]*protocol.Envelope, error, error) {
		var frames []*protocol.Envelope
		for {
			msgType, data, err := ws.Read(ctx)
			if err != nil {
				return frames, nil, err
			}
			if msgType != websocket.MessageText {
				return frames, errors.New("unexpected non-text frame"), nil
			}
			env, decErr := protocol.DecodeEnvelope(data)
			if decErr != nil {
				return frames, decErr, nil
			}
			frames = append(frames, env)
		}
	}

	t.Run("marked revocation suppresses unsupported_version and delivers forbidden last with host_revoked close", func(t *testing.T) {
		acceptedCh := make(chan *WSConn, 1)
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			conn := NewWSConn(ws, Config{MaxSendQueueSize: 16, WriteTimeout: 2 * time.Second, Logger: slog.Default()})
			acceptedCh <- conn
			<-conn.Context().Done()
		}))
		defer srv.Close()

		clientWS, _, err := websocket.Dial(ctx, "wss://"+srv.Listener.Addr().String(), &websocket.DialOptions{HTTPClient: srv.Client()})
		if err != nil {
			t.Fatal(err)
		}
		defer clientWS.Close(websocket.StatusNormalClosure, "done")

		serverConn := <-acceptedCh
		authOkEnv := protocol.NewAuthOkEnvelope("msg_auth_ok", serverConn.ID(), protocol.RoleHost, "host_1", protocol.NewConnectionLimits(time.Second, time.Second, time.Second))
		authOkBytes, err := protocol.EncodeEnvelope(authOkEnv)
		if err != nil {
			t.Fatal(err)
		}
		if err := serverConn.TrySendRawBytes(authOkBytes); err != nil {
			t.Fatal(err)
		}

		// Simulate Registry.EvictHost marking revocation before unsupported_version terminal write runs.
		serverConn.MarkRevoked()
		unsupportedEnv := protocol.NewErrorEnvelope("msg_unsup", "host_1", protocol.ErrCodeUnsupportedVersion, "unsupported protocol version", false, nil)
		serverConn.SendTerminalEnvelopeAndClose(ctx, unsupportedEnv, websocket.StatusPolicyViolation, "unsupported_version")
		if !serverConn.SuppressedNonRevocationTerminal() {
			t.Fatal("expected unsupported_version terminal close to yield to prior MarkRevoked")
		}

		forbiddenEnv := protocol.NewErrorEnvelope("msg_forb", "host_1", protocol.ErrCodeForbidden, "Host is revoked", false, nil)
		doneCh := make(chan struct{})
		go func() {
			defer close(doneCh)
			serverConn.SendRevocationAndClose(ctx, forbiddenEnv, websocket.StatusPolicyViolation, "host_revoked")
		}()

		frames, decErr, closeErr := readAllUntilClose(clientWS)
		<-doneCh
		if decErr != nil {
			t.Fatalf("unexpected decode error: %v", decErr)
		}
		var ce websocket.CloseError
		if !errors.As(closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "host_revoked" {
			t.Fatalf("expected close 1008/host_revoked, got closeErr=%v frames=%+v", closeErr, frames)
		}
		if len(frames) < 1 || len(frames) > 2 {
			t.Fatalf("expected 1 or 2 frames, got %d: %+v", len(frames), frames)
		}
		if len(frames) == 2 && frames[0].Type != protocol.FrameTypeAuthOk {
			t.Fatalf("expected frame[0]=auth.ok, got %s", frames[0].Type)
		}
		last := frames[len(frames)-1]
		var sErr protocol.StructuredError
		if last.Type != protocol.FrameTypeError || json.Unmarshal(last.Payload, &sErr) != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden as last frame, got %+v errPayload=%s", last, string(last.Payload))
		}
	})

	t.Run("concurrent SendRevocationAndClose and SendTerminalEnvelopeAndClose never mix terminal frames", func(t *testing.T) {
		for iter := 0; iter < 20; iter++ {
			acceptedCh := make(chan *WSConn, 1)
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
				if err != nil {
					return
				}
				conn := NewWSConn(ws, Config{MaxSendQueueSize: 16, WriteTimeout: 2 * time.Second, Logger: slog.Default()})
				acceptedCh <- conn
				<-conn.Context().Done()
			}))

			clientWS, _, err := websocket.Dial(ctx, "wss://"+srv.Listener.Addr().String(), &websocket.DialOptions{HTTPClient: srv.Client()})
			if err != nil {
				srv.Close()
				t.Fatalf("iter %d dial: %v", iter, err)
			}

			serverConn := <-acceptedCh
			authOkEnv := protocol.NewAuthOkEnvelope("msg_auth_ok", serverConn.ID(), protocol.RoleHost, "host_1", protocol.NewConnectionLimits(time.Second, time.Second, time.Second))
			authOkBytes, _ := protocol.EncodeEnvelope(authOkEnv)
			if err := serverConn.TrySendRawBytes(authOkBytes); err != nil {
				t.Fatalf("iter %d enqueue auth.ok: %v", iter, err)
			}

			start := make(chan struct{})
			var wg sync.WaitGroup
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				serverConn.SendRevocationAndClose(ctx, protocol.NewErrorEnvelope("msg_forb", "host_1", protocol.ErrCodeForbidden, "Host is revoked", false, nil), websocket.StatusPolicyViolation, "host_revoked")
			}()
			go func() {
				defer wg.Done()
				<-start
				serverConn.SendTerminalEnvelopeAndClose(ctx, protocol.NewErrorEnvelope("msg_unsup", "host_1", protocol.ErrCodeUnsupportedVersion, "unsupported protocol version", false, nil), websocket.StatusPolicyViolation, "unsupported_version")
			}()
			close(start)

			frames, decErr, closeErr := readAllUntilClose(clientWS)
			wg.Wait()
			_ = clientWS.Close(websocket.StatusNormalClosure, "done")
			srv.Close()

			if decErr != nil {
				t.Fatalf("iter %d decode error: %v", iter, decErr)
			}
			var ce websocket.CloseError
			if !errors.As(closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || (ce.Reason != "host_revoked" && ce.Reason != "unsupported_version") {
				t.Fatalf("iter %d unexpected close error %v", iter, closeErr)
			}
			if len(frames) < 1 || len(frames) > 2 {
				t.Fatalf("iter %d expected 1 or 2 frames, got %d: %+v", iter, len(frames), frames)
			}
			if len(frames) == 2 && frames[0].Type != protocol.FrameTypeAuthOk {
				t.Fatalf("iter %d expected frame[0]=auth.ok, got %s", iter, frames[0].Type)
			}
			last := frames[len(frames)-1]
			var sErr protocol.StructuredError
			if last.Type != protocol.FrameTypeError || json.Unmarshal(last.Payload, &sErr) != nil || sErr.Retryable {
				t.Fatalf("iter %d expected single terminal non-retryable error frame last, got %+v", iter, last)
			}
			if ce.Reason == "host_revoked" && sErr.Code != protocol.ErrCodeForbidden {
				t.Fatalf("iter %d close reason host_revoked must match forbidden frame, got %s", iter, sErr.Code)
			}
			if ce.Reason == "unsupported_version" && sErr.Code != protocol.ErrCodeUnsupportedVersion {
				t.Fatalf("iter %d close reason unsupported_version must match unsupported_version frame, got %s", iter, sErr.Code)
			}
		}
	})

	t.Run("ordinary Close after MarkRevoked does not preempt SendRevocationAndClose", func(t *testing.T) {
		acceptedCh := make(chan *WSConn, 1)
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			conn := NewWSConn(ws, Config{MaxSendQueueSize: 16, WriteTimeout: 2 * time.Second, Logger: slog.Default()})
			acceptedCh <- conn
			<-conn.Context().Done()
		}))
		defer srv.Close()

		clientWS, _, err := websocket.Dial(ctx, "wss://"+srv.Listener.Addr().String(), &websocket.DialOptions{HTTPClient: srv.Client()})
		if err != nil {
			t.Fatal(err)
		}
		defer clientWS.Close(websocket.StatusNormalClosure, "done")

		serverConn := <-acceptedCh
		serverConn.MarkRevoked()
		// Ordinary closes from heartbeat timeout or handler exit must yield after MarkRevoked.
		serverConn.Close(websocket.StatusGoingAway, "heartbeat_timeout")
		serverConn.Close(websocket.StatusNormalClosure, "handler_exit")
		if serverConn.Context().Err() != nil {
			t.Fatal("ordinary Close after MarkRevoked must not close or cancel conn before SendRevocationAndClose")
		}

		forbiddenEnv := protocol.NewErrorEnvelope("msg_forb", "host_1", protocol.ErrCodeForbidden, "Host is revoked", false, nil)
		doneCh := make(chan struct{})
		go func() {
			defer close(doneCh)
			serverConn.SendRevocationAndClose(ctx, forbiddenEnv, websocket.StatusPolicyViolation, "host_revoked")
		}()

		frames, decErr, closeErr := readAllUntilClose(clientWS)
		<-doneCh
		if decErr != nil {
			t.Fatalf("unexpected decode error: %v", decErr)
		}
		var ce websocket.CloseError
		if !errors.As(closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "host_revoked" {
			t.Fatalf("expected close 1008/host_revoked, got closeErr=%v frames=%+v", closeErr, frames)
		}
		if len(frames) != 1 || frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected single forbidden error frame, got %+v", frames)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden frame, got %+v err=%v", sErr, err)
		}
	})

	t.Run("MarkRevoked stops writerLoop from sending queued rpc.request or resume", func(t *testing.T) {
		acceptedCh := make(chan *WSConn, 1)
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			conn := NewWSConn(ws, Config{MaxSendQueueSize: 16, WriteTimeout: 2 * time.Second, Logger: slog.Default()})
			acceptedCh <- conn
			<-conn.Context().Done()
		}))
		defer srv.Close()

		clientWS, _, err := websocket.Dial(ctx, "wss://"+srv.Listener.Addr().String(), &websocket.DialOptions{HTTPClient: srv.Client()})
		if err != nil {
			t.Fatal(err)
		}
		defer clientWS.Close(websocket.StatusNormalClosure, "done")

		serverConn := <-acceptedCh
		enteredHook := make(chan struct{})
		releaseHook := make(chan struct{})
		var releaseOnce sync.Once
		releaseFn := func() { releaseOnce.Do(func() { close(releaseHook) }) }
		defer releaseFn()
		var hookOnce sync.Once
		serverConn.SetBeforeWriteHookForTest(func() {
			hookOnce.Do(func() {
				close(enteredHook)
				select {
				case <-releaseHook:
				case <-ctx.Done():
				}
			})
		})

		rpc1 := &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: "req_paused_01", HostID: "host_1",
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}
		if err := serverConn.SendEnvelope(rpc1); err != nil {
			t.Fatal(err)
		}
		<-enteredHook

		rpc2 := &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeRpcRequest, ID: "req_queued_02", HostID: "host_1",
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"method":"host.status","params":{}}`),
		}
		res2 := &protocol.Envelope{
			V: 1, Type: protocol.FrameTypeResume, ID: "res_queued_02", HostID: "host_1",
			SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"resumeFrom":0}`),
		}
		if err := serverConn.SendEnvelope(rpc2); err != nil {
			t.Fatal(err)
		}
		if err := serverConn.SendEnvelope(res2); err != nil {
			t.Fatal(err)
		}

		// Revocation takeover marks revoked and stops writerLoop before SendRevocationAndClose runs.
		serverConn.MarkRevoked()
		releaseFn()
		select {
		case <-serverConn.WriterDone():
		case <-ctx.Done():
			t.Fatalf("timed out waiting for writerLoop to stop on MarkRevoked: %v", ctx.Err())
		}

		doneCh := make(chan struct{})
		go func() {
			defer close(doneCh)
			serverConn.SendRevocationAndClose(ctx, protocol.NewErrorEnvelope("msg_forb", "host_1", protocol.ErrCodeForbidden, "Host is revoked", false, nil), websocket.StatusPolicyViolation, "host_revoked")
		}()

		frames, decErr, closeErr := readAllUntilClose(clientWS)
		<-doneCh
		if decErr != nil {
			t.Fatalf("unexpected decode error: %v", decErr)
		}
		var ce websocket.CloseError
		if !errors.As(closeErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "host_revoked" {
			t.Fatalf("expected close 1008/host_revoked, got closeErr=%v frames=%+v", closeErr, frames)
		}
		if len(frames) != 1 || frames[0].Type != protocol.FrameTypeError {
			t.Fatalf("expected queued rpc/resume frames dropped and only forbidden delivered, got %+v", frames)
		}
		var sErr protocol.StructuredError
		if err := json.Unmarshal(frames[0].Payload, &sErr); err != nil || sErr.Code != protocol.ErrCodeForbidden || sErr.Retryable {
			t.Fatalf("expected non-retryable forbidden frame, got %+v err=%v", sErr, err)
		}
	})
}

func TestWSConn_SessionExpiryBoundaryAndWriterInvalidationBarrier(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 1. Exact expiry boundary checks (now < expiresAt vs now == expiresAt vs unset/DEV).
	cBoundary := NewWSConn(nil, Config{})
	if cBoundary.IsSessionExpired(time.Now().UTC()) {
		t.Fatal("unset expiry (DEV/initial) must not report expired")
	}
	t0 := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	cBoundary.SetSessionExpiresAt(t0)
	if cBoundary.IsSessionExpired(t0.Add(-time.Nanosecond)) {
		t.Fatal("1ns before expiresAt must not be expired")
	}
	if !cBoundary.IsSessionExpired(t0) {
		t.Fatal("at exact expiresAt boundary (now == expiresAt) must be expired")
	}
	if !cBoundary.IsSessionExpired(t0.Add(time.Nanosecond)) {
		t.Fatal("after expiresAt must be expired")
	}
	cBoundary.SetSessionExpiresAt(time.Time{})
	if cBoundary.IsSessionExpired(t0.Add(time.Hour)) {
		t.Fatal("cleared expiry must not report expired")
	}

	// 2. Queued business frames in sendQueue / beforeWrite are stopped by expiry barrier
	// even if MarkRevoked has not been called yet (simulating background check delay).
	acceptedCh := make(chan *WSConn, 1)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		conn := NewWSConn(ws, Config{MaxSendQueueSize: 16, WriteTimeout: 2 * time.Second, Logger: slog.Default()})
		acceptedCh <- conn
		<-conn.Context().Done()
	}))
	defer srv.Close()

	clientWS, _, err := websocket.Dial(ctx, "wss://"+srv.Listener.Addr().String(), &websocket.DialOptions{HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	defer clientWS.Close(websocket.StatusNormalClosure, "done")

	serverConn := <-acceptedCh
	expiredCalled := make(chan struct{}, 1)
	serverConn.SetOnExpired(func() {
		select {
		case expiredCalled <- struct{}{}:
		default:
		}
	})

	enteredHook := make(chan struct{})
	releaseHook := make(chan struct{})
	var releaseOnce sync.Once
	releaseFn := func() { releaseOnce.Do(func() { close(releaseHook) }) }
	defer releaseFn()
	var hookOnce sync.Once
	serverConn.SetBeforeWriteHookForTest(func() {
		hookOnce.Do(func() {
			close(enteredHook)
			select {
			case <-releaseHook:
			case <-ctx.Done():
			}
		})
	})

	// Set expiry far enough in the future to enqueue two events, then expire before releasing beforeWrite.
	expiresAt := time.Now().UTC().Add(80 * time.Millisecond)
	serverConn.SetSessionExpiresAt(expiresAt)

	seq1 := int64(1)
	evt1 := &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeEvent, ID: "evt_before_write_01", HostID: "host_1", Seq: &seq1,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"name":"run.stream","data":{}}`),
	}
	if err := serverConn.SendEnvelope(evt1); err != nil {
		t.Fatalf("enqueue evt1: %v", err)
	}
	<-enteredHook

	seq2 := int64(2)
	evt2 := &protocol.Envelope{
		V: 1, Type: protocol.FrameTypeEvent, ID: "evt_queued_02", HostID: "host_1", Seq: &seq2,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"name":"run.stream","data":{}}`),
	}
	if err := serverConn.SendEnvelope(evt2); err != nil {
		t.Fatalf("enqueue evt2: %v", err)
	}

	// Wait until expiresAt passes without calling MarkRevoked().
	time.Sleep(110 * time.Millisecond)

	// New SendEnvelope and TrySendRawBytes must immediately reject at the expiry barrier.
	if err := serverConn.SendEnvelope(evt2); !errors.Is(err, ErrClosed) {
		t.Fatalf("expected ErrClosed after expiry, got %v", err)
	}
	if err := serverConn.TrySendRawBytes([]byte(`{"raw":true}`)); !errors.Is(err, ErrClosed) {
		t.Fatalf("expected TrySendRawBytes ErrClosed after expiry, got %v", err)
	}

	// Releasing beforeWrite must NOT write evt1 or evt2; writerLoop stops and closes WriterDone.
	releaseFn()
	select {
	case <-serverConn.WriterDone():
	case <-ctx.Done():
		t.Fatalf("timed out waiting for writerLoop exit on expiry: %v", ctx.Err())
	}
	select {
	case <-expiredCalled:
	case <-ctx.Done():
		t.Fatalf("expected onExpired callback to fire")
	}

	unauthEnv := protocol.NewErrorEnvelope("msg_exp", "", protocol.ErrCodeUnauthorized, "admin session expired", false, nil)
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		serverConn.SendRevocationAndClose(ctx, unauthEnv, websocket.StatusPolicyViolation, "session_expired")
	}()

	var frames []*protocol.Envelope
	var readErr error
	for {
		_, data, err := clientWS.Read(ctx)
		if err != nil {
			readErr = err
			break
		}
		env, decErr := protocol.DecodeEnvelope(data)
		if decErr != nil {
			t.Fatalf("decode error: %v", decErr)
		}
		frames = append(frames, env)
	}
	<-doneCh

	var ce websocket.CloseError
	if !errors.As(readErr, &ce) || ce.Code != websocket.StatusPolicyViolation || ce.Reason != "session_expired" {
		t.Fatalf("expected close 1008/session_expired, got %v", readErr)
	}
	if len(frames) != 1 || frames[0].Type != protocol.FrameTypeError {
		t.Fatalf("expected queued events dropped and only unauthorized error delivered, got %+v", frames)
	}
}

func TestWSConn_SendRevocationAndClose_InFlightWriteTimeoutAbortsAndWaitsForWriterDone(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	acceptedCh := make(chan *WSConn, 1)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		conn := NewWSConn(ws, Config{MaxSendQueueSize: 16, WriteTimeout: 5 * time.Second, Logger: slog.Default()})
		acceptedCh <- conn
		<-conn.Context().Done()
	}))
	defer srv.Close()

	clientWS, _, err := websocket.Dial(ctx, "wss://"+srv.Listener.Addr().String(), &websocket.DialOptions{HTTPClient: srv.Client()})
	if err != nil {
		t.Fatal(err)
	}
	defer clientWS.Close(websocket.StatusNormalClosure, "done")

	serverConn := <-acceptedCh
	writeEntered := make(chan struct{})
	writeCanceled := make(chan struct{})
	var enterOnce sync.Once
	serverConn.SetWriteFnForTest(func(writeCtx context.Context, _ []byte) error {
		enterOnce.Do(func() { close(writeEntered) })
		<-writeCtx.Done()
		close(writeCanceled)
		return writeCtx.Err()
	})

	seq1 := int64(1)
	if err := serverConn.SendEnvelope(&protocol.Envelope{
		V: 1, Type: protocol.FrameTypeEvent, ID: "evt_stalled_write", HostID: "host_1", Seq: &seq1,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"name":"run.stream","data":{}}`),
	}); err != nil {
		t.Fatal(err)
	}
	<-writeEntered

	// Enqueue a second business frame behind the stalled in-flight write.
	seq2 := int64(2)
	if err := serverConn.SendEnvelope(&protocol.Envelope{
		V: 1, Type: protocol.FrameTypeEvent, ID: "evt_behind_stalled", HostID: "host_1", Seq: &seq2,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano), Payload: json.RawMessage(`{"name":"run.stream","data":{}}`),
	}); err != nil {
		t.Fatal(err)
	}

	// Short ctx forces the timeout branch while writerLoop is blocked inside writeFn.
	shortCtx, shortCancel := context.WithTimeout(ctx, 30*time.Millisecond)
	defer shortCancel()
	serverConn.SendRevocationAndClose(
		shortCtx,
		protocol.NewErrorEnvelope("msg_rev", "", protocol.ErrCodeUnauthorized, "admin session revoked", false, nil),
		websocket.StatusPolicyViolation,
		"session_revoked",
	)

	// By the time SendRevocationAndClose returns, the in-flight write must have been aborted
	// and writerLoop must have completely exited (no concurrent write/close race).
	select {
	case <-writeCanceled:
	default:
		t.Fatal("expected blocked in-flight write context to be canceled on timeout")
	}
	select {
	case <-serverConn.WriterDone():
	default:
		t.Fatal("expected WriterDone to be closed before SendRevocationAndClose returned on timeout")
	}
	if _, _, readErr := clientWS.Read(ctx); readErr == nil {
		t.Fatal("expected clientWS to observe connection closed after timeout abort")
	}
}

func TestWSConn_ReadEnvelope_AllowsFramesUpToMaxFrameBytes(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	acceptedCh := make(chan *WSConn, 1)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		conn := NewWSConn(ws, Config{
			MaxFrameBytes:    protocol.MaxAllowedFrameBytes,
			MaxSendQueueSize: 16,
			WriteTimeout:     2 * time.Second,
			Logger:           slog.Default(),
		})
		acceptedCh <- conn
		<-conn.Context().Done()
	}))
	defer srv.Close()

	wsURL := "wss://" + srv.Listener.Addr().String()
	clientWS, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: srv.Client()})
	if err != nil {
		t.Fatalf("dial failed: %v", err)
	}
	defer clientWS.Close(websocket.StatusNormalClosure, "done")

	serverConn := <-acceptedCh
	defer serverConn.Close(websocket.StatusNormalClosure, "done")

	// Build a valid protocol rpc.response exceeding coder/websocket's 32 KiB default (~120 KiB < 256 KiB).
	chunk := strings.Repeat("a", 24*1024)
	var items []string
	for i := 0; i < 5; i++ {
		items = append(items, fmt.Sprintf(
			`{"messageId":"msg_%d","conversationId":"conv_1","role":"assistant","content":%q,"createdAt":"2026-12-06T00:00:00.000Z"}`,
			i, chunk,
		))
	}
	largeFrame := fmt.Sprintf(
		`{"v":1,"type":"rpc.response","id":"msg_large_ok","hostId":"host_1","sentAt":"2026-12-06T00:00:00.000Z","payload":{"requestId":"req_1","ok":true,"result":{"items":[%s],"nextCursor":null}}}`,
		strings.Join(items, ","),
	)
	if len(largeFrame) <= 32*1024 || len(largeFrame) > int(protocol.MaxAllowedFrameBytes) {
		t.Fatalf("unexpected fixture frame size %d", len(largeFrame))
	}

	if err := clientWS.Write(ctx, websocket.MessageText, []byte(largeFrame)); err != nil {
		t.Fatalf("write large valid frame: %v", err)
	}

	env, err := serverConn.ReadEnvelope(ctx)
	if err != nil {
		t.Fatalf("expected ReadEnvelope to accept frame > 32 KiB (%d bytes), got %v", len(largeFrame), err)
	}
	if env.ID != "msg_large_ok" || env.Type != protocol.FrameTypeRpcResponse {
		t.Fatalf("unexpected decoded envelope: %+v", env)
	}

	// Verify oversized frame (> 256 KiB) is still rejected by ReadEnvelope.
	oversized := fmt.Sprintf(
		`{"v":1,"type":"ping","id":"msg_too_big","sentAt":"2026-12-06T00:00:00.000Z","payload":{"nonce":%q}}`,
		strings.Repeat("b", int(protocol.MaxAllowedFrameBytes)+8*1024),
	)
	_ = clientWS.Write(ctx, websocket.MessageText, []byte(oversized))
	if _, err := serverConn.ReadEnvelope(ctx); err == nil {
		t.Fatal("expected ReadEnvelope to reject frame exceeding MaxAllowedFrameBytes")
	}
}
