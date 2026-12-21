package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/im"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

// RegisterIM attaches the separate social service before the server starts.
// Only a confirmed desktop session can act for the current UID. A phone pairing
// signature, an admin session or a caller-supplied UID cannot establish identity.
func (s *Server) RegisterIM(social *im.Service) {
	a := desktopAccounts{
		cfg:      s.cfg,
		admins:   s.sessionStore,
		hosts:    s.pairingStore,
		profiles: s.profileStore,
		sessions: store.DesktopSessions{DB: s.db.DB},
	}
	writes := NewIPRateLimiter(40)
	s.mux.HandleFunc("GET /v1/im/media/{kind}/{id}", func(w http.ResponseWriter, r *http.Request) {
		fail := func(status int, code string) {
			w.Header().Set("Cache-Control", "no-store")
			writeJSONAndFlush(w, status, map[string]string{"error": code}, false)
		}
		subject, uid, err := a.sessions.Lookup(r.Context(), a.desktopHash(r), time.Now())
		if err != nil || uid == "" || !auth.SessionMatchesCurrentAdmin(s.cfg, &store.AdminSession{AdminSubject: subject}) {
			fail(http.StatusUnauthorized, "unauthorized")
			return
		}
		kind := r.PathValue("kind")
		if kind != "moment" && kind != "evidence" {
			fail(http.StatusBadRequest, "invalid")
			return
		}
		id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
		if err != nil || id <= 0 {
			fail(http.StatusBadRequest, "invalid")
			return
		}
		admin := auth.ComputeAdminSubject(s.cfg.WeChatAppID, s.cfg.AdminOpenID)
		principal := im.Principal{UID: uid, Admin: admin != "" && subject == admin}
		data, etag, notModified, err := social.ReadImage(r.Context(), principal, kind, id, r.Header.Get("If-None-Match"))
		if err != nil {
			var fault im.Fault
			if errors.As(err, &fault) {
				switch fault {
				case im.Missing:
					fail(http.StatusNotFound, string(fault))
				case im.Denied:
					fail(http.StatusForbidden, string(fault))
				default:
					fail(http.StatusBadRequest, string(fault))
				}
			} else {
				fail(http.StatusInternalServerError, "unavailable")
			}
			return
		}
		w.Header().Set("ETag", etag)
		w.Header().Set("Cache-Control", "private, max-age=86400")
		w.Header().Set("Vary", "Authorization")
		if notModified {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "image/jpeg")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
	})
	s.mux.HandleFunc("POST /v1/im/{action}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		fail := func(status int, code string) { writeJSONAndFlush(w, status, map[string]string{"error": code}, false) }
		subject, uid, err := a.sessions.Lookup(r.Context(), a.desktopHash(r), time.Now())
		if err != nil || uid == "" || !auth.SessionMatchesCurrentAdmin(s.cfg, &store.AdminSession{AdminSubject: subject}) {
			fail(401, "unauthorized")
			return
		}
		action := r.PathValue("action")
		switch action {
		case "activityFeed", "sync", "momentFeed", "momentComments", "momentImage", "momentAlerts", "momentRead", "momentPeek":
		default:
			if ok, _ := writes.Allow(uid); !ok {
				fail(429, "rate")
				return
			}
		}
		limit := int64(32768)
		if action == "momentPublish" {
			limit = 1500000
		}
		var req im.Request
		if !checkContentTypeJSON(r) || protocol.DecodeHTTPJSONBody(http.MaxBytesReader(w, r.Body, limit), &req) != nil {
			fail(400, "invalid")
			return
		}
		if search := strings.TrimSpace(req.Search); action == "activityFeed" && search != "" {
			if len(req.Search) > 96 || req.UID != uid {
				fail(400, "invalid")
				return
			}
			req.NicknameMatches, err = s.activityNameMatches(r.Context(), search)
			if err != nil {
				fail(500, "unavailable")
				return
			}
		}
		admin := auth.ComputeAdminSubject(s.cfg.WeChatAppID, s.cfg.AdminOpenID)
		principal := im.Principal{UID: uid, Admin: admin != "" && subject == admin}
		data, err := social.Do(r.Context(), principal, action, req)
		if err != nil {
			var fault im.Fault
			if errors.As(err, &fault) {
				fail(400, string(fault))
			} else {
				fail(500, "unavailable")
			}
			return
		}
		var people map[string]*im.Person
		switch v := data.(type) {
		case *im.Snapshot:
			people = v.People
		case *im.MomentPage:
			people = v.People
		case *im.ActivityPage:
			people = v.People
		}
		if len(people) > 0 {
			if err := s.populateIMProfiles(r.Context(), people, req.Avatars); err != nil {
				fail(500, "unavailable")
				return
			}
		}
		writeJSONAndFlush(w, 200, data, false)
	})
}

// Scope the lookup to the server-generated list of opted-in members. Client
// versions only suppress unchanged avatars and cannot request other profiles.
func (s *Server) populateIMProfiles(ctx context.Context, people map[string]*im.Person, cached map[string]string) error {
	versions := make(map[string]string, len(people))
	for uid := range people {
		versions[uid] = cached[uid]
	}
	raw, err := json.Marshal(versions)
	if err != nil {
		return err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT a.uid, coalesce(nickname,''), coalesce(updated_at,''), coalesce(avatar_mime,''),
		CASE WHEN avatar_status='approved' AND updated_at<>v.value THEN avatar_data END
		FROM json_each(?) v JOIN accounts a ON a.uid=v.key LEFT JOIN owner_profiles USING(owner_subject)`, string(raw))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var uid, name, version, mime string
		var avatar []byte
		if err := rows.Scan(&uid, &name, &version, &mime, &avatar); err != nil {
			return err
		}
		p := people[uid]
		p.Name, p.Version, p.Avatar = name, version, encodeDataURL(mime, avatar)
	}
	return rows.Err()
}

// Account data lives in a separate database. Only pass opaque public IDs into
// the activity query, which applies membership, expiry and both block directions.
func (s *Server) activityNameMatches(ctx context.Context, search string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT uid FROM owner_profiles JOIN accounts USING(owner_subject)
		WHERE instr(lower(nickname),lower(?))>0`, search)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
