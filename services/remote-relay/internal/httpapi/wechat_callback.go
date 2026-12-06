package httpapi

import (
	"crypto/sha1"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

const maxWeChatCallbackBytes = 64 * 1024

type wechatMediaCheckCallbackJSON struct {
	Event   string `json:"Event"`
	TraceID string `json:"trace_id"`
	Suggest string `json:"suggest"`
	Result  *struct {
		Suggest string `json:"suggest"`
	} `json:"result"`
}

type wechatMediaCheckCallbackXML struct {
	Event   string `xml:"Event"`
	TraceID string `xml:"trace_id"`
	Suggest string `xml:"suggest"`
	Result  *struct {
		Suggest string `xml:"suggest"`
	} `xml:"result"`
}

func verifyWeChatPushSignature(token, signature, timestamp, nonce string) bool {
	if token == "" || signature == "" || timestamp == "" || nonce == "" {
		return false
	}
	parts := []string{token, timestamp, nonce}
	sort.Strings(parts)
	sum := sha1.Sum([]byte(strings.Join(parts, "")))
	expected := hex.EncodeToString(sum[:])
	actual := strings.ToLower(strings.TrimSpace(signature))
	return len(actual) == len(expected) && subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) == 1
}

func parseWeChatMediaCallback(body []byte) (event string, traceID string, suggest string, ok bool) {
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return "", "", "", false
	}
	if strings.HasPrefix(trimmed, "<") {
		var xmlBody wechatMediaCheckCallbackXML
		if err := xml.Unmarshal([]byte(trimmed), &xmlBody); err != nil {
			return "", "", "", false
		}
		s := xmlBody.Suggest
		if xmlBody.Result != nil && xmlBody.Result.Suggest != "" {
			s = xmlBody.Result.Suggest
		}
		return strings.TrimSpace(xmlBody.Event), strings.TrimSpace(xmlBody.TraceID), strings.TrimSpace(s), true
	}
	var jsonBody wechatMediaCheckCallbackJSON
	if err := json.Unmarshal([]byte(trimmed), &jsonBody); err != nil {
		return "", "", "", false
	}
	s := jsonBody.Suggest
	if jsonBody.Result != nil && jsonBody.Result.Suggest != "" {
		s = jsonBody.Result.Suggest
	}
	return strings.TrimSpace(jsonBody.Event), strings.TrimSpace(jsonBody.TraceID), strings.TrimSpace(s), true
}

// WeChatCallbackHandler handles WeChat message-push URL verification and async media_check_async callbacks.
func WeChatCallbackHandler(
	profileStore store.ProfileStore,
	cfg config.Config,
	logger *slog.Logger,
	auditLogger *audit.Logger,
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if cfg.WeChatMsgPushToken == "" {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodPost {
			w.Header().Set("Allow", "GET, POST")
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}

		q := r.URL.Query()
		if !verifyWeChatPushSignature(cfg.WeChatMsgPushToken, q.Get("signature"), q.Get("timestamp"), q.Get("nonce")) {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}

		if r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(q.Get("echostr")))
			return
		}

		if profileStore == nil {
			http.Error(w, "Internal Server Error", http.StatusInternalServerError)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, maxWeChatCallbackBytes)
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return
		}

		event, traceID, suggest, ok := parseWeChatMediaCallback(body)
		if !ok {
			http.Error(w, "Bad Request", http.StatusBadRequest)
			return
		}

		if event == "wxa_media_check" && traceID != "" {
			approved := suggest == "pass"
			_, resolveErr := profileStore.ResolveMediaCheckByTraceID(r.Context(), traceID, approved, time.Now().UTC())
			if resolveErr != nil && !errors.Is(resolveErr, store.ErrProfileNotFound) {
				if logger != nil {
					logger.Warn("failed to resolve media check callback", slog.String("error", resolveErr.Error()))
				}
				http.Error(w, "Internal Server Error", http.StatusInternalServerError)
				return
			}
			if resolveErr == nil && auditLogger != nil {
				outcome := "ok"
				if !approved {
					outcome = "rejected"
				}
				auditLogger.Log(audit.Event{
					ActorType:  audit.ActorTypeSystem,
					ActorID:    "wechat_callback",
					Action:     "media_check_resolved",
					TargetType: "owner_profile",
					TargetID:   "async_media",
					Outcome:    outcome,
				})
			}
		}

		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("success"))
	}
}
