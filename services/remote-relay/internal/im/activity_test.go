package im

import (
	"context"
	"strings"
	"testing"
)

func TestActivityVisibilityAndExpiry(t *testing.T) {
	s, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := context.Background()
	call := func(id, action string, q Request, want error) any {
		t.Helper()
		q.UID = id
		v, err := s.Do(ctx, Principal{UID: id, Admin: id == eve}, action, q)
		if err != want {
			t.Fatalf("%s as %s got %v want %v", action, id, err, want)
		}
		return v
	}
	view := func(id string) *Snapshot {
		return call(id, "sync", Request{Active: true}, nil).(*Snapshot)
	}
	on, off := true, false
	manual := Request{Enable: &on, Agent: "Codex", Text: "Working on an app", Minutes: 60, Nonce: "manual-1234567890"}
	call(alice, "activity", manual, NotJoined)
	for _, id := range []string{alice, bob, eve} {
		call(id, "join", Request{Active: true}, nil)
	}
	if len(view(alice).Activities) != 0 {
		t.Fatal("unexpected auto-publish")
	}
	for _, invalid := range []Request{
		{Enable: &on, Agent: "Codex", Minutes: 3, Nonce: manual.Nonce},
		{Enable: &on, Text: strings.Repeat("x", 81), Minutes: 60, Nonce: manual.Nonce},
		{Enable: &on, Text: "\n", Minutes: 60, Nonce: manual.Nonce},
		{Enable: &on, Text: "First\nsecond", Minutes: 60, Nonce: manual.Nonce},
		{Enable: &on, Text: "task", Minutes: 0, Nonce: manual.Nonce},
		{Enable: &on, Agent: "Codex", Minutes: 0},
	} {
		call(alice, "activity", invalid, Invalid)
	}
	call(alice, "activity", manual, nil)
	first := view(bob)
	if len(first.Activities) != 1 || first.Activities[0].UID != alice || first.Activities[0].Text != manual.Text ||
		first.Activities[0].Linked || first.Activities[0].Expires-first.Activities[0].Updated != 3600000 {
		t.Fatal("unexpected activity side effect")
	}
	if len(call(bob, "sync", Request{}, nil).(*Snapshot).Activities) != 0 {
		t.Fatal("background activity leaked")
	}
	call(bob, "activity", Request{Enable: &off, Nonce: manual.Nonce}, nil)
	if len(view(bob).Activities) != 1 {
		t.Fatal("cross-user stop")
	}
	call(alice, "block", Request{Target: bob, Enable: &on}, nil)
	if len(view(bob).Activities) != 0 || len(view(eve).Activities) != 1 {
		t.Fatal("outgoing block")
	}
	call(alice, "block", Request{Target: bob, Enable: &off}, nil)
	call(bob, "block", Request{Target: alice, Enable: &on}, nil)
	if len(view(bob).Activities) != 0 {
		t.Fatal("incoming block")
	}
	call(bob, "block", Request{Target: alice, Enable: &off}, nil)
	linked := Request{Enable: &on, Agent: "Claude Code", Nonce: "linked-1234567890"}
	call(alice, "activity", linked, nil)
	call(alice, "activity", Request{Enable: &off, Nonce: manual.Nonce}, nil)
	v := view(bob)
	if len(v.Activities) != 1 || !v.Activities[0].Linked || v.Activities[0].Agent != linked.Agent {
		t.Fatal("old stop removed replacement")
	}
	setExpiry := func(stamp int64) {
		t.Helper()
		if _, err := s.db.Exec("UPDATE activities SET expires=? WHERE uid=?", stamp, alice); err != nil {
			t.Fatal(err)
		}
	}
	soon := v.ServerTime + 20000
	setExpiry(soon)
	call(bob, "sync", Request{ActivityPulse: linked.Nonce}, nil)
	if view(alice).Activities[0].Expires != soon {
		t.Fatal("other user's pulse renewed status")
	}
	pulse := Request{ActivityPulse: linked.Nonce}
	self := call(alice, "sync", pulse, nil).(*Snapshot)
	if self.Activities[0].Expires != self.ServerTime+activityLease {
		t.Fatal("missing renewal")
	}
	setExpiry(1)
	if len(call(alice, "sync", pulse, nil).(*Snapshot).Activities) != 0 || len(view(bob).Activities) != 0 {
		t.Fatal("revived expired activity")
	}
	call(alice, "activity", manual, nil)
	call(alice, "activity", Request{Enable: &off, Nonce: manual.Nonce}, nil)
	if len(view(bob).Activities) != 0 {
		t.Fatal("manual stop failed")
	}
	// Expired automatic rows cannot be revived by an in-place title update.
	auto := Request{Enable: &on, Agent: "Codex", Text: "Draft title", Nonce: "auto-expiry-12345", Automatic: true}
	call(alice, "activity", auto, nil)
	setExpiry(1)
	call(alice, "activity", Request{Enable: &on, Nonce: auto.Nonce, Automatic: true, Update: true, Text: "Late title"}, nil)
	if len(view(bob).Activities) != 0 {
		t.Fatal("automatic update revived expired activity")
	}
	call(alice, "activity", manual, nil)
	call(eve, "mute", Request{Target: alice, Enable: &on}, nil)
	call(alice, "activity", manual, Muted)
	call(eve, "mute", Request{Target: alice, Enable: &off}, nil)
	if len(view(bob).Activities) != 0 {
		t.Fatal("muted status reappeared")
	}
}
