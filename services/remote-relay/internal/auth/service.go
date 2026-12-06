package auth

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

const (
	ephemeralOpenIDTTL        = 2 * time.Hour
	ephemeralOpenIDMaxEntries = 10000
)

type cachedOpenID struct {
	openID    string
	expiresAt time.Time
}

var (
	// ErrForbidden indicates access was denied because the user is not the sole admin.
	ErrForbidden = errors.New("admin authentication forbidden")
	// ErrUnauthorized indicates invalid, expired, or revoked credentials.
	ErrUnauthorized = errors.New("unauthorized")
	// ErrInvalidRequest indicates the request payload was missing or malformed.
	ErrInvalidRequest = errors.New("invalid request")
	// ErrInternal indicates an internal or upstream communication error.
	ErrInternal = errors.New("internal error")
)

// Service encapsulates the business logic for WeChat authentication, token rotation, and logout.
type Service struct {
	cfg            config.Config
	sessionStore   store.SessionStore
	wechatClient   *WeChatClient
	logger         *slog.Logger
	auditLogger    *audit.Logger
	openIDMu       sync.Mutex
	subjectOpenIDs map[string]cachedOpenID
	now            func() time.Time
}

// NewService constructs an AuthService.
func NewService(cfg config.Config, sessionStore store.SessionStore, wechatClient *WeChatClient, logger *slog.Logger, auditLogger *audit.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	if auditLogger == nil {
		auditLogger = audit.NewLogger(logger)
	}
	if wechatClient == nil {
		wechatClient = NewWeChatClient(WeChatClientConfig{
			BaseURL:   cfg.WeChatAPIBaseURL,
			AppID:     cfg.WeChatAppID,
			AppSecret: cfg.WeChatAppSecret,
		})
	}
	return &Service{
		cfg:            cfg,
		sessionStore:   sessionStore,
		wechatClient:   wechatClient,
		logger:         logger,
		auditLogger:    auditLogger,
		subjectOpenIDs: make(map[string]cachedOpenID),
		now:            time.Now,
	}
}

// SetWeChatClient allows injecting a custom WeChatClient (e.g. for testing with fake WeChat server).
func (s *Service) SetWeChatClient(client *WeChatClient) {
	s.wechatClient = client
}

// WeChatClient returns the configured WeChatClient.
func (s *Service) WeChatClient() *WeChatClient {
	return s.wechatClient
}

// SessionStore returns the underlying session store.
func (s *Service) SessionStore() store.SessionStore {
	return s.sessionStore
}

func (s *Service) computeAdminSubjectForOpenID(openID string) (string, bool, error) {
	isConfiguredAdmin := strings.TrimSpace(s.cfg.AdminOpenID) != "" && subtle.ConstantTimeCompare([]byte(openID), []byte(s.cfg.AdminOpenID)) == 1
	if !s.cfg.WeChatPublicSignIn && !isConfiguredAdmin {
		return "", false, ErrForbidden
	}
	adminSubject := ComputeAdminSubject(s.cfg.WeChatAppID, openID)
	if adminSubject == "" {
		return "", false, fmt.Errorf("%w: admin subject unavailable", ErrInternal)
	}
	if s.cfg.WeChatPublicSignIn && !isConfiguredAdmin {
		adminSubject = publicSubjectPrefix(s.cfg) + adminSubject
	}
	return adminSubject, isConfiguredAdmin, nil
}

func (s *Service) rememberOpenID(subject, openID string) {
	if subject == "" || openID == "" {
		return
	}
	now := s.now()
	s.openIDMu.Lock()
	defer s.openIDMu.Unlock()
	if s.subjectOpenIDs == nil {
		s.subjectOpenIDs = make(map[string]cachedOpenID)
	}
	if len(s.subjectOpenIDs) >= ephemeralOpenIDMaxEntries {
		for k, entry := range s.subjectOpenIDs {
			if !now.Before(entry.expiresAt) {
				delete(s.subjectOpenIDs, k)
			}
		}
		if len(s.subjectOpenIDs) >= ephemeralOpenIDMaxEntries {
			var oldestKey string
			var oldestExp time.Time
			for k, entry := range s.subjectOpenIDs {
				if oldestKey == "" || entry.expiresAt.Before(oldestExp) {
					oldestKey = k
					oldestExp = entry.expiresAt
				}
			}
			if oldestKey != "" {
				delete(s.subjectOpenIDs, oldestKey)
			}
		}
	}
	s.subjectOpenIDs[subject] = cachedOpenID{
		openID:    openID,
		expiresAt: now.Add(ephemeralOpenIDTTL),
	}
}

// ResolveOpenIDForSubject resolves the ephemeral in-memory OpenID for expectedSubject,
// either via a fresh wx.login code or the short-lived in-memory cache.
// Invariant: Raw OpenID is never persisted in SQLite or emitted in logs.
func (s *Service) ResolveOpenIDForSubject(ctx context.Context, expectedSubject, wechatCode string) (string, error) {
	if expectedSubject == "" {
		return "", ErrUnauthorized
	}
	trimmedCode := strings.TrimSpace(wechatCode)
	if trimmedCode != "" {
		res, err := s.wechatClient.Code2Session(ctx, trimmedCode)
		if err != nil {
			if errors.Is(err, ErrWeChatUpstream) {
				return "", fmt.Errorf("%w: upstream error", ErrInternal)
			}
			return "", ErrUnauthorized
		}
		subject, _, err := s.computeAdminSubjectForOpenID(res.OpenID)
		if err != nil {
			return "", err
		}
		if subtle.ConstantTimeCompare([]byte(subject), []byte(expectedSubject)) != 1 {
			return "", ErrForbidden
		}
		s.rememberOpenID(expectedSubject, res.OpenID)
		return res.OpenID, nil
	}

	now := s.now()
	s.openIDMu.Lock()
	entry, ok := s.subjectOpenIDs[expectedSubject]
	if ok && !now.Before(entry.expiresAt) {
		delete(s.subjectOpenIDs, expectedSubject)
		ok = false
	}
	s.openIDMu.Unlock()
	if !ok || entry.openID == "" {
		return "", ErrWeChatOpenIDUnavailable
	}
	return entry.openID, nil
}

// AuthenticateWeChat handles POST /v1/auth/wechat.
// It verifies the WeChat authorization code, enforces ADMIN_OPENID strictly,
// generates high-entropy random tokens, hashes them with pepper, and persists metadata in SQLite.
func (s *Service) AuthenticateWeChat(ctx context.Context, req *protocol.WeChatAuthRequest, remoteAddr string) (*protocol.WeChatAuthResponse, error) {
	if req == nil {
		return nil, ErrInvalidRequest
	}

	// 1. Call WeChat code2Session
	result, err := s.wechatClient.Code2Session(ctx, req.Code)
	if err != nil {
		s.logger.Warn("wechat code2session failed", slog.String("remote_addr", remoteAddr))
		s.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    "anonymous",
			Action:     audit.ActionAuthFailure,
			TargetType: "relay",
			TargetID:   "wechat_code2session",
			Outcome:    "error",
			ErrorCode:  protocol.ErrCodeUnauthorized,
		})
		if errors.Is(err, ErrWeChatUpstream) {
			return nil, fmt.Errorf("%w: upstream error", ErrInternal)
		}
		return nil, ErrUnauthorized
	}

	// 2. Strict constant-time comparison with ADMIN_OPENID
	// Invariant: Do NOT log the caller's openid or the configured ADMIN_OPENID.
	adminSubject, _, err := s.computeAdminSubjectForOpenID(result.OpenID)
	if err != nil {
		if errors.Is(err, ErrForbidden) {
			s.logger.Warn("wechat authentication forbidden: openid does not match admin",
				slog.String("remote_addr", remoteAddr),
			)
			s.auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeAdmin,
				ActorID:    "anonymous",
				Action:     audit.ActionAuthFailure,
				TargetType: "relay",
				TargetID:   "admin_openid_check",
				Outcome:    "error",
				ErrorCode:  protocol.ErrCodeForbidden,
			})
		}
		return nil, err
	}
	s.rememberOpenID(adminSubject, result.OpenID)

	// 3. Generate high-entropy opaque tokens
	accessToken, err := GenerateOpaqueToken()
	if err != nil {
		return nil, fmt.Errorf("failed to generate access token: %w", err)
	}
	refreshToken, err := GenerateOpaqueToken()
	if err != nil {
		return nil, fmt.Errorf("failed to generate refresh token: %w", err)
	}

	// 4. Compute peppered hashes
	pepper := s.cfg.EffectivePepper()
	tokenHash := HashToken(accessToken, pepper)
	refreshHash := HashToken(refreshToken, pepper)

	now := time.Now().UTC()
	sessionID := protocol.GenerateMessageID()
	familyID := protocol.GenerateMessageID()

	session := &store.AdminSession{
		ID:               sessionID,
		AdminSubject:     adminSubject,
		TokenHash:        tokenHash,
		RefreshHash:      refreshHash,
		TokenFamilyID:    familyID,
		DeviceLabel:      req.DeviceLabel,
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(s.cfg.TokenTTL),
		RefreshExpiresAt: now.Add(s.cfg.RefreshTokenTTL),
	}

	if err := s.sessionStore.CreateSession(ctx, session); err != nil {
		return nil, fmt.Errorf("failed to persist admin session: %w", err)
	}

	s.auditLogger.Log(audit.Event{
		ActorType:  audit.ActorTypeAdmin,
		ActorID:    sessionID,
		Action:     audit.ActionAuthSuccess,
		TargetType: "relay",
		TargetID:   "wechat_session",
		Outcome:    "ok",
	})

	expiresIn := int(s.cfg.TokenTTL.Seconds())
	if expiresIn < 60 {
		expiresIn = 60
	} else if expiresIn > 86400 {
		expiresIn = 86400
	}

	refreshExpiresIn := int(s.cfg.RefreshTokenTTL.Seconds())
	if refreshExpiresIn < 60 {
		refreshExpiresIn = 60
	} else if refreshExpiresIn > 7776000 {
		refreshExpiresIn = 7776000
	}

	return &protocol.WeChatAuthResponse{
		AccessToken:      accessToken,
		RefreshToken:     refreshToken,
		ExpiresIn:        expiresIn,
		RefreshExpiresIn: refreshExpiresIn,
	}, nil
}

// RefreshLifecycleHooks provides optional lifecycle synchronization and immediate post-commit
// callbacks for WebSocket session invalidation before audit/log I/O.
type RefreshLifecycleHooks struct {
	LockSession           func(sessionID string) func()
	ExtraFamilySessionIDs func(familyID string) []string
	OnRotated             func(replacedSessionID string)
	OnReplayRevoked       func(familyID string, revokedSessionIDs []string)
}

// RefreshToken handles POST /v1/auth/refresh.
// It rotates the access and refresh token atomically, invalidating the old session.
// If a revoked refresh token is presented, replay attack is detected and the entire family is revoked.
func (s *Service) RefreshToken(ctx context.Context, req *protocol.RefreshRequest, remoteAddr string) (*protocol.RefreshResponse, error) {
	return s.RefreshTokenWithLifecycle(ctx, req, remoteAddr, nil)
}

func collectRefreshLockIDs(target *store.RefreshTarget, extraFn func(string) []string) []string {
	if target == nil {
		return nil
	}
	seen := make(map[string]struct{}, 1+len(target.ActiveFamilySessionIDs))
	if target.SessionID != "" {
		seen[target.SessionID] = struct{}{}
	}
	for _, sid := range target.ActiveFamilySessionIDs {
		if sid != "" {
			seen[sid] = struct{}{}
		}
	}
	if extraFn != nil && target.TokenFamilyID != "" {
		for _, sid := range extraFn(target.TokenFamilyID) {
			if sid != "" {
				seen[sid] = struct{}{}
			}
		}
	}
	ids := make([]string, 0, len(seen))
	for sid := range seen {
		ids = append(ids, sid)
	}
	sort.Strings(ids)
	return ids
}

func (s *Service) acquireRefreshTargetLocks(ctx context.Context, oldRefreshHash string, hooks *RefreshLifecycleHooks) (func(), map[string]struct{}) {
	if hooks == nil || hooks.LockSession == nil {
		return func() {}, nil
	}
	var extraFn func(string) []string
	if hooks.ExtraFamilySessionIDs != nil {
		extraFn = hooks.ExtraFamilySessionIDs
	}

	var locks []func()
	held := make(map[string]struct{})
	unlockAll := func() {
		for i := len(locks) - 1; i >= 0; i-- {
			locks[i]()
		}
		locks = nil
		held = nil
	}

	for attempt := 0; attempt < 3; attempt++ {
		target, err := s.sessionStore.GetRefreshTargetByHash(ctx, oldRefreshHash)
		if err != nil || target == nil {
			unlockAll()
			return func() {}, nil
		}
		needed := collectRefreshLockIDs(target, extraFn)
		if len(needed) == 0 {
			unlockAll()
			return func() {}, nil
		}
		allHeld := len(held) == len(needed)
		if allHeld {
			for _, sid := range needed {
				if _, ok := held[sid]; !ok {
					allHeld = false
					break
				}
			}
		}
		if allHeld && len(locks) > 0 {
			return unlockAll, held
		}

		unlockAll()
		held = make(map[string]struct{}, len(needed))
		for _, sid := range needed {
			locks = append(locks, hooks.LockSession(sid))
			held[sid] = struct{}{}
		}

		// Re-verify once under the held locks in case a concurrent rotation created
		// a newer session in the same family while we waited on the lock.
		recheck, err := s.sessionStore.GetRefreshTargetByHash(ctx, oldRefreshHash)
		if err != nil || recheck == nil {
			return unlockAll, held
		}
		recheckNeeded := collectRefreshLockIDs(recheck, extraFn)
		missing := false
		for _, sid := range recheckNeeded {
			if _, ok := held[sid]; !ok {
				missing = true
				break
			}
		}
		if !missing {
			return unlockAll, held
		}
	}
	return unlockAll, held
}

// RefreshTokenWithLifecycle performs RefreshToken and invokes post-commit lifecycle hooks
// while holding per-session lifecycle locks across SQLite commit and WS eviction, before any
// synchronous logging/audit I/O runs.
func (s *Service) RefreshTokenWithLifecycle(ctx context.Context, req *protocol.RefreshRequest, remoteAddr string, hooks *RefreshLifecycleHooks) (*protocol.RefreshResponse, error) {
	if req == nil {
		return nil, ErrInvalidRequest
	}
	if err := protocol.ValidateOpaqueToken(req.RefreshToken); err != nil {
		return nil, ErrUnauthorized
	}

	pepper := s.cfg.EffectivePepper()
	oldRefreshHash := HashToken(req.RefreshToken, pepper)
	expectedSubject := ComputeAdminSubject(s.cfg.WeChatAppID, s.cfg.AdminOpenID)
	if s.cfg.WeChatPublicSignIn {
		if s.sessionStore == nil {
			return nil, ErrUnauthorized
		}
		target, err := s.sessionStore.GetRefreshTargetByHash(ctx, oldRefreshHash)
		if err != nil || target == nil || !validAdminSubject(s.cfg, target.AdminSubject) {
			return nil, ErrUnauthorized
		}
		expectedSubject = target.AdminSubject
	}
	if expectedSubject == "" {
		s.logger.Warn("token refresh rejected: admin subject unconfigured",
			slog.String("remote_addr", remoteAddr),
		)
		s.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    "anonymous",
			Action:     audit.ActionAuthFailure,
			TargetType: "relay",
			TargetID:   "refresh_token",
			Outcome:    "error",
			ErrorCode:  protocol.ErrCodeUnauthorized,
		})
		return nil, ErrUnauthorized
	}

	newAccessToken, err := GenerateOpaqueToken()
	if err != nil {
		return nil, fmt.Errorf("failed to generate access token: %w", err)
	}
	newRefreshToken, err := GenerateOpaqueToken()
	if err != nil {
		return nil, fmt.Errorf("failed to generate refresh token: %w", err)
	}

	newTokenHash := HashToken(newAccessToken, pepper)
	newRefreshHash := HashToken(newRefreshToken, pepper)

	now := time.Now().UTC()
	newSessionID := protocol.GenerateMessageID()

	newSession := &store.AdminSession{
		ID:               newSessionID,
		AdminSubject:     expectedSubject,
		TokenHash:        newTokenHash,
		RefreshHash:      newRefreshHash,
		CreatedAt:        now,
		LastUsedAt:       now,
		ExpiresAt:        now.Add(s.cfg.TokenTTL),
		RefreshExpiresAt: now.Add(s.cfg.RefreshTokenTTL),
	}

	unlockLocks, heldLocks := s.acquireRefreshTargetLocks(ctx, oldRefreshHash, hooks)
	res, err := s.sessionStore.RotateSessionWithInvalidation(ctx, oldRefreshHash, newSession)
	if err != nil {
		if errors.Is(err, store.ErrReplayDetected) {
			familyID := ""
			var revokedSessionIDs []string
			if res != nil {
				familyID = res.RevokedFamilyID
				revokedSessionIDs = res.RevokedSessionIDs
			}
			// Evict immediately after SQLite commit while still holding lifecycle locks,
			// before any synchronous logger/audit I/O runs.
			if hooks != nil && hooks.OnReplayRevoked != nil && familyID != "" {
				var missingLocks []string
				if hooks.LockSession != nil {
					for _, sid := range revokedSessionIDs {
						if sid != "" {
							if _, ok := heldLocks[sid]; !ok {
								missingLocks = append(missingLocks, sid)
							}
						}
					}
				}
				if len(missingLocks) > 0 {
					unlockLocks()
					sort.Strings(missingLocks)
					var extraUnlocks []func()
					for _, sid := range missingLocks {
						extraUnlocks = append(extraUnlocks, hooks.LockSession(sid))
					}
					hooks.OnReplayRevoked(familyID, revokedSessionIDs)
					for i := len(extraUnlocks) - 1; i >= 0; i-- {
						extraUnlocks[i]()
					}
				} else {
					hooks.OnReplayRevoked(familyID, revokedSessionIDs)
					unlockLocks()
				}
			} else {
				unlockLocks()
			}
			s.logger.Warn("refresh token replay detected: token family revoked",
				slog.String("remote_addr", remoteAddr),
				slog.String("token_family_id", familyID),
			)
			s.auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeAdmin,
				ActorID:    "anonymous",
				Action:     audit.ActionAuthFailure,
				TargetType: "relay",
				TargetID:   "refresh_token_replay",
				Outcome:    "error",
				ErrorCode:  protocol.ErrCodeUnauthorized,
			})
			return nil, ErrUnauthorized
		}
		unlockLocks()
		if errors.Is(err, store.ErrSessionNotFound) || errors.Is(err, store.ErrSessionExpired) || errors.Is(err, store.ErrSessionSubjectMismatch) || errors.Is(err, store.ErrSessionRevoked) {
			s.logger.Warn("token refresh rejected",
				slog.String("remote_addr", remoteAddr),
				slog.String("error", err.Error()),
			)
			s.auditLogger.Log(audit.Event{
				ActorType:  audit.ActorTypeAdmin,
				ActorID:    "anonymous",
				Action:     audit.ActionAuthFailure,
				TargetType: "relay",
				TargetID:   "refresh_token",
				Outcome:    "error",
				ErrorCode:  protocol.ErrCodeUnauthorized,
			})
			return nil, ErrUnauthorized
		}
		s.logger.Error("token refresh failed due to store error",
			slog.String("remote_addr", remoteAddr),
			slog.String("error", err.Error()),
		)
		s.auditLogger.Log(audit.Event{
			ActorType:  audit.ActorTypeAdmin,
			ActorID:    "anonymous",
			Action:     audit.ActionAuthFailure,
			TargetType: "relay",
			TargetID:   "refresh_token",
			Outcome:    "error",
			ErrorCode:  protocol.ErrCodeInternalError,
		})
		return nil, fmt.Errorf("%w: session rotation failed", ErrInternal)
	}

	// Evict the replaced session immediately after SQLite commit while still holding
	// its lifecycle lock and before any synchronous audit/logger I/O runs.
	if hooks != nil && hooks.OnRotated != nil && res.ReplacedSessionID != "" {
		if hooks.LockSession != nil {
			if _, ok := heldLocks[res.ReplacedSessionID]; !ok {
				unlockLocks()
				u := hooks.LockSession(res.ReplacedSessionID)
				hooks.OnRotated(res.ReplacedSessionID)
				u()
			} else {
				hooks.OnRotated(res.ReplacedSessionID)
				unlockLocks()
			}
		} else {
			hooks.OnRotated(res.ReplacedSessionID)
			unlockLocks()
		}
	} else {
		unlockLocks()
	}

	rotated := res.Session
	s.auditLogger.Log(audit.Event{
		ActorType:  audit.ActorTypeAdmin,
		ActorID:    rotated.ID,
		Action:     "token_refresh",
		TargetType: "relay",
		TargetID:   "admin_session",
		Outcome:    "ok",
	})

	expiresIn := int(s.cfg.TokenTTL.Seconds())
	if expiresIn < 60 {
		expiresIn = 60
	} else if expiresIn > 86400 {
		expiresIn = 86400
	}

	refreshExpiresIn := int(s.cfg.RefreshTokenTTL.Seconds())
	if refreshExpiresIn < 60 {
		refreshExpiresIn = 60
	} else if refreshExpiresIn > 7776000 {
		refreshExpiresIn = 7776000
	}

	return &protocol.RefreshResponse{
		AccessToken:      newAccessToken,
		RefreshToken:     newRefreshToken,
		ExpiresIn:        expiresIn,
		RefreshExpiresIn: refreshExpiresIn,
	}, nil
}

// Logout handles POST /v1/sessions/logout.
// It revokes the current session and token family.
// Returns the revoked session ID so that any active WebSocket connections can be closed.
func (s *Service) Logout(ctx context.Context, accessToken string, remoteAddr string) (string, error) {
	return s.LogoutWithLifecycle(ctx, accessToken, remoteAddr, nil, nil)
}

// LogoutWithLifecycle revokes the current session and token family while optionally
// holding a per-session lifecycle lock across SQLite revocation and afterRevoke cleanup.
func (s *Service) LogoutWithLifecycle(
	ctx context.Context,
	accessToken string,
	remoteAddr string,
	lockSession func(sessionID string) func(),
	afterRevoke func(sessionID string),
) (string, error) {
	session, err := LookupActiveProductionSession(ctx, s.sessionStore, s.cfg, accessToken)
	if err != nil {
		s.logger.Warn("logout rejected: session not found, expired, or subject mismatch",
			slog.String("remote_addr", remoteAddr),
		)
		return "", ErrUnauthorized
	}

	var unlock func()
	if lockSession != nil {
		unlock = lockSession(session.ID)
	}

	pepper := s.cfg.EffectivePepper()
	tokenHash := HashToken(accessToken, pepper)

	now := time.Now().UTC()
	_, err = s.sessionStore.RevokeSessionByTokenHash(ctx, tokenHash, now)
	if err != nil {
		if unlock != nil {
			unlock()
		}
		return "", ErrUnauthorized
	}

	if afterRevoke != nil {
		afterRevoke(session.ID)
	}
	if unlock != nil {
		unlock()
	}

	s.auditLogger.Log(audit.Event{
		ActorType:  audit.ActorTypeAdmin,
		ActorID:    session.ID,
		Action:     "logout",
		TargetType: "relay",
		TargetID:   "admin_session",
		Outcome:    "ok",
	})

	return session.ID, nil
}
