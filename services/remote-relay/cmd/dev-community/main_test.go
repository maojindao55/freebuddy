package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/httpapi"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/im"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func TestValidateLoopbackListenAddr(t *testing.T) {
	for _, valid := range []string{"127.0.0.1:29083", "127.0.0.1:0", "127.0.0.1:65535"} {
		if err := validateLoopbackListenAddr(valid); err != nil {
			t.Fatalf("expected %q to be accepted, got %v", valid, err)
		}
	}
	for _, invalid := range []string{":29083", "0.0.0.0:29083", "localhost:29083", "192.168.1.5:29083", "[::1]:29083", "127.0.0.1:", "127.0.0.1:70000", "127.0.0.1:abc"} {
		if err := validateLoopbackListenAddr(invalid); err == nil {
			t.Fatalf("expected %q to be rejected", invalid)
		}
	}
}

func TestDevCommunityFlowAndIdempotentSeed(t *testing.T) {
	const secret = "dev_confirm_secret_0123456789abcdef01234567"
	cfg, err := buildDevConfig("127.0.0.1:0", ":memory:", "error")
	if err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := store.RunMigrations(context.Background(), db.DB); err != nil {
		t.Fatal(err)
	}
	social, err := im.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer social.Close()

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httpapi.NewServer(cfg, db, logger)
	srv.RegisterIM(social)

	// Seed twice to verify idempotency.
	if err := seedCommunity(context.Background(), cfg, srv.ProfileStore(), social); err != nil {
		t.Fatalf("first seed failed: %v", err)
	}
	if err := seedCommunity(context.Background(), cfg, srv.ProfileStore(), social); err != nil {
		t.Fatalf("second seed failed: %v", err)
	}

	ts := httptest.NewServer(newDevHandler(cfg, db, srv, secret))
	defer ts.Close()

	doReq := func(method, path string, headers map[string]string, body any) (int, []byte) {
		t.Helper()
		var reader io.Reader
		if body != nil {
			raw, marshalErr := json.Marshal(body)
			if marshalErr != nil {
				t.Fatal(marshalErr)
			}
			reader = bytes.NewReader(raw)
		}
		req, reqErr := http.NewRequest(method, ts.URL+path, reader)
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, respErr := ts.Client().Do(req)
		if respErr != nil {
			t.Fatal(respErr)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, out
	}

	startLogin := func() (token, scan string) {
		t.Helper()
		status, raw := doReq("POST", "/v1/account/start", nil, nil)
		if status != 200 {
			t.Fatalf("start: got %d (%s)", status, raw)
		}
		var out struct {
			Token string `json:"token"`
			Scan  string `json:"scan"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		return out.Token, out.Scan
	}

	// Admin persona flow + auth checks.
	adminToken, adminScan := startLogin()
	if status, _ := doReq("POST", devConfirmPath, nil, map[string]string{"scan": adminScan, "persona": "admin"}); status != 401 {
		t.Fatalf("missing secret: got %d, want 401", status)
	}
	if status, _ := doReq("POST", devConfirmPath, map[string]string{"X-Dev-Confirm-Secret": strings.Repeat("x", 43)}, map[string]string{"scan": adminScan, "persona": "admin"}); status != 401 {
		t.Fatalf("wrong secret: got %d, want 401", status)
	}
	if status, _ := doReq("POST", devConfirmPath, map[string]string{"X-Dev-Confirm-Secret": secret}, map[string]string{"scan": adminScan, "persona": "unknown"}); status != 400 {
		t.Fatalf("unknown persona: got %d, want 400", status)
	}
	if status, _ := doReq("POST", devConfirmPath, map[string]string{"X-Dev-Confirm-Secret": secret}, map[string]string{"scan": adminScan, "persona": "admin"}); status != 204 {
		t.Fatalf("admin confirm: got %d, want 204", status)
	}
	if status, _ := doReq("POST", devConfirmPath, map[string]string{"X-Dev-Confirm-Secret": secret}, map[string]string{"scan": adminScan, "persona": "admin"}); status != 409 {
		t.Fatalf("replay confirm: got %d, want 409", status)
	}

	status, raw := doReq("GET", "/v1/account/me", map[string]string{"Authorization": "Bearer " + adminToken}, nil)
	if status != 200 {
		t.Fatalf("admin me: got %d (%s)", status, raw)
	}
	var adminMe struct {
		UID     string `json:"uid"`
		Profile struct {
			Nickname string `json:"nickname"`
		} `json:"profile"`
	}
	if err := json.Unmarshal(raw, &adminMe); err != nil || adminMe.Profile.Nickname != "林溪" {
		t.Fatalf("unexpected admin profile: %s (err=%v)", raw, err)
	}

	authHeader := map[string]string{"Authorization": "Bearer " + adminToken}
	status, raw = doReq("POST", "/v1/im/sync", authHeader, map[string]any{"uid": adminMe.UID, "active": true})
	var snap im.Snapshot
	if status != 200 || json.Unmarshal(raw, &snap) != nil || snap.Joined {
		t.Fatalf("expected admin initially unjoined, got %d %s", status, raw)
	}
	status, raw = doReq("POST", "/v1/im/join", authHeader, map[string]any{"uid": adminMe.UID, "active": true})
	if status != 200 || json.Unmarshal(raw, &snap) != nil || !snap.Joined || !snap.Admin {
		t.Fatalf("expected admin joined with admin=true, got %d %s", status, raw)
	}
	if status, _ := doReq("POST", "/v1/im/send", authHeader, map[string]any{"uid": adminMe.UID, "text": "hi"}); status != 400 {
		t.Fatalf("expected removed send endpoint to return 400, got %d", status)
	}

	status, raw = doReq("POST", "/v1/im/momentFeed", authHeader, map[string]string{"uid": adminMe.UID})
	var feed im.MomentPage
	if status != 200 || json.Unmarshal(raw, &feed) != nil || len(feed.Items) != 5 {
		t.Fatalf("expected 5 seeded moments, got %d %s", status, raw)
	}
	kinds := map[string]int{}
	briefs, pics, sessions := 0, 0, 0
	var peekTarget int64
	for _, item := range feed.Items {
		kinds[item.Kind]++
		if item.Brief != nil && item.Brief.Headline != "" && len(item.Brief.Items) >= 4 {
			briefs++
		}
		if item.Picture {
			pics++
		}
		if item.Session != nil && item.Session.Title != "" && len(item.Session.Topics) >= 4 && item.Session.Tokens > 0 &&
			item.Session.Adapter != "" && item.Session.Model != "" {
			sessions++
			if peekTarget == 0 {
				peekTarget = item.ID
			}
		}
	}
	if briefs != 2 || kinds["session"] != 3 || kinds["brief"] != 2 || pics != 2 || sessions != 3 {
		t.Fatalf("unexpected seeded moments: briefs=%d kinds=%+v pics=%d sessions=%d", briefs, kinds, pics, sessions)
	}

	status, raw = doReq("POST", "/v1/im/momentPeek", authHeader, map[string]any{"uid": adminMe.UID, "id": peekTarget})
	var peekOut struct {
		Peeks int `json:"peeks"`
	}
	if status != 200 || json.Unmarshal(raw, &peekOut) != nil || peekOut.Peeks < 1 {
		t.Fatalf("expected momentPeek increment, got %d %s", status, raw)
	}

	status, raw = doReq("POST", "/v1/im/momentFeed", authHeader, map[string]any{"uid": adminMe.UID, "sort": "hot"})
	var hot im.MomentPage
	if status != 200 || json.Unmarshal(raw, &hot) != nil || len(hot.Items) != 5 {
		t.Fatalf("expected hot feed of 5 items, got %d %s", status, raw)
	}

	status, raw = doReq("POST", "/v1/im/activityFeed", authHeader, map[string]string{"uid": adminMe.UID})
	var actPage im.ActivityPage
	if status != 200 || json.Unmarshal(raw, &actPage) != nil || actPage.Total != len(devPeerSeeds) {
		t.Fatalf("expected %d seeded activities, got %d total=%d (%s)", len(devPeerSeeds), status, actPage.Total, raw)
	}

	// Member persona flow.
	memberToken, memberScan := startLogin()
	if status, _ := doReq("POST", devConfirmPath, map[string]string{"X-Dev-Confirm-Secret": secret}, map[string]string{"scan": memberScan, "persona": "member"}); status != 204 {
		t.Fatalf("member confirm: got %d, want 204", status)
	}
	status, raw = doReq("GET", "/v1/account/me", map[string]string{"Authorization": "Bearer " + memberToken}, nil)
	var memberMe struct {
		UID     string `json:"uid"`
		Profile struct {
			Nickname string `json:"nickname"`
		} `json:"profile"`
	}
	if status != 200 || json.Unmarshal(raw, &memberMe) != nil || memberMe.Profile.Nickname != "阿远" {
		t.Fatalf("unexpected member profile: %d %s", status, raw)
	}
	status, raw = doReq("POST", "/v1/im/sync", map[string]string{"Authorization": "Bearer " + memberToken}, map[string]any{"uid": memberMe.UID, "active": true})
	var memberSnap im.Snapshot
	if status != 200 || json.Unmarshal(raw, &memberSnap) != nil || !memberSnap.Joined || memberSnap.Admin {
		t.Fatalf("expected member joined=true admin=false, got %d %s", status, raw)
	}
}
