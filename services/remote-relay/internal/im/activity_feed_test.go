package im

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func TestActivityFeed(t *testing.T) {
	s, err := Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := context.Background()
	me := Principal{UID: alice}
	call := func(action string, q Request) any {
		t.Helper()
		q.UID = alice
		result, err := s.Do(ctx, me, action, q)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	if _, err := s.Do(ctx, me, "activityFeed", Request{UID: alice}); err != NotJoined {
		t.Fatal("missing opt-in")
	}
	call("join", Request{Room: "lobby"})
	now := time.Now().UnixMilli()
	user := func(i int) string { return fmt.Sprintf("%012X", i) }
	exec := func(sql string, params ...any) {
		t.Helper()
		if _, err := s.db.Exec(sql, params...); err != nil {
			t.Fatal(err)
		}
	}
	// The timestamps deliberately tie, including at every page boundary.
	for i := 1; i <= 129; i++ {
		id := user(i)
		exec("INSERT INTO members(uid,seen) VALUES(?,?)", id, now)
		agent := []string{"Codex", "Claude Code", ""}[i%3]
		exec("INSERT INTO activities VALUES(?,?,?,?,0,?,?)", id, "nonce-"+id, agent, fmt.Sprintf("Photo %d%%", i), now, now+600000)
	}
	exec("INSERT INTO blocks VALUES (?,?),(?,?)", alice, user(1), user(2), alice)
	exec("UPDATE activities SET expires=1 WHERE uid=?", user(3))
	exec("UPDATE members SET muted_until=? WHERE uid=?", now+100000, user(4))
	snap := call("sync", Request{Room: "lobby"}).(*Snapshot)
	if snap.ActivityTotal == nil || *snap.ActivityTotal != 125 || len(snap.Activities) > 30 || snap.Activities[0].UID != user(5) {
		t.Fatal("summary is capped or includes hidden activity")
	}
	if len(snap.ActivityAgents) != 0 {
		t.Fatal("unexpected distribution in collapsed lobby")
	}
	live := call("sync", Request{Room: "lobby", ActivityStats: true}).(*Snapshot)
	if *live.ActivityTotal != 125 || len(live.ActivityAgents) != 3 {
		t.Fatal("drawer and summary counts differ")
	}
	page := call("activityFeed", Request{}).(*ActivityPage)
	if len(page.Activities) != 20 || len(page.People) != 20 || page.Total != 125 || page.Next == nil || len(page.Agents) != 3 || page.Latest != "nonce-"+user(5) {
		t.Fatal("bad first page")
	}
	sum := 0
	for _, stat := range page.Agents {
		sum += stat.Count
	}
	if sum != 125 {
		t.Fatal("agent counts must include only visible users")
	}
	// Insert at the front after the first page. The rest of the list remains stable.
	on := true
	call("activity", Request{Enable: &on, Nonce: "fresh-12345678901234", Text: "new", Minutes: 60})
	n := 5
	for {
		for _, a := range page.Activities {
			if a.UID != user(n) || page.People[a.UID] == nil {
				t.Fatalf("gap or duplicate at %d: %s", n, a.UID)
			}
			n++
		}
		if page.Next == nil {
			break
		}
		page = call("activityFeed", Request{ActivityCursor: page.Next}).(*ActivityPage)
	}
	if n != 130 {
		t.Fatal("last page missing")
	}
	codex := "Codex"
	page = call("activityFeed", Request{ActivityAgent: &codex, Search: "pHoTo 120%"}).(*ActivityPage)
	if len(page.Activities) != 1 || page.Activities[0].UID != user(120) {
		t.Fatal("literal keyword beyond first page")
	}
	empty := ""
	page = call("activityFeed", Request{ActivityAgent: &empty, Search: user(122)}).(*ActivityPage)
	if len(page.Activities) != 1 || page.Activities[0].Agent != "" {
		t.Fatal("hidden agent filter")
	}
	page = call("activityFeed", Request{Search: "nickname", NicknameMatches: []string{user(1), user(2), user(3), user(4)}}).(*ActivityPage)
	if len(page.Activities) > 0 {
		t.Fatal("hidden names leaked")
	}
	snap = call("sync", Request{Room: "lobby", Search: "invalid", ActivityWatch: []string{user(129), user(2)}}).(*Snapshot)
	if len(snap.Activities) != 6 || snap.Activities[5].UID != user(129) {
		t.Fatal("watch must only include visible activities")
	}
	if _, err = s.Do(ctx, me, "activityFeed", Request{UID: alice, ActivityCursor: &ActivityCursor{Updated: now, UID: "bad"}}); err != Invalid {
		t.Fatal("invalid cursor accepted")
	}
}
