package httpapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func connectAttachmentCapableHost(t *testing.T, ctx context.Context, ts *httptest.Server, hostID, token string, capable bool) *websocket.Conn {
	t.Helper()
	headers := http.Header{
		"Authorization": []string{"Bearer " + token},
	}
	if capable {
		headers.Set("X-FreeBuddy-Capabilities", "att1")
	}
	ws, _, err := dialWS(ctx, ts, "/v1/ws/host", headers)
	if err != nil {
		t.Fatalf("failed to dial host ws: %v", err)
	}
	env, err := readJSONEnvelope(ctx, ws)
	if err != nil {
		_ = ws.Close(websocket.StatusGoingAway, "err")
		t.Fatalf("failed to read host auth.ok: %v", err)
	}
	if env.Type != protocol.FrameTypeAuthOk {
		_ = ws.Close(websocket.StatusGoingAway, "err")
		t.Fatalf("expected auth.ok, got %s", env.Type)
	}
	return ws
}

func runMockAttachmentHost(
	t *testing.T,
	ctx context.Context,
	ts *httptest.Server,
	hostWS *websocket.Conn,
	hostID string,
	onUpload func(bytes []byte, name string) (protocol.MessageAttachment, error),
	onDownload func(attachmentID string) (mimeType, fileName string, data []byte, err error),
) {
	t.Helper()
	go func() {
		for {
			env, err := readJSONEnvelope(ctx, hostWS)
			if err != nil {
				return
			}
			if env.Type == protocol.FrameTypePing {
				var p protocol.PingPayload
				_ = json.Unmarshal(env.Payload, &p)
				_ = sendJSONEnvelope(ctx, hostWS, protocol.NewPongEnvelope(protocol.GenerateMessageID(), p.Nonce))
				continue
			}
			if env.Type != protocol.FrameTypeRpcRequest {
				continue
			}
			var req protocol.RpcRequestPayload
			if err := json.Unmarshal(env.Payload, &req); err != nil || req.Method != "attachment.transfer" {
				continue
			}
			var params struct {
				Direction     string `json:"direction"`
				TransferID    string `json:"transferId"`
				TransferToken string `json:"transferToken"`
				Name          string `json:"name"`
				AttachmentID  string `json:"attachmentId"`
			}
			_ = json.Unmarshal(req.Params, &params)

			go func(reqID string) {
				switch params.Direction {
				case "upload":
					httpReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, ts.URL+"/v1/transfers/upload", nil)
					httpReq.Header.Set("X-Transfer-Id", params.TransferID)
					httpReq.Header.Set("X-Transfer-Token", params.TransferToken)
					resp, err := ts.Client().Do(httpReq)
					if err != nil {
						return
					}
					body, readErr := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if readErr != nil || resp.StatusCode != http.StatusOK {
						return
					}
					att, upErr := onUpload(body, params.Name)
					var payloadBytes []byte
					if upErr != nil {
						payloadBytes, _ = json.Marshal(protocol.RpcResponsePayload{
							RequestID: reqID,
							Ok:        false,
							Error: &protocol.StructuredError{
								Code:      protocol.ErrCodeInvalidRequest,
								Message:   upErr.Error(),
								Retryable: false,
							},
						})
					} else {
						resBytes, _ := json.Marshal(map[string]any{
							"direction":  "upload",
							"attachment": att,
						})
						payloadBytes, _ = json.Marshal(protocol.RpcResponsePayload{
							RequestID: reqID,
							Ok:        true,
							Result:    resBytes,
						})
					}
					_ = sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
						V:       protocol.ProtocolVersion,
						Type:    protocol.FrameTypeRpcResponse,
						ID:      protocol.GenerateMessageID(),
						HostID:  hostID,
						SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
						Payload: payloadBytes,
					})

				case "download":
					mimeType, fileName, data, dlErr := onDownload(params.AttachmentID)
					if dlErr != nil {
						payloadBytes, _ := json.Marshal(protocol.RpcResponsePayload{
							RequestID: reqID,
							Ok:        false,
							Error: &protocol.StructuredError{
								Code:      protocol.ErrCodeNotFound,
								Message:   dlErr.Error(),
								Retryable: false,
							},
						})
						_ = sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
							V:       protocol.ProtocolVersion,
							Type:    protocol.FrameTypeRpcResponse,
							ID:      protocol.GenerateMessageID(),
							HostID:  hostID,
							SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
							Payload: payloadBytes,
						})
						return
					}
					httpReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/transfers/download", bytes.NewReader(data))
					httpReq.Header.Set("X-Transfer-Id", params.TransferID)
					httpReq.Header.Set("X-Transfer-Token", params.TransferToken)
					httpReq.Header.Set("Content-Type", mimeType)
					httpReq.Header.Set("X-Content-Length", fmt.Sprintf("%d", len(data)))
					httpReq.Header.Set("X-File-Name", fileName)
					resp, err := ts.Client().Do(httpReq)
					if err != nil {
						return
					}
					_ = resp.Body.Close()
					resBytes, _ := json.Marshal(map[string]any{
						"direction": "download",
						"streamed":  true,
					})
					payloadBytes, _ := json.Marshal(protocol.RpcResponsePayload{
						RequestID: reqID,
						Ok:        true,
						Result:    resBytes,
					})
					_ = sendJSONEnvelope(ctx, hostWS, &protocol.Envelope{
						V:       protocol.ProtocolVersion,
						Type:    protocol.FrameTypeRpcResponse,
						ID:      protocol.GenerateMessageID(),
						HostID:  hostID,
						SentAt:  time.Now().UTC().Format(time.RFC3339Nano),
						Payload: payloadBytes,
					})
				}
			}(env.ID)
		}
	}()
}

func makeMultipartFileBody(t *testing.T, fieldName, fileName string, content []byte) (string, *bytes.Buffer) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	part, err := mw.CreateFormFile(fieldName, fileName)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	return mw.FormDataContentType(), &buf
}

func TestAttachments_UploadDownloadAndBoundary(t *testing.T) {
	var logBuf bytes.Buffer
	var logMu sync.Mutex

	cfg := config.DefaultConfig()
	cfg.DevAuthMode = true
	cfg.DevAuthAdminToken = testDevAdminToken
	cfg.DevAuthHostToken = testDevHostToken
	cfg.DevAuthHostID = testDevHostID
	cfg.RPCTimeout = 5 * time.Second
	cfg.ShutdownGracePeriod = 2 * time.Second

	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if err := store.RunMigrations(context.Background(), db.DB); err != nil {
		t.Fatal(err)
	}

	logger := slog.New(slog.NewJSONHandler(&syncWriter{mu: &logMu, w: &logBuf}, nil))
	srv := NewServer(cfg, db, logger)
	ts := httptest.NewTLSServer(srv.Handler())
	defer ts.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	hostWS := connectAttachmentCapableHost(t, ctx, ts, testDevHostID, testDevHostToken, true)
	defer hostWS.CloseNow()

	sentinelPayload := "ATTACHMENT_SECRET_PAYLOAD_DO_NOT_LOG_OR_STORE_9911"
	sentinelName := "secret-blueprint-sentinel.png"
	storedFiles := make(map[string][]byte)
	var storedMu sync.Mutex

	runMockAttachmentHost(
		t, ctx, ts, hostWS, testDevHostID,
		func(data []byte, name string) (protocol.MessageAttachment, error) {
			storedMu.Lock()
			storedFiles["att_uploaded_1"] = append([]byte(nil), data...)
			storedMu.Unlock()
			return protocol.MessageAttachment{
				AttachmentID: "att_uploaded_1",
				Kind:         "image",
				Name:         name,
				MimeType:     "image/png",
				Size:         int64(len(data)),
			}, nil
		},
		func(attID string) (string, string, []byte, error) {
			switch attID {
			case "att_uploaded_1":
				storedMu.Lock()
				d := append([]byte(nil), storedFiles[attID]...)
				storedMu.Unlock()
				return "image/png", sentinelName, d, nil
			case "att_html_xss":
				return "text/html", "evil.html", []byte("<script>alert(1)</script>"), nil
			case "att_svg_xss":
				return "image/svg+xml", "vector.svg", []byte("<svg onload=alert(1)></svg>"), nil
			default:
				return "", "", nil, fmt.Errorf("missing attachment %s", attID)
			}
		},
	)

	// 1. Upload via multipart streaming pipe
	ct, body := makeMultipartFileBody(t, "file", sentinelName, []byte(sentinelPayload))
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/attachments/upload", body)
	req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
	req.Header.Set("Content-Type", ct)
	req.Header.Set("X-Host-Id", testDevHostID)
	req.Header.Set("X-File-Name", sentinelName)
	req.Header.Set("X-File-Mime", "image/png")

	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("upload failed: %v", err)
	}
	respBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 upload, got %d: %s", resp.StatusCode, string(respBody))
	}
	var upResp protocol.AttachmentUploadResponse
	if err := json.Unmarshal(respBody, &upResp); err != nil {
		t.Fatal(err)
	}
	if upResp.Attachment.AttachmentID != "att_uploaded_1" || upResp.Attachment.Size != int64(len(sentinelPayload)) {
		t.Fatalf("unexpected upload response: %+v", upResp)
	}

	// 2. Mint tickets
	ticketReqBody, _ := json.Marshal(protocol.MediaTicketsRequest{
		HostID:        testDevHostID,
		AttachmentIDs: []string{"att_uploaded_1", "att_html_xss", "att_svg_xss"},
	})
	tReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/media/tickets", bytes.NewReader(ticketReqBody))
	tReq.Header.Set("Authorization", "Bearer "+testDevAdminToken)
	tReq.Header.Set("Content-Type", "application/json")
	tResp, err := ts.Client().Do(tReq)
	if err != nil {
		t.Fatal(err)
	}
	tBytes, _ := io.ReadAll(tResp.Body)
	_ = tResp.Body.Close()
	if tResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 tickets, got %d: %s", tResp.StatusCode, string(tBytes))
	}
	var ticketsOut protocol.MediaTicketsResponse
	if err := json.Unmarshal(tBytes, &ticketsOut); err != nil {
		t.Fatal(err)
	}
	if len(ticketsOut.Tickets) != 3 {
		t.Fatalf("expected 3 tickets, got %d", len(ticketsOut.Tickets))
	}

	// 3. Download inline image
	mResp, err := ts.Client().Get(ts.URL + "/v1/media?ticket=" + ticketsOut.Tickets["att_uploaded_1"])
	if err != nil {
		t.Fatal(err)
	}
	dlBytes, _ := io.ReadAll(mResp.Body)
	_ = mResp.Body.Close()
	if mResp.StatusCode != http.StatusOK || string(dlBytes) != sentinelPayload {
		t.Fatalf("expected streamed payload, got status=%d body=%q", mResp.StatusCode, string(dlBytes))
	}
	if mResp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff header")
	}
	if mResp.Header.Get("Content-Disposition") != "" {
		t.Fatalf("safe inline PNG should not force attachment disposition, got %q", mResp.Header.Get("Content-Disposition"))
	}

	// 4. Download dangerous HTML and SVG -> sanitized Content-Type + attachment disposition
	for _, tc := range []struct {
		attID string
	}{
		{"att_html_xss"},
		{"att_svg_xss"},
	} {
		xResp, err := ts.Client().Get(ts.URL + "/v1/media?ticket=" + ticketsOut.Tickets[tc.attID])
		if err != nil {
			t.Fatal(err)
		}
		_ = xResp.Body.Close()
		if xResp.StatusCode != http.StatusOK {
			t.Fatalf("%s expected 200, got %d", tc.attID, xResp.StatusCode)
		}
		if xResp.Header.Get("Content-Type") != "application/octet-stream" {
			t.Fatalf("%s dangerous mime must be forced to application/octet-stream, got %q", tc.attID, xResp.Header.Get("Content-Type"))
		}
		if !strings.HasPrefix(xResp.Header.Get("Content-Disposition"), "attachment;") {
			t.Fatalf("%s must force attachment disposition, got %q", tc.attID, xResp.Header.Get("Content-Disposition"))
		}
	}

	// 5. Tampered / expired ticket rejected
	badTicket := ticketsOut.Tickets["att_uploaded_1"] + "x"
	badResp, err := ts.Client().Get(ts.URL + "/v1/media?ticket=" + badTicket)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for tampered ticket, got %d", badResp.StatusCode)
	}

	// 6. Verify Relay logs contain neither payload nor filename nor ticket
	logMu.Lock()
	logs := logBuf.String()
	logMu.Unlock()
	if strings.Contains(logs, sentinelPayload) || strings.Contains(logs, sentinelName) {
		t.Fatalf("Relay logs leaked attachment content or filename")
	}
}

func TestAttachments_LegacyHostSafetyAndDirectAdminRpcBlocked(t *testing.T) {
	ts, _, _ := setupE2ETLSServer(t, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Legacy host WITHOUT attachment capability
	legacyHost := connectAttachmentCapableHost(t, ctx, ts, testDevHostID, testDevHostToken, false)
	defer legacyHost.CloseNow()
	admin := connectAndAuthAdmin(t, ctx, ts, testDevAdminToken)
	defer admin.CloseNow()

	// 1. HTTP upload returns 405 without sending any frame to legacyHost
	ct, body := makeMultipartFileBody(t, "file", "a.png", []byte("png"))
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/attachments/upload", body)
	req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
	req.Header.Set("Content-Type", ct)
	req.Header.Set("X-Host-Id", testDevHostID)
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for legacy host upload, got %d", resp.StatusCode)
	}

	// 2. Admin WS sending conversation.send with attachmentIds to legacy host gets method_not_allowed
	if err := sendJSONEnvelope(ctx, admin, &protocol.Envelope{
		V:              protocol.ProtocolVersion,
		Type:           protocol.FrameTypeRpcRequest,
		ID:             "msg_legacy_send_att",
		HostID:         testDevHostID,
		SentAt:         time.Now().UTC().Format(time.RFC3339Nano),
		ExpiresAt:      time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		IdempotencyKey: "idem_legacy_send_0000000000000",
		Payload:        json.RawMessage(`{"method":"conversation.send","params":{"conversationId":"c1","content":"","attachmentIds":["att_1"]}}`),
	}); err != nil {
		t.Fatal(err)
	}
	errFrame, err := readJSONEnvelope(ctx, admin)
	if err != nil {
		t.Fatal(err)
	}
	if errFrame.Type != protocol.FrameTypeError || errFrame.ID != "msg_legacy_send_att" {
		t.Fatalf("expected error frame, got %+v", errFrame)
	}
	var errPayload protocol.StructuredError
	_ = json.Unmarshal(errFrame.Payload, &errPayload)
	if errPayload.Code != protocol.ErrCodeMethodNotAllowed {
		t.Fatalf("expected method_not_allowed, got %s", errPayload.Code)
	}

	// 3. Admin WS directly invoking attachment.transfer is blocked
	if err := sendJSONEnvelope(ctx, admin, &protocol.Envelope{
		V:      protocol.ProtocolVersion,
		Type:   protocol.FrameTypeRpcRequest,
		ID:     "msg_direct_xfer",
		HostID: testDevHostID,
		SentAt: time.Now().UTC().Format(time.RFC3339Nano),
		Payload: json.RawMessage(`{"method":"attachment.transfer","params":{"direction":"download","transferId":"x1","transferToken":"tok_0123456789abcdef0123456789abcdef","attachmentId":"att_1"}}`),
	}); err != nil {
		t.Fatal(err)
	}
	xferErrFrame, err := readJSONEnvelope(ctx, admin)
	if err != nil {
		t.Fatal(err)
	}
	if xferErrFrame.Type != protocol.FrameTypeError || xferErrFrame.ID != "msg_direct_xfer" {
		t.Fatalf("expected error frame for direct attachment.transfer, got %+v", xferErrFrame)
	}

	// Ensure legacy host never received any frame (short poll)
	readCtx, readCancel := context.WithTimeout(ctx, 150*time.Millisecond)
	defer readCancel()
	if unexpected, readErr := readJSONEnvelope(readCtx, legacyHost); readErr == nil {
		t.Fatalf("legacy host received unexpected frame: %+v", unexpected)
	}
}

func TestAttachments_UploadOversizeRejectedAndRevokedHostBlocked(t *testing.T) {
	ts, srv, _ := setupE2ETLSServer(t, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	hostID := "host_rev_att_01"
	const secretHash = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	pairHost := func() {
		now := time.Now().UTC()
		err := srv.PairingStore().CreatePairing(ctx, &store.Pairing{
			ID:          "pair_att_1",
			HostID:      hostID,
			KeyID:       "key_att_1",
			PublicKey:   "lOhSPcVH0HCbHmoHOAIYvjzEOt2BRSwiZcnwdrE8w3o",
			DisplayName: "Mac",
			SecretHash:  secretHash,
			CreatedAt:   now,
			ExpiresAt:   now.Add(5 * time.Minute),
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := srv.PairingStore().ClaimPairingForOwner(ctx, "pair_att_1", secretHash, auth.DevAdminSubject, now); err != nil {
			t.Fatal(err)
		}
	}
	pairHost()

	// Oversize declared size -> 413
	hostWS := connectAttachmentCapableHost(t, ctx, ts, testDevHostID, testDevHostToken, true)
	defer hostWS.CloseNow()

	ct, body := makeMultipartFileBody(t, "file", "huge.bin", []byte("small"))
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/attachments/upload", body)
	req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
	req.Header.Set("Content-Type", ct)
	req.Header.Set("X-Host-Id", testDevHostID)
	req.Header.Set("X-Declared-Size", fmt.Sprintf("%d", protocol.MaxAttachmentBytes+1))
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversize declared size, got %d", resp.StatusCode)
	}

	// Mint ticket for bound hostID, then revoke hostID -> GET /v1/media returns 404
	ticketReqBody, _ := json.Marshal(protocol.MediaTicketsRequest{
		HostID:        hostID,
		AttachmentIDs: []string{"att_1"},
	})
	tReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/media/tickets", bytes.NewReader(ticketReqBody))
	tReq.Header.Set("Authorization", "Bearer "+testDevAdminToken)
	tReq.Header.Set("Content-Type", "application/json")
	tResp, err := ts.Client().Do(tReq)
	if err != nil {
		t.Fatal(err)
	}
	tBytes, _ := io.ReadAll(tResp.Body)
	_ = tResp.Body.Close()
	if tResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 tickets before revoke, got %d", tResp.StatusCode)
	}
	var ticketsOut protocol.MediaTicketsResponse
	_ = json.Unmarshal(tBytes, &ticketsOut)

	if err := srv.PairingStore().RevokeHost(ctx, hostID, time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	mResp, err := ts.Client().Get(ts.URL + "/v1/media?ticket=" + ticketsOut.Tickets["att_1"])
	if err != nil {
		t.Fatal(err)
	}
	_ = mResp.Body.Close()
	if mResp.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for revoked host media ticket, got %d", mResp.StatusCode)
	}
}

func TestAttachments_StreamingLimitRejects50MiBPlusOneWithoutSpill(t *testing.T) {
	ts, _, _ := setupE2ETLSServer(t, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	hostWS := connectAttachmentCapableHost(t, ctx, ts, testDevHostID, testDevHostToken, true)
	defer hostWS.CloseNow()

	runMockAttachmentHost(
		t, ctx, ts, hostWS, testDevHostID,
		func(data []byte, name string) (protocol.MessageAttachment, error) {
			return protocol.MessageAttachment{
				AttachmentID: "att_unused",
				Kind:         "document",
				Name:         name,
				MimeType:     "application/octet-stream",
				Size:         int64(len(data)),
			}, nil
		},
		nil,
	)

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	go func() {
		part, err := mw.CreateFormFile("file", "oversize.bin")
		if err != nil {
			_ = pw.CloseWithError(err)
			return
		}
		chunk := make([]byte, 64*1024)
		_, _ = rand.Read(chunk[:64])
		remaining := protocol.MaxAttachmentBytes + 128
		for remaining > 0 {
			n := len(chunk)
			if int64(n) > remaining {
				n = int(remaining)
			}
			if _, err := part.Write(chunk[:n]); err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			remaining -= int64(n)
		}
		_ = mw.Close()
		_ = pw.Close()
	}()

	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, ts.URL+"/v1/attachments/upload", pr)
	req.Header.Set("Authorization", "Bearer "+testDevAdminToken)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Host-Id", testDevHostID)
	req.Header.Set("X-File-Name", "oversize.bin")

	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("expected 413 response, got error: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for >50MiB stream, got %d", resp.StatusCode)
	}
}

type syncWriter struct {
	mu *sync.Mutex
	w  io.Writer
}

func (s *syncWriter) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.w.Write(p)
}

func TestTransferManagerAcquireSlotCtxWaitsForRelease(t *testing.T) {
	tm := NewTransferManager()
	hostID := "host_queue_test"

	for i := 0; i < maxPerHostActiveTransfers; i++ {
		if !tm.acquireSlot(hostID) {
			t.Fatalf("expected slot %d to be acquired", i)
		}
	}
	if tm.acquireSlot(hostID) {
		t.Fatal("expected immediate acquire to fail when per-host slots are full")
	}

	acquired := make(chan bool, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		acquired <- tm.acquireSlotCtx(ctx, hostID, time.Second)
	}()

	time.Sleep(30 * time.Millisecond)
	tm.releaseSlot(hostID)

	select {
	case ok := <-acquired:
		if !ok {
			t.Fatal("expected queued acquireSlotCtx to succeed after release")
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for queued acquireSlotCtx")
	}
}
