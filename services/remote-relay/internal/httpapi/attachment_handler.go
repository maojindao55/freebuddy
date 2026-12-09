package httpapi

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/router"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

const (
	maxGlobalActiveTransfers  = 24
	maxPerHostActiveTransfers = 6
	slotAcquireWaitTimeout    = 8 * time.Second
	attachmentTransferTimeout = 60 * time.Second
	mediaTicketTTL            = 5 * time.Minute
	streamDeadlineExtension   = 2 * time.Minute
	streamBufferSize          = 32 * 1024
)

var (
	errAttachmentTooLarge = errors.New("attachment exceeds 5 MiB limit")
	httpMimeTypeRegex     = regexp.MustCompile(`^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$`)
	inlineSafeImageMimes  = map[string]struct{}{
		"image/png":  {},
		"image/jpeg": {},
		"image/webp": {},
		"image/gif":  {},
	}
)

type uploadSlot struct {
	id       string
	token    string
	hostID   string
	pr       *io.PipeReader
	pw       *io.PipeWriter
	claimed  atomic.Bool
	tooLarge atomic.Bool
}

type downloadMeta struct {
	contentType   string
	contentLength int64
	fileName      string
}

type downloadSlot struct {
	id           string
	token        string
	hostID       string
	pr           *io.PipeReader
	pw           *io.PipeWriter
	claimed      atomic.Bool
	headersReady chan downloadMeta
}

type mediaTicketClaims struct {
	HostID       string `json:"h"`
	AttachmentID string `json:"a"`
	AdminSubject string `json:"s"`
	ExpiresUnix  int64  `json:"e"`
}

// TransferManager coordinates ephemeral in-memory streaming pipes and HMAC media tickets.
// No attachment bytes or filenames are ever persisted to SQLite or written to disk.
type TransferManager struct {
	ticketKey []byte

	mu           sync.Mutex
	globalActive int
	perHost      map[string]int
	slotFreed    chan struct{}
	uploads      map[string]*uploadSlot
	downloads    map[string]*downloadSlot
}

// NewTransferManager creates a TransferManager with an ephemeral random HMAC key.
func NewTransferManager() *TransferManager {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		panic(fmt.Sprintf("failed to initialize transfer ticket key: %v", err))
	}
	return &TransferManager{
		ticketKey: key,
		perHost:   make(map[string]int),
		slotFreed: make(chan struct{}),
		uploads:   make(map[string]*uploadSlot),
		downloads: make(map[string]*downloadSlot),
	}
}

func randomTransferID(prefix string) (string, error) {
	var buf [12]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return prefix + "_" + base64.RawURLEncoding.EncodeToString(buf[:]), nil
}

func randomTransferToken() (string, error) {
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf[:]), nil
}

func (tm *TransferManager) acquireSlot(hostID string) bool {
	return tm.acquireSlotCtx(context.Background(), hostID, 0)
}

func (tm *TransferManager) acquireSlotCtx(ctx context.Context, hostID string, waitTimeout time.Duration) bool {
	tm.mu.Lock()
	if tm.globalActive < maxGlobalActiveTransfers && tm.perHost[hostID] < maxPerHostActiveTransfers {
		tm.globalActive++
		tm.perHost[hostID]++
		tm.mu.Unlock()
		return true
	}
	if waitTimeout <= 0 {
		tm.mu.Unlock()
		return false
	}
	waitCh := tm.slotFreed
	tm.mu.Unlock()

	timer := time.NewTimer(waitTimeout)
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return false
		case <-timer.C:
			return false
		case <-waitCh:
			tm.mu.Lock()
			if tm.globalActive < maxGlobalActiveTransfers && tm.perHost[hostID] < maxPerHostActiveTransfers {
				tm.globalActive++
				tm.perHost[hostID]++
				tm.mu.Unlock()
				return true
			}
			waitCh = tm.slotFreed
			tm.mu.Unlock()
		}
	}
}

func (tm *TransferManager) releaseSlot(hostID string) {
	tm.mu.Lock()
	if tm.globalActive > 0 {
		tm.globalActive--
	}
	if n := tm.perHost[hostID]; n <= 1 {
		delete(tm.perHost, hostID)
	} else {
		tm.perHost[hostID] = n - 1
	}
	if tm.slotFreed != nil {
		close(tm.slotFreed)
		tm.slotFreed = make(chan struct{})
	}
	tm.mu.Unlock()
}

func (tm *TransferManager) registerUpload(hostID string) (*uploadSlot, error) {
	return tm.registerUploadCtx(context.Background(), hostID, 0)
}

func (tm *TransferManager) registerUploadCtx(ctx context.Context, hostID string, waitTimeout time.Duration) (*uploadSlot, error) {
	if !tm.acquireSlotCtx(ctx, hostID, waitTimeout) {
		return nil, errors.New("transfer_capacity_reached")
	}
	id, err := randomTransferID("xfer")
	if err != nil {
		tm.releaseSlot(hostID)
		return nil, err
	}
	token, err := randomTransferToken()
	if err != nil {
		tm.releaseSlot(hostID)
		return nil, err
	}
	pr, pw := io.Pipe()
	slot := &uploadSlot{
		id:     id,
		token:  token,
		hostID: hostID,
		pr:     pr,
		pw:     pw,
	}
	tm.mu.Lock()
	tm.uploads[id] = slot
	tm.mu.Unlock()
	return slot, nil
}

func (tm *TransferManager) claimUpload(id, token string) (*uploadSlot, bool) {
	if id == "" || token == "" {
		return nil, false
	}
	tm.mu.Lock()
	slot, ok := tm.uploads[id]
	tm.mu.Unlock()
	if !ok {
		return nil, false
	}
	if subtle.ConstantTimeCompare([]byte(slot.token), []byte(token)) != 1 {
		return nil, false
	}
	if !slot.claimed.CompareAndSwap(false, true) {
		return nil, false
	}
	return slot, true
}

func (tm *TransferManager) cleanupUpload(slot *uploadSlot) {
	if slot == nil {
		return
	}
	tm.mu.Lock()
	delete(tm.uploads, slot.id)
	tm.mu.Unlock()
	_ = slot.pr.Close()
	_ = slot.pw.Close()
	tm.releaseSlot(slot.hostID)
}

func (tm *TransferManager) registerDownload(hostID string) (*downloadSlot, error) {
	return tm.registerDownloadCtx(context.Background(), hostID, 0)
}

func (tm *TransferManager) registerDownloadCtx(ctx context.Context, hostID string, waitTimeout time.Duration) (*downloadSlot, error) {
	if !tm.acquireSlotCtx(ctx, hostID, waitTimeout) {
		return nil, errors.New("transfer_capacity_reached")
	}
	id, err := randomTransferID("xfer")
	if err != nil {
		tm.releaseSlot(hostID)
		return nil, err
	}
	token, err := randomTransferToken()
	if err != nil {
		tm.releaseSlot(hostID)
		return nil, err
	}
	pr, pw := io.Pipe()
	slot := &downloadSlot{
		id:           id,
		token:        token,
		hostID:       hostID,
		pr:           pr,
		pw:           pw,
		headersReady: make(chan downloadMeta, 1),
	}
	tm.mu.Lock()
	tm.downloads[id] = slot
	tm.mu.Unlock()
	return slot, nil
}

func (tm *TransferManager) claimDownload(id, token string) (*downloadSlot, bool) {
	if id == "" || token == "" {
		return nil, false
	}
	tm.mu.Lock()
	slot, ok := tm.downloads[id]
	tm.mu.Unlock()
	if !ok {
		return nil, false
	}
	if subtle.ConstantTimeCompare([]byte(slot.token), []byte(token)) != 1 {
		return nil, false
	}
	if !slot.claimed.CompareAndSwap(false, true) {
		return nil, false
	}
	return slot, true
}

func (tm *TransferManager) cleanupDownload(slot *downloadSlot) {
	if slot == nil {
		return
	}
	tm.mu.Lock()
	delete(tm.downloads, slot.id)
	tm.mu.Unlock()
	_ = slot.pr.Close()
	_ = slot.pw.Close()
	tm.releaseSlot(slot.hostID)
}

func (tm *TransferManager) signTicket(claims mediaTicketClaims) (string, error) {
	raw, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, tm.ticketKey)
	_, _ = mac.Write([]byte(payloadB64))
	sigB64 := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payloadB64 + "." + sigB64, nil
}

func (tm *TransferManager) verifyTicket(ticket string, now time.Time) (*mediaTicketClaims, bool) {
	parts := strings.Split(ticket, ".")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return nil, false
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, false
	}
	mac := hmac.New(sha256.New, tm.ticketKey)
	_, _ = mac.Write([]byte(parts[0]))
	if !hmac.Equal(sig, mac.Sum(nil)) {
		return nil, false
	}
	payloadRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, false
	}
	var claims mediaTicketClaims
	if err := json.Unmarshal(payloadRaw, &claims); err != nil {
		return nil, false
	}
	if protocol.ValidateRemoteID(claims.HostID) != nil || protocol.ValidateRemoteID(claims.AttachmentID) != nil || claims.AdminSubject == "" {
		return nil, false
	}
	if now.UTC().Unix() > claims.ExpiresUnix {
		return nil, false
	}
	return &claims, true
}

func sanitizeAttachmentFileName(raw string) string {
	decoded := raw
	if unescaped, err := url.PathUnescape(raw); err == nil {
		decoded = unescaped
	}
	normalized := strings.ReplaceAll(decoded, "\\", "/")
	base := path.Base(normalized)
	if base == "." || base == "/" || base == ".." {
		base = ""
	}
	var b strings.Builder
	for _, r := range strings.TrimSpace(base) {
		if r < 0x20 || r == 0x7f || r == '/' || r == '\\' {
			continue
		}
		b.WriteRune(r)
	}
	cleaned := strings.TrimSpace(b.String())
	if cleaned == "" {
		return "attachment"
	}
	if utf8.RuneCountInString(cleaned) <= 120 {
		return cleaned
	}
	ext := path.Ext(cleaned)
	if ext != "" && utf8.RuneCountInString(ext) < 20 {
		stemLimit := 120 - utf8.RuneCountInString(ext)
		stem := []rune(strings.TrimSuffix(cleaned, ext))
		if len(stem) > stemLimit {
			stem = stem[:stemLimit]
		}
		return string(stem) + ext
	}
	runes := []rune(cleaned)
	return string(runes[:120])
}

func normalizeMimeType(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	mediaType, _, err := mime.ParseMediaType(trimmed)
	if err != nil {
		mediaType = strings.ToLower(strings.TrimSpace(strings.Split(trimmed, ";")[0]))
	} else {
		mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	}
	if len(mediaType) < 3 || len(mediaType) > 128 || !httpMimeTypeRegex.MatchString(mediaType) {
		return ""
	}
	return mediaType
}

func httpStatusForProtocolError(err *protocol.StructuredError) int {
	if err == nil {
		return http.StatusInternalServerError
	}
	switch err.Code {
	case protocol.ErrCodeInvalidRequest:
		return http.StatusBadRequest
	case protocol.ErrCodeUnauthorized:
		return http.StatusUnauthorized
	case protocol.ErrCodeForbidden:
		return http.StatusForbidden
	case protocol.ErrCodeNotFound:
		return http.StatusNotFound
	case protocol.ErrCodeMethodNotAllowed:
		return http.StatusMethodNotAllowed
	case protocol.ErrCodeConflict:
		return http.StatusConflict
	case protocol.ErrCodeBackpressure:
		return http.StatusTooManyRequests
	case protocol.ErrCodeHostOffline:
		return http.StatusServiceUnavailable
	case protocol.ErrCodeRpcTimeout:
		return http.StatusGatewayTimeout
	default:
		return http.StatusInternalServerError
	}
}

func writeRPCFailureHTTP(w http.ResponseWriter, err *protocol.StructuredError) {
	if err == nil {
		writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "transfer failed", true)
		return
	}
	writeStructuredError(w, httpStatusForProtocolError(err), err.Code, err.Message, err.Retryable)
}

func extendStreamDeadlines(w http.ResponseWriter, d time.Duration) {
	rc := http.NewResponseController(w)
	deadline := time.Now().Add(d)
	_ = rc.SetReadDeadline(deadline)
	_ = rc.SetWriteDeadline(deadline)
}

func isDangerousMediaMime(mimeType string) bool {
	lower := strings.ToLower(mimeType)
	return strings.Contains(lower, "html") ||
		strings.Contains(lower, "svg") ||
		strings.Contains(lower, "xml") ||
		strings.Contains(lower, "script") ||
		lower == "text/css"
}

func asciiFallbackFileName(name string) string {
	var b strings.Builder
	for _, r := range name {
		if r >= 0x20 && r <= 0x7e && r != '"' && r != '\\' && r != ';' {
			b.WriteRune(r)
		} else if r > 0x7e {
			b.WriteByte('_')
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return "attachment"
	}
	return out
}

// AttachmentUploadHandler handles POST /v1/attachments/upload via in-memory streaming pipe (zero persistence).
func AttachmentUploadHandler(
	tm *TransferManager,
	rtr *router.Router,
	sessionStore store.SessionStore,
	cfg config.Config,
	logger *slog.Logger,
	auditLogger *audit.Logger,
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed: must be POST", false)
			return
		}
		if tm == nil || rtr == nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "attachment transfer unavailable", true)
			return
		}
		session := hostAdminSession(r, sessionStore, cfg)
		if session == nil {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid or expired access token", false)
			return
		}

		hostID := strings.TrimSpace(r.Header.Get("X-Host-Id"))
		if err := protocol.ValidateRemoteID(hostID); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid or missing X-Host-Id", false)
			return
		}
		if _, accessErr := rtr.CheckAdminHostAttachmentSupport(r.Context(), session.AdminSubject, hostID); accessErr != nil {
			writeRPCFailureHTTP(w, accessErr)
			return
		}

		if r.ContentLength > protocol.MaxAttachmentBytes+1024*1024 {
			writeStructuredError(w, http.StatusRequestEntityTooLarge, protocol.ErrCodeInvalidRequest, "attachment exceeds 5 MiB limit", false)
			return
		}

		var declaredSize *int64
		if rawSize := strings.TrimSpace(r.Header.Get("X-Declared-Size")); rawSize != "" {
			parsedSize, err := strconv.ParseInt(rawSize, 10, 64)
			if err != nil || parsedSize < 0 {
				writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid X-Declared-Size", false)
				return
			}
			if parsedSize > protocol.MaxAttachmentBytes {
				writeStructuredError(w, http.StatusRequestEntityTooLarge, protocol.ErrCodeInvalidRequest, "attachment exceeds 5 MiB limit", false)
				return
			}
			declaredSize = &parsedSize
		}

		extendStreamDeadlines(w, streamDeadlineExtension)

		mr, err := r.MultipartReader()
		if err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "Content-Type must be multipart/form-data", false)
			return
		}

		var filePart io.ReadCloser
		var partFileName string
		var partMimeType string
		for {
			part, partErr := mr.NextPart()
			if partErr == io.EOF {
				break
			}
			if partErr != nil {
				writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "malformed multipart upload", false)
				return
			}
			if part.FormName() == "file" {
				filePart = part
				partFileName = part.FileName()
				partMimeType = part.Header.Get("Content-Type")
				break
			}
			_ = part.Close()
		}
		if filePart == nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "multipart field 'file' is required", false)
			return
		}
		defer func() { _ = filePart.Close() }()

		rawName := strings.TrimSpace(r.Header.Get("X-File-Name"))
		if rawName == "" {
			rawName = partFileName
		}
		fileName := sanitizeAttachmentFileName(rawName)
		mimeType := normalizeMimeType(r.Header.Get("X-File-Mime"))
		if mimeType == "" {
			mimeType = normalizeMimeType(partMimeType)
		}

		slot, err := tm.registerUploadCtx(r.Context(), hostID, slotAcquireWaitTimeout)
		if err != nil {
			writeStructuredError(w, http.StatusTooManyRequests, protocol.ErrCodeBackpressure, "too many active attachment transfers", true)
			return
		}
		defer tm.cleanupUpload(slot)

		rpcCtx, rpcCancel := context.WithTimeout(r.Context(), attachmentTransferTimeout)
		defer rpcCancel()

		stopWatch := context.AfterFunc(rpcCtx, func() {
			_ = slot.pr.CloseWithError(context.Canceled)
			_ = slot.pw.CloseWithError(context.Canceled)
		})
		defer stopWatch()

		pipeDone := make(chan error, 1)
		go func() {
			buf := make([]byte, streamBufferSize)
			var total int64
			for {
				n, readErr := filePart.Read(buf)
				if n > 0 {
					if total+int64(n) > protocol.MaxAttachmentBytes {
						slot.tooLarge.Store(true)
						_ = slot.pw.CloseWithError(errAttachmentTooLarge)
						pipeDone <- errAttachmentTooLarge
						return
					}
					total += int64(n)
					if _, writeErr := slot.pw.Write(buf[:n]); writeErr != nil {
						pipeDone <- writeErr
						return
					}
				}
				if readErr == io.EOF {
					_ = slot.pw.Close()
					pipeDone <- nil
					return
				}
				if readErr != nil {
					_ = slot.pw.CloseWithError(readErr)
					pipeDone <- readErr
					return
				}
			}
		}()

		params := map[string]any{
			"direction":     "upload",
			"transferId":    slot.id,
			"transferToken": slot.token,
			"name":          fileName,
		}
		if mimeType != "" {
			params["mimeType"] = mimeType
		}
		if declaredSize != nil {
			params["declaredSize"] = *declaredSize
		}

		rpcResp, rpcErr := rtr.InvokeHostRPC(rpcCtx, session.AdminSubject, hostID, "attachment.transfer", params, attachmentTransferTimeout)
		rpcCancel()
		_ = slot.pr.CloseWithError(errors.New("transfer completed"))
		_ = slot.pw.CloseWithError(errors.New("transfer completed"))
		if slot.tooLarge.Load() {
			w.Header().Set("Connection", "close")
			_ = r.Body.Close()
			<-pipeDone
			writeStructuredError(w, http.StatusRequestEntityTooLarge, protocol.ErrCodeInvalidRequest, "attachment exceeds 5 MiB limit", false)
			return
		}
		if rpcErr != nil || rpcResp == nil || !rpcResp.Ok {
			w.Header().Set("Connection", "close")
			_ = r.Body.Close()
			<-pipeDone
			if rpcErr != nil {
				writeRPCFailureHTTP(w, rpcErr)
				return
			}
			if rpcResp != nil && rpcResp.Error != nil {
				writeRPCFailureHTTP(w, rpcResp.Error)
				return
			}
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "attachment upload failed", true)
			return
		}

		<-pipeDone

		var result struct {
			Direction  string                     `json:"direction"`
			Attachment protocol.MessageAttachment `json:"attachment"`
		}
		if err := json.Unmarshal(rpcResp.Result, &result); err != nil || result.Direction != "upload" ||
			protocol.ValidateMessageAttachment(result.Attachment) != nil {
			writeStructuredError(w, http.StatusBadGateway, protocol.ErrCodeInternalError, "host returned invalid attachment metadata", false)
			return
		}

		if auditLogger != nil {
			auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeAdmin,
				ActorID:    session.ID,
				Action:     "attachment_upload",
				TargetType: "host",
				TargetID:   hostID,
				Outcome:    "ok",
			})
		}

		w.Header().Set("Cache-Control", "no-store")
		writeJSONAndFlush(w, http.StatusOK, protocol.AttachmentUploadResponse{
			Attachment: result.Attachment,
		}, false)
	}
}

// HostTransferUploadHandler serves GET /v1/transfers/upload for the desktop host to pull uploaded bytes.
func HostTransferUploadHandler(tm *TransferManager, logger *slog.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed", false)
			return
		}
		if tm == nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "transfer manager unavailable", true)
			return
		}
		transferID := strings.TrimSpace(r.Header.Get("X-Transfer-Id"))
		transferToken := strings.TrimSpace(r.Header.Get("X-Transfer-Token"))
		slot, ok := tm.claimUpload(transferID, transferToken)
		if !ok {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid or claimed transfer", false)
			return
		}

		extendStreamDeadlines(w, streamDeadlineExtension)
		stopWatch := context.AfterFunc(r.Context(), func() {
			_ = slot.pr.CloseWithError(context.Canceled)
		})
		defer stopWatch()

		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}

		buf := make([]byte, streamBufferSize)
		if _, err := io.CopyBuffer(w, slot.pr, buf); err != nil && logger != nil && !errors.Is(err, context.Canceled) {
			logger.Debug("host transfer upload pipe ended", slog.String("transfer_id", transferID), slog.String("error", err.Error()))
		}
	}
}

// MediaTicketsHandler handles POST /v1/media/tickets to mint short-lived HMAC media URLs.
func MediaTicketsHandler(
	tm *TransferManager,
	rtr *router.Router,
	sessionStore store.SessionStore,
	cfg config.Config,
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed: must be POST", false)
			return
		}
		if tm == nil || rtr == nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "media tickets unavailable", true)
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
		var req protocol.MediaTicketsRequest
		if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid json body or unknown fields", false)
			return
		}
		if err := req.Validate(); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, err.Error(), false)
			return
		}
		if accessErr := rtr.CheckAdminHostOwnership(r.Context(), session.AdminSubject, req.HostID); accessErr != nil {
			writeRPCFailureHTTP(w, accessErr)
			return
		}

		expiresAt := time.Now().UTC().Add(mediaTicketTTL)
		tickets := make(map[string]string, len(req.AttachmentIDs))
		for _, attID := range req.AttachmentIDs {
			ticket, err := tm.signTicket(mediaTicketClaims{
				HostID:       req.HostID,
				AttachmentID: attID,
				AdminSubject: session.AdminSubject,
				ExpiresUnix:  expiresAt.Unix(),
			})
			if err != nil {
				writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to sign media ticket", true)
				return
			}
			tickets[attID] = ticket
		}

		w.Header().Set("Cache-Control", "no-store")
		writeJSONAndFlush(w, http.StatusOK, protocol.MediaTicketsResponse{
			Tickets:   tickets,
			ExpiresAt: expiresAt.Format(time.RFC3339Nano),
		}, false)
	}
}

// MediaDownloadHandler handles GET /v1/media?ticket=... via in-memory streaming pipe from the host.
func MediaDownloadHandler(
	tm *TransferManager,
	rtr *router.Router,
	logger *slog.Logger,
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed: must be GET", false)
			return
		}
		if tm == nil || rtr == nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "media streaming unavailable", true)
			return
		}
		ticket := r.URL.Query().Get("ticket")
		claims, ok := tm.verifyTicket(ticket, time.Now().UTC())
		if !ok {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid or expired media ticket", false)
			return
		}
		if _, accessErr := rtr.CheckAdminHostAttachmentSupport(r.Context(), claims.AdminSubject, claims.HostID); accessErr != nil {
			writeRPCFailureHTTP(w, accessErr)
			return
		}

		slot, err := tm.registerDownloadCtx(r.Context(), claims.HostID, slotAcquireWaitTimeout)
		if err != nil {
			writeStructuredError(w, http.StatusTooManyRequests, protocol.ErrCodeBackpressure, "too many active attachment transfers", true)
			return
		}
		defer tm.cleanupDownload(slot)

		rpcCtx, rpcCancel := context.WithTimeout(r.Context(), attachmentTransferTimeout)
		defer rpcCancel()
		stopWatch := context.AfterFunc(rpcCtx, func() {
			_ = slot.pr.CloseWithError(context.Canceled)
			_ = slot.pw.CloseWithError(context.Canceled)
		})
		defer stopWatch()

		wantThumb := r.URL.Query().Get("variant") == "thumb"
		type rpcResult struct {
			resp *protocol.RpcResponsePayload
			err  *protocol.StructuredError
		}
		rpcDone := make(chan rpcResult, 1)
		go func() {
			params := map[string]any{
				"direction":     "download",
				"transferId":    slot.id,
				"transferToken": slot.token,
				"attachmentId":  claims.AttachmentID,
			}
			if wantThumb {
				params["variant"] = "thumb"
			}
			resp, rpcErr := rtr.InvokeHostRPC(rpcCtx, claims.AdminSubject, claims.HostID, "attachment.transfer", params, attachmentTransferTimeout)
			// Backward compatibility: older desktop hosts reject unknown `variant` with invalid_request.
			if wantThumb && !slot.claimed.Load() &&
				((rpcErr != nil && rpcErr.Code == protocol.ErrCodeInvalidRequest) ||
					(resp != nil && !resp.Ok && resp.Error != nil && resp.Error.Code == protocol.ErrCodeInvalidRequest)) {
				delete(params, "variant")
				resp, rpcErr = rtr.InvokeHostRPC(rpcCtx, claims.AdminSubject, claims.HostID, "attachment.transfer", params, attachmentTransferTimeout)
			}
			rpcDone <- rpcResult{resp: resp, err: rpcErr}
		}()

		select {
		case meta := <-slot.headersReady:
			extendStreamDeadlines(w, streamDeadlineExtension)
			safeMime := normalizeMimeType(meta.contentType)
			if safeMime == "" {
				safeMime = "application/octet-stream"
			}
			_, isSafeInlineImage := inlineSafeImageMimes[safeMime]
			if !isSafeInlineImage {
				if isDangerousMediaMime(safeMime) {
					safeMime = "application/octet-stream"
				}
				safeName := sanitizeAttachmentFileName(meta.fileName)
				asciiName := asciiFallbackFileName(safeName)
				encodedName := url.PathEscape(safeName)
				w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, asciiName, encodedName))
			}
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Content-Type", safeMime)
			w.Header().Set("Cache-Control", "private, max-age=240")
			if meta.contentLength >= 0 {
				w.Header().Set("Content-Length", strconv.FormatInt(meta.contentLength, 10))
			}
			w.WriteHeader(http.StatusOK)

			buf := make([]byte, streamBufferSize)
			if _, copyErr := io.CopyBuffer(w, slot.pr, buf); copyErr != nil && logger != nil && !errors.Is(copyErr, context.Canceled) {
				logger.Debug("media download pipe interrupted", slog.String("host_id", claims.HostID), slog.String("error", copyErr.Error()))
			}
			_ = slot.pr.Close()
			<-rpcDone

		case res := <-rpcDone:
			if res.err != nil {
				writeRPCFailureHTTP(w, res.err)
				return
			}
			if res.resp != nil && res.resp.Error != nil {
				writeRPCFailureHTTP(w, res.resp.Error)
				return
			}
			writeStructuredError(w, http.StatusBadGateway, protocol.ErrCodeInternalError, "host completed transfer without streaming media", false)

		case <-r.Context().Done():
			rpcCancel()
			_ = slot.pr.CloseWithError(context.Canceled)
			<-rpcDone
		}
	}
}

// HostTransferDownloadHandler handles POST /v1/transfers/download for the host to push media bytes into GET /v1/media.
func HostTransferDownloadHandler(tm *TransferManager, logger *slog.Logger) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed", false)
			return
		}
		if tm == nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "transfer manager unavailable", true)
			return
		}
		transferID := strings.TrimSpace(r.Header.Get("X-Transfer-Id"))
		transferToken := strings.TrimSpace(r.Header.Get("X-Transfer-Token"))
		slot, ok := tm.claimDownload(transferID, transferToken)
		if !ok {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid or claimed transfer", false)
			return
		}

		extendStreamDeadlines(w, streamDeadlineExtension)
		stopWatch := context.AfterFunc(r.Context(), func() {
			_ = slot.pw.CloseWithError(context.Canceled)
		})
		defer stopWatch()

		contentLength := int64(-1)
		if rawLen := strings.TrimSpace(r.Header.Get("X-Content-Length")); rawLen != "" {
			parsedLen, err := strconv.ParseInt(rawLen, 10, 64)
			if err != nil || parsedLen < 0 || parsedLen > protocol.MaxAttachmentBytes {
				_ = slot.pw.CloseWithError(errors.New("invalid content length"))
				writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid X-Content-Length", false)
				return
			}
			contentLength = parsedLen
		}

		meta := downloadMeta{
			contentType:   r.Header.Get("Content-Type"),
			contentLength: contentLength,
			fileName:      r.Header.Get("X-File-Name"),
		}
		select {
		case slot.headersReady <- meta:
		default:
		}

		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAttachmentBytes)
		buf := make([]byte, streamBufferSize)
		_, copyErr := io.CopyBuffer(slot.pw, r.Body, buf)
		if copyErr != nil {
			var maxBytesErr *http.MaxBytesError
			_ = slot.pw.CloseWithError(copyErr)
			if errors.As(copyErr, &maxBytesErr) {
				writeStructuredError(w, http.StatusRequestEntityTooLarge, protocol.ErrCodeInvalidRequest, "attachment exceeds 5 MiB limit", false)
				return
			}
			if logger != nil && !errors.Is(copyErr, context.Canceled) {
				logger.Debug("host transfer download pipe ended", slog.String("transfer_id", transferID), slog.String("error", copyErr.Error()))
			}
			writeStructuredError(w, http.StatusBadGateway, protocol.ErrCodeInternalError, "download stream aborted", true)
			return
		}
		_ = slot.pw.Close()
		writeJSONAndFlush(w, http.StatusOK, map[string]any{"ok": true}, false)
	}
}
