package im

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

// The root post owns the thread. A reply points to another comment only for
// attribution: removing that comment must not erase somebody else's words.
type Moment struct {
	Message
	Agent     string         `json:"agent,omitempty"`
	Seconds   int64          `json:"seconds,omitempty"`
	Kind      string         `json:"kind,omitempty"`
	ReplyTo   string         `json:"replyTo,omitempty"`
	Likes     int            `json:"likes"`
	Liked     bool           `json:"liked"`
	Reaction  string         `json:"reaction,omitempty"`
	Reactions map[string]int `json:"reactions,omitempty"`
	Peeks     int            `json:"peeks,omitempty"`
	Count     int            `json:"count"`
	Comments  []Moment       `json:"comments,omitempty"`
}

func validPostKind(s string) bool {
	return s == "" || s == "session" || s == "brief"
}

func normalizeReaction(s string) (string, bool) {
	switch s {
	case "":
		return "fire", true
	case "fire", "peek", "lol":
		return s, true
	default:
		return "", false
	}
}
type MomentAlert struct {
	ID    int64  `json:"id"`
	Root  int64  `json:"root"`
	Actor string `json:"actor"`
	Kind  string `json:"kind"`
	Text  string `json:"text"`
	Stamp int64  `json:"stamp"`
	Seen  bool   `json:"seen"`
}
type MomentPage struct {
	Items  []Moment           `json:"items"`
	Alerts []MomentAlert      `json:"alerts"`
	People map[string]*Person `json:"people"`
	More   bool               `json:"more"`
}

// Apply blocks in both directions before pagination, counts, notifications,
// image fetches and writes. A hidden root makes the entire thread private.
const momentHidden = `WITH hidden(uid) AS (
 SELECT target FROM blocks WHERE uid=? UNION SELECT uid FROM blocks WHERE target=?
) `
const momentVisible = ` p.sender NOT IN hidden AND parent.sender NOT IN hidden `
const momentFrom = ` FROM moments m JOIN posts p ON p.id=m.post
 JOIN posts parent ON parent.id=coalesce(m.root,m.post) `
const eventFrom = ` FROM moment_events e JOIN moments m ON m.post=e.item
 JOIN posts p ON p.id=m.post JOIN posts parent ON parent.id=coalesce(m.root,m.post)
 WHERE e.recipient=? AND e.actor NOT IN hidden AND ` + momentVisible

func momentUnread(ctx context.Context, tx *sql.Tx, uid string) (int, error) {
	var count int
	err := tx.QueryRowContext(ctx, momentHidden+"SELECT count(*)"+eventFrom+" AND e.seen=0", uid, uid, uid).Scan(&count)
	return count, err
}

func momentLatest(ctx context.Context, tx *sql.Tx, uid string) (int64, error) {
	var id int64
	err := tx.QueryRowContext(ctx, momentHidden+
		`SELECT coalesce((SELECT m.post FROM moments m JOIN posts p ON p.id=m.post
		WHERE m.root IS NULL AND p.sender<>? AND p.sender NOT IN hidden
		ORDER BY m.post DESC LIMIT 1), 0)`, uid, uid, uid).Scan(&id)
	return id, err
}

func momentThread(ctx context.Context, tx *sql.Tx, uid string, id int64) (root int64, author string, err error) {
	err = tx.QueryRowContext(ctx, momentHidden+"SELECT coalesce(m.root,m.post),p.sender"+momentFrom+
		" WHERE m.post=? AND "+momentVisible, uid, uid, id).Scan(&root, &author)
	if errors.Is(err, sql.ErrNoRows) {
		err = Missing
	}
	return
}

// ReadImage resolves a moment image or moderator report evidence through the
// read-only SQLite pool and releases the DB connection before disk I/O.
func (s *Service) ReadImage(ctx context.Context, user Principal, kind string, id int64, ifNoneMatch string) (data []byte, etag string, notModified bool, err error) {
	if !uidRE.MatchString(user.UID) {
		return nil, "", false, Denied
	}
	if kind != "moment" && kind != "evidence" {
		return nil, "", false, Invalid
	}
	if id < 0 {
		return nil, "", false, Invalid
	}
	var joined bool
	if err := s.readDB.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM members WHERE uid=?)", user.UID).Scan(&joined); err != nil {
		return nil, "", false, err
	}
	if !joined {
		return nil, "", false, NotJoined
	}
	var key string
	var legacy []byte
	if kind == "evidence" {
		if !user.Admin {
			return nil, "", false, Denied
		}
		err = s.readDB.QueryRowContext(ctx, `SELECT p.picture_key, p.picture FROM posts p JOIN reports r ON r.post=p.id
			WHERE r.id=? AND r.resolved=0 AND (p.picture_key<>'' OR p.picture IS NOT NULL)`, id).Scan(&key, &legacy)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, "", false, Missing
		}
		if err != nil {
			return nil, "", false, err
		}
	} else {
		var root int64
		err = s.readDB.QueryRowContext(ctx, momentHidden+`SELECT coalesce(m.root,m.post), p.picture_key, p.picture`+momentFrom+
			` WHERE m.post=? AND `+momentVisible, user.UID, user.UID, id).Scan(&root, &key, &legacy)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, "", false, Missing
		}
		if err != nil {
			return nil, "", false, err
		}
		if root != id {
			return nil, "", false, Invalid
		}
		if key == "" && len(legacy) == 0 {
			return nil, "", false, Missing
		}
	}
	if key != "" {
		etag = "\"" + key + "\""
		if ifNoneMatch != "" && etagMatches(ifNoneMatch, etag) {
			return nil, etag, true, nil
		}
		data, err = s.media.Get(ctx, key)
		if err != nil {
			return nil, "", false, err
		}
		return data, etag, false, nil
	}
	etag = "\"" + mediaKey(legacy) + "\""
	if ifNoneMatch != "" && etagMatches(ifNoneMatch, etag) {
		return nil, etag, true, nil
	}
	return legacy, etag, false, nil
}

func (s *Service) moments(ctx context.Context, tx *sql.Tx, user Principal, action string, q Request, now, muted int64, commitCleanup, rollbackCleanup *[]string) (any, error) {
	uid := user.UID
	if q.ID < 0 || (q.Target != "" && !uidRE.MatchString(q.Target)) {
		return nil, Invalid
	}
	if muted > now && (action == "momentPublish" || action == "momentComment" || (action == "momentLike" && q.Enable != nil && *q.Enable)) {
		return nil, Muted
	}
	switch action {
	case "momentFeed", "momentAlerts":
		return momentPage(ctx, tx, uid, action, q, now)
	case "momentRead":
		_, err := tx.ExecContext(ctx, "UPDATE moment_events SET seen=1 WHERE recipient=? AND seen=0 AND id<=?", uid, q.ID)
		return struct{}{}, err
	case "momentDelete":
		var picKey string
		_ = tx.QueryRowContext(ctx, `SELECT coalesce(p.picture_key,'') FROM moments m JOIN posts p ON p.id=m.post
			WHERE m.post=? AND (p.sender=? OR ?)`, q.ID, uid, user.Admin).Scan(&picKey)
		res, err := tx.ExecContext(ctx, `DELETE FROM moments WHERE post=? AND EXISTS(
      SELECT 1 FROM posts WHERE id=moments.post AND (sender=? OR ?))`, q.ID, uid, user.Admin)
		if err != nil {
			return nil, err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return nil, Missing
		}
		if picKey != "" {
			*commitCleanup = append(*commitCleanup, picKey)
		}
		return struct{}{}, nil
	case "momentPublish":
		if q.ID != 0 || q.Reply != 0 {
			return nil, Invalid
		}
		return s.saveMoment(ctx, tx, uid, q, now, "", rollbackCleanup)
	}
	root, author, err := momentThread(ctx, tx, uid, q.ID)
	if err != nil {
		return nil, err
	}
	if action == "momentReport" {
		if author == uid || !valid(q.Text, 300) {
			return nil, Invalid
		}
		_, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO reports(reporter,post,reason,stamp) VALUES (?,?,?,?)", uid, q.ID, q.Text, now)
		return struct{}{}, err
	}
	if root != q.ID {
		return nil, Invalid
	}
	switch action {
	case "momentComments":
		return momentPage(ctx, tx, uid, action, q, now)
	case "momentComment":
		return s.saveMoment(ctx, tx, uid, q, now, author, rollbackCleanup)
	case "momentPeek":
		if author != uid {
			if _, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO moment_peeks(root,actor) VALUES(?,?)", root, uid); err != nil {
				return nil, err
			}
		}
		var peeks int
		err = tx.QueryRowContext(ctx, momentHidden+"SELECT count(*) FROM moment_peeks WHERE root=? AND actor NOT IN hidden", uid, uid, root).Scan(&peeks)
		if err != nil {
			return nil, err
		}
		return map[string]int{"peeks": peeks}, nil
	case "momentLike":
		if q.Enable == nil {
			return nil, Invalid
		}
		kind, ok := normalizeReaction(q.Kind)
		if !ok {
			return nil, Invalid
		}
		if *q.Enable {
			_, err = tx.ExecContext(ctx, `INSERT INTO moment_likes(root,actor,kind) VALUES(?,?,?)
				ON CONFLICT(root,actor) DO UPDATE SET kind=excluded.kind`, root, uid, kind)
			if err == nil && author != "" && author != uid {
				_, err = tx.ExecContext(ctx, `INSERT INTO moment_events(recipient,actor,item,kind,stamp,seen) VALUES(?,?,?,?,?,0)
					ON CONFLICT(recipient,actor,item) DO UPDATE SET kind=excluded.kind, stamp=excluded.stamp, seen=0
					WHERE moment_events.kind<>excluded.kind`, author, uid, root, kind, now)
			}
		} else {
			_, err = tx.ExecContext(ctx, "DELETE FROM moment_likes WHERE root=? AND actor=?", root, uid)
			if err == nil {
				_, err = tx.ExecContext(ctx, "DELETE FROM moment_events WHERE actor=? AND item=? AND kind IN ('like','fire','peek','lol')", uid, root)
			}
		}
		return struct{}{}, err
	}
	return nil, Invalid
}

func notifyMoment(ctx context.Context, tx *sql.Tx, to, from string, item int64, kind string, now int64) error {
	if to == "" || to == from {
		return nil
	}
	_, err := tx.ExecContext(ctx, "INSERT OR IGNORE INTO moment_events(recipient,actor,item,kind,stamp) VALUES(?,?,?,?,?)", to, from, item, kind, now)
	return err
}

func (s *Service) saveMoment(ctx context.Context, tx *sql.Tx, uid string, q Request, now int64, owner string, rollbackCleanup *[]string) (any, error) {
	if !nonceRE.MatchString(q.Nonce) {
		return nil, Invalid
	}
	var id, root int64
	// A retry after a lost response must never create a second entry or revive a deletion.
	err := tx.QueryRowContext(ctx, `SELECT p.id,CASE WHEN m.post IS NULL THEN -1 ELSE coalesce(m.root,0) END
   FROM posts p LEFT JOIN moments m ON m.post=p.id WHERE p.sender=? AND p.nonce=?`, uid, q.Nonce).Scan(&id, &root)
	if err == nil {
		if root != q.ID {
			return nil, Invalid
		}
		return map[string]int64{"id": id}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	text, agent := strings.TrimSpace(q.Text), strings.TrimSpace(q.Agent)
	var target string
	var picKey string
	var picBytes int
	var brief, session any
	if q.ID != 0 {
		if !valid(text, 1000) || q.Image != "" || q.Brief != nil || q.Session != nil || q.Kind != "" || agent != "" || q.Seconds != 0 {
			return nil, Invalid
		}
		if q.Reply != 0 {
			parent, sender, e := momentThread(ctx, tx, uid, q.Reply)
			if e != nil {
				return nil, e
			}
			if parent != q.ID || q.Reply == q.ID {
				return nil, Invalid
			}
			target = sender
		}
	} else {
		if !validPostKind(q.Kind) ||
			(text == "" && q.Image == "" && q.Brief == nil && q.Session == nil) || (text != "" && !valid(text, 2000)) ||
			(agent != "" && (!valid(agent, 40) || strings.ContainsAny(agent, "\r\n\t"))) || q.Seconds < 0 || q.Seconds > 31536000 {
			return nil, Invalid
		}
		if q.Image != "" {
			picture, err := photo(q.Image)
			if err != nil {
				return nil, err
			}
			if s.maxImagesPerDay > 0 {
				if _, err := tx.ExecContext(ctx, "DELETE FROM media_quota WHERE uid=? AND stamp<?", uid, now-24*3600*1000); err != nil {
					return nil, err
				}
				var count int
				if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM media_quota WHERE uid=?", uid).Scan(&count); err != nil {
					return nil, err
				}
				if count >= s.maxImagesPerDay {
					return nil, ImageQuota
				}
			}
			picKey = mediaKey(picture)
			picBytes = len(picture)
			if s.maxMediaBytes > 0 {
				var alreadyStored bool
				if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM posts WHERE picture_key=?)", picKey).Scan(&alreadyStored); err != nil {
					return nil, err
				}
				if !alreadyStored {
					var usedBytes int64
					if err := tx.QueryRowContext(ctx, `SELECT coalesce(sum(bytes), 0)
						FROM (SELECT max(picture_bytes) AS bytes FROM posts WHERE picture_key<>'' GROUP BY picture_key)`).Scan(&usedBytes); err != nil {
						return nil, err
					}
					if usedBytes+int64(picBytes) > s.maxMediaBytes {
						return nil, StorageFull
					}
				}
			}
			if err := s.media.Put(ctx, picKey, picture); err != nil {
				return nil, err
			}
			*rollbackCleanup = append(*rollbackCleanup, picKey)
		}
		brief, err = encodeBrief(q.Brief)
		if err != nil {
			return nil, err
		}
		session, err = encodeSession(q.Session)
		if err != nil {
			return nil, err
		}
	}
	res, err := tx.ExecContext(ctx, `INSERT INTO posts(room,sender,stamp,nonce,text,picture,picture_key,picture_bytes,brief,session,reply)
 VALUES('moments',?,?,?,?,NULL,?,?,?,?,nullif(?,0))`, uid, now, q.Nonce, text, picKey, picBytes, brief, session, q.Reply)
	if err != nil {
		return nil, err
	}
	if picKey != "" {
		if _, err := tx.ExecContext(ctx, "INSERT INTO media_quota(uid, stamp) VALUES(?, ?)", uid, now); err != nil {
			return nil, err
		}
	}
	id, err = res.LastInsertId()
	if err != nil {
		return nil, err
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO moments(post,root,agent,seconds,kind) VALUES(?,nullif(?,0),?,?,?)", id, q.ID, agent, q.Seconds, q.Kind); err != nil {
		return nil, err
	}
	if err = notifyMoment(ctx, tx, target, uid, id, "reply", now); err != nil {
		return nil, err
	}
	if err = notifyMoment(ctx, tx, owner, uid, id, "comment", now); err != nil {
		return nil, err
	}
	return map[string]int64{"id": id}, nil
}

// Only the newest two comments travel with each post. Full threads and earlier
// notifications use the same exclusive, monotonically increasing ID cursor.
func momentPage(ctx context.Context, tx *sql.Tx, uid, action string, q Request, now int64) (*MomentPage, error) {
	out := &MomentPage{Items: []Moment{}, Alerts: []MomentAlert{}, People: map[string]*Person{}}
	wanted := map[string]bool{}
	const limit = 20
	before := q.Before
	if before == 0 {
		before = 1<<63 - 1
	}
	switch action {
	case "momentAlerts":
		rows, err := tx.QueryContext(ctx, momentHidden+`SELECT e.id,parent.id,e.actor,e.kind,substr(p.text,1,120),e.stamp,e.seen`+
			eventFrom+" AND e.id<? ORDER BY e.id DESC LIMIT ?", uid, uid, uid, before, limit+1)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			if len(out.Alerts) == limit {
				out.More = true
				break
			}
			var a MomentAlert
			if err = rows.Scan(&a.ID, &a.Root, &a.Actor, &a.Kind, &a.Text, &a.Stamp, &a.Seen); err != nil {
				return nil, err
			}
			wanted[a.Actor] = true
			out.Alerts = append(out.Alerts, a)
		}
		if err = rows.Err(); err != nil {
			return nil, err
		}
	case "momentComments":
		list, err := momentComments(ctx, tx, uid, q.ID, before, limit+1)
		if err != nil {
			return nil, err
		}
		if len(list) > limit {
			out.More = true
			list = list[:limit]
		}
		out.Items = list
	case "momentFeed":
		if !validPostKind(q.Kind) || (q.Sort != "" && q.Sort != "hot") {
			return nil, Invalid
		}
		query := momentHidden + `SELECT p.id,p.sender,p.stamp,p.text,(p.picture_key<>'' OR p.picture IS NOT NULL),coalesce(p.brief,''),coalesce(p.session,''),m.agent,m.seconds,m.kind,
    (SELECT count(*) FROM moment_likes WHERE root=p.id AND actor NOT IN hidden) AS likes_cnt,
    coalesce((SELECT kind FROM moment_likes WHERE root=p.id AND actor=?),''),
    (SELECT count(*) FROM moments c JOIN posts b ON b.id=c.post WHERE c.root=p.id AND b.sender NOT IN hidden) AS comments_cnt,
    (SELECT count(*) FROM moment_peeks WHERE root=p.id AND actor NOT IN hidden) AS peeks_cnt` +
			momentFrom + " WHERE m.root IS NULL AND " + momentVisible
		args := []any{uid, uid, uid}
		if q.Sort == "" {
			query += " AND m.post<?"
			args = append(args, before)
		}
		if q.Kind != "" {
			query += " AND m.kind=?"
			args = append(args, q.Kind)
		}
		if q.Target != "" {
			query += " AND p.sender=?"
			args = append(args, q.Target)
		}
		if q.ID != 0 {
			query += " AND m.post=?"
			args = append(args, q.ID)
		}
		if q.Sort == "hot" {
			query += " ORDER BY (likes_cnt*3 + comments_cnt*2 + peeks_cnt) DESC, m.post DESC LIMIT ?"
			args = append(args, limit)
		} else {
			query += " ORDER BY m.post DESC LIMIT ?"
			args = append(args, limit+1)
		}
		rows, err := tx.QueryContext(ctx, query, args...)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			if q.Sort == "" && len(out.Items) == limit {
				out.More = true
				break
			}
			var m Moment
			var raw, rawSession string
			if err = rows.Scan(&m.ID, &m.Sender, &m.Stamp, &m.Text, &m.Picture, &raw, &rawSession, &m.Agent, &m.Seconds, &m.Kind, &m.Likes, &m.Reaction, &m.Count, &m.Peeks); err != nil {
				return nil, err
			}
			m.Liked = m.Reaction != ""
			if raw != "" {
				if err = json.Unmarshal([]byte(raw), &m.Brief); err != nil {
					return nil, err
				}
			}
			if rawSession != "" {
				if err = json.Unmarshal([]byte(rawSession), &m.Session); err != nil {
					return nil, err
				}
			}
			out.Items = append(out.Items, m)
		}
		if err = rows.Err(); err != nil {
			return nil, err
		}
		rows.Close()
		if q.ID != 0 && len(out.Items) == 0 {
			return nil, Missing
		}
		if len(out.Items) > 0 {
			ids := make([]int64, len(out.Items))
			idx := make(map[int64]int, len(out.Items))
			for i, m := range out.Items {
				ids[i] = m.ID
				idx[m.ID] = i
			}
			idsJSON, err := json.Marshal(ids)
			if err != nil {
				return nil, err
			}
			rrows, err := tx.QueryContext(ctx, momentHidden+`SELECT root,kind,count(*) FROM moment_likes
				WHERE root IN (SELECT value FROM json_each(?)) AND actor NOT IN hidden GROUP BY root,kind`, uid, uid, string(idsJSON))
			if err != nil {
				return nil, err
			}
			for rrows.Next() {
				var rootID int64
				var rkind string
				var cnt int
				if err = rrows.Scan(&rootID, &rkind, &cnt); err != nil {
					rrows.Close()
					return nil, err
				}
				i := idx[rootID]
				if out.Items[i].Reactions == nil {
					out.Items[i].Reactions = map[string]int{}
				}
				out.Items[i].Reactions[rkind] = cnt
			}
			if err = rrows.Err(); err != nil {
				rrows.Close()
				return nil, err
			}
			rrows.Close()
		}
		for i, m := range out.Items {
			if m.Count == 0 {
				continue
			}
			comments, e := momentComments(ctx, tx, uid, m.ID, 1<<63-1, 2)
			if e != nil {
				return nil, e
			}
			out.Items[i].Comments = comments
		}
	}
	for _, m := range out.Items {
		wanted[m.Sender] = true
		if m.ReplyTo != "" {
			wanted[m.ReplyTo] = true
		}
		for _, c := range m.Comments {
			wanted[c.Sender] = true
			if c.ReplyTo != "" {
				wanted[c.ReplyTo] = true
			}
		}
	}
	if err := loadPeople(ctx, tx, wanted, out.People, now); err != nil {
		return nil, err
	}
	return out, nil
}

func momentComments(ctx context.Context, tx *sql.Tx, uid string, root, before int64, limit int) ([]Moment, error) {
	rows, err := tx.QueryContext(ctx, momentHidden+`SELECT p.id,p.sender,p.stamp,p.text,coalesce(reply.sender,'')
   FROM moments m JOIN posts p ON p.id=m.post
   LEFT JOIN moments ref ON ref.post=p.reply AND ref.root=m.root
   LEFT JOIN posts reply ON reply.id=ref.post AND reply.sender NOT IN hidden
   WHERE m.root=? AND m.post<? AND p.sender NOT IN hidden ORDER BY m.post DESC LIMIT ?`, uid, uid, root, before, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Moment{}
	for rows.Next() {
		var c Moment
		if err = rows.Scan(&c.ID, &c.Sender, &c.Stamp, &c.Text, &c.ReplyTo); err != nil {
			return nil, err
		}
		list = append(list, c)
	}
	return list, rows.Err()
}
