package im

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

func TestMoments(t *testing.T) {
	path := filepath.Join(t.TempDir(), "im.db")
	svc, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { svc.Close() }()
	do := func(uid, action string, q Request, want error) any {
		t.Helper()
		q.UID = uid
		result, err := svc.Do(context.Background(), Principal{uid, uid == eve}, action, q)
		if !errors.Is(err, want) {
			t.Fatalf("%s: got %v want %v", action, err, want)
		}
		return result
	}
	do(bob, "momentFeed", Request{}, NotJoined)
	for _, id := range []string{alice, bob, eve} {
		do(id, "join", Request{}, nil)
	}
	on, off := true, false
	do(bob, "activity", Request{Enable: &on, Agent: "Codex", Nonce: "auto-invalid-0001", Automatic: true, Minutes: 60, Text: "title"}, Invalid)
	do(bob, "activity", Request{Enable: &on, Agent: "Codex", Nonce: "auto-invalid-0002", Automatic: true, Text: strings.Repeat("x", 81)}, Invalid)
	do(bob, "activity", Request{Enable: &on, Agent: "Codex", Nonce: "auto-invalid-0003", Automatic: true, Text: "line1\nline2"}, Invalid)
	do(bob, "activity", Request{Enable: &on, Agent: "Codex", Nonce: "auto-invalid-0004", Update: true, Text: "manual update"}, Invalid)
	do(bob, "activity", Request{Enable: &off, Nonce: "auto-invalid-0005", Automatic: true, Update: true}, Invalid)
	do(bob, "activity", Request{Enable: &on, Nonce: "auto-private-1234", Automatic: true}, nil)
	if s := do(alice, "sync", Request{Active: true}, nil).(*Snapshot); len(s.Activities) != 1 || s.Activities[0].Agent != "" || s.Activities[0].Text != "" {
		t.Fatal("status-only mode leaked details")
	}
	do(bob, "activity", Request{Enable: &on, Agent: "Codex", Nonce: "auto-another-1234", Automatic: true, Text: "new title"}, Denied)
	do(bob, "activity", Request{Enable: &off, Nonce: "auto-private-1234"}, nil)
	do(bob, "activity", Request{Enable: &on, Agent: "Codex", Nonce: "auto-titled-12345", Automatic: true, Text: "Initial prompt title"}, nil)
	beforeUpdate := do(alice, "sync", Request{Active: true}, nil).(*Snapshot).Activities[0]
	if beforeUpdate.Agent != "Codex" || beforeUpdate.Text != "Initial prompt title" || !beforeUpdate.Linked {
		t.Fatalf("unexpected automatic titled activity: %+v", beforeUpdate)
	}
	do(bob, "activity", Request{Enable: &on, Agent: "Codex", Nonce: "auto-titled-12345", Automatic: true, Update: true, Text: "Refined agent title"}, nil)
	afterUpdate := do(alice, "sync", Request{Active: true}, nil).(*Snapshot).Activities[0]
	if afterUpdate.Text != "Refined agent title" || afterUpdate.Updated != beforeUpdate.Updated || afterUpdate.Expires != beforeUpdate.Expires {
		t.Fatalf("in-place update altered timestamps or failed: before=%+v after=%+v", beforeUpdate, afterUpdate)
	}
	do(bob, "activity", Request{Enable: &on, Agent: "Codex", Nonce: "auto-other-nonce1", Automatic: true, Update: true, Text: "wrong nonce"}, nil)
	if got := do(alice, "sync", Request{Active: true}, nil).(*Snapshot).Activities[0].Text; got != "Refined agent title" {
		t.Fatalf("wrong nonce overwrote text: %q", got)
	}
	do(bob, "activity", Request{Enable: &off, Nonce: "auto-titled-12345"}, nil)
	do(bob, "activity", Request{Enable: &on, Agent: "Codex", Nonce: "auto-titled-12345", Automatic: true, Update: true, Text: "revived"}, nil)
	if got := do(alice, "sync", Request{Active: true}, nil).(*Snapshot).Activities; len(got) != 0 {
		t.Fatalf("update revived stopped activity: %+v", got)
	}
	do(bob, "momentPublish", Request{Nonce: "invalid-body-1234"}, Invalid)
	do(bob, "momentPublish", Request{Nonce: "invalid-type-1234", Text: "message", Image: "xxx"}, Invalid)
	for _, bad := range []*BriefShare{
		{Date: "2026-99-99", Headline: "bad date", Items: []BriefItem{{Title: "x", Kind: "done"}}},
		{Date: "2026-12-21", Headline: "   ", Items: []BriefItem{{Title: "x", Kind: "done"}}},
		{Date: "2026-12-21", Headline: "no items", Items: []BriefItem{}},
		{Date: "2026-12-21", Headline: "bad agent", Agents: []BriefAgent{{Name: "Bad\nAgent", Runs: 2}}, Items: []BriefItem{{Title: "x", Kind: "done"}}},
		{Date: "2026-12-21", Headline: "zero agent runs", Agents: []BriefAgent{{Name: "Codex", Runs: 0}}, Items: []BriefItem{{Title: "x", Kind: "done"}}},
		{Date: "2026-12-21", Headline: "bad item kind", Items: []BriefItem{{Title: "x", Kind: "weird"}}},
	} {
		do(bob, "momentPublish", Request{Nonce: "invalid-brief-001", Brief: bad}, Invalid)
	}
	save := func(uid, action string, q Request) int64 {
		t.Helper()
		return do(uid, action, q, nil).(map[string]int64)["id"]
	}
	page := func(uid string, q Request) *MomentPage {
		t.Helper()
		return do(uid, "momentFeed", q, nil).(*MomentPage)
	}
	unread := func(uid string) int {
		t.Helper()
		s := do(uid, "sync", Request{Active: true}, nil).(*Snapshot)
		return *s.MomentUnread
	}
	var b bytes.Buffer
	jpeg.Encode(&b, image.NewRGBA(image.Rect(0, 0, 2, 3)), nil)
	reportBrief := &BriefShare{
		Date:          "2026-12-21",
		Headline:      "Shipped light moments",
		Summary:       "Focused on session and brief sharing",
		Source:        "llm",
		Runs:          12,
		Conversations: 3,
		Files:         7,
		Tokens:        540000,
		Agents:        []BriefAgent{{Name: "Codex", Adapter: "codex-acp", Runs: 8}, {Name: "ClaudeCode", Adapter: "claude-agent-acp", Runs: 4}},
		Items:         []BriefItem{{Kind: "done", Title: "Session card", Agent: "Codex"}, {Kind: "progress", Title: "Brief card", Agent: "ClaudeCode"}},
	}
	draft := Request{Text: "release", Agent: "Codex", Seconds: 42, Image: imageURL(b.Bytes()), Nonce: "development-00001", Brief: reportBrief}
	root := save(alice, "momentPublish", draft)
	if root != save(alice, "momentPublish", draft) {
		t.Fatal("duplicated")
	}
	var rootPicKey string
	var rootBlob []byte
	if err := svc.db.QueryRow("SELECT picture_key, picture FROM posts WHERE id=?", root).Scan(&rootPicKey, &rootBlob); err != nil || rootPicKey == "" || len(rootBlob) != 0 {
		t.Fatalf("expected externalized media key and NULL blob, got key=%q blob=%d err=%v", rootPicKey, len(rootBlob), err)
	}
	rootMediaPath := filepath.Join(path+"-media", rootPicKey[:2], rootPicKey+".jpg")
	if _, err := os.Stat(rootMediaPath); err != nil {
		t.Fatalf("expected disk media file at %s: %v", rootMediaPath, err)
	}
	standalone := save(eve, "momentPublish", Request{Nonce: "brief-only-000001", Brief: &BriefShare{Date: "2026-12-21", Headline: "Quiet day", Runs: 3, Files: 2, Items: []BriefItem{{Kind: "done", Title: "Bug fix"}}}})
	if got := page(bob, Request{ID: standalone}).Items[0]; got.Brief == nil || got.Brief.Runs != 3 || got.Brief.Files != 2 || got.Brief.Headline != "Quiet day" {
		t.Fatalf("standalone brief round-trip failed: %+v", got)
	}
	do(bob, "momentComment", Request{ID: root, Nonce: "comment-bad-brief", Text: "no card", Brief: reportBrief}, Invalid)

	do(bob, "momentImage", Request{ID: root}, nil)
	do(bob, "image", Request{ID: root}, Invalid)
	do(bob, "momentDelete", Request{ID: root}, Missing)
	like := Request{ID: root, Enable: &on}
	do(bob, "momentLike", like, nil)
	do(bob, "momentLike", like, nil)
	if unread(alice) != 1 || unread(bob) != 0 {
		t.Fatal("like notifications")
	}
	do(bob, "momentLike", Request{ID: root, Enable: &off}, nil)
	if unread(alice) != 0 {
		t.Fatal("unlike")
	}
	do(bob, "momentLike", like, nil)
	first := save(bob, "momentComment", Request{ID: root, Nonce: "comment-00000001", Text: "question"})
	do(eve, "momentComment", Request{ID: standalone, Reply: first, Nonce: "comment-00000002", Text: "wrong thread"}, Invalid)
	reply := save(eve, "momentComment", Request{ID: root, Reply: first, Nonce: "comment-00000002", Text: "answer"})
	m := page(bob, Request{ID: root}).Items[0]
	if !m.Liked || m.Likes != 1 || m.Count != 2 || m.Comments[0].ReplyTo != bob || !m.Picture || m.Brief == nil || m.Brief.Runs != 12 || m.Seconds != 42 {
		t.Fatal(m)
	}
	if unread(alice) != 3 || unread(bob) != 1 {
		t.Fatal("comments")
	}
	alerts := do(bob, "momentAlerts", Request{}, nil).(*MomentPage)
	if len(alerts.Alerts) != 1 || alerts.Alerts[0].Kind != "reply" {
		t.Fatal(alerts)
	}
	do(bob, "momentRead", Request{ID: alerts.Alerts[0].ID}, nil)
	if unread(bob) != 0 || unread(alice) != 3 {
		t.Fatal("read receipt crossed accounts")
	}
	do(bob, "block", Request{Target: alice, Enable: &on}, nil)
	if len(page(bob, Request{}).Items) != 1 || unread(alice) != 1 || page(alice, Request{}).Items[1].Comments[0].ReplyTo != "" {
		t.Fatal("blocked interaction")
	}
	do(bob, "momentComment", Request{ID: root, Nonce: "comment-00000003", Text: "blocked"}, Missing)
	do(bob, "momentImage", Request{ID: root}, Missing)
	do(bob, "momentLike", like, Missing)
	do(alice, "momentReport", Request{ID: first, Text: "blocked"}, Missing)
	do(bob, "block", Request{Target: alice, Enable: &off}, nil)
	do(bob, "momentDelete", Request{ID: first}, nil)
	if unread(alice) != 2 || page(alice, Request{ID: root}).Items[0].Comments[0].ReplyTo != "" {
		t.Fatal("deleted parent")
	}
	do(bob, "momentReport", Request{ID: reply, Text: "spam"}, nil)
	do(bob, "momentReport", Request{ID: root, Text: "image"}, nil)
	do(eve, "mute", Request{Target: bob, Enable: &on}, nil)
	do(bob, "momentLike", like, Muted)
	do(bob, "momentComment", Request{ID: root}, Muted)
	do(bob, "momentPublish", Request{}, Muted)
	do(alice, "momentDelete", Request{ID: root}, nil)
	do(alice, "momentPublish", draft, Invalid)
	do(bob, "momentImage", Request{ID: root}, Missing)
	do(bob, "momentComments", Request{ID: root}, Missing)
	if unread(alice) != 0 || len(do(bob, "momentAlerts", Request{}, nil).(*MomentPage).Alerts) != 0 {
		t.Fatal("orphan alert")
	}
	reports := do(eve, "reports", Request{}, nil).([]Report)
	if len(reports) != 2 || !reports[1].Picture || reports[1].Brief == nil || reports[0].Text != "answer" {
		t.Fatal("missing evidence")
	}
	do(eve, "evidence", Request{ID: reports[1].ID}, nil)
	if _, err := os.Stat(rootMediaPath); err != nil {
		t.Fatalf("expected reported media file to stay until resolved: %v", err)
	}
	for _, r := range reports {
		do(eve, "resolve", Request{ID: r.ID}, nil)
	}
	var n int
	if err := svc.db.QueryRow("SELECT count(*) FROM posts WHERE id IN (?,?) AND (text<>'' OR picture IS NOT NULL OR picture_key<>'' OR brief IS NOT NULL)", root, reply).Scan(&n); err != nil || n != 0 {
		t.Fatal("retained content", n, err)
	}
	if _, err := os.Stat(rootMediaPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected resolved media file to be removed, err=%v", err)
	}
	for i := 0; i < 24; i++ {
		save(alice, "momentPublish", Request{Text: strings.Repeat("a", 20), Nonce: fmt.Sprintf("update-%012d", i)})
		save(alice, "momentComment", Request{ID: standalone, Text: "nice", Nonce: fmt.Sprintf("answer-%012d", i)})
	}
	svc.Close()
	svc, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	a := page(bob, Request{Target: alice})
	b2 := page(bob, Request{Target: alice, Before: a.Items[19].ID})
	if !a.More || len(b2.Items) != 4 || b2.More || len(page(eve, Request{Target: eve}).Items) != 1 {
		t.Fatal("user pages")
	}
	comments := do(alice, "momentComments", Request{ID: standalone}, nil).(*MomentPage)
	if len(comments.Items) != 20 || !comments.More || len(page(eve, Request{ID: standalone}).Items[0].Comments) != 2 {
		t.Fatal("comment pages")
	}
}

func TestOpenMigratesLegacyExcerptColumn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.im")
	raw, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = raw.Exec(`
CREATE TABLE members(uid TEXT PRIMARY KEY, bio TEXT NOT NULL DEFAULT '', agents TEXT NOT NULL DEFAULT '[]', seen INTEGER NOT NULL, muted_until INTEGER NOT NULL DEFAULT 0);
CREATE TABLE posts(id INTEGER PRIMARY KEY, room TEXT NOT NULL, sender TEXT NOT NULL REFERENCES members(uid), stamp INTEGER NOT NULL, nonce TEXT NOT NULL, text TEXT NOT NULL, picture BLOB, excerpt TEXT, reply INTEGER REFERENCES posts(id), UNIQUE(sender, nonce));
CREATE TABLE blocks(uid TEXT NOT NULL REFERENCES members(uid), target TEXT NOT NULL REFERENCES members(uid), PRIMARY KEY(uid,target));
CREATE TABLE reports(id INTEGER PRIMARY KEY, reporter TEXT NOT NULL REFERENCES members(uid), post INTEGER NOT NULL REFERENCES posts(id), reason TEXT NOT NULL, stamp INTEGER NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, UNIQUE(reporter,post));
CREATE TABLE moments(post INTEGER PRIMARY KEY REFERENCES posts(id), root INTEGER REFERENCES moments(post) ON DELETE CASCADE, agent TEXT NOT NULL, seconds INTEGER NOT NULL);
CREATE TRIGGER erase_moment AFTER DELETE ON moments BEGIN UPDATE posts SET text='',picture=NULL,excerpt=NULL WHERE id=old.post; END;
CREATE TRIGGER erase_reviewed_moment AFTER UPDATE OF resolved ON reports WHEN new.resolved=1 BEGIN UPDATE posts SET text='',picture=NULL,excerpt=NULL WHERE id=new.post; END;
`)
	raw.Close()
	if err != nil {
		t.Fatal(err)
	}

	svc, err := Open(path)
	if err != nil {
		t.Fatalf("Open legacy db failed: %v", err)
	}
	defer svc.Close()

	ctx := context.Background()
	me := Principal{UID: alice}
	if _, err := svc.Do(ctx, me, "join", Request{UID: alice}); err != nil {
		t.Fatal(err)
	}
	res, err := svc.Do(ctx, me, "momentPublish", Request{
		UID:   alice,
		Nonce: "legacy-brief-0001",
		Brief: &BriefShare{Date: "2026-12-21", Headline: "Migrated brief", Runs: 4, Files: 2, Items: []BriefItem{{Kind: "done", Title: "Done item"}}},
	})
	if err != nil {
		t.Fatalf("publish after migration failed: %v", err)
	}
	id := res.(map[string]int64)["id"]
	if _, err := svc.Do(ctx, me, "momentDelete", Request{UID: alice, ID: id}); err != nil {
		t.Fatalf("delete after migration failed: %v", err)
	}
	var retained int
	if err := svc.db.QueryRow("SELECT count(*) FROM posts WHERE id=? AND (text<>'' OR brief IS NOT NULL OR excerpt IS NOT NULL)", id).Scan(&retained); err != nil || retained != 0 {
		t.Fatalf("expected migrated trigger to clear brief and excerpt, got retained=%d err=%v", retained, err)
	}
}

func TestMomentReactionsPeeksSessionsAndHotSort(t *testing.T) {
	path := filepath.Join(t.TempDir(), "im-v2.db")
	svc, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	do := func(uid, action string, q Request, want error) any {
		t.Helper()
		q.UID = uid
		res, err := svc.Do(context.Background(), Principal{UID: uid, Admin: uid == eve}, action, q)
		if !errors.Is(err, want) {
			t.Fatalf("%s: got %v want %v", action, err, want)
		}
		return res
	}
	for _, id := range []string{alice, bob, eve} {
		do(id, "join", Request{}, nil)
	}
	on, off := true, false
	save := func(uid, action string, q Request) int64 {
		t.Helper()
		return do(uid, action, q, nil).(map[string]int64)["id"]
	}

	// Kind & session validation.
	do(alice, "momentPublish", Request{Nonce: "bad-kind-00000001", Text: "x", Kind: "drama"}, Invalid)
	do(alice, "momentPublish", Request{Nonce: "bad-kind-00000002", Text: "x", Kind: "flex"}, Invalid)
	tooManyTopics := make([]SessionTopic, 21)
	for i := range tooManyTopics {
		tooManyTopics[i] = SessionTopic{Title: fmt.Sprintf("step %d", i+1), Status: "done"}
	}
	for _, bad := range []*SessionShare{
		{Title: "   ", Topics: []SessionTopic{{Title: "a", Status: "done"}}},
		{Title: "No topics", Topics: []SessionTopic{}},
		{Title: "Bad status", Topics: []SessionTopic{{Title: "a", Status: "weird"}}},
		{Title: "Too many", Topics: tooManyTopics},
		{Title: "Negative tokens", Tokens: -1, Topics: []SessionTopic{{Title: "a", Status: "done"}}},
		{Title: "Bad adapter", Adapter: strings.Repeat("a", 41), Topics: []SessionTopic{{Title: "a", Status: "done"}}},
		{Title: "Bad adapter newline", Adapter: "codex\nacp", Topics: []SessionTopic{{Title: "a", Status: "done"}}},
		{Title: "Bad model", Model: strings.Repeat("m", 81), Topics: []SessionTopic{{Title: "a", Status: "done"}}},
		{Title: "Bad model newline", Model: "gpt-5\t4", Topics: []SessionTopic{{Title: "a", Status: "done"}}},
	} {
		do(alice, "momentPublish", Request{Nonce: "bad-sess-00000001", Session: bad}, Invalid)
	}

	sampleSession := &SessionShare{
		Title:   "Offline cycling map",
		Agent:   "Claude Code",
		Adapter: "claude-agent-acp",
		Model:   "claude-sonnet-4-5",
		Seconds: 1860,
		Tokens:  612000,
		Turns:   15,
		Files:   11,
		Source:  "llm",
		Topics: []SessionTopic{
			{Title: "GPS track parser", Status: "done", Turns: 3},
			{Title: "Canvas renderer", Status: "done", Turns: 5},
			{Title: "Elevation smoothing", Status: "open", Turns: 2},
		},
	}
	pShow := save(alice, "momentPublish", Request{
		Nonce:   "show-post-0000001",
		Kind:    "session",
		Text:    "offline map",
		Session: sampleSession,
	})
	pBrief := save(bob, "momentPublish", Request{
		Nonce: "brief-post-000001",
		Kind:  "brief",
		Text:  "today brief",
		Brief: &BriefShare{Date: "2026-12-21", Headline: "Wrapped up auth", Items: []BriefItem{{Kind: "done", Title: "Token refresh"}}},
	})
	pSessionOnly := save(eve, "momentPublish", Request{
		Nonce: "session-only-0001",
		Kind:  "session",
		Session: &SessionShare{
			Title:  "Session only post",
			Source: "rule",
			Topics: []SessionTopic{{Title: "Step 1", Status: "done"}},
		},
	})
	// Comments must reject session and kind.
	do(bob, "momentComment", Request{ID: pShow, Nonce: "comment-session-1", Text: "hi", Session: sampleSession}, Invalid)
	do(bob, "momentComment", Request{ID: pShow, Nonce: "comment-kind-0001", Text: "hi", Kind: "session"}, Invalid)

	// Invalid reaction rejected.
	do(bob, "momentLike", Request{ID: pShow, Enable: &on, Kind: "clap"}, Invalid)
	do(bob, "momentLike", Request{ID: pShow, Enable: &off, Kind: "clap"}, Invalid)

	// Default reaction maps to fire, switching updates kind & alert, unreact clears both.
	do(bob, "momentLike", Request{ID: pShow, Enable: &on}, nil)
	do(bob, "momentLike", Request{ID: pShow, Enable: &on, Kind: "peek"}, nil)
	do(eve, "momentLike", Request{ID: pShow, Enable: &on, Kind: "lol"}, nil)
	alerts := do(alice, "momentAlerts", Request{}, nil).(*MomentPage)
	if len(alerts.Alerts) != 2 {
		t.Fatalf("expected 2 alerts, got %+v", alerts.Alerts)
	}
	kinds := map[string]string{}
	for _, a := range alerts.Alerts {
		kinds[a.Actor] = a.Kind
	}
	if kinds[bob] != "peek" || kinds[eve] != "lol" {
		t.Fatalf("unexpected alert kinds: %+v", kinds)
	}
	do(alice, "momentRead", Request{ID: alerts.Alerts[0].ID}, nil)
	// Same reaction again should not flip seen back to false.
	do(bob, "momentLike", Request{ID: pShow, Enable: &on, Kind: "peek"}, nil)
	alertsAfter := do(alice, "momentAlerts", Request{}, nil).(*MomentPage)
	for _, a := range alertsAfter.Alerts {
		if a.Actor == bob && !a.Seen {
			t.Fatalf("expected unchanged reaction alert to stay seen: %+v", a)
		}
	}

	// Switching to fire re-marks alert unseen.
	do(bob, "momentLike", Request{ID: pShow, Enable: &on, Kind: "fire"}, nil)
	gotShow := do(bob, "momentFeed", Request{ID: pShow}, nil).(*MomentPage).Items[0]
	if gotShow.Reaction != "fire" || !gotShow.Liked || gotShow.Likes != 2 || gotShow.Reactions["fire"] != 1 || gotShow.Reactions["lol"] != 1 ||
		gotShow.Session == nil || gotShow.Session.Title != "Offline cycling map" || len(gotShow.Session.Topics) != 3 || gotShow.Session.Tokens != 612000 ||
		gotShow.Session.Adapter != "claude-agent-acp" || gotShow.Session.Model != "claude-sonnet-4-5" {
		t.Fatalf("unexpected moment reactions/session: %+v", gotShow)
	}

	// Peeks deduplicate, exclude author self-peek, and exclude blocked actors.
	if res := do(alice, "momentPeek", Request{ID: pShow}, nil).(map[string]int); res["peeks"] != 0 {
		t.Fatalf("self-peek should not count, got %d", res["peeks"])
	}
	if res := do(bob, "momentPeek", Request{ID: pShow}, nil).(map[string]int); res["peeks"] != 1 {
		t.Fatalf("first peek want 1, got %d", res["peeks"])
	}
	if res := do(bob, "momentPeek", Request{ID: pShow}, nil).(map[string]int); res["peeks"] != 1 {
		t.Fatalf("duplicate peek should stay 1, got %d", res["peeks"])
	}
	do(eve, "momentPeek", Request{ID: pShow}, nil)
	do(alice, "block", Request{Target: eve, Enable: &on}, nil)
	gotShowAlice := do(alice, "momentFeed", Request{ID: pShow}, nil).(*MomentPage).Items[0]
	if gotShowAlice.Peeks != 1 || gotShowAlice.Likes != 1 || gotShowAlice.Reactions["lol"] != 0 {
		t.Fatalf("blocked user should be excluded from peeks/reactions: %+v", gotShowAlice)
	}
	do(alice, "block", Request{Target: eve, Enable: &off}, nil)

	// Kind filtering and hot sort.
	briefOnly := do(alice, "momentFeed", Request{Kind: "brief"}, nil).(*MomentPage)
	if len(briefOnly.Items) != 1 || briefOnly.Items[0].ID != pBrief {
		t.Fatalf("kind=brief filter failed: %+v", briefOnly.Items)
	}
	do(alice, "momentFeed", Request{Kind: "invalid"}, Invalid)
	do(alice, "momentFeed", Request{Sort: "new"}, Invalid)
	hot := do(bob, "momentFeed", Request{Sort: "hot"}, nil).(*MomentPage)
	if len(hot.Items) != 3 || hot.More || hot.Items[0].ID != pShow {
		t.Fatalf("expected pShow (%d) first in hot sort, got %+v", pShow, hot.Items)
	}
	// Session-only post must be visible and cleared on report+delete+resolve.
	if got := do(bob, "momentFeed", Request{ID: pSessionOnly}, nil).(*MomentPage).Items[0]; got.Session == nil || got.Session.Title != "Session only post" {
		t.Fatalf("session-only post failed: %+v", got)
	}
	do(bob, "momentReport", Request{ID: pSessionOnly, Text: "test report"}, nil)
	do(eve, "momentDelete", Request{ID: pSessionOnly}, nil)
	reports := do(eve, "reports", Request{}, nil).([]Report)
	if len(reports) != 1 || reports[0].Session == nil || reports[0].Session.Title != "Session only post" {
		t.Fatalf("expected report evidence to include session, got %+v", reports)
	}
	do(eve, "resolve", Request{ID: reports[0].ID}, nil)
	var retained int
	if err := svc.db.QueryRow("SELECT count(*) FROM posts WHERE id=? AND session IS NOT NULL", pSessionOnly).Scan(&retained); err != nil || retained != 0 {
		t.Fatalf("expected resolved delete to clear session, retained=%d err=%v", retained, err)
	}
	// Unreact removes row and event.
	do(bob, "momentLike", Request{ID: pShow, Enable: &off}, nil)
	afterUnreact := do(bob, "momentFeed", Request{ID: pShow}, nil).(*MomentPage).Items[0]
	if afterUnreact.Liked || afterUnreact.Reaction != "" || afterUnreact.Reactions["fire"] != 0 {
		t.Fatalf("expected unreact to clear fire reaction: %+v", afterUnreact)
	}
}

func TestOpenMigratesLegacyDatabaseWithPromptColumn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy-prompt.im")
	raw, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = raw.Exec(`
CREATE TABLE members(uid TEXT PRIMARY KEY, bio TEXT NOT NULL DEFAULT '', agents TEXT NOT NULL DEFAULT '[]', seen INTEGER NOT NULL, muted_until INTEGER NOT NULL DEFAULT 0);
CREATE TABLE posts(id INTEGER PRIMARY KEY, room TEXT NOT NULL, sender TEXT NOT NULL REFERENCES members(uid), stamp INTEGER NOT NULL, nonce TEXT NOT NULL, text TEXT NOT NULL, picture BLOB, checkin TEXT, prompt TEXT NOT NULL DEFAULT '', reply INTEGER REFERENCES posts(id), UNIQUE(sender, nonce));
CREATE TABLE blocks(uid TEXT NOT NULL REFERENCES members(uid), target TEXT NOT NULL REFERENCES members(uid), PRIMARY KEY(uid,target));
CREATE TABLE reports(id INTEGER PRIMARY KEY, reporter TEXT NOT NULL REFERENCES members(uid), post INTEGER NOT NULL REFERENCES posts(id), reason TEXT NOT NULL, stamp INTEGER NOT NULL, resolved INTEGER NOT NULL DEFAULT 0, UNIQUE(reporter,post));
CREATE TABLE moments(post INTEGER PRIMARY KEY REFERENCES posts(id), root INTEGER REFERENCES moments(post) ON DELETE CASCADE, agent TEXT NOT NULL, seconds INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '');
CREATE TABLE moment_likes(root INTEGER NOT NULL REFERENCES moments(post) ON DELETE CASCADE, actor TEXT NOT NULL REFERENCES members(uid), kind TEXT NOT NULL DEFAULT 'fire', PRIMARY KEY(root,actor));
CREATE TRIGGER erase_moment AFTER DELETE ON moments BEGIN UPDATE posts SET text='',picture=NULL,checkin=NULL,prompt='' WHERE id=old.post; END;
CREATE TRIGGER erase_reviewed_moment AFTER UPDATE OF resolved ON reports WHEN new.resolved=1 BEGIN UPDATE posts SET text='',picture=NULL,checkin=NULL,prompt='' WHERE id=new.post; END;
`)
	raw.Close()
	if err != nil {
		t.Fatal(err)
	}

	svc, err := Open(path)
	if err != nil {
		t.Fatalf("Open legacy prompt db failed: %v", err)
	}
	defer svc.Close()

	ctx := context.Background()
	me := Principal{UID: alice}
	if _, err := svc.Do(ctx, me, "join", Request{UID: alice}); err != nil {
		t.Fatal(err)
	}
	res, err := svc.Do(ctx, me, "momentPublish", Request{
		UID:   alice,
		Nonce: "legacy-v3-post-01",
		Kind:  "session",
		Session: &SessionShare{
			Title:  "Migrated session",
			Source: "llm",
			Topics: []SessionTopic{{Title: "Step A", Status: "done"}},
		},
	})
	if err != nil {
		t.Fatalf("publish after v3 migration failed: %v", err)
	}
	id := res.(map[string]int64)["id"]
	if _, err := svc.db.Exec("UPDATE posts SET prompt='old prompt', checkin='old checkin' WHERE id=?", id); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Do(ctx, me, "momentDelete", Request{UID: alice, ID: id}); err != nil {
		t.Fatalf("delete after v3 migration failed: %v", err)
	}
	var retained int
	if err := svc.db.QueryRow("SELECT count(*) FROM posts WHERE id=? AND (session IS NOT NULL OR prompt<>'' OR checkin IS NOT NULL)", id).Scan(&retained); err != nil || retained != 0 {
		t.Fatalf("expected rebuilt trigger to clear session, legacy checkin and prompt, got retained=%d err=%v", retained, err)
	}
}

func TestMomentMediaDiskDedupLegacyAndQuotas(t *testing.T) {
	path := filepath.Join(t.TempDir(), "media.im")
	svc, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	ctx := context.Background()
	do := func(uid, action string, q Request, want error) any {
		t.Helper()
		q.UID = uid
		res, err := svc.Do(ctx, Principal{UID: uid, Admin: uid == eve}, action, q)
		if !errors.Is(err, want) {
			t.Fatalf("%s: got %v want %v", action, err, want)
		}
		return res
	}
	for _, id := range []string{alice, bob} {
		do(id, "join", Request{}, nil)
	}
	encodeJPEG := func(c color.RGBA) (string, []byte) {
		img := image.NewRGBA(image.Rect(0, 0, 12, 12))
		for y := 0; y < 12; y++ {
			for x := 0; x < 12; x++ {
				img.SetRGBA(x, y, c)
			}
		}
		var b bytes.Buffer
		if err := jpeg.Encode(&b, img, &jpeg.Options{Quality: 80}); err != nil {
			t.Fatal(err)
		}
		return imageURL(b.Bytes()), b.Bytes()
	}
	img1URL, _ := encodeJPEG(color.RGBA{20, 120, 220, 255})
	img2URL, _ := encodeJPEG(color.RGBA{220, 80, 40, 255})

	// Unreported delete removes the disk file immediately.
	p1 := do(alice, "momentPublish", Request{Nonce: "media-del-000001", Image: img1URL}, nil).(map[string]int64)["id"]
	var key1 string
	var stored1 int64
	if err := svc.db.QueryRow("SELECT picture_key, picture_bytes FROM posts WHERE id=?", p1).Scan(&key1, &stored1); err != nil || key1 == "" || stored1 <= 0 {
		t.Fatalf("unexpected media metadata: key=%q bytes=%d err=%v", key1, stored1, err)
	}
	file1 := filepath.Join(path+"-media", key1[:2], key1+".jpg")
	if _, err := os.Stat(file1); err != nil {
		t.Fatalf("expected file1 on disk: %v", err)
	}
	do(alice, "momentDelete", Request{ID: p1}, nil)
	if _, err := os.Stat(file1); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected unreported delete to remove file1, err=%v", err)
	}

	// Content-addressed dedup: deleting one of two referencing posts preserves the shared file.
	p2 := do(alice, "momentPublish", Request{Nonce: "media-dedup-0001", Image: img1URL}, nil).(map[string]int64)["id"]
	p3 := do(bob, "momentPublish", Request{Nonce: "media-dedup-0002", Image: img1URL}, nil).(map[string]int64)["id"]
	var key2, key3 string
	if err := svc.db.QueryRow("SELECT picture_key FROM posts WHERE id=?", p2).Scan(&key2); err != nil {
		t.Fatal(err)
	}
	if err := svc.db.QueryRow("SELECT picture_key FROM posts WHERE id=?", p3).Scan(&key3); err != nil {
		t.Fatal(err)
	}
	if key2 != key3 {
		t.Fatalf("expected identical images to deduplicate, got %s vs %s", key2, key3)
	}
	sharedFile := filepath.Join(path+"-media", key2[:2], key2+".jpg")
	do(alice, "momentDelete", Request{ID: p2}, nil)
	if _, err := os.Stat(sharedFile); err != nil {
		t.Fatalf("expected shared file to remain while p3 references it: %v", err)
	}
	// ReadImage supports ETag / 304 and enforces blocks before returning 304.
	data, etag, notMod, err := svc.ReadImage(ctx, Principal{UID: alice}, "moment", p3, "")
	if err != nil || notMod || len(data) == 0 || etag == "" {
		t.Fatalf("ReadImage failed: len=%d etag=%q notMod=%v err=%v", len(data), etag, notMod, err)
	}
	if _, _, notMod, err := svc.ReadImage(ctx, Principal{UID: alice}, "moment", p3, etag); err != nil || !notMod {
		t.Fatalf("expected 304 notModified on matching ETag, got notMod=%v err=%v", notMod, err)
	}
	on, off := true, false
	do(alice, "block", Request{Target: bob, Enable: &on}, nil)
	if _, _, notMod, err := svc.ReadImage(ctx, Principal{UID: alice}, "moment", p3, etag); !errors.Is(err, Missing) || notMod {
		t.Fatalf("blocked reader must get Missing, not 304; got notMod=%v err=%v", notMod, err)
	}
	do(alice, "block", Request{Target: bob, Enable: &off}, nil)
	do(bob, "momentDelete", Request{ID: p3}, nil)
	if _, err := os.Stat(sharedFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected shared file to be removed after last reference deleted, err=%v", err)
	}

	// Legacy SQLite BLOB fallback.
	_, legacyBytes := encodeJPEG(color.RGBA{40, 200, 110, 255})
	res, err := svc.db.Exec("INSERT INTO posts(room,sender,stamp,nonce,text,picture,picture_key,picture_bytes) VALUES('moments',?,1,'legacy-blob-0001','',?,'',0)", alice, legacyBytes)
	if err != nil {
		t.Fatal(err)
	}
	legacyID, _ := res.LastInsertId()
	if _, err := svc.db.Exec("INSERT INTO moments(post,root,agent,seconds,kind) VALUES(?,NULL,'',0,'')", legacyID); err != nil {
		t.Fatal(err)
	}
	gotLegacy, legacyEtag, notMod, err := svc.ReadImage(ctx, Principal{UID: bob}, "moment", legacyID, "")
	if err != nil || notMod || !bytes.Equal(gotLegacy, legacyBytes) || legacyEtag == "" {
		t.Fatalf("legacy BLOB ReadImage failed: match=%v etag=%q notMod=%v err=%v", bytes.Equal(gotLegacy, legacyBytes), legacyEtag, notMod, err)
	}
	if _, _, notMod, err := svc.ReadImage(ctx, Principal{UID: bob}, "moment", legacyID, legacyEtag); err != nil || !notMod {
		t.Fatalf("expected legacy BLOB ETag 304, got notMod=%v err=%v", notMod, err)
	}

	// Daily quota (alice already uploaded 2 images in rolling 24h window: p1 and p2).
	svc.SetMediaLimits(2, 10<<20)
	do(alice, "momentPublish", Request{Nonce: "media-quota-0001", Image: img2URL}, ImageQuota)
	// Text-only post still succeeds under image quota.
	do(alice, "momentPublish", Request{Nonce: "media-quota-text", Text: "text still works"}, nil)

	// Storage cap: allow bob a fresh image to consume cap, then reject distinct image while allowing dedup & text.
	svc.SetMediaLimits(20, stored1+10)
	do(bob, "momentPublish", Request{Nonce: "media-cap-000001", Image: img1URL}, nil)
	do(bob, "momentPublish", Request{Nonce: "media-cap-000002", Image: img2URL}, StorageFull)
	do(bob, "momentPublish", Request{Nonce: "media-cap-000003", Image: img1URL}, nil)
	do(bob, "momentPublish", Request{Nonce: "media-cap-000004", Text: "still allowed"}, nil)
}

func TestMomentLatest(t *testing.T) {
	svc, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	ctx := context.Background()
	do := func(uid, action string, q Request) any {
		t.Helper()
		q.UID = uid
		res, err := svc.Do(ctx, Principal{UID: uid, Admin: uid == eve}, action, q)
		if err != nil {
			t.Fatalf("%s as %s failed: %v", action, uid, err)
		}
		return res
	}
	latest := func(uid string) int64 {
		t.Helper()
		return do(uid, "sync", Request{}).(*Snapshot).MomentLatest
	}
	for _, id := range []string{alice, bob} {
		do(id, "join", Request{})
	}
	if got := latest(bob); got != 0 {
		t.Fatalf("expected 0 before any posts, got %d", got)
	}
	root := do(alice, "momentPublish", Request{Nonce: "latest-root-00001", Text: "hello community"}).(map[string]int64)["id"]
	if got := latest(bob); got != root {
		t.Fatalf("bob expected momentLatest=%d, got %d", root, got)
	}
	if got := latest(alice); got != 0 {
		t.Fatalf("alice must not see own post as momentLatest, got %d", got)
	}
	do(alice, "momentComment", Request{ID: root, Nonce: "latest-cmt-000001", Text: "follow up"})
	if got := latest(bob); got != root {
		t.Fatalf("comment must not advance momentLatest: got %d want %d", got, root)
	}
	on, off := true, false
	do(bob, "block", Request{Target: alice, Enable: &on})
	if got := latest(bob); got != 0 {
		t.Fatalf("blocked author must be hidden from momentLatest, got %d", got)
	}
	do(bob, "block", Request{Target: alice, Enable: &off})
	if got := latest(bob); got != root {
		t.Fatalf("unblocked author should restore momentLatest=%d, got %d", root, got)
	}
	do(alice, "momentDelete", Request{ID: root})
	if got := latest(bob); got != 0 {
		t.Fatalf("deleted last peer post should reset momentLatest to 0, got %d", got)
	}
}
