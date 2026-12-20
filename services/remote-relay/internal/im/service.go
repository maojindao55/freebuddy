// Package im owns the user-published community data. No remote-control messages,
// host IDs or account credentials are accepted by this service.
package im

import (
	"bytes"
	"context"
	"database/sql"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image/jpeg"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

//go:embed schema.sql
var schema string

type Service struct{ db *store.DB }

func Open(path string) (*Service, error) {
	db, err := store.Open(path)
	if err != nil {
		return nil, err
	}
	if _, err = db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	return &Service{db}, nil
}

func (s *Service) Close() error { return s.db.Close() }

type Principal struct {
	UID   string
	Admin bool
}
type Turn struct {
	Role string `json:"role"`
	Text string `json:"text"`
}
type Excerpt struct {
	Title string `json:"title"`
	Agent string `json:"agent"`
	Turns []Turn `json:"turns"`
}
type Request struct {
	ActivityStats   bool              `json:"activityStats,omitempty"`
	ActivityCursor  *ActivityCursor   `json:"activityCursor,omitempty"`
	ActivityWatch   []string          `json:"activityWatch,omitempty"`
	ActivityAgent   *string           `json:"activityAgent,omitempty"`
	NicknameMatches []string          `json:"-"`
	ActivityPulse   string            `json:"activityPulse,omitempty"`
	Agent           string            `json:"agent,omitempty"`
	Minutes         int               `json:"minutes,omitempty"`
	UID             string            `json:"uid"`
	Room            string            `json:"room"`
	Before          int64             `json:"before"`
	After           int64             `json:"after"`
	Target          string            `json:"target"`
	ID              int64             `json:"id"`
	Text            string            `json:"text"`
	Image           string            `json:"image"`
	Share           *Excerpt          `json:"share"`
	Reply           int64             `json:"reply"`
	Nonce           string            `json:"nonce"`
	Bio             string            `json:"bio"`
	Agents          []string          `json:"agents"`
	Enable          *bool             `json:"enable"`
	Search          string            `json:"search"`
	Avatars         map[string]string `json:"avatars"`
}

type Fault string

func (f Fault) Error() string { return string(f) }

const (
	Invalid   Fault = "invalid"
	Denied    Fault = "denied"
	Blocked   Fault = "blocked"
	Muted     Fault = "muted"
	Missing   Fault = "missing"
	NotJoined Fault = "notJoined"
)

var uidRE = regexp.MustCompile("^[0-9A-F]{12}$")
var nonceRE = regexp.MustCompile("^[a-zA-Z0-9_-]{16,64}$")

func valid(s string, n int) bool {
	return strings.TrimSpace(s) != "" && utf8.RuneCountInString(s) <= n && !strings.ContainsRune(s, 0)
}

func roomKey(uid, peer string) (string, error) {
	if peer == "lobby" {
		return peer, nil
	}
	if !uidRE.MatchString(peer) || uid == peer {
		return "", Invalid
	}
	if uid < peer {
		return uid + ":" + peer, nil
	}
	return peer + ":" + uid, nil
}

func has(ctx context.Context, tx *sql.Tx, query string, args ...any) (bool, error) {
	var ok bool
	err := tx.QueryRowContext(ctx, "SELECT EXISTS("+query+")", args...).Scan(&ok)
	return ok, err
}

func allowed(ctx context.Context, tx *sql.Tx, uid, target string) error {
	if !uidRE.MatchString(target) || uid == target {
		return Invalid
	}
	found, err := has(ctx, tx, "SELECT 1 FROM members WHERE uid=?", target)
	if err != nil {
		return err
	}
	if !found {
		return Missing
	}
	blocked, err := has(ctx, tx, "SELECT 1 FROM blocks WHERE (uid=? AND target=?) OR (uid=? AND target=?)", uid, target, target, uid)
	if err != nil {
		return err
	}
	if blocked {
		return Blocked
	}
	return nil
}

// A transaction serializes moderation, message creation and read cursor updates.
func (s *Service) Do(ctx context.Context, user Principal, action string, q Request) (any, error) {
	if q.UID != user.UID || !uidRE.MatchString(user.UID) {
		return nil, Denied
	}
	if q.Before < 0 || q.After < 0 || (q.Before != 0 && q.After != 0) || q.Reply < 0 || len(q.Avatars) > 500 || len(q.Search) > 96 {
		return nil, Invalid
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := time.Now().UnixMilli()
	if action == "join" {
		_, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO members(uid,seen) VALUES(?,?)", user.UID, now)
		if err != nil {
			return nil, err
		}
		_, err = tx.ExecContext(ctx, `INSERT OR IGNORE INTO inbox(uid,peer,room,through)
    SELECT ?,'lobby','lobby',coalesce(max(id),0) FROM posts WHERE room='lobby'`, user.UID)
		if err != nil {
			return nil, err
		}
	}
	var muted int64
	err = tx.QueryRowContext(ctx, "SELECT muted_until FROM members WHERE uid=?", user.UID).Scan(&muted)
	if errors.Is(err, sql.ErrNoRows) {
		if action == "sync" {
			return &Snapshot{Joined: false}, nil
		}
		return nil, NotJoined
	}
	if err != nil {
		return nil, err
	}
	result, err := run(ctx, tx, user, action, q, now, muted)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return result, nil
}

func run(ctx context.Context, tx *sql.Tx, user Principal, action string, q Request, now, muted int64) (any, error) {
	uid := user.UID
	var err error
	switch action {
	case "join", "sync":
		if _, err = tx.ExecContext(ctx, "UPDATE members SET seen=? WHERE uid=? AND seen<?", now, uid, now-10000); err != nil {
			return nil, err
		}
		if err = pulseActivity(ctx, tx, uid, q.ActivityPulse, now); err != nil {
			return nil, err
		}
		return snapshot(ctx, tx, user, q, now, muted)
	case "activityFeed":
		return activityFeed(ctx, tx, uid, q, now)
	case "activity":
		return struct{}{}, updateActivity(ctx, tx, uid, q, now, muted)
	case "profile":
		if muted > now {
			return nil, Muted
		}
		if utf8.RuneCountInString(q.Bio) > 160 || len(q.Agents) > 5 || strings.ContainsRune(q.Bio, 0) {
			return nil, Invalid
		}
		for _, a := range q.Agents {
			if !valid(a, 40) || strings.ContainsAny(a, "\n\r") {
				return nil, Invalid
			}
		}
		if q.Agents == nil {
			q.Agents = []string{}
		}
		tags, _ := json.Marshal(q.Agents)
		_, err = tx.ExecContext(ctx, "UPDATE members SET bio=?,agents=? WHERE uid=?", strings.TrimSpace(q.Bio), string(tags), uid)
	case "send":
		if muted > now {
			return nil, Muted
		}
		return send(ctx, tx, uid, q, now)
	case "read":
		key, e := roomKey(uid, q.Room)
		if e != nil {
			return nil, e
		}
		// Only an actual message in this room may advance this user's cursor.
		_, err = tx.ExecContext(ctx, `UPDATE inbox SET through=max(through,?) WHERE uid=? AND peer=?
    AND EXISTS(SELECT 1 FROM posts WHERE room=? AND id=?)`, q.ID, uid, q.Room, key, q.ID)
	case "block":
		if !uidRE.MatchString(q.Target) || q.Target == uid || q.Enable == nil {
			return nil, Invalid
		}
		if *q.Enable {
			_, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO blocks(uid,target) SELECT ?,uid FROM members WHERE uid=?", uid, q.Target)
		} else {
			_, err = tx.ExecContext(ctx, "DELETE FROM blocks WHERE uid=? AND target=?", uid, q.Target)
		}
	case "image", "report":
		// Never accept a client-supplied sender or arbitrary room identifier as proof of access.
		var author string
		var picture []byte
		err = tx.QueryRowContext(ctx, `SELECT sender,CASE WHEN ?='image' THEN picture END FROM posts p WHERE p.id=?
   AND EXISTS(SELECT 1 FROM inbox i WHERE uid=? AND i.room=p.room)
   AND NOT EXISTS(SELECT 1 FROM blocks WHERE uid=? AND target=p.sender)`, action, q.ID, uid, uid).Scan(&author, &picture)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Missing
		}
		if err != nil {
			return nil, err
		}
		if action == "image" {
			if len(picture) == 0 {
				return nil, Missing
			}
			return map[string]any{"image": imageURL(picture)}, nil
		}
		if author == uid || !valid(q.Text, 300) {
			return nil, Invalid
		}
		_, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO reports(reporter,post,reason,stamp) VALUES (?,?,?,?)", uid, q.ID, q.Text, now)
	case "reports", "resolve", "mute", "evidence":
		if !user.Admin {
			return nil, Denied
		}
		return moderate(ctx, tx, uid, action, q, now)
	default:
		return nil, Invalid
	}
	return struct{}{}, err
}

func imageURL(data []byte) string {
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(data)
}

func photo(raw string) ([]byte, error) {
	const prefix = "data:image/jpeg;base64,"
	if !strings.HasPrefix(raw, prefix) {
		return nil, Invalid
	}
	data, err := base64.StdEncoding.DecodeString(raw[len(prefix):])
	if err != nil || len(data) > 1024*1024 {
		return nil, Invalid
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width > 1920 || cfg.Height > 1920 {
		return nil, Invalid
	}
	img, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, Invalid
	}
	// Strip EXIF (including location), comments and any trailing data.
	var out bytes.Buffer
	if err = jpeg.Encode(&out, img, &jpeg.Options{Quality: 86}); err != nil || out.Len() > 1024*1024 {
		return nil, Invalid
	}
	return out.Bytes(), nil
}

func send(ctx context.Context, tx *sql.Tx, uid string, q Request, now int64) (any, error) {
	key, err := roomKey(uid, q.Room)
	if err != nil {
		return nil, err
	}
	if key != "lobby" {
		if err := allowed(ctx, tx, uid, q.Room); err != nil {
			return nil, err
		}
	}
	if !nonceRE.MatchString(q.Nonce) {
		return nil, Invalid
	}
	var id int64
	var priorRoom string
	err = tx.QueryRowContext(ctx, "SELECT id,room FROM posts WHERE sender=? AND nonce=?", uid, q.Nonce).Scan(&id, &priorRoom)
	if err == nil {
		if priorRoom != key {
			return nil, Invalid
		}
		return map[string]int64{"id": id}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if q.Reply != 0 {
		ok, err := has(ctx, tx, `SELECT 1 FROM posts p WHERE room=? AND id=? AND NOT EXISTS(SELECT 1 FROM blocks WHERE uid=? AND target=p.sender)`, key, q.Reply, uid)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, Invalid
		}
	}
	q.Text = strings.TrimSpace(q.Text)
	if utf8.RuneCountInString(q.Text) > 4000 || strings.ContainsRune(q.Text, 0) {
		return nil, Invalid
	}
	var pic []byte
	var excerpt any
	if q.Image != "" {
		pic, err = photo(q.Image)
		if err != nil {
			return nil, err
		}
	}
	if x := q.Share; x != nil {
		if pic != nil || q.Text != "" || !valid(x.Title, 100) || !valid(x.Agent, 60) || len(x.Turns) < 1 || len(x.Turns) > 30 {
			return nil, Invalid
		}
		total := 0
		for _, turn := range x.Turns {
			if (turn.Role != "user" && turn.Role != "assistant") || !valid(turn.Text, 16000) {
				return nil, Invalid
			}
			total += utf8.RuneCountInString(turn.Text)
		}
		if total > 24000 {
			return nil, Invalid
		}
		b, _ := json.Marshal(x)
		excerpt = string(b)
	}
	if q.Text == "" && excerpt == nil && pic == nil {
		return nil, Invalid
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO posts(room,sender,stamp,nonce,text,picture,excerpt,reply) VALUES (?,?,?,?,?,?,?,nullif(?,0))`, key, uid, now, q.Nonce, q.Text, pic, excerpt, q.Reply)
	if err != nil {
		return nil, err
	}
	id, err = res.LastInsertId()
	if err != nil {
		return nil, err
	}
	if key != "lobby" {
		_, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO inbox(uid,peer,room) VALUES (?,?,?),(?,?,?)", uid, q.Room, key, q.Room, uid, key)
		if err != nil {
			return nil, err
		}
	}
	return map[string]int64{"id": id}, nil
}
