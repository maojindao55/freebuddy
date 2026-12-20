package im

import (
	"context"
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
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

type Preview struct {
	ID      int64  `json:"id"`
	Sender  string `json:"sender"`
	Text    string `json:"text"`
	Picture bool   `json:"picture"`
	Title   string `json:"title"`
}
type Room struct {
	Peer   string  `json:"peer"`
	Latest Preview `json:"latest"`
	Stamp  int64   `json:"stamp"`
	Unread int     `json:"unread"`
}
type Message struct {
	ID      int64    `json:"id"`
	Sender  string   `json:"sender"`
	Text    string   `json:"text"`
	Stamp   int64    `json:"stamp"`
	Picture bool     `json:"picture"`
	Share   *Excerpt `json:"share,omitempty"`
	Quote   *Preview `json:"quote,omitempty"`
}
type Snapshot struct {
	ActivityAgents []AgentCount       `json:"activityAgents,omitempty"`
	ActivityTotal  *int               `json:"activityTotal,omitempty"`
	Activities     []Activity         `json:"activities"`
	ServerTime     int64              `json:"serverTime"`
	Joined         bool               `json:"joined"`
	Admin          bool               `json:"admin"`
	MutedUntil     int64              `json:"mutedUntil"`
	Online         int                `json:"online"`
	Rooms          []Room             `json:"rooms"`
	People         map[string]*Person `json:"people"`
	Messages       []Message          `json:"messages"`
	Directory      []string           `json:"directory"`
	Blocked        []string           `json:"blocked"`
	More           bool               `json:"more"`
}

func snapshot(ctx context.Context, tx *sql.Tx, user Principal, q Request, now, muted int64) (*Snapshot, error) {
	uid := user.UID
	out := &Snapshot{ServerTime: now, Activities: []Activity{}, Joined: true, Admin: user.Admin, MutedUntil: muted, Rooms: []Room{}, Messages: []Message{}, Directory: []string{}, Blocked: []string{}, People: map[string]*Person{}}
	since := now - 45000
	err := tx.QueryRowContext(ctx, "SELECT count(*) FROM members WHERE seen>=?", since).Scan(&out.Online)
	if err != nil {
		return nil, err
	}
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

	// Do not join the image blob into the room list. Per-room lookups use thread_page.
	rooms, err := tx.QueryContext(ctx, `SELECT i.peer,coalesce(p.id,0),coalesce(p.sender,''),coalesce(p.stamp,0),
   coalesce(substr(p.text,1,100),''),p.picture IS NOT NULL,coalesce(json_extract(p.excerpt,'$.title'),''),
   (SELECT count(*) FROM posts n WHERE n.room=i.room AND n.id>i.through AND n.sender<>i.uid
    AND NOT EXISTS(SELECT 1 FROM blocks b WHERE b.uid=i.uid AND b.target=n.sender)) AS unread
   FROM inbox i LEFT JOIN posts p ON p.id=(SELECT id FROM posts m WHERE m.room=i.room
    AND NOT EXISTS(SELECT 1 FROM blocks b WHERE b.uid=i.uid AND b.target=m.sender) ORDER BY id DESC LIMIT 1)
   WHERE i.uid=? AND NOT EXISTS(SELECT 1 FROM blocks b WHERE b.uid=i.uid AND b.target=i.peer)
   ORDER BY i.peer='lobby' DESC,p.id DESC`, uid)
	if err != nil {
		return nil, err
	}
	defer rooms.Close()
	for rooms.Next() {
		var r Room
		p := &r.Latest
		if err := rooms.Scan(&r.Peer, &p.ID, &p.Sender, &r.Stamp, &p.Text, &p.Picture, &p.Title, &r.Unread); err != nil {
			return nil, err
		}
		if p.Sender != "" {
			wanted[p.Sender] = true
		}
		out.Rooms = append(out.Rooms, r)
		if r.Peer != "lobby" {
			wanted[r.Peer] = true
		}
	}
	if err = rooms.Err(); err != nil {
		return nil, err
	}
	if q.Room != "" {
		key, e := roomKey(uid, q.Room)
		if e != nil {
			return nil, e
		}
		if q.Room != "lobby" {
			if slices.Contains(out.Blocked, q.Room) {
				return nil, Blocked
			}
			wanted[q.Room] = true
		}
		if e = out.history(ctx, tx, uid, key, q.Before, q.After); e != nil {
			return nil, e
		}
		for _, m := range out.Messages {
			wanted[m.Sender] = true
			if m.Quote != nil {
				wanted[m.Quote.Sender] = true
			}
		}
		search := strings.ToUpper(strings.TrimSpace(q.Search))
		ids, err := tx.QueryContext(ctx, `SELECT uid FROM members WHERE uid<>? AND (?='' OR uid=?)
      AND NOT EXISTS(SELECT 1 FROM blocks b WHERE (b.uid=? AND b.target=members.uid) OR (b.uid=members.uid AND b.target=?))
      ORDER BY seen DESC LIMIT 24`, uid, search, search, uid, uid)
		if err != nil {
			return nil, err
		}
		defer ids.Close()
		for ids.Next() {
			var id string
			if err := ids.Scan(&id); err != nil {
				return nil, err
			}
			out.Directory = append(out.Directory, id)
			wanted[id] = true
		}
		if err = ids.Err(); err != nil {
			return nil, err
		}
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
	// grow with the number of direct conversations.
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

const pageSize = 32

func (out *Snapshot) history(ctx context.Context, tx *sql.Tx, uid, key string, before, after int64) error {
	order := "DESC"
	if after > 0 {
		order = "ASC"
	}
	rows, err := tx.QueryContext(ctx, `SELECT p.id,p.sender,p.stamp,p.text,p.picture IS NOT NULL,coalesce(p.excerpt,''),
    coalesce(r.id,0),coalesce(r.sender,''),coalesce(substr(r.text,1,140),''),r.picture IS NOT NULL,coalesce(json_extract(r.excerpt,'$.title'),'')
    FROM posts p LEFT JOIN posts r ON r.id=p.reply AND r.room=p.room
      AND NOT EXISTS(SELECT 1 FROM blocks WHERE uid=? AND target=r.sender)
    WHERE p.room=? AND p.id>? AND (?=0 OR p.id<?)
      AND NOT EXISTS(SELECT 1 FROM blocks WHERE uid=? AND target=p.sender)
    ORDER BY p.id `+order+` LIMIT ?`, uid, key, after, before, before, uid, pageSize+1)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if len(out.Messages) == pageSize {
			out.More = true
			break
		}
		var m Message
		var quote Preview
		var share string
		if err = rows.Scan(&m.ID, &m.Sender, &m.Stamp, &m.Text, &m.Picture, &share, &quote.ID, &quote.Sender, &quote.Text, &quote.Picture, &quote.Title); err != nil {
			return err
		}
		if quote.ID != 0 {
			m.Quote = &quote
		}
		if share != "" {
			if err = json.Unmarshal([]byte(share), &m.Share); err != nil {
				return err
			}
		}
		out.Messages = append(out.Messages, m)
	}
	if after == 0 {
		slices.Reverse(out.Messages)
	}
	return rows.Err()
}

type Report struct {
	ID      int64    `json:"id"`
	Reason  string   `json:"reason"`
	Sender  string   `json:"sender"`
	Text    string   `json:"text"`
	Picture bool     `json:"picture"`
	Share   *Excerpt `json:"share,omitempty"`
	Muted   bool     `json:"muted"`
}

func moderate(ctx context.Context, tx *sql.Tx, uid, action string, q Request, now int64) (any, error) {
	switch action {
	case "reports":
		rows, err := tx.QueryContext(ctx, `SELECT r.id,r.reason,p.sender,p.text,p.picture IS NOT NULL,coalesce(p.excerpt,''),m.muted_until>?
    FROM reports r JOIN posts p ON p.id=r.post JOIN members m ON m.uid=p.sender WHERE r.resolved=0 ORDER BY r.id LIMIT 50`, now)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		list := []Report{}
		for rows.Next() {
			var r Report
			var share string
			if err = rows.Scan(&r.ID, &r.Reason, &r.Sender, &r.Text, &r.Picture, &share, &r.Muted); err != nil {
				return nil, err
			}
			if share != "" {
				if err = json.Unmarshal([]byte(share), &r.Share); err != nil {
					return nil, err
				}
			}
			list = append(list, r)
		}
		return list, rows.Err()
	case "evidence":
		var pic []byte
		err := tx.QueryRowContext(ctx, `SELECT picture FROM posts p JOIN reports r ON r.post=p.id
    WHERE r.id=? AND r.resolved=0 AND p.picture IS NOT NULL`, q.ID).Scan(&pic)
		if err != nil {
			return nil, Missing
		}
		return map[string]string{"image": imageURL(pic)}, nil
	case "resolve":
		_, err := tx.ExecContext(ctx, "UPDATE reports SET resolved=1 WHERE id=?", q.ID)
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
