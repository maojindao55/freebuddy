package im

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"
)

// The nonce identifies one publication, never a conversation, device or task.
// A late stop or heartbeat from one desktop cannot affect a newer publication.
type Activity struct {
	UID     string `json:"uid"`
	Nonce   string `json:"nonce"`
	Agent   string `json:"agent"`
	Text    string `json:"text"`
	Linked  bool   `json:"linked"`
	Updated int64  `json:"updated"`
	Expires int64  `json:"expires"`
}

const activityLease = int64(time.Minute / time.Millisecond)

func updateActivity(ctx context.Context, tx *sql.Tx, uid string, q Request, now, muted int64) error {
	if q.Enable == nil || !nonceRE.MatchString(q.Nonce) {
		return Invalid
	}
	if !*q.Enable {
		if q.Update {
			return Invalid
		}
		_, err := tx.ExecContext(ctx, "DELETE FROM activities WHERE uid=? AND nonce=?", uid, q.Nonce)
		return err
	}
	if muted > now {
		return Muted
	}
	agent, text := strings.TrimSpace(q.Agent), strings.TrimSpace(q.Text)
	if (agent != "" && !valid(agent, 40)) || (text != "" && !valid(text, 80)) ||
		strings.ContainsAny(agent+text, "\r\n\t") || (!q.Automatic && agent == "" && text == "") {
		return Invalid
	}
	if q.Automatic {
		if q.Minutes != 0 {
			return Invalid
		}
		if q.Update {
			_, err := tx.ExecContext(ctx, `UPDATE activities SET description=?
				WHERE uid=? AND nonce=? AND linked=1 AND expires>?`,
				text, uid, q.Nonce, now)
			return err
		}
		// Never override an explicit update or a live status from another computer.
		busy, err := has(ctx, tx, "SELECT 1 FROM activities WHERE uid=? AND expires>? AND nonce<>?", uid, now, q.Nonce)
		if err != nil {
			return err
		}
		if busy {
			return Denied
		}
	} else if q.Update {
		return Invalid
	}
	var duration int64
	switch q.Minutes {
	case 0: // Task-linked. The desktop renews the lease only for the selected run.
		if agent == "" && !q.Automatic {
			return Invalid
		}
		duration = activityLease
	case 30, 60, 240:
		duration = int64(q.Minutes) * activityLease
	default:
		return Invalid
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO activities(uid,nonce,agent,description,linked,updated,expires)
		VALUES (?,?,?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET nonce=excluded.nonce,agent=excluded.agent,
		description=excluded.description,linked=excluded.linked,updated=excluded.updated,expires=excluded.expires
		WHERE activities.nonce<>excluded.nonce`, uid, q.Nonce, agent, text, q.Minutes == 0, now, now+duration)
	return err
}

func pulseActivity(ctx context.Context, tx *sql.Tx, uid, pulse string, now int64) error {
	if _, err := tx.ExecContext(ctx, "DELETE FROM activities WHERE expires<=?", now); err != nil {
		return err
	}
	if pulse == "" {
		return nil
	}
	if !nonceRE.MatchString(pulse) {
		return Invalid
	}
	_, err := tx.ExecContext(ctx, `UPDATE activities SET expires=? WHERE uid=? AND nonce=? AND linked=1
		AND expires<?`, now+activityLease, uid, pulse, now+activityLease-10000)
	return err
}

// The same visibility rules apply to the summary, agent totals, search and pages.
// Filter before limiting so blocked members never consume a slot.
const excludedMembers = `SELECT target FROM blocks WHERE uid=?
	UNION SELECT uid FROM blocks WHERE target=?
	UNION SELECT uid FROM members WHERE muted_until>0 AND muted_until>?`

const visibleActivity = " FROM activities a WHERE a.expires>? AND a.uid NOT IN (" + excludedMembers + ")"

const activityColumns = "SELECT a.uid,a.nonce,a.agent,a.description,a.linked,a.updated,a.expires"
const activityOrder = " ORDER BY a.updated DESC,a.uid ASC"

func readActivities(ctx context.Context, tx *sql.Tx, uid string, now int64, filter string, args ...any) ([]Activity, error) {
	params := append([]any{now, uid, uid, now}, args...)
	rows, err := tx.QueryContext(ctx, activityColumns+visibleActivity+filter, params...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Activity{}
	for rows.Next() {
		var a Activity
		if err := rows.Scan(&a.UID, &a.Nonce, &a.Agent, &a.Text, &a.Linked, &a.Updated, &a.Expires); err != nil {
			return nil, err
		}
		list = append(list, a)
	}
	return list, rows.Err()
}

// Only an open community view needs a global count and recent sample.
// Background sync only renews the owner's status. A drawer can watch the rows
// currently in view, even deep in the list.
func (s *Snapshot) loadActivities(ctx context.Context, tx *sql.Tx, uid string, q Request, wanted map[string]bool, now int64) error {
	if len(q.ActivityWatch) > 64 {
		return Invalid
	}
	ids := []string{uid}
	if q.Active {
		for _, id := range q.ActivityWatch {
			if !uidRE.MatchString(id) {
				return Invalid
			}
			ids = append(ids, id)
		}
		var count int
		if q.ActivityStats {
			var err error
			s.ActivityAgents, count, err = activityCounts(ctx, tx, uid, now)
			if err != nil {
				return err
			}
		} else {
			// pulseActivity has already removed expired rows in this transaction.
			// Count the table and subtract only the caller's exclusions, without
			// scanning every publication on each three-second refresh.
			err := tx.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM activities) -
				(SELECT count(*) FROM activities WHERE uid IN (`+excludedMembers+`))`, uid, uid, now).Scan(&count)
			if err != nil {
				return err
			}
		}
		s.ActivityTotal = &count
		rows, err := readActivities(ctx, tx, uid, now, activityOrder+" LIMIT 5")
		if err != nil {
			return err
		}
		for _, a := range rows {
			ids = append(ids, a.UID)
		}
	}
	raw, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	s.Activities, err = readActivities(ctx, tx, uid, now, " AND a.uid IN (SELECT value FROM json_each(?))"+activityOrder, string(raw))
	if err != nil {
		return err
	}
	for _, a := range s.Activities {
		wanted[a.UID] = true
	}
	return nil
}

const feedSize = 20

type ActivityCursor struct {
	Updated int64  `json:"updated"`
	UID     string `json:"uid"`
}
type AgentCount struct {
	Agent string `json:"agent"`
	Count int    `json:"count"`
}
type ActivityPage struct {
	ServerTime int64              `json:"serverTime"`
	Activities []Activity         `json:"activities"`
	People     map[string]*Person `json:"people"`
	Agents     []AgentCount       `json:"agents,omitempty"`
	Total      int                `json:"total"`
	Latest     string             `json:"latest"`
	Next       *ActivityCursor    `json:"next,omitempty"`
}

func activityCounts(ctx context.Context, tx *sql.Tx, uid string, now int64) ([]AgentCount, int, error) {
	rows, err := tx.QueryContext(ctx, "SELECT a.agent,count(*)"+visibleActivity+" GROUP BY a.agent ORDER BY count(*) DESC,a.agent", now, uid, uid, now)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var stats []AgentCount
	total := 0
	for rows.Next() {
		var stat AgentCount
		if err := rows.Scan(&stat.Agent, &stat.Count); err != nil {
			return nil, 0, err
		}
		stats = append(stats, stat)
		total += stat.Count
	}
	return stats, total, rows.Err()
}

// A stable pair of keys handles identical millisecond timestamps. Newer
// publications never shift a later page or displace rows already being read.
func activityFeed(ctx context.Context, tx *sql.Tx, uid string, q Request, now int64) (*ActivityPage, error) {
	page := &ActivityPage{ServerTime: now, People: map[string]*Person{}}
	var params []any
	filter := ""
	if cursor := q.ActivityCursor; cursor != nil {
		if cursor.Updated <= 0 || !uidRE.MatchString(cursor.UID) {
			return nil, Invalid
		}
		filter += " AND a.updated<=? AND (a.updated<? OR a.uid>?)"
		params = append(params, cursor.Updated, cursor.Updated, cursor.UID)
	} else {
		var err error
		page.Agents, page.Total, err = activityCounts(ctx, tx, uid, now)
		if err != nil {
			return nil, err
		}
		latest, err := readActivities(ctx, tx, uid, now, activityOrder+" LIMIT 1")
		if err != nil {
			return nil, err
		}
		if len(latest) > 0 {
			page.Latest = latest[0].Nonce
		}
	}
	if q.ActivityAgent != nil {
		if *q.ActivityAgent != "" && !valid(*q.ActivityAgent, 40) {
			return nil, Invalid
		}
		filter += " AND a.agent=?"
		params = append(params, *q.ActivityAgent)
	}
	if search := strings.TrimSpace(q.Search); search != "" {
		matches, err := json.Marshal(q.NicknameMatches)
		if err != nil {
			return nil, err
		}
		filter += ` AND (instr(lower(a.description),lower(?)) OR instr(lower(a.agent),lower(?))
			OR instr(a.uid,upper(?)) OR a.uid IN (SELECT value FROM json_each(?)))`
		params = append(params, search, search, search, string(matches))
	}
	list, err := readActivities(ctx, tx, uid, now, filter+activityOrder+" LIMIT ?", append(params, feedSize+1)...)
	if err != nil {
		return nil, err
	}
	if len(list) > feedSize {
		list = list[:feedSize]
		last := list[feedSize-1]
		page.Next = &ActivityCursor{Updated: last.Updated, UID: last.UID}
	}
	page.Activities = list
	wanted := map[string]bool{}
	for _, a := range list {
		wanted[a.UID] = true
	}
	if err := loadPeople(ctx, tx, wanted, page.People, now); err != nil {
		return nil, err
	}
	return page, nil
}
