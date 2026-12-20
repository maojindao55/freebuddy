package httpapi

import (
	"context"
	"encoding/json"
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
	body := map[string]string{"uid": uid, "room": "lobby"}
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
	req := im.Request{UID: uid, Room: "lobby"}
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
}
