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

type Service struct {
	db              *store.DB
	readDB          *sql.DB
	media           MediaStore
	isMemory        bool
	maxImagesPerDay int
	maxMediaBytes   int64
}

const (
	defaultMaxImagesPerDay       = 20
	defaultMaxMediaBytes   int64 = 2 << 30
	maxStoredPhotoBytes          = 512 * 1024
	maxInputPhotoBytes           = 1024 * 1024
)

// SetMediaLimits overrides the default per-user 24h image quota and total media byte cap.
// Non-positive values leave the corresponding limit unchanged.
func (s *Service) SetMediaLimits(maxImagesPerDay int, maxMediaBytes int64) {
	if maxImagesPerDay > 0 {
		s.maxImagesPerDay = maxImagesPerDay
	}
	if maxMediaBytes > 0 {
		s.maxMediaBytes = maxMediaBytes
	}
}

func Open(path string) (*Service, error) {
	isMemory := path == ":memory:" || strings.HasPrefix(path, "file::memory:") || strings.Contains(path, "mode=memory")
	db, err := store.Open(path)
	if err != nil {
		return nil, err
	}
	if !isMemory {
		var pages int
		_ = db.QueryRow("PRAGMA page_count").Scan(&pages)
		if pages == 0 {
			_, _ = db.Exec("PRAGMA auto_vacuum = INCREMENTAL;")
		}
	}
	if _, err = db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	if err = migrateSchema(db); err != nil {
		db.Close()
		return nil, err
	}
	var readDB *sql.DB
	var media MediaStore
	if isMemory {
		readDB = db.DB
		media = newMemoryMediaStore()
	} else {
		dsn := path
		if strings.Contains(dsn, "?") {
			dsn += "&_pragma=busy_timeout(5000)&_pragma=query_only(1)"
		} else {
			dsn += "?_pragma=busy_timeout(5000)&_pragma=query_only(1)"
		}
		readDB, err = sql.Open("sqlite", dsn)
		if err != nil {
			db.Close()
			return nil, err
		}
		readDB.SetMaxOpenConns(4)
		readDB.SetMaxIdleConns(4)
		readDB.SetConnMaxLifetime(0)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err = readDB.PingContext(ctx)
		cancel()
		if err != nil {
			_ = readDB.Close()
			db.Close()
			return nil, err
		}
		media = newDiskMediaStore(path + "-media")
	}
	return &Service{
		db:              db,
		readDB:          readDB,
		media:           media,
		isMemory:        isMemory,
		maxImagesPerDay: defaultMaxImagesPerDay,
		maxMediaBytes:   defaultMaxMediaBytes,
	}, nil
}

func tableColumns(db *store.DB, table string) (map[string]bool, error) {
	rows, err := db.Query("PRAGMA table_info(" + table + ")")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			return nil, err
		}
		cols[name] = true
	}
	return cols, rows.Err()
}

// migrateSchema upgrades legacy .im databases across schema revisions while
// keeping erasure triggers aligned with all clearable columns.
func migrateSchema(db *store.DB) error {
	postCols, err := tableColumns(db, "posts")
	if err != nil {
		return err
	}
	hasExcerpt := postCols["excerpt"]
	hasPrompt := postCols["prompt"]
	hasCheckin := postCols["checkin"]
	needTriggerRebuild := false
	if !postCols["picture_key"] {
		if _, err := db.Exec("ALTER TABLE posts ADD COLUMN picture_key TEXT NOT NULL DEFAULT ''"); err != nil {
			return err
		}
		needTriggerRebuild = true
	}
	if !postCols["picture_bytes"] {
		if _, err := db.Exec("ALTER TABLE posts ADD COLUMN picture_bytes INTEGER NOT NULL DEFAULT 0"); err != nil {
			return err
		}
		needTriggerRebuild = true
	}
	if !postCols["brief"] {
		if _, err := db.Exec("ALTER TABLE posts ADD COLUMN brief TEXT"); err != nil {
			return err
		}
		needTriggerRebuild = true
	}
	if !postCols["session"] {
		if _, err := db.Exec("ALTER TABLE posts ADD COLUMN session TEXT"); err != nil {
			return err
		}
		needTriggerRebuild = true
	}
	if !needTriggerRebuild {
		var trigSQL string
		err := db.QueryRow("SELECT coalesce(sql,'') FROM sqlite_master WHERE type='trigger' AND name='erase_moment'").Scan(&trigSQL)
		if err == nil && (!strings.Contains(trigSQL, "session=NULL") ||
			!strings.Contains(trigSQL, "brief=NULL") ||
			!strings.Contains(trigSQL, "picture_key=''") ||
			!strings.Contains(trigSQL, "picture_bytes=0")) {
			needTriggerRebuild = true
		}
	}
	if needTriggerRebuild {
		clearCols := "text='',picture=NULL,picture_key='',picture_bytes=0,brief=NULL,session=NULL"
		if hasCheckin {
			clearCols += ",checkin=NULL"
		}
		if hasExcerpt {
			clearCols += ",excerpt=NULL"
		}
		if hasPrompt {
			clearCols += ",prompt=''"
		}
		if _, err := db.Exec(`DROP TRIGGER IF EXISTS erase_moment;
DROP TRIGGER IF EXISTS erase_reviewed_moment;
CREATE TRIGGER erase_moment AFTER DELETE ON moments
BEGIN
  UPDATE posts SET ` + clearCols + ` WHERE id=old.post
    AND NOT EXISTS(SELECT 1 FROM reports WHERE post=old.post AND resolved=0);
END;
CREATE TRIGGER erase_reviewed_moment AFTER UPDATE OF resolved ON reports
WHEN new.resolved=1
BEGIN
  UPDATE posts SET ` + clearCols + ` WHERE id=new.post AND room='moments'
    AND NOT EXISTS(SELECT 1 FROM moments WHERE post=new.post)
    AND NOT EXISTS(SELECT 1 FROM reports WHERE post=new.post AND resolved=0);
END;`); err != nil {
			return err
		}
	}

	momentCols, err := tableColumns(db, "moments")
	if err != nil {
		return err
	}
	if !momentCols["kind"] {
		if _, err := db.Exec("ALTER TABLE moments ADD COLUMN kind TEXT NOT NULL DEFAULT ''"); err != nil {
			return err
		}
	}

	likeCols, err := tableColumns(db, "moment_likes")
	if err != nil {
		return err
	}
	if !likeCols["kind"] {
		if _, err := db.Exec("ALTER TABLE moment_likes ADD COLUMN kind TEXT NOT NULL DEFAULT 'fire'"); err != nil {
			return err
		}
	}
	if _, err := db.Exec(`CREATE INDEX IF NOT EXISTS posts_picture_key ON posts(picture_key) WHERE picture_key<>'';
CREATE TABLE IF NOT EXISTS media_quota(
  uid TEXT NOT NULL,
  stamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_quota_uid_stamp ON media_quota(uid, stamp);`); err != nil {
		return err
	}
	return nil
}

func (s *Service) Close() error {
	if !s.isMemory && s.db != nil {
		_, _ = s.db.Exec("PRAGMA incremental_vacuum(64);")
	}
	if s.readDB != nil && s.readDB != s.db.DB {
		_ = s.readDB.Close()
	}
	return s.db.Close()
}

func (s *Service) pruneUnusedMedia(ctx context.Context, keys []string) {
	if len(keys) == 0 || s.media == nil {
		return
	}
	seen := make(map[string]struct{}, len(keys))
	for _, key := range keys {
		if key == "" {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		var inUse bool
		if err := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM posts WHERE picture_key=?)", key).Scan(&inUse); err != nil || inUse {
			continue
		}
		_ = s.media.Delete(ctx, key)
	}
}

type Principal struct {
	UID   string
	Admin bool
}
type BriefItem struct {
	Kind  string `json:"kind,omitempty"`
	Title string `json:"title"`
	Agent string `json:"agent,omitempty"`
}
type BriefAgent struct {
	Name    string `json:"name"`
	Adapter string `json:"adapter,omitempty"`
	Runs    int    `json:"runs"`
}
type BriefShare struct {
	Date          string       `json:"date"`
	Headline      string       `json:"headline"`
	Summary       string       `json:"summary,omitempty"`
	Source        string       `json:"source,omitempty"`
	Runs          int          `json:"runs,omitempty"`
	Conversations int          `json:"conversations,omitempty"`
	Files         int          `json:"files,omitempty"`
	Tokens        int64        `json:"tokens,omitempty"`
	Agents        []BriefAgent `json:"agents,omitempty"`
	Items         []BriefItem  `json:"items"`
}
type SessionTopic struct {
	Title  string `json:"title"`
	Status string `json:"status,omitempty"`
	Turns  int    `json:"turns,omitempty"`
}
type SessionShare struct {
	Title   string         `json:"title"`
	Agent   string         `json:"agent,omitempty"`
	Adapter string         `json:"adapter,omitempty"`
	Model   string         `json:"model,omitempty"`
	Seconds int64          `json:"seconds,omitempty"`
	Tokens  int64          `json:"tokens,omitempty"`
	Turns   int            `json:"turns,omitempty"`
	Files   int            `json:"files,omitempty"`
	Source  string         `json:"source,omitempty"`
	Topics  []SessionTopic `json:"topics"`
}
type Request struct {
	Automatic       bool              `json:"automatic,omitempty"`
	Update          bool              `json:"update,omitempty"`
	Seconds         int64             `json:"seconds,omitempty"`
	ActivityStats   bool              `json:"activityStats,omitempty"`
	ActivityCursor  *ActivityCursor   `json:"activityCursor,omitempty"`
	ActivityWatch   []string          `json:"activityWatch,omitempty"`
	ActivityAgent   *string           `json:"activityAgent,omitempty"`
	NicknameMatches []string          `json:"-"`
	ActivityPulse   string            `json:"activityPulse,omitempty"`
	Agent           string            `json:"agent,omitempty"`
	Minutes         int               `json:"minutes,omitempty"`
	UID             string            `json:"uid"`
	Active          bool              `json:"active,omitempty"`
	Before          int64             `json:"before"`
	Target          string            `json:"target"`
	ID              int64             `json:"id"`
	Text            string            `json:"text"`
	Image           string            `json:"image"`
	Brief           *BriefShare       `json:"brief,omitempty"`
	Session         *SessionShare     `json:"session,omitempty"`
	Kind            string            `json:"kind,omitempty"`
	Sort            string            `json:"sort,omitempty"`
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
	Invalid     Fault = "invalid"
	Denied      Fault = "denied"
	Muted       Fault = "muted"
	Missing     Fault = "missing"
	NotJoined   Fault = "notJoined"
	ImageQuota  Fault = "imageQuota"
	StorageFull Fault = "storageFull"
)

var uidRE = regexp.MustCompile("^[0-9A-F]{12}$")
var nonceRE = regexp.MustCompile("^[a-zA-Z0-9_-]{16,64}$")

func valid(s string, n int) bool {
	return strings.TrimSpace(s) != "" && utf8.RuneCountInString(s) <= n && !strings.ContainsRune(s, 0)
}

func has(ctx context.Context, tx *sql.Tx, query string, args ...any) (bool, error) {
	var ok bool
	err := tx.QueryRowContext(ctx, "SELECT EXISTS("+query+")", args...).Scan(&ok)
	return ok, err
}

// A transaction serializes moderation and moment updates.
func (s *Service) Do(ctx context.Context, user Principal, action string, q Request) (any, error) {
	if q.UID != user.UID || !uidRE.MatchString(user.UID) {
		return nil, Denied
	}
	if q.Before < 0 || q.Reply < 0 || len(q.Avatars) > 500 || len(q.Search) > 96 {
		return nil, Invalid
	}
	if action == "momentImage" || action == "evidence" {
		kind := "moment"
		if action == "evidence" {
			kind = "evidence"
		}
		data, _, _, err := s.ReadImage(ctx, user, kind, q.ID, "")
		if err != nil {
			return nil, err
		}
		return map[string]string{"image": imageURL(data)}, nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	now := time.Now().UnixMilli()
	if action == "join" {
		_, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO members(uid,seen) VALUES(?,?)", user.UID, now)
		if err != nil {
			_ = tx.Rollback()
			return nil, err
		}
	}
	var muted int64
	err = tx.QueryRowContext(ctx, "SELECT muted_until FROM members WHERE uid=?", user.UID).Scan(&muted)
	if errors.Is(err, sql.ErrNoRows) {
		_ = tx.Rollback()
		if action == "sync" {
			return &Snapshot{Joined: false, MomentUnread: new(int)}, nil
		}
		return nil, NotJoined
	}
	if err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	var commitCleanup, rollbackCleanup []string
	result, err := s.run(ctx, tx, user, action, q, now, muted, &commitCleanup, &rollbackCleanup)
	if err != nil {
		_ = tx.Rollback()
		s.pruneUnusedMedia(context.WithoutCancel(ctx), rollbackCleanup)
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		_ = tx.Rollback()
		s.pruneUnusedMedia(context.WithoutCancel(ctx), rollbackCleanup)
		return nil, err
	}
	s.pruneUnusedMedia(context.WithoutCancel(ctx), commitCleanup)
	return result, nil
}

func (s *Service) run(ctx context.Context, tx *sql.Tx, user Principal, action string, q Request, now, muted int64, commitCleanup, rollbackCleanup *[]string) (any, error) {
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
	case "momentFeed", "momentComments", "momentAlerts", "momentRead", "momentPublish", "momentComment", "momentLike", "momentPeek", "momentDelete", "momentReport":
		return s.moments(ctx, tx, user, action, q, now, muted, commitCleanup, rollbackCleanup)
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
	case "block":
		if !uidRE.MatchString(q.Target) || q.Target == uid || q.Enable == nil {
			return nil, Invalid
		}
		if *q.Enable {
			_, err = tx.ExecContext(ctx, "INSERT OR IGNORE INTO blocks(uid,target) SELECT ?,uid FROM members WHERE uid=?", uid, q.Target)
		} else {
			_, err = tx.ExecContext(ctx, "DELETE FROM blocks WHERE uid=? AND target=?", uid, q.Target)
		}
	case "reports", "resolve", "mute":
		if !user.Admin {
			return nil, Denied
		}
		return s.moderate(ctx, tx, uid, action, q, now, commitCleanup)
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
	if err != nil || len(data) > maxInputPhotoBytes {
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
	for _, quality := range []int{80, 68, 55} {
		var out bytes.Buffer
		if err = jpeg.Encode(&out, img, &jpeg.Options{Quality: quality}); err != nil {
			return nil, Invalid
		}
		if out.Len() <= maxStoredPhotoBytes {
			return out.Bytes(), nil
		}
	}
	return nil, Invalid
}

var dateRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func encodeBrief(b *BriefShare) (any, error) {
	if b == nil {
		return nil, nil
	}
	if !dateRE.MatchString(b.Date) {
		return nil, Invalid
	}
	if _, err := time.Parse("2006-01-02", b.Date); err != nil {
		return nil, Invalid
	}
	headline := strings.TrimSpace(b.Headline)
	if !valid(headline, 120) || strings.ContainsAny(headline, "\r\n\t") {
		return nil, Invalid
	}
	summary := strings.TrimSpace(b.Summary)
	if summary != "" && !valid(summary, 300) {
		return nil, Invalid
	}
	if b.Source != "" && b.Source != "llm" && b.Source != "rule" {
		return nil, Invalid
	}
	if b.Runs < 0 || b.Runs > 10000 ||
		b.Conversations < 0 || b.Conversations > 1000 ||
		b.Files < 0 || b.Files > 10000 ||
		b.Tokens < 0 || b.Tokens > 100_000_000_000 ||
		len(b.Agents) > 6 ||
		len(b.Items) < 1 || len(b.Items) > 15 {
		return nil, Invalid
	}
	sanitized := BriefShare{
		Date:          b.Date,
		Headline:      headline,
		Summary:       summary,
		Source:        b.Source,
		Runs:          b.Runs,
		Conversations: b.Conversations,
		Files:         b.Files,
		Tokens:        b.Tokens,
	}
	if len(b.Agents) > 0 {
		sanitized.Agents = make([]BriefAgent, 0, len(b.Agents))
		for _, a := range b.Agents {
			name := strings.TrimSpace(a.Name)
			adapter := strings.TrimSpace(a.Adapter)
			if !valid(name, 40) || strings.ContainsAny(name, "\r\n\t") ||
				(adapter != "" && (!valid(adapter, 40) || strings.ContainsAny(adapter, "\r\n\t"))) ||
				a.Runs < 1 || a.Runs > 10000 {
				return nil, Invalid
			}
			sanitized.Agents = append(sanitized.Agents, BriefAgent{Name: name, Adapter: adapter, Runs: a.Runs})
		}
	}
	sanitized.Items = make([]BriefItem, 0, len(b.Items))
	for _, it := range b.Items {
		title := strings.TrimSpace(it.Title)
		agent := strings.TrimSpace(it.Agent)
		if !valid(title, 120) || strings.ContainsAny(title, "\r\n\t") ||
			(it.Kind != "" && it.Kind != "done" && it.Kind != "progress" && it.Kind != "blocked") ||
			(agent != "" && (!valid(agent, 40) || strings.ContainsAny(agent, "\r\n\t"))) {
			return nil, Invalid
		}
		sanitized.Items = append(sanitized.Items, BriefItem{Kind: it.Kind, Title: title, Agent: agent})
	}
	raw, _ := json.Marshal(sanitized)
	return string(raw), nil
}

func encodeSession(s *SessionShare) (any, error) {
	if s == nil {
		return nil, nil
	}
	title := strings.TrimSpace(s.Title)
	if !valid(title, 120) || strings.ContainsAny(title, "\r\n\t") {
		return nil, Invalid
	}
	agent := strings.TrimSpace(s.Agent)
	if agent != "" && (!valid(agent, 40) || strings.ContainsAny(agent, "\r\n\t")) {
		return nil, Invalid
	}
	adapter := strings.TrimSpace(s.Adapter)
	if adapter != "" && (!valid(adapter, 40) || strings.ContainsAny(adapter, "\r\n\t")) {
		return nil, Invalid
	}
	model := strings.TrimSpace(s.Model)
	if model != "" && (!valid(model, 80) || strings.ContainsAny(model, "\r\n\t")) {
		return nil, Invalid
	}
	if s.Seconds < 0 || s.Seconds > 31536000 ||
		s.Tokens < 0 || s.Tokens > 100_000_000_000 ||
		s.Turns < 0 || s.Turns > 10000 ||
		s.Files < 0 || s.Files > 10000 {
		return nil, Invalid
	}
	if s.Source != "" && s.Source != "llm" && s.Source != "rule" {
		return nil, Invalid
	}
	if len(s.Topics) < 1 || len(s.Topics) > 20 {
		return nil, Invalid
	}
	topics := make([]SessionTopic, 0, len(s.Topics))
	for _, t := range s.Topics {
		tt := strings.TrimSpace(t.Title)
		if !valid(tt, 120) || strings.ContainsAny(tt, "\r\n\t") {
			return nil, Invalid
		}
		if t.Status != "" && t.Status != "done" && t.Status != "open" && t.Status != "blocked" && t.Status != "abandoned" {
			return nil, Invalid
		}
		if t.Turns < 0 || t.Turns > 1000 {
			return nil, Invalid
		}
		topics = append(topics, SessionTopic{
			Title:  tt,
			Status: t.Status,
			Turns:  t.Turns,
		})
	}
	sanitized := SessionShare{
		Title:   title,
		Agent:   agent,
		Adapter: adapter,
		Model:   model,
		Seconds: s.Seconds,
		Tokens:  s.Tokens,
		Turns:   s.Turns,
		Files:   s.Files,
		Source:  s.Source,
		Topics:  topics,
	}
	b, _ := json.Marshal(sanitized)
	return string(b), nil
}
