package im

import (
	"bytes"
	"context"
	"errors"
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
	sync := func(uid string, active bool) *Snapshot {
		t.Helper()
		return call(uid, "sync", Request{Active: active}, nil).(*Snapshot)
	}
	if sync(alice, false).Joined {
		t.Fatal("implicit public join")
	}
	call(alice, "momentPublish", Request{}, NotJoined)
	for _, id := range []string{alice, bob, eve} {
		call(id, "join", Request{}, nil)
	}
	call(alice, "profile", Request{Bio: "Hello", Agents: []string{"Codex"}}, nil)
	if v := sync(alice, true); v.People[alice].Bio != "Hello" || !v.Joined || v.Admin {
		t.Fatal(v)
	}
	// Chat/lobby/DM actions are removed.
	for _, removed := range []string{"send", "read", "image", "report"} {
		call(alice, removed, Request{}, Invalid)
	}
	var pic bytes.Buffer
	jpeg.Encode(&pic, image.NewRGBA(image.Rect(0, 0, 2, 3)), nil)
	postID := call(bob, "momentPublish", Request{
		Nonce: "moment-0000000001", Text: "check this", Image: imageURL(pic.Bytes()),
	}, nil).(map[string]int64)["id"]
	call(alice, "momentReport", Request{ID: postID, Text: "spam"}, nil)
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
	call(bob, "momentPublish", Request{Nonce: "moment-0000000002", Text: "muted"}, Muted)
	call(eve, "mute", Request{Target: bob, Enable: &off}, nil)

	call(eve, "block", Request{Target: alice, Enable: &on}, nil)
	if v := sync(eve, true); len(v.Blocked) != 1 || v.Blocked[0] != alice {
		t.Fatal("block missing from snapshot")
	}
	call(eve, "block", Request{Target: alice, Enable: &off}, nil)
}
