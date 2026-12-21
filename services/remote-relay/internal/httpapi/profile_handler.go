package httpapi

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

const (
	maxProfileRequestBytes = 128 * 1024
	hostProfileClockSkew   = 5 * time.Minute
	pendingMediaTTL        = 10 * time.Minute
)

func writeStructuredErrorWithDetails(
	w http.ResponseWriter,
	httpStatus int,
	code string,
	msg string,
	retryable bool,
	details map[string]any,
) {
	writeJSONAndFlush(w, httpStatus, protocol.StructuredError{
		Code:      code,
		Message:   msg,
		Retryable: retryable,
		Details:   details,
	}, false)
}

func encodeDataURL(mimeType string, data []byte) string {
	if mimeType == "" || len(data) == 0 {
		return ""
	}
	return fmt.Sprintf("data:%s;base64,%s", mimeType, base64.StdEncoding.EncodeToString(data))
}

func toOwnerProfileDTO(rec *store.OwnerProfileRecord, includePendingForSelf bool) *protocol.OwnerProfile {
	if rec == nil {
		return nil
	}
	avatarStatus := rec.AvatarStatus
	if avatarStatus == "" {
		avatarStatus = "none"
	}
	var avatarURL string
	switch avatarStatus {
	case "approved":
		avatarURL = encodeDataURL(rec.AvatarMIME, rec.AvatarData)
	case "pending":
		if includePendingForSelf {
			avatarURL = encodeDataURL(rec.PendingAvatarMIME, rec.PendingAvatarData)
		}
	}
	return &protocol.OwnerProfile{
		Nickname:      rec.Nickname,
		AvatarDataURL: avatarURL,
		AvatarStatus:  avatarStatus,
		UpdatedAt:     rec.UpdatedAt.UTC().Format(time.RFC3339Nano),
	}
}

func generatePendingMediaToken() (string, error) {
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(raw[:]), nil
}

func isValidMediaToken(token string) bool {
	if len(token) < 32 || len(token) > 64 {
		return false
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// Preserve the strict v1 profile body for older clients. The display ID is
// returned only after verifying the mini program session or host signature.
func setAccountHeader(w http.ResponseWriter, r *http.Request, profiles store.ProfileStore, subject string) {
	if uid, err := profiles.AccountID(r.Context(), subject); err == nil {
		w.Header().Set("X-FreeBuddy-UID", uid)
	}
}

// ProfileHandler handles GET /v1/profile and POST /v1/profile for the authenticated WeChat/DEV admin.
func ProfileHandler(
	profileStore store.ProfileStore,
	sessionStore store.SessionStore,
	authService *auth.Service,
	cfg config.Config,
	logger *slog.Logger,
	auditLogger *audit.Logger,
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodPost {
			w.Header().Set("Allow", "GET, POST")
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed", false)
			return
		}
		session := hostAdminSession(r, sessionStore, cfg)
		if session == nil || session.AdminSubject == "" {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid or expired access token", false)
			return
		}
		if profileStore == nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "profile store unavailable", true)
			return
		}

		if r.Method == http.MethodGet {
			if session.AdminSubject != auth.DevAdminSubject {
				setAccountHeader(w, r, profileStore, session.AdminSubject)
			}
			rec, err := profileStore.GetProfile(r.Context(), session.AdminSubject)
			if err != nil {
				if errors.Is(err, store.ErrProfileNotFound) {
					w.Header().Set("Cache-Control", "no-store")
					writeJSONAndFlush(w, http.StatusOK, protocol.OwnerProfileResponse{Profile: nil}, false)
					return
				}
				writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to load profile", true)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			writeJSONAndFlush(w, http.StatusOK, protocol.OwnerProfileResponse{Profile: toOwnerProfileDTO(rec, true)}, false)
			return
		}

		if !checkContentTypeJSON(r) {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "Content-Type must be application/json", false)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, maxProfileRequestBytes)
		var req protocol.OwnerProfileUpdateRequest
		if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid json body or unknown fields", false)
			return
		}
		if err := req.Validate(); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, err.Error(), false)
			return
		}

		existing, err := profileStore.GetProfile(r.Context(), session.AdminSubject)
		if err != nil && !errors.Is(err, store.ErrProfileNotFound) {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to load profile", true)
			return
		}
		now := time.Now().UTC()
		if existing == nil {
			existing = &store.OwnerProfileRecord{
				OwnerSubject: session.AdminSubject,
				AvatarStatus: "none",
				UpdatedAt:    now,
			}
		}

		next := *existing
		if len(existing.AvatarData) > 0 {
			next.AvatarData = append([]byte(nil), existing.AvatarData...)
		}
		if len(existing.PendingAvatarData) > 0 {
			next.PendingAvatarData = append([]byte(nil), existing.PendingAvatarData...)
		}

		nextNickname := existing.Nickname
		nicknameChanged := false
		if req.Nickname != nil {
			nextNickname = strings.TrimSpace(*req.Nickname)
			nicknameChanged = nextNickname != "" && nextNickname != existing.Nickname
		}
		hasNewAvatar := req.AvatarDataURL != nil
		clearAvatar := req.ClearAvatar && !hasNewAvatar

		var newAvatarMIME string
		var newAvatarBytes []byte
		if hasNewAvatar {
			var decodeErr error
			newAvatarMIME, newAvatarBytes, decodeErr = protocol.DecodeAndValidateAvatarDataURL(*req.AvatarDataURL)
			if decodeErr != nil {
				writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, decodeErr.Error(), false)
				return
			}
		}

		needsModeration := !cfg.DevAuthMode &&
			session.AdminSubject != auth.DevAdminSubject &&
			cfg.WeChatAppID != "" &&
			cfg.WeChatAppSecret != "" &&
			authService != nil &&
			authService.WeChatClient() != nil

		if needsModeration && (nicknameChanged || hasNewAvatar) {
			openID, resolveErr := authService.ResolveOpenIDForSubject(r.Context(), session.AdminSubject, req.WeChatCode)
			if resolveErr != nil {
				switch {
				case errors.Is(resolveErr, auth.ErrWeChatOpenIDUnavailable):
					writeStructuredErrorWithDetails(
						w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest,
						"fresh wechat login code is required for content moderation", false,
						map[string]any{"reason": "wechat_code_required"},
					)
				case errors.Is(resolveErr, auth.ErrForbidden):
					writeStructuredError(w, http.StatusForbidden, protocol.ErrCodeForbidden, "wechat code does not match signed-in account", false)
				case errors.Is(resolveErr, auth.ErrUnauthorized):
					writeStructuredErrorWithDetails(
						w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest,
						"invalid or expired wechat code", false,
						map[string]any{"reason": "wechat_code_invalid"},
					)
				default:
					writeStructuredError(w, http.StatusServiceUnavailable, protocol.ErrCodeInternalError, "wechat verification temporarily unavailable", true)
				}
				return
			}

			if nicknameChanged {
				if err := authService.WeChatClient().MsgSecCheck(r.Context(), openID, nextNickname); err != nil {
					if errors.Is(err, auth.ErrWeChatContentRisky) {
						writeStructuredErrorWithDetails(
							w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest,
							"nickname rejected by content moderation", false,
							map[string]any{"field": "nickname", "reason": "content_rejected"},
						)
						return
					}
					writeStructuredError(w, http.StatusServiceUnavailable, protocol.ErrCodeInternalError, "wechat content moderation temporarily unavailable", true)
					return
				}
			}
			next.Nickname = nextNickname

			if hasNewAvatar {
				if cfg.PublicBaseURL != "" {
					mediaToken, tokErr := generatePendingMediaToken()
					if tokErr != nil {
						writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to prepare avatar moderation", true)
						return
					}
					exp := now.Add(pendingMediaTTL)
					next.PendingAvatarMIME = newAvatarMIME
					next.PendingAvatarData = newAvatarBytes
					next.PendingMediaToken = mediaToken
					next.PendingMediaExpiresAt = &exp
					next.PendingTraceID = ""
					next.AvatarStatus = "pending"
					next.UpdatedAt = now
					if err := profileStore.UpsertProfile(r.Context(), &next); err != nil {
						writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to save pending avatar", true)
						return
					}

					mediaURL := strings.TrimRight(cfg.PublicBaseURL, "/") + "/v1/wechat/media/" + mediaToken
					traceID, modErr := authService.WeChatClient().MediaCheckAsync(r.Context(), openID, mediaURL)
					if modErr != nil {
						// Roll back pending media fields so stale unmoderated bytes do not remain exposed.
						rollback := *existing
						rollback.Nickname = next.Nickname
						rollback.UpdatedAt = time.Now().UTC()
						_ = profileStore.UpsertProfile(r.Context(), &rollback)
						writeStructuredError(w, http.StatusServiceUnavailable, protocol.ErrCodeInternalError, "wechat avatar moderation temporarily unavailable", true)
						return
					}

					if cfg.WeChatMsgPushToken != "" {
						next.PendingTraceID = traceID
						next.AvatarStatus = "pending"
						next.UpdatedAt = time.Now().UTC()
					} else {
						if logger != nil {
							logger.Warn("WECHAT_MSG_PUSH_TOKEN not configured; promoting avatar after async check submission")
						}
						next.AvatarMIME = newAvatarMIME
						next.AvatarData = newAvatarBytes
						next.AvatarStatus = "approved"
						next.PendingAvatarMIME = ""
						next.PendingAvatarData = nil
						next.PendingMediaToken = ""
						next.PendingMediaExpiresAt = nil
						next.PendingTraceID = ""
						next.UpdatedAt = time.Now().UTC()
					}
				} else {
					if logger != nil {
						logger.Warn("PUBLIC_BASE_URL not configured; skipping media_check_async for avatar upload")
					}
					next.AvatarMIME = newAvatarMIME
					next.AvatarData = newAvatarBytes
					next.AvatarStatus = "approved"
					next.PendingAvatarMIME = ""
					next.PendingAvatarData = nil
					next.PendingMediaToken = ""
					next.PendingMediaExpiresAt = nil
					next.PendingTraceID = ""
					next.UpdatedAt = now
				}
			} else if clearAvatar {
				next.AvatarMIME = ""
				next.AvatarData = nil
				next.AvatarStatus = "none"
				next.PendingAvatarMIME = ""
				next.PendingAvatarData = nil
				next.PendingMediaToken = ""
				next.PendingMediaExpiresAt = nil
				next.PendingTraceID = ""
				next.UpdatedAt = now
			} else {
				next.UpdatedAt = now
			}
		} else {
			if req.Nickname != nil {
				next.Nickname = nextNickname
			}
			if hasNewAvatar {
				next.AvatarMIME = newAvatarMIME
				next.AvatarData = newAvatarBytes
				next.AvatarStatus = "approved"
				next.PendingAvatarMIME = ""
				next.PendingAvatarData = nil
				next.PendingMediaToken = ""
				next.PendingMediaExpiresAt = nil
				next.PendingTraceID = ""
			} else if clearAvatar {
				next.AvatarMIME = ""
				next.AvatarData = nil
				next.AvatarStatus = "none"
				next.PendingAvatarMIME = ""
				next.PendingAvatarData = nil
				next.PendingMediaToken = ""
				next.PendingMediaExpiresAt = nil
				next.PendingTraceID = ""
			}
			next.UpdatedAt = now
		}

		if err := profileStore.UpsertProfile(r.Context(), &next); err != nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to save owner profile", true)
			return
		}

		if auditLogger != nil {
			auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeAdmin,
				ActorID:    session.ID,
				Action:     "profile_update",
				TargetType: "owner_profile",
				TargetID:   "self",
				Outcome:    "ok",
			})
		}

		w.Header().Set("Cache-Control", "no-store")
		writeJSONAndFlush(w, http.StatusOK, protocol.OwnerProfileResponse{Profile: toOwnerProfileDTO(&next, true)}, false)
	}
}

// HostOwnerProfileHandler handles POST /v1/hosts/owner-profile signed by a paired desktop host's Ed25519 key.
func HostOwnerProfileHandler(
	pairingStore store.PairingStore,
	profileStore store.ProfileStore,
	cfg config.Config,
	logger *slog.Logger,
) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeStructuredError(w, http.StatusMethodNotAllowed, protocol.ErrCodeMethodNotAllowed, "method not allowed: must be POST", false)
			return
		}
		if pairingStore == nil || profileStore == nil {
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "profile store unavailable", true)
			return
		}
		if !checkContentTypeJSON(r) {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "Content-Type must be application/json", false)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, protocol.MaxAllowedFrameBytes)
		var req protocol.HostOwnerProfileRequest
		if err := protocol.DecodeHTTPJSONBody(r.Body, &req); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid json body or unknown fields", false)
			return
		}
		if err := req.Validate(); err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, err.Error(), false)
			return
		}

		reqTime, err := time.Parse(time.RFC3339Nano, req.Timestamp)
		if err != nil {
			writeStructuredError(w, http.StatusBadRequest, protocol.ErrCodeInvalidRequest, "invalid timestamp", false)
			return
		}
		skew := time.Since(reqTime)
		if skew < -hostProfileClockSkew || skew > hostProfileClockSkew {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "request timestamp out of window", false)
			return
		}

		host, err := pairingStore.GetHost(r.Context(), req.HostID)
		if err != nil {
			if errors.Is(err, store.ErrHostNotFound) {
				writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "unknown host", false)
				return
			}
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to load host", true)
			return
		}
		if host.RevokedAt != nil {
			writeStructuredError(w, http.StatusForbidden, protocol.ErrCodeForbidden, "host is revoked", false)
			return
		}
		if host.KeyID != req.KeyID {
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid host key", false)
			return
		}

		canonical := protocol.BuildHostOwnerProfileCanonicalPayload(req.HostID, req.KeyID, req.Timestamp, req.Nonce)
		ok, verifyErr := protocol.VerifyHostAuthSignature(host.PublicKey, req.Proof, canonical)
		if verifyErr != nil || !ok {
			if logger != nil {
				logger.Warn("host owner-profile proof verification failed", slog.String("host_id", req.HostID))
			}
			writeStructuredError(w, http.StatusUnauthorized, protocol.ErrCodeUnauthorized, "invalid host proof", false)
			return
		}

		ownerSubject := host.OwnerSubject
		if ownerSubject == "" {
			if cfg.DevAuthMode {
				ownerSubject = auth.DevAdminSubject
			} else {
				ownerSubject = auth.ComputeAdminSubject(cfg.WeChatAppID, cfg.AdminOpenID)
			}
		}

		if ownerSubject != auth.DevAdminSubject {
			setAccountHeader(w, r, profileStore, ownerSubject)
		}
		rec, err := profileStore.GetProfile(r.Context(), ownerSubject)
		if err != nil {
			if errors.Is(err, store.ErrProfileNotFound) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				_ = json.NewEncoder(w).Encode(protocol.OwnerProfileResponse{Profile: nil})
				return
			}
			writeStructuredError(w, http.StatusInternalServerError, protocol.ErrCodeInternalError, "failed to load owner profile", true)
			return
		}

		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(protocol.OwnerProfileResponse{Profile: toOwnerProfileDTO(rec, false)})
	}
}

// WeChatPendingMediaHandler serves temporary pending avatar bytes at GET /v1/wechat/media/{token}
// so WeChat's media_check_async service can fetch and moderate the image.
func WeChatPendingMediaHandler(profileStore store.ProfileStore) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		if profileStore == nil {
			http.NotFound(w, r)
			return
		}
		token := strings.TrimPrefix(r.URL.Path, "/v1/wechat/media/")
		if !isValidMediaToken(token) {
			http.NotFound(w, r)
			return
		}
		mimeType, data, err := profileStore.GetPendingMediaByToken(r.Context(), token, time.Now().UTC())
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", mimeType)
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(data)
		}
	}
}
