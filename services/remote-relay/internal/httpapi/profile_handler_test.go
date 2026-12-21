package httpapi

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func makePNGDataURLForHTTPTest(t *testing.T, w, h int, c color.RGBA) (string, []byte) {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	img.Set(0, 0, c)
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	raw := buf.Bytes()
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(raw), raw
}

func wechatPushSignature(token, timestamp, nonce string) string {
	items := []string{token, timestamp, nonce}
	sort.Strings(items)
	sum := sha1.Sum([]byte(strings.Join(items, "")))
	return hex.EncodeToString(sum[:])
}

func doJSONReq(t *testing.T, client *http.Client, method, targetURL, bearer string, body any) (int, []byte) {
	t.Helper()
	status, raw, _ := doJSONReqWithHeaders(t, client, method, targetURL, bearer, body)
	return status, raw
}

func doJSONReqWithHeaders(t *testing.T, client *http.Client, method, targetURL, bearer string, body any) (int, []byte, http.Header) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("json.Marshal: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, targetURL, reader)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("client.Do %s %s: %v", method, targetURL, err)
	}
	defer resp.Body.Close()
	rawResp, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("ReadAll: %v", err)
	}
	return resp.StatusCode, rawResp, resp.Header
}

func TestHTTP_OwnerProfileModerationAndHostFetch_ZeroOpenIDBoundary(t *testing.T) {
	const (
		openID        = "wx_profile_openid_secret_001"
		pushToken     = "test_wechat_push_token_12345"
		verifyFile    = "MP_verify_test1234.txt"
		verifyContent = "verify-token-content-999"
	)

	var (
		relayServerRef *httptest.Server
		mediaMu        sync.Mutex
		fetchedMedia   []byte
		fetchedMIME    string
		traceSeq       int
	)

	fakeWeChat := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/sns/jscode2session":
			if r.URL.Query().Get("js_code") != "code_user_profile" {
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40029, "errmsg": "invalid"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"openid":      openID,
				"session_key": "sk_profile_discard",
				"errcode":     0,
			})
		case "/cgi-bin/stable_token":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": "wx_stable_profile_tok",
				"expires_in":   7200,
			})
		case "/wxa/msg_sec_check":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["openid"] != openID {
				t.Errorf("msg_sec_check expected openid %q, got %v", openID, body["openid"])
			}
			suggest := "pass"
			if body["content"] == "违规昵称" {
				suggest = "risky"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode": 0,
				"result":  map[string]any{"suggest": suggest, "label": 100},
			})
		case "/wxa/media_check_async":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mediaURL, _ := body["media_url"].(string)
			resp, err := http.Get(mediaURL)
			if err != nil {
				t.Fatalf("fake WeChat failed to fetch media_url %q: %v", mediaURL, err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("fake WeChat media_url %q returned HTTP %d", mediaURL, resp.StatusCode)
			}
			b, _ := io.ReadAll(resp.Body)
			mediaMu.Lock()
			fetchedMedia = b
			fetchedMIME = resp.Header.Get("Content-Type")
			traceSeq++
			traceID := "trace_http_" + string(rune('0'+traceSeq))
			mediaMu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode":  0,
				"trace_id": traceID,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer fakeWeChat.Close()

	tempDir := t.TempDir()
	dbPath := filepath.Join(tempDir, "relay_profile.db")
	db, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	defer db.Close()
	if err := store.RunMigrations(context.Background(), db.DB); err != nil {
		t.Fatalf("RunMigrations: %v", err)
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))

	cfg := config.DefaultConfig()
	cfg.SQLitePath = dbPath
	cfg.WeChatAPIBaseURL = fakeWeChat.URL
	cfg.WeChatAppID = testAppID
	cfg.WeChatAppSecret = testAppSecret
	cfg.WeChatPublicSignIn = true
	cfg.AdminOpenID = openID
	cfg.TokenHashPepper = testPepper
	cfg.WeChatMsgPushToken = pushToken
	cfg.WeChatQRVerifyFilename = verifyFile
	cfg.WeChatQRVerifyContent = verifyContent

	// First create a listener-backed httptest server after patching PublicBaseURL on a second step?
	// We know the httptest URL once started; start an unstarted server first so PublicBaseURL matches.
	ts := httptest.NewUnstartedServer(nil)
	cfg.PublicBaseURL = "http://" + ts.Listener.Addr().String()
	srv := NewServer(cfg, db, logger)
	srv.SetWeChatClient(auth.NewWeChatClient(auth.WeChatClientConfig{
		BaseURL:    fakeWeChat.URL,
		AppID:      testAppID,
		AppSecret:  testAppSecret,
		HTTPClient: fakeWeChat.Client(),
	}))
	ts.Config.Handler = srv.Handler()
	ts.Start()
	relayServerRef = ts
	defer ts.Close()
	_ = relayServerRef

	// 1. /pair/v1 fallback landing page & verification file never reflect query secrets
	pairResp, err := ts.Client().Get(ts.URL + "/pair/v1?pairingId=pair_test_999&secret=SECRET_VALUE_MUST_NOT_REFLECT")
	if err != nil {
		t.Fatalf("GET /pair/v1: %v", err)
	}
	pairBody, _ := io.ReadAll(pairResp.Body)
	_ = pairResp.Body.Close()
	if pairResp.StatusCode != http.StatusOK || !strings.Contains(pairResp.Header.Get("Content-Type"), "text/html") {
		t.Fatalf("unexpected /pair/v1 response: status=%d ct=%q", pairResp.StatusCode, pairResp.Header.Get("Content-Type"))
	}
	if strings.Contains(string(pairBody), "SECRET_VALUE_MUST_NOT_REFLECT") || strings.Contains(string(pairBody), "pair_test_999") {
		t.Fatal("/pair/v1 leaked query parameters into HTML body")
	}

	for _, verifyPath := range []string{"/pair/" + verifyFile, "/pair/v1/" + verifyFile, "/" + verifyFile} {
		vResp, err := ts.Client().Get(ts.URL + verifyPath)
		if err != nil {
			t.Fatalf("GET %s: %v", verifyPath, err)
		}
		vBody, _ := io.ReadAll(vResp.Body)
		_ = vResp.Body.Close()
		if vResp.StatusCode != http.StatusOK || string(vBody) != verifyContent {
			t.Fatalf("verify path %s failed: status=%d body=%q", verifyPath, vResp.StatusCode, string(vBody))
		}
	}

	// 2. WeChat login
	status, raw := doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/auth/wechat", "", protocol.WeChatAuthRequest{
		Code:          "code_user_profile",
		ClientVersion: "1.0.0",
	})
	if status != http.StatusOK {
		t.Fatalf("login failed: status=%d body=%s", status, string(raw))
	}
	var authResp protocol.WeChatAuthResponse
	if err := json.Unmarshal(raw, &authResp); err != nil {
		t.Fatalf("decode authResp: %v", err)
	}

	// 3. Pair a desktop host with Ed25519 keypair
	pubKey, privKey, err := protocol.GenerateEd25519KeyPair()
	if err != nil {
		t.Fatalf("GenerateEd25519KeyPair: %v", err)
	}
	hostID := "host_profile_001"
	keyID := "key_profile_001"
	pairingSecret := strings.Repeat("a", 43)
	secretHash := protocol.ComputePairingSecretHash(pairingSecret)
	startCanonical := protocol.BuildPairingStartCanonicalPayload(hostID, keyID, pubKey, secretHash)
	startProof, err := protocol.SignCanonicalPayload(privKey, startCanonical)
	if err != nil {
		t.Fatalf("SignCanonicalPayload start: %v", err)
	}
	status, raw = doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/pairings/start", "", protocol.PairingStartRequest{
		HostID:      hostID,
		KeyID:       keyID,
		PublicKey:   pubKey,
		DisplayName: "My MacBook",
		SecretHash:  secretHash,
		Proof:       startProof,
	})
	if status != http.StatusOK {
		t.Fatalf("pairing start failed: status=%d body=%s", status, string(raw))
	}
	var startResp protocol.PairingStartResponse
	_ = json.Unmarshal(raw, &startResp)

	status, raw = doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/pairings/claim", authResp.AccessToken, protocol.PairingClaimRequest{
		PairingID: startResp.PairingID,
		Secret:    pairingSecret,
	})
	if status != http.StatusOK {
		t.Fatalf("pairing claim failed: status=%d body=%s", status, string(raw))
	}

	// 4. Risky nickname rejected
	badNick := "违规昵称"
	status, raw = doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/profile", authResp.AccessToken, protocol.OwnerProfileUpdateRequest{
		Nickname: &badNick,
	})
	if status != http.StatusBadRequest || !strings.Contains(string(raw), "content_rejected") {
		t.Fatalf("expected 400 content_rejected for risky nickname, got status=%d body=%s", status, string(raw))
	}

	// 5. Valid nickname + PNG avatar -> pending until callback
	goodNick := "Hongbin"
	avatarURL, avatarBytes := makePNGDataURLForHTTPTest(t, 24, 24, color.RGBA{R: 12, G: 180, B: 90, A: 255})
	status, raw = doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/profile", authResp.AccessToken, protocol.OwnerProfileUpdateRequest{
		Nickname:      &goodNick,
		AvatarDataURL: &avatarURL,
	})
	if status != http.StatusOK {
		t.Fatalf("POST /v1/profile failed: status=%d body=%s", status, string(raw))
	}
	var selfResp protocol.OwnerProfileResponse
	_ = json.Unmarshal(raw, &selfResp)
	if selfResp.Profile == nil || selfResp.Profile.Nickname != "Hongbin" || selfResp.Profile.AvatarStatus != "pending" || selfResp.Profile.AvatarDataURL == "" {
		t.Fatalf("expected self pending profile with preview dataUrl, got %+v", selfResp.Profile)
	}
	mediaMu.Lock()
	if fetchedMIME != "image/png" || !bytes.Equal(fetchedMedia, avatarBytes) {
		t.Fatalf("fake WeChat did not receive exact pending PNG media: mime=%q len=%d", fetchedMIME, len(fetchedMedia))
	}
	mediaMu.Unlock()

	signHostProfileReq := func(tsNow time.Time, overridePriv string) protocol.HostOwnerProfileRequest {
		tStr := tsNow.UTC().Format(time.RFC3339Nano)
		nonce := "nonce_0123456789abcdef"
		canonical := protocol.BuildHostOwnerProfileCanonicalPayload(hostID, keyID, tStr, nonce)
		k := privKey
		if overridePriv != "" {
			k = overridePriv
		}
		proof, err := protocol.SignCanonicalPayload(k, canonical)
		if err != nil {
			t.Fatalf("SignCanonicalPayload: %v", err)
		}
		return protocol.HostOwnerProfileRequest{
			HostID:    hostID,
			KeyID:     keyID,
			Timestamp: tStr,
			Nonce:     nonce,
			Proof:     proof,
		}
	}

	// 6. Desktop host fetch while pending: MUST NOT receive unapproved avatarDataUrl
	_, _, selfHeaders := doJSONReqWithHeaders(t, ts.Client(), http.MethodGet, ts.URL+"/v1/profile", authResp.AccessToken, nil)
	status, raw, hostHeaders := doJSONReqWithHeaders(t, ts.Client(), http.MethodPost, ts.URL+"/v1/hosts/owner-profile", "", signHostProfileReq(time.Now(), ""))
	if uid := selfHeaders.Get("X-FreeBuddy-UID"); len(uid) != 12 || uid != hostHeaders.Get("X-FreeBuddy-UID") {
		t.Fatal("the same account must have one display ID on phone and paired desktop")
	}
	if status != http.StatusOK {
		t.Fatalf("host owner-profile while pending failed: status=%d body=%s", status, string(raw))
	}
	var hostPendingResp protocol.OwnerProfileResponse
	_ = json.Unmarshal(raw, &hostPendingResp)
	if hostPendingResp.Profile == nil || hostPendingResp.Profile.Nickname != "Hongbin" || hostPendingResp.Profile.AvatarStatus != "pending" || hostPendingResp.Profile.AvatarDataURL != "" {
		t.Fatalf("expected host pending profile WITHOUT avatarDataUrl, got %+v", hostPendingResp.Profile)
	}

	// 7. Callback GET verification + POST JSON approval
	cbTS := "1700000000"
	cbNonce := "nonce_cb_1"
	cbSig := wechatPushSignature(pushToken, cbTS, cbNonce)
	echoURL := ts.URL + "/v1/wechat/callback?" + url.Values{
		"signature": {cbSig},
		"timestamp": {cbTS},
		"nonce":     {cbNonce},
		"echostr":   {"echo_ok_123"},
	}.Encode()
	echoResp, err := ts.Client().Get(echoURL)
	if err != nil {
		t.Fatalf("GET callback: %v", err)
	}
	echoBytes, _ := io.ReadAll(echoResp.Body)
	_ = echoResp.Body.Close()
	if echoResp.StatusCode != http.StatusOK || string(echoBytes) != "echo_ok_123" {
		t.Fatalf("expected callback echostr echo_ok_123, got status=%d body=%q", echoResp.StatusCode, string(echoBytes))
	}

	cbPostURL := ts.URL + "/v1/wechat/callback?" + url.Values{
		"signature": {cbSig},
		"timestamp": {cbTS},
		"nonce":     {cbNonce},
	}.Encode()
	status, raw = doJSONReq(t, ts.Client(), http.MethodPost, cbPostURL, "", map[string]any{
		"Event":    "wxa_media_check",
		"trace_id": "trace_http_1",
		"result":   map[string]any{"suggest": "pass"},
	})
	if status != http.StatusOK || string(raw) != "success" {
		t.Fatalf("callback JSON approve failed: status=%d body=%q", status, string(raw))
	}

	// 8. Desktop host fetch after approval: receives approved avatarDataUrl
	status, raw = doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/hosts/owner-profile", "", signHostProfileReq(time.Now(), ""))
	if status != http.StatusOK {
		t.Fatalf("host owner-profile after approval failed: status=%d body=%s", status, string(raw))
	}
	var hostApprovedResp protocol.OwnerProfileResponse
	_ = json.Unmarshal(raw, &hostApprovedResp)
	if hostApprovedResp.Profile == nil || hostApprovedResp.Profile.AvatarStatus != "approved" || hostApprovedResp.Profile.AvatarDataURL != avatarURL {
		t.Fatalf("expected approved avatarDataUrl on host fetch, got %+v", hostApprovedResp.Profile)
	}

	// 9. Upload replacement avatar and reject via XML callback
	avatarURL2, _ := makePNGDataURLForHTTPTest(t, 20, 20, color.RGBA{R: 255, G: 0, B: 0, A: 255})
	status, _ = doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/profile", authResp.AccessToken, protocol.OwnerProfileUpdateRequest{
		AvatarDataURL: &avatarURL2,
	})
	if status != http.StatusOK {
		t.Fatalf("second avatar upload failed: status=%d", status)
	}
	xmlPayload := `<xml><Event><![CDATA[wxa_media_check]]></Event><trace_id><![CDATA[trace_http_2]]></trace_id><result><suggest><![CDATA[risky]]></suggest></result></xml>`
	cbReq, _ := http.NewRequest(http.MethodPost, cbPostURL, strings.NewReader(xmlPayload))
	cbReq.Header.Set("Content-Type", "application/xml")
	cbXMLResp, err := ts.Client().Do(cbReq)
	if err != nil {
		t.Fatalf("POST XML callback: %v", err)
	}
	_ = cbXMLResp.Body.Close()
	if cbXMLResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on XML callback, got %d", cbXMLResp.StatusCode)
	}

	status, raw = doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/hosts/owner-profile", "", signHostProfileReq(time.Now(), ""))
	if status != http.StatusOK {
		t.Fatalf("host owner-profile after XML rejection failed: status=%d", status)
	}
	var hostRejectedResp protocol.OwnerProfileResponse
	_ = json.Unmarshal(raw, &hostRejectedResp)
	if hostRejectedResp.Profile == nil || hostRejectedResp.Profile.AvatarStatus != "rejected" || hostRejectedResp.Profile.AvatarDataURL != "" {
		t.Fatalf("expected rejected avatar with empty dataUrl, got %+v", hostRejectedResp.Profile)
	}

	// 10. Invalid signature & out-of-window timestamp rejected on /v1/hosts/owner-profile
	_, otherPriv, _ := protocol.GenerateEd25519KeyPair()
	badSigStatus, _ := doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/hosts/owner-profile", "", signHostProfileReq(time.Now(), otherPriv))
	if badSigStatus != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad host proof, got %d", badSigStatus)
	}
	staleStatus, _ := doJSONReq(t, ts.Client(), http.MethodPost, ts.URL+"/v1/hosts/owner-profile", "", signHostProfileReq(time.Now().Add(-10*time.Minute), ""))
	if staleStatus != http.StatusUnauthorized {
		t.Fatalf("expected 401 for stale timestamp, got %d", staleStatus)
	}

	// 11. Restart server without in-memory OpenID cache -> requires fresh wechatCode, succeeds with fresh code
	srv2 := NewServer(cfg, db, logger)
	srv2.SetWeChatClient(auth.NewWeChatClient(auth.WeChatClientConfig{
		BaseURL:    fakeWeChat.URL,
		AppID:      testAppID,
		AppSecret:  testAppSecret,
		HTTPClient: fakeWeChat.Client(),
	}))
	ts2 := httptest.NewServer(srv2.Handler())
	defer ts2.Close()

	renamed := "HongbinRenamed"
	needCodeStatus, needCodeRaw := doJSONReq(t, ts2.Client(), http.MethodPost, ts2.URL+"/v1/profile", authResp.AccessToken, protocol.OwnerProfileUpdateRequest{
		Nickname: &renamed,
	})
	if needCodeStatus != http.StatusBadRequest || !strings.Contains(string(needCodeRaw), "wechat_code_required") {
		t.Fatalf("expected wechat_code_required after restart, got status=%d body=%s", needCodeStatus, string(needCodeRaw))
	}

	okWithCodeStatus, _ := doJSONReq(t, ts2.Client(), http.MethodPost, ts2.URL+"/v1/profile", authResp.AccessToken, protocol.OwnerProfileUpdateRequest{
		Nickname:   &renamed,
		WeChatCode: "code_user_profile",
	})
	if okWithCodeStatus != http.StatusOK {
		t.Fatalf("expected 200 with fresh wechatCode after restart, got %d", okWithCodeStatus)
	}

	// 12. Strict zero-OpenID boundary: SQLite file and logs must never contain raw OpenID
	dbRaw, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("ReadFile dbPath: %v", err)
	}
	if bytes.Contains(dbRaw, []byte(openID)) {
		t.Fatal("SECURITY VIOLATION: SQLite file contains raw OpenID")
	}
	if strings.Contains(logBuf.String(), openID) || strings.Contains(logBuf.String(), "HongbinRenamed") {
		t.Fatal("SECURITY VIOLATION: logs contain raw OpenID or profile nickname")
	}
}
