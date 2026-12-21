package httpapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/im"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func TestDesktopAccountLogin(t *testing.T) {
	ts, srv, cfg := setupAuthTLSServer(t, setupFakeWeChatServer(t).URL, false)
	social, err := im.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer social.Close()
	srv.RegisterIM(social)
	request := func(method, path, bearer string, body any, want int) []byte {
		t.Helper()
		status, raw := doJSONReq(t, ts.Client(), method, ts.URL+path, bearer, body)
		if status != want {
			t.Fatalf("%s %s: got %d, want %d", method, path, status, want)
		}
		return raw
	}
	var mobile protocol.WeChatAuthResponse
	if err := json.Unmarshal(request("POST", "/v1/auth/wechat", "", protocol.WeChatAuthRequest{
		Code: "code_valid_admin", ClientVersion: "1.0.0",
	}, 200), &mobile); err != nil {
		t.Fatal(err)
	}
	start := func() (string, string) {
		t.Helper()
		var qr struct {
			Token, Scan string
			ExpiresAt   time.Time
		}
		if err := json.Unmarshal(request("POST", "/v1/account/start", "", nil, 200), &qr); err != nil {
			t.Fatal(err)
		}
		if qr.Token == qr.Scan || len(qr.Scan) != 43 || len(qr.Token) != 43 || time.Until(qr.ExpiresAt) > 2*time.Minute {
			t.Fatal("invalid QR")
		}
		var hash, scanHash string
		if err := srv.db.DB.QueryRow("SELECT token_hash,scan_hash FROM desktop_sessions WHERE token_hash=?", auth.HashToken(qr.Token, cfg.TokenHashPepper)).Scan(&hash, &scanHash); err != nil || scanHash != auth.HashToken(qr.Scan, cfg.TokenHashPepper) {
			t.Fatal("expected separate hashed credentials")
		}
		return qr.Token, qr.Scan
	}
	token, scan := start()
	confirm := map[string]string{"scan": scan}
	request("GET", "/v1/account/me", token, nil, 202)
	request("GET", "/v1/account/me", scan, nil, 401)
	request("GET", "/v1/account/me", mobile.AccessToken, nil, 401)
	request("POST", "/v1/account/confirm", token, confirm, 401)
	request("POST", "/v1/account/confirm", mobile.AccessToken, confirm, 204)
	request("POST", "/v1/account/confirm", mobile.AccessToken, confirm, 409)
	request("GET", "/v1/hosts", token, nil, 401)
	request("GET", "/v1/profile", token, nil, 401)
	request("GET", "/v1/account/me", scan, nil, 401)
	subject := auth.ComputeAdminSubject(cfg.WeChatAppID, cfg.AdminOpenID)
	uid, err := srv.profileStore.AccountID(context.Background(), subject)
	if err != nil || len(uid) != 12 {
		t.Fatal("expected a stable FreeBuddy ID")
	}
	var me struct {
		UID     string
		Profile *protocol.OwnerProfile
	}
	raw := request("GET", "/v1/account/me", token, nil, 200)
	if json.Unmarshal(raw, &me) != nil || me.UID != uid || me.Profile != nil || strings.Contains(string(raw), subject) || strings.Contains(string(raw), testAdminOpenID) {
		t.Fatal("invalid account identity")
	}
	if err := srv.profileStore.UpsertProfile(context.Background(), &store.OwnerProfileRecord{
		OwnerSubject: subject, Nickname: "Alice", AvatarStatus: "pending", PendingAvatarData: []byte("pending"), PendingAvatarMIME: "image/png", UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"uid": uid, "active": true}
	request("POST", "/v1/im/join", mobile.AccessToken, body, 401)
	request("POST", "/v1/im/join", scan, body, 401)
	request("POST", "/v1/im/join", token, map[string]string{"uid": "AAAAAAAAAAAA"}, 400)
	var snap im.Snapshot
	if json.Unmarshal(request("POST", "/v1/im/sync", token, body, 200), &snap) != nil || snap.Joined {
		t.Fatal("unexpected public opt-in")
	}
	raw = request("POST", "/v1/im/join", token, body, 200)
	if json.Unmarshal(raw, &snap) != nil || !snap.Joined || !snap.Admin || snap.People[uid] == nil || snap.People[uid].Name != "Alice" || snap.People[uid].Avatar != "" || strings.Contains(string(raw), subject) {
		t.Fatal("unexpected community identity")
	}
	other, otherScan := start()
	request("POST", "/v1/account/confirm", mobile.AccessToken, map[string]string{"scan": otherScan}, 204)
	request("POST", "/v1/account/logout", token, nil, 204)
	request("GET", "/v1/account/me", token, nil, 401)
	request("POST", "/v1/im/sync", token, body, 401)
	request("POST", "/v1/im/sync", other, body, 200)
	raw = request("GET", "/v1/account/me", other, nil, 200)
	if json.Unmarshal(raw, &me) != nil || me.UID != uid || me.Profile == nil || me.Profile.Nickname != "Alice" || me.Profile.AvatarDataURL != "" {
		t.Fatal("expected synchronized profile without unapproved media")
	}
	// Local sign-out never invalidates the mini program or binds a host.
	var hosts struct{ Hosts []any }
	if json.Unmarshal(request("GET", "/v1/hosts", mobile.AccessToken, nil, 200), &hosts) != nil || len(hosts.Hosts) != 0 {
		t.Fatal("unexpected remote binding")
	}
	canceled, cancelScan := start()
	request("POST", "/v1/account/logout", canceled, nil, 204)
	request("POST", "/v1/account/confirm", mobile.AccessToken, map[string]string{"scan": cancelScan}, 409)
	expired, expiredScan := start()
	if _, err := srv.db.DB.Exec("UPDATE desktop_sessions SET expires_at = 0"); err != nil {
		t.Fatal(err)
	}
	request("POST", "/v1/account/confirm", mobile.AccessToken, map[string]string{"scan": expiredScan}, 409)
	request("GET", "/v1/account/me", expired, nil, 401)
	request("GET", "/v1/account/me", other, nil, 401)
}

func TestPublicDesktopIM(t *testing.T) {
	ts, srv, cfg := setupAuthTLSServer(t, setupFakeWeChatServer(t).URL, false)
	srv.cfg.WeChatPublicSignIn = true
	social, err := im.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer social.Close()
	srv.RegisterIM(social)
	ctx := context.Background()
	subject := "wechat:" + auth.ComputeAdminSubject(cfg.WeChatAppID, "public-signin") + ":" + auth.ComputeAdminSubject(cfg.WeChatAppID, "public-account")
	uid, err := srv.profileStore.AccountID(ctx, subject)
	if err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("K", 43)
	if _, err := srv.db.Exec("INSERT INTO desktop_sessions(token_hash,owner_subject,expires_at) VALUES(?,?,?)",
		auth.HashToken(token, cfg.TokenHashPepper), subject, time.Now().Add(time.Hour).Unix()); err != nil {
		t.Fatal(err)
	}
	if err := srv.profileStore.UpsertProfile(ctx, &store.OwnerProfileRecord{
		OwnerSubject: subject, Nickname: "Member", AvatarStatus: "approved", AvatarMIME: "image/jpeg", AvatarData: []byte("test"), UpdatedAt: time.Now(),
	}); err != nil {
		t.Fatal(err)
	}
	req := im.Request{UID: uid, Active: true}
	request := func(action string, want int) []byte {
		t.Helper()
		status, raw := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/im/"+action, token, req)
		if status != want {
			t.Fatalf("%s: got %d want %d", action, status, want)
		}
		return raw
	}
	var joined im.Snapshot
	if json.Unmarshal(request("join", 200), &joined) != nil || joined.Admin || !joined.Joined || joined.People[uid] == nil || joined.People[uid].Avatar == "" {
		t.Fatal("expected regular member with public avatar")
	}
	request("reports", 400)
	req.Avatars = map[string]string{uid: joined.People[uid].Version}
	var synced im.Snapshot
	if json.Unmarshal(request("sync", 200), &synced) != nil || synced.People[uid] == nil || synced.People[uid].Avatar != "" {
		t.Fatal("unchanged avatar should not be sent twice")
	}

	on := true
	req = im.Request{UID: uid, Enable: &on, Text: "Building an editor", Agent: "Codex", Minutes: 60, Nonce: "activity-public-11"}
	request("activity", 200)
	req = im.Request{UID: uid, Search: "meMBer"}
	var page im.ActivityPage
	raw := request("activityFeed", 200)
	if json.Unmarshal(raw, &page) != nil || len(page.Activities) != 1 || page.People[uid] == nil || page.People[uid].Name != "Member" ||
		page.Total != 1 || strings.Contains(string(raw), subject) {
		t.Fatal("expected public activity by nickname")
	}
	req = im.Request{UID: uid, Text: "Latest release", Nonce: "moment-public-1234"}
	request("momentPublish", 200)
	req = im.Request{UID: uid}
	var feed im.MomentPage
	raw = request("momentFeed", 200)
	if json.Unmarshal(raw, &feed) != nil || len(feed.Items) != 1 || feed.People[uid] == nil || feed.People[uid].Name != "Member" || strings.Contains(string(raw), subject) {
		t.Fatal("expected a public post with member profile")
	}
}

func TestDesktopIMMediaEndpoint(t *testing.T) {
	ts, srv, cfg := setupAuthTLSServer(t, setupFakeWeChatServer(t).URL, false)
	srv.cfg.WeChatPublicSignIn = true
	social, err := im.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer social.Close()
	srv.RegisterIM(social)

	ctx := context.Background()
	subject := "wechat:" + auth.ComputeAdminSubject(cfg.WeChatAppID, "public-signin") + ":" + auth.ComputeAdminSubject(cfg.WeChatAppID, "media-account")
	uid, err := srv.profileStore.AccountID(ctx, subject)
	if err != nil {
		t.Fatal(err)
	}
	token := strings.Repeat("M", 43)
	if _, err := srv.db.Exec("INSERT INTO desktop_sessions(token_hash,owner_subject,expires_at) VALUES(?,?,?)",
		auth.HashToken(token, cfg.TokenHashPepper), subject, time.Now().Add(time.Hour).Unix()); err != nil {
		t.Fatal(err)
	}
	status, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/im/join", token, im.Request{UID: uid, Active: true})
	if status != 200 {
		t.Fatalf("join: got %d", status)
	}
	var imgBuf bytes.Buffer
	if err := jpeg.Encode(&imgBuf, image.NewRGBA(image.Rect(0, 0, 8, 8)), nil); err != nil {
		t.Fatal(err)
	}
	imgURL := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(imgBuf.Bytes())
	status, raw := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/im/momentPublish", token, im.Request{
		UID: uid, Text: "binary media", Image: imgURL, Nonce: "media-http-00001",
	})
	if status != 200 {
		t.Fatalf("momentPublish: got %d %s", status, raw)
	}
	var published struct {
		ID int64 `json:"id"`
	}
	if err := json.Unmarshal(raw, &published); err != nil || published.ID <= 0 {
		t.Fatalf("unexpected publish response: %s", raw)
	}

	doGet := func(path, bearer, ifNoneMatch string) (*http.Response, []byte) {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, ts.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if ifNoneMatch != "" {
			req.Header.Set("If-None-Match", ifNoneMatch)
		}
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp, body
	}

	mediaPath := "/v1/im/media/moment/" + strconv.FormatInt(published.ID, 10)
	resp, body := doGet(mediaPath, token, "")
	etag := resp.Header.Get("ETag")
	if resp.StatusCode != http.StatusOK ||
		!strings.HasPrefix(resp.Header.Get("Content-Type"), "image/jpeg") ||
		resp.Header.Get("Cache-Control") != "private, max-age=86400" ||
		etag == "" || len(body) == 0 {
		t.Fatalf("unexpected media GET response: status=%d ct=%q cc=%q etag=%q len=%d",
			resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Cache-Control"), etag, len(body))
	}

	resp304, body304 := doGet(mediaPath, token, etag)
	if resp304.StatusCode != http.StatusNotModified || len(body304) != 0 {
		t.Fatalf("expected 304 empty body, got %d len=%d", resp304.StatusCode, len(body304))
	}

	resp404, body404 := doGet("/v1/im/media/moment/999999", token, "")
	if resp404.StatusCode != http.StatusNotFound || !strings.Contains(resp404.Header.Get("Content-Type"), "application/json") || !strings.Contains(string(body404), `"missing"`) {
		t.Fatalf("expected 404 json missing, got %d ct=%q body=%s", resp404.StatusCode, resp404.Header.Get("Content-Type"), body404)
	}

	resp403, body403 := doGet("/v1/im/media/evidence/1", token, "")
	if resp403.StatusCode != http.StatusForbidden || !strings.Contains(resp403.Header.Get("Content-Type"), "application/json") || !strings.Contains(string(body403), `"denied"`) {
		t.Fatalf("expected 403 json denied, got %d ct=%q body=%s", resp403.StatusCode, resp403.Header.Get("Content-Type"), body403)
	}

	resp401, body401 := doGet(mediaPath, "", "")
	if resp401.StatusCode != http.StatusUnauthorized || !strings.Contains(resp401.Header.Get("Content-Type"), "application/json") || !strings.Contains(string(body401), `"unauthorized"`) {
		t.Fatalf("expected 401 json unauthorized, got %d ct=%q body=%s", resp401.StatusCode, resp401.Header.Get("Content-Type"), body401)
	}
}

func TestDesktopAccountHostSession(t *testing.T) {
	ts, srv, cfg := setupAuthTLSServer(t, setupFakeWeChatServer(t).URL, false)
	social, err := im.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer social.Close()
	srv.RegisterIM(social)

	ctx := context.Background()
	subject := auth.ComputeAdminSubject(cfg.WeChatAppID, cfg.AdminOpenID)
	pubKey, privKey, err := protocol.GenerateEd25519KeyPair()
	if err != nil {
		t.Fatal(err)
	}
	hostID := "host_bridge_valid"
	keyID := "key_bridge_valid"
	now := time.Now().UTC()
	if err := srv.pairingStore.CreatePairing(ctx, &store.Pairing{
		ID:          "pair_bridge_1",
		HostID:      hostID,
		KeyID:       keyID,
		PublicKey:   pubKey,
		DisplayName: "Dev Mac",
		SecretHash:  protocol.ComputePairingSecretHash("secret_bridge_01234567890123456789012345678901"),
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.pairingStore.ClaimPairingForOwner(ctx, "pair_bridge_1", protocol.ComputePairingSecretHash("secret_bridge_01234567890123456789012345678901"), subject, now); err != nil {
		t.Fatal(err)
	}
	if err := srv.profileStore.UpsertProfile(ctx, &store.OwnerProfileRecord{
		OwnerSubject: subject, Nickname: "BridgeUser", AvatarStatus: "approved", AvatarMIME: "image/jpeg", AvatarData: []byte("img"), UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}

	signReq := func(hID, kID, priv, tsStr, nonce string, useOwnerProfilePrefix bool) protocol.HostOwnerProfileRequest {
		var canonical string
		if useOwnerProfilePrefix {
			canonical = protocol.BuildHostOwnerProfileCanonicalPayload(hID, kID, tsStr, nonce)
		} else {
			canonical = protocol.BuildHostAccountSessionCanonicalPayload(hID, kID, tsStr, nonce)
		}
		proof, err := protocol.SignCanonicalPayload(priv, canonical)
		if err != nil {
			t.Fatal(err)
		}
		return protocol.HostOwnerProfileRequest{
			HostID:    hID,
			KeyID:     kID,
			Timestamp: tsStr,
			Nonce:     nonce,
			Proof:     proof,
		}
	}

	tsNow := now.Format(time.RFC3339Nano)
	validReq := signReq(hostID, keyID, privKey, tsNow, "nonce_bridge_valid_0001", false)
	status, raw := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/account/host-session", "", validReq)
	if status != 200 {
		t.Fatalf("valid host-session: got %d %s", status, raw)
	}
	var resp struct {
		Token   string                 `json:"token"`
		UID     string                 `json:"uid"`
		Profile *protocol.OwnerProfile `json:"profile"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil || len(resp.Token) != 43 || len(resp.UID) != 12 || resp.Profile == nil || resp.Profile.Nickname != "BridgeUser" {
		t.Fatalf("unexpected host-session response: %s", raw)
	}
	if strings.Contains(string(raw), subject) || strings.Contains(string(raw), testAdminOpenID) {
		t.Fatalf("host-session leaked private subject: %s", raw)
	}

	// Token works for account/me and IM, but never for remote admin endpoints.
	if s, _ := doJSONReq(t, ts.Client(), "GET", ts.URL+"/v1/account/me", resp.Token, nil); s != 200 {
		t.Fatalf("/v1/account/me with bridged token: got %d", s)
	}
	if s, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/im/join", resp.Token, map[string]any{"uid": resp.UID, "active": true}); s != 200 {
		t.Fatalf("/v1/im/join with bridged token: got %d", s)
	}
	if s, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/im/sync", resp.Token, map[string]any{"uid": resp.UID, "active": true}); s != 200 {
		t.Fatalf("/v1/im/sync with bridged token: got %d", s)
	}
	if s, _ := doJSONReq(t, ts.Client(), "GET", ts.URL+"/v1/hosts", resp.Token, nil); s != 401 {
		t.Fatalf("/v1/hosts must reject bridged token: got %d", s)
	}
	if s, _ := doJSONReq(t, ts.Client(), "GET", ts.URL+"/v1/profile", resp.Token, nil); s != 401 {
		t.Fatalf("/v1/profile must reject bridged token: got %d", s)
	}

	// Replaying the same signed request is rejected.
	if s, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/account/host-session", "", validReq); s != 401 {
		t.Fatalf("replayed proof must return 401, got %d", s)
	}

	// Wrong canonical prefix (owner-profile proof) is rejected.
	wrongPrefix := signReq(hostID, keyID, privKey, tsNow, "nonce_bridge_wrong_prefix", true)
	if s, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/account/host-session", "", wrongPrefix); s != 401 {
		t.Fatalf("owner-profile proof must return 401, got %d", s)
	}

	// Unknown host, mismatched keyId, and expired timestamp are rejected.
	if s, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/account/host-session", "", signReq("host_unknown_1", keyID, privKey, tsNow, "nonce_bridge_unknown_1", false)); s != 401 {
		t.Fatalf("unknown host must return 401, got %d", s)
	}
	if s, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/account/host-session", "", signReq(hostID, "key_wrong_1234", privKey, tsNow, "nonce_bridge_bad_key_1", false)); s != 401 {
		t.Fatalf("mismatched keyId must return 401, got %d", s)
	}
	oldTs := now.Add(-10 * time.Minute).Format(time.RFC3339Nano)
	if s, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/account/host-session", "", signReq(hostID, keyID, privKey, oldTs, "nonce_bridge_expired_1", false)); s != 401 {
		t.Fatalf("expired timestamp must return 401, got %d", s)
	}

	// DevAdminSubject host is rejected with 401.
	devPub, devPriv, _ := protocol.GenerateEd25519KeyPair()
	if err := srv.pairingStore.CreatePairing(ctx, &store.Pairing{
		ID:          "pair_bridge_dev",
		HostID:      "host_bridge_dev",
		KeyID:       "key_bridge_dev",
		PublicKey:   devPub,
		DisplayName: "Dev Host",
		SecretHash:  protocol.ComputePairingSecretHash("secret_dev_01234567890123456789012345678901234"),
		CreatedAt:   now,
		ExpiresAt:   now.Add(5 * time.Minute),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.pairingStore.ClaimPairingForOwner(ctx, "pair_bridge_dev", protocol.ComputePairingSecretHash("secret_dev_01234567890123456789012345678901234"), auth.DevAdminSubject, now); err != nil {
		t.Fatal(err)
	}
	if s, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/account/host-session", "", signReq("host_bridge_dev", "key_bridge_dev", devPriv, tsNow, "nonce_bridge_dev_0001", false)); s != 401 {
		t.Fatalf("DevAdminSubject host must return 401, got %d", s)
	}

	// Revoked host is rejected with 403.
	if err := srv.pairingStore.RevokeHost(ctx, hostID, now); err != nil {
		t.Fatal(err)
	}
	if s, _ := doJSONReq(t, ts.Client(), "POST", ts.URL+"/v1/account/host-session", "", signReq(hostID, keyID, privKey, tsNow, "nonce_bridge_revoked_1", false)); s != 403 {
		t.Fatalf("revoked host must return 403, got %d", s)
	}
}
