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
		_, err := tx.ExecContext(ctx, "DELETE FROM activities WHERE uid=? AND nonce=?", uid, q.Nonce)
		return err
	}
	if muted > now {
		return Muted
	}
	agent, text := strings.TrimSpace(q.Agent), strings.TrimSpace(q.Text)
	if (agent != "" && !valid(agent, 40)) || (text != "" && !valid(text, 80)) ||
		strings.ContainsAny(agent+text, "\r\n\t") || (agent == "" && text == "") {
		return Invalid
	}
	var duration int64
	switch q.Minutes {
	case 0: // Task-linked. The desktop renews the lease only for the selected run.
		if agent == "" {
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

// Background sync only needs the caller's own publication. Foreground sync
// includes recent activity and cards already in the current page, even if the
// directory was filtered. Blocking in either direction hides the status.
func (s *Snapshot) loadActivities(ctx context.Context, tx *sql.Tx, uid string, active bool, wanted map[string]bool, now int64) error {
	people, err := json.Marshal(wanted)
	if err != nil {
		return err
	}
	rows, err := tx.QueryContext(ctx, `WITH visible AS (
		SELECT a.* FROM activities a JOIN members m ON m.uid=a.uid
		WHERE a.expires>? AND m.muted_until<=? AND (a.uid=? OR ?)
		AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.uid=? AND b.target=a.uid) OR (b.uid=a.uid AND b.target=?))
	)
	SELECT uid,nonce,agent,description,linked,updated,expires FROM visible
	WHERE uid IN (SELECT uid FROM visible ORDER BY updated DESC, uid LIMIT 24)
		OR uid IN (SELECT key FROM json_each(?))
	ORDER BY updated DESC, uid`, now, now, uid, active, uid, uid, string(people))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var a Activity
		if err := rows.Scan(&a.UID, &a.Nonce, &a.Agent, &a.Text, &a.Linked, &a.Updated, &a.Expires); err != nil {
			return err
		}
		s.Activities = append(s.Activities, a)
		wanted[a.UID] = true
	}
	return rows.Err()
}
