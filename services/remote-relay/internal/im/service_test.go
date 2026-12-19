package im

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"path/filepath"
	"testing"
)

const (
	alice = "AAA123456789"
	bob   = "BBB123456789"
	eve   = "EEE123456789"
)

func TestIM(t *testing.T) {
	path := filepath.Join(t.TempDir(), "im.db")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { s.Close() }()
	call := func(uid, action string, q Request, want error) any {
		t.Helper()
		q.UID = uid
		out, e := s.Do(context.Background(), Principal{uid, uid == eve}, action, q)
		if !errors.Is(e, want) {
			t.Fatalf("%s %s: %v, expected %v", uid, action, e, want)
		}
		return out
	}
	sync := func(uid, room string) *Snapshot {
		t.Helper()
		return call(uid, "sync", Request{Room: room}, nil).(*Snapshot)
	}
	post := func(uid string, q Request) int64 {
		t.Helper()
		return call(uid, "send", q, nil).(map[string]int64)["id"]
	}
	if sync(alice, "").Joined {
		t.Fatal("implicit public join")
	}
	call(alice, "send", Request{}, NotJoined)
	for _, id := range []string{alice, bob, eve} {
		call(id, "join", Request{}, nil)
	}
	call(alice, "profile", Request{Bio: "Hello", Agents: []string{"Codex"}}, nil)
	first := Request{Room: "lobby", Nonce: "one-1234567890123", Text: "hello"}
	id := post(alice, first)
	if post(alice, first) != id {
		t.Fatal("duplicate send")
	}
	if v := sync(bob, "lobby"); len(v.Messages) != 1 || v.Rooms[0].Unread != 1 || v.People[alice].Bio != "Hello" {
		t.Fatal(v)
	}
	// A lost response can be retried, but its nonce cannot be reused in a DM.
	first.Room = bob
	call(alice, "send", first, Invalid)
	first.Room = "lobby"
	call(bob, "read", Request{Room: "lobby", ID: id}, nil)
	call(bob, "send", Request{Room: alice, Nonce: "two-1234567890123", Text: "bad", Reply: id}, Invalid)
	var pic bytes.Buffer
	jpeg.Encode(&pic, image.NewRGBA(image.Rect(0, 0, 2, 3)), nil)
	dm := post(bob, Request{Room: alice, Nonce: "two-1234567890123", Image: imageURL(pic.Bytes())})
	call(eve, "image", Request{ID: dm}, Missing)
	call(eve, "report", Request{ID: dm, Text: "test"}, Missing)
	call(alice, "image", Request{ID: dm}, nil)
	call(alice, "send", Request{Room: bob, Nonce: "other-1234567890123", Image: "data:image/svg+xml;base64,abc"}, Invalid)
	if v := sync(eve, bob); len(v.Messages) != 0 {
		t.Fatal("foreign DM disclosed")
	}
	share := &Excerpt{"review", "Codex", []Turn{{"assistant", "one"}}}
	post(alice, Request{Room: bob, Nonce: "three-1234567890123", Share: share, Reply: dm})
	if v := sync(bob, alice); v.Messages[1].Share.Title != "review" || !v.Messages[1].Quote.Picture || v.Rooms[0].Unread != 0 || v.Rooms[1].Unread != 1 {
		t.Fatal(v)
	}
	call(alice, "report", Request{ID: dm, Text: "spam"}, nil)
	call(alice, "reports", Request{}, Denied)
	reports := call(eve, "reports", Request{}, nil).([]Report)
	if len(reports) != 1 || reports[0].Sender != bob {
		t.Fatal(reports)
	}
	call(eve, "evidence", Request{ID: reports[0].ID}, nil)
	call(eve, "resolve", Request{ID: reports[0].ID}, nil)
	call(eve, "evidence", Request{ID: reports[0].ID}, Missing)
	on, off := true, false
	call(alice, "mute", Request{Target: bob, Enable: &on}, Denied)
	call(eve, "mute", Request{Target: bob, Enable: &on}, nil)
	call(bob, "send", first, Muted)
	call(eve, "mute", Request{Target: bob, Enable: &off}, nil)
	post(bob, Request{Room: "lobby", Text: "response", Reply: id, Nonce: "four-1234567890123"})
	call(eve, "block", Request{Target: alice, Enable: &on}, nil)
	if v := sync(eve, "lobby"); len(v.Messages) != 1 || v.Messages[0].Quote != nil || v.Rooms[0].Unread != 1 {
		t.Fatal("blocked message/quote leaked")
	}
	call(alice, "block", Request{Target: bob, Enable: &on}, nil)
	call(bob, "send", Request{Room: alice, Text: "blocked", Nonce: "other-1234567890123"}, Blocked)
	call(alice, "image", Request{ID: dm}, Missing)
	call(alice, "block", Request{Target: bob, Enable: &off}, nil)
	for i := 0; i < 35; i++ {
		post(alice, Request{Room: "lobby", Text: "more", Nonce: fmt.Sprintf("message-%016d", i)})
	}
	s.Close()
	s, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	v := sync(bob, "lobby")
	if !v.More || len(v.Messages) != 32 || v.Rooms[0].Unread != 35 {
		t.Fatal("history lost")
	}
	older := call(bob, "sync", Request{Room: "lobby", Before: v.Messages[0].ID}, nil).(*Snapshot)
	if older.More || len(older.Messages) != 5 {
		t.Fatal("bad previous page")
	}
	newer := call(bob, "sync", Request{Room: "lobby", After: v.Messages[29].ID}, nil).(*Snapshot)
	if len(newer.Messages) != 2 || newer.Messages[0].ID != v.Messages[30].ID {
		t.Fatal("bad delta")
	}
}
