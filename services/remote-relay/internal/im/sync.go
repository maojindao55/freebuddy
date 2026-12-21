package im

import (
	"context"
	"database/sql"
	"encoding/json"
)

type Person struct {
	UID     string   `json:"uid"`
	Name    string   `json:"name"`
	Bio     string   `json:"bio"`
	Agents  []string `json:"agents"`
	Online  bool     `json:"online"`
	Muted   bool     `json:"muted"`
	Avatar  string   `json:"avatar,omitempty"`
	Version string   `json:"version"`
}

type Message struct {
	ID      int64         `json:"id"`
	Sender  string        `json:"sender"`
	Text    string        `json:"text"`
	Stamp   int64         `json:"stamp"`
	Picture bool          `json:"picture"`
	Brief   *BriefShare   `json:"brief,omitempty"`
	Session *SessionShare `json:"session,omitempty"`
}
type Snapshot struct {
	MomentUnread   *int               `json:"momentUnread,omitempty"`
	MomentLatest   int64              `json:"momentLatest,omitempty"`
	ActivityAgents []AgentCount       `json:"activityAgents,omitempty"`
	ActivityTotal  *int               `json:"activityTotal,omitempty"`
	Activities     []Activity         `json:"activities"`
	ServerTime     int64              `json:"serverTime"`
	Joined         bool               `json:"joined"`
	Admin          bool               `json:"admin"`
	MutedUntil     int64              `json:"mutedUntil"`
	People         map[string]*Person `json:"people"`
	Blocked        []string           `json:"blocked"`
}

func snapshot(ctx context.Context, tx *sql.Tx, user Principal, q Request, now, muted int64) (*Snapshot, error) {
	uid := user.UID
	out := &Snapshot{ServerTime: now, Activities: []Activity{}, Joined: true, Admin: user.Admin, MutedUntil: muted, Blocked: []string{}, People: map[string]*Person{}}
	unread, err := momentUnread(ctx, tx, uid)
	if err != nil {
		return nil, err
	}
	out.MomentUnread = &unread
	latest, err := momentLatest(ctx, tx, uid)
	if err != nil {
		return nil, err
	}
	out.MomentLatest = latest
	wanted := map[string]bool{uid: true}
	rows, err := tx.QueryContext(ctx, "SELECT target FROM blocks WHERE uid=?", uid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		wanted[id] = true
		out.Blocked = append(out.Blocked, id)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if err := out.loadActivities(ctx, tx, uid, q, wanted, now); err != nil {
		return nil, err
	}
	if err := loadPeople(ctx, tx, wanted, out.People, now); err != nil {
		return nil, err
	}
	return out, nil
}

func loadPeople(ctx context.Context, tx *sql.Tx, wanted map[string]bool, people map[string]*Person, now int64) error {
	since := now - 45000
	// Resolve a whole page at once. The number of queries per poll must not
	// grow with the number of visible profiles.
	idsJSON, err := json.Marshal(wanted)
	if err != nil {
		return err
	}
	members, err := tx.QueryContext(ctx, `SELECT uid,bio,agents,seen>=?,muted_until>?
		FROM members WHERE uid IN (SELECT key FROM json_each(?))`, since, now, string(idsJSON))
	if err != nil {
		return err
	}
	defer members.Close()
	for members.Next() {
		var tags string
		p := new(Person)
		if err := members.Scan(&p.UID, &p.Bio, &tags, &p.Online, &p.Muted); err != nil {
			return err
		}
		if err := json.Unmarshal([]byte(tags), &p.Agents); err != nil {
			return err
		}
		people[p.UID] = p
	}
	if err := members.Err(); err != nil {
		return err
	}
	if len(people) != len(wanted) {
		return Missing
	}
	return nil
}

type Report struct {
	ID      int64         `json:"id"`
	Reason  string        `json:"reason"`
	Sender  string        `json:"sender"`
	Text    string        `json:"text"`
	Picture bool          `json:"picture"`
	Brief   *BriefShare   `json:"brief,omitempty"`
	Session *SessionShare `json:"session,omitempty"`
	Muted   bool          `json:"muted"`
}

func (s *Service) moderate(ctx context.Context, tx *sql.Tx, uid, action string, q Request, now int64, commitCleanup *[]string) (any, error) {
	switch action {
	case "reports":
		rows, err := tx.QueryContext(ctx, `SELECT r.id,r.reason,p.sender,p.text,(p.picture_key<>'' OR p.picture IS NOT NULL),coalesce(p.brief,''),coalesce(p.session,''),m.muted_until>?
    FROM reports r JOIN posts p ON p.id=r.post JOIN members m ON m.uid=p.sender WHERE r.resolved=0 ORDER BY r.id LIMIT 50`, now)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		list := []Report{}
		for rows.Next() {
			var r Report
			var rawBrief, rawSession string
			if err = rows.Scan(&r.ID, &r.Reason, &r.Sender, &r.Text, &r.Picture, &rawBrief, &rawSession, &r.Muted); err != nil {
				return nil, err
			}
			if rawBrief != "" {
				if err = json.Unmarshal([]byte(rawBrief), &r.Brief); err != nil {
					return nil, err
				}
			}
			if rawSession != "" {
				if err = json.Unmarshal([]byte(rawSession), &r.Session); err != nil {
					return nil, err
				}
			}
			list = append(list, r)
		}
		return list, rows.Err()
	case "resolve":
		var picKey string
		_ = tx.QueryRowContext(ctx, `SELECT coalesce(p.picture_key,'') FROM reports r JOIN posts p ON p.id=r.post WHERE r.id=?`, q.ID).Scan(&picKey)
		_, err := tx.ExecContext(ctx, "UPDATE reports SET resolved=1 WHERE id=?", q.ID)
		if err == nil && picKey != "" {
			*commitCleanup = append(*commitCleanup, picKey)
		}
		return struct{}{}, err
	case "mute":
		if q.Enable == nil || q.Target == uid || !uidRE.MatchString(q.Target) {
			return nil, Invalid
		}
		var until int64
		if *q.Enable {
			until = now + 86400000
		}
		res, err := tx.ExecContext(ctx, "UPDATE members SET muted_until=? WHERE uid=?", until, q.Target)
		if err != nil {
			return nil, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil, Missing
		}
		if *q.Enable {
			if _, err := tx.ExecContext(ctx, "DELETE FROM activities WHERE uid=?", q.Target); err != nil {
				return nil, err
			}
		}
		return struct{}{}, nil
	}
	return nil, Invalid
}
