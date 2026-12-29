package httpapi

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/audit"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/registry"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/router"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

// Server encapsulates the HTTP server and API routing.
type Server struct {
	cfg          config.Config
	db           *store.DB
	logger       *slog.Logger
	auditLogger  *audit.Logger
	registry     *registry.Registry
	router       *router.Router
	sessionStore store.SessionStore
	pairingStore store.PairingStore
	profileStore store.ProfileStore
	authService  *auth.Service
	httpServer   *http.Server
	mux          *http.ServeMux
	handler      http.Handler
	rateLimiter  *RouteRateLimiter
	wsLimiter    *WSConnLimiter
	gcMu         sync.Mutex
	gcCancel     context.CancelFunc
	gcDone       chan struct{}
}

// NewServer creates and initializes a new HTTP API Server.
func NewServer(cfg config.Config, db *store.DB, logger *slog.Logger) *Server {
	if logger == nil {
		logger = slog.Default()
	}

	auditLogger := audit.NewLogger(logger)
	reg := registry.New(logger, auditLogger)
	rtr := router.New(cfg, reg, logger, auditLogger)

	var sessionStore store.SessionStore
	var pairingStore store.PairingStore
	var profileStore store.ProfileStore
	if db != nil && db.DB != nil {
		sessionStore = store.NewSessionStore(db.DB)
		hostStore := store.NewPairingStore(db.DB)
		if subject := auth.ComputeAdminSubject(cfg.WeChatAppID, cfg.AdminOpenID); subject != "" {
			if err := hostStore.AdoptLegacyHosts(context.Background(), subject); err != nil {
				logger.Error("legacy computer ownership migration failed", slog.String("error", err.Error()))
			}
		}
		pairingStore = hostStore
		profileStore = store.NewProfileStore(db.DB)
	}
	rtr.SetHostStore(pairingStore)
	authService := auth.NewService(cfg, sessionStore, nil, logger, auditLogger)
	transferManager := NewTransferManager()

	mux := http.NewServeMux()

	// Register core health endpoints
	mux.HandleFunc("/healthz", HealthzHandler())
	mux.HandleFunc("/readyz", ReadyzHandler(db))

	// Register HTTP Auth endpoints (protocol/remote/v1/http.schema.json)
	mux.HandleFunc("/v1/auth/wechat", WeChatAuthHandler(authService, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/auth/refresh", RefreshAuthHandlerWithLifecycle(authService, reg, rtr, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/sessions/logout", LogoutHandlerWithRouter(authService, reg, rtr, cfg, logger, auditLogger))

	if db != nil && db.DB != nil {
		accounts := desktopAccounts{
			cfg:      cfg,
			admins:   sessionStore,
			hosts:    pairingStore,
			profiles: profileStore,
			sessions: store.DesktopSessions{DB: db.DB},
			nonces:   newHostNonceReplayCache(),
		}
		mux.HandleFunc("POST /v1/account/start", accounts.start)
		mux.HandleFunc("POST /v1/account/confirm", accounts.confirm)
		mux.HandleFunc("POST /v1/account/host-session", accounts.fromHost)
		mux.HandleFunc("GET /v1/account/me", accounts.me)
		mux.HandleFunc("POST /v1/account/logout", accounts.logout)
	}

	// Register Pairing & Profile endpoints (protocol/remote/v1/http.schema.json)
	mux.HandleFunc("/v1/pairings/start", PairingStartHandler(pairingStore, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/pairings/claim", PairingClaimHandlerWithRegistry(pairingStore, sessionStore, reg, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/pairings/preview", PairingPreviewHandler(pairingStore, sessionStore, cfg))
	mux.HandleFunc("/v1/pairings/cancel", PairingCancelHandler(pairingStore, logger, auditLogger))
	mux.HandleFunc("/v1/hosts", ListHostsHandler(pairingStore, sessionStore, reg, cfg))
	mux.HandleFunc("/v1/hosts/revoke", HostRevokeHandler(pairingStore, sessionStore, reg, rtr, cfg, auditLogger))
	mux.HandleFunc("/v1/profile", ProfileHandler(profileStore, sessionStore, authService, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/hosts/owner-profile", HostOwnerProfileHandler(pairingStore, profileStore, cfg, logger))
	mux.HandleFunc("/v1/wechat/media/", WeChatPendingMediaHandler(profileStore))
	mux.HandleFunc("GET /v1/wechat/year-review-code", yearReviewCodeHandler(authService.WeChatClient()))
	mux.HandleFunc("/v1/wechat/callback", WeChatCallbackHandler(profileStore, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/attachments/upload", AttachmentUploadHandler(transferManager, rtr, sessionStore, cfg, logger, auditLogger))
	mux.HandleFunc("/v1/media/tickets", MediaTicketsHandler(transferManager, rtr, sessionStore, cfg))
	mux.HandleFunc("/v1/media", MediaDownloadHandler(transferManager, rtr, logger))
	mux.HandleFunc("/v1/transfers/upload", HostTransferUploadHandler(transferManager, logger))
	mux.HandleFunc("/v1/transfers/download", HostTransferDownloadHandler(transferManager, logger))
	mux.HandleFunc("/pair/v1", PairLandingHandler())
	mux.HandleFunc("/pair/", PairLandingHandler())
	if cfg.WeChatQRVerifyFilename != "" && cfg.WeChatQRVerifyContent != "" {
		verifyHandler := WeChatVerifyFileHandler(cfg.WeChatQRVerifyContent)
		mux.HandleFunc("/pair/"+cfg.WeChatQRVerifyFilename, verifyHandler)
		mux.HandleFunc("/pair/v1/"+cfg.WeChatQRVerifyFilename, verifyHandler)
		mux.HandleFunc("/"+cfg.WeChatQRVerifyFilename, verifyHandler)
	}

	rateLimiter := NewRouteRateLimiter(cfg)
	wsLimiter := NewWSConnLimiter(cfg.MaxWSConnsPerIP, cfg.MaxTotalWSConns)

	// Register WebSocket endpoints
	mux.HandleFunc("/v1/ws/admin", wsConnGuard(wsLimiter, cfg.TrustProxy, logger, AdminWSHandler(rtr, reg, sessionStore, cfg, logger, auditLogger)))
	mux.HandleFunc("/v1/ws/host", wsConnGuard(wsLimiter, cfg.TrustProxy, logger, HostWSHandler(rtr, reg, pairingStore, cfg, logger, auditLogger)))

	// Compose middleware chain
	var handler http.Handler = mux
	handler = rateLimiter.Middleware(logger)(handler)
	handler = RequestLogger(logger)(handler)
	handler = Recovery(logger)(handler)
	handler = SecurityHeaders(handler)

	httpServer := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           handler,
		ReadHeaderTimeout: cfg.HTTPReadHeaderTimeout,
		ReadTimeout:       cfg.HTTPReadTimeout,
		WriteTimeout:      cfg.HTTPWriteTimeout,
		IdleTimeout:       cfg.HTTPIdleTimeout,
		MaxHeaderBytes:    1 << 20, // 1 MiB max headers
	}

	return &Server{
		cfg:          cfg,
		db:           db,
		logger:       logger,
		auditLogger:  auditLogger,
		registry:     reg,
		router:       rtr,
		sessionStore: sessionStore,
		pairingStore: pairingStore,
		profileStore: profileStore,
		authService:  authService,
		httpServer:   httpServer,
		mux:          mux,
		handler:      handler,
		rateLimiter:  rateLimiter,
		wsLimiter:    wsLimiter,
	}
}

// PairingStore returns the pairing store.
func (s *Server) PairingStore() store.PairingStore {
	return s.pairingStore
}

// ProfileStore returns the owner profile store.
func (s *Server) ProfileStore() store.ProfileStore {
	return s.profileStore
}

// AuthService returns the authentication service.
func (s *Server) AuthService() *auth.Service {
	return s.authService
}

// SessionStore returns the session store.
func (s *Server) SessionStore() store.SessionStore {
	return s.sessionStore
}

// SetWeChatClient allows injecting a custom WeChatClient (e.g. for testing with fake WeChat server).
func (s *Server) SetWeChatClient(client *auth.WeChatClient) {
	if s.authService != nil {
		s.authService.SetWeChatClient(client)
	}
}

// Registry returns the connection registry.
func (s *Server) Registry() *registry.Registry {
	return s.registry
}

// Router returns the message router.
func (s *Server) Router() *router.Router {
	return s.router
}

// Handler returns the root HTTP handler for testing.
func (s *Server) Handler() http.Handler {
	return s.handler
}

// Start runs the HTTP server and blocks until it is shut down or an error occurs.
func (s *Server) Start() error {
	s.startPairingGC()
	defer s.stopPairingGC()

	s.logger.Info("starting http server", slog.String("addr", s.cfg.ListenAddr))
	if err := s.httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("http server failed: %w", err)
	}
	return nil
}

// CleanupExpiredPairings deletes unclaimed pairing rows older than PairingRetention past expiry.
func (s *Server) CleanupExpiredPairings(ctx context.Context, now time.Time) (int64, error) {
	if s.pairingStore == nil {
		return 0, nil
	}
	cutoff := now.UTC().Add(-s.cfg.PairingRetention)
	return s.pairingStore.DeleteExpiredUnclaimedPairings(ctx, cutoff)
}

func (s *Server) startPairingGC() {
	if s.pairingStore == nil || s.cfg.PairingGCInterval <= 0 {
		return
	}
	s.gcMu.Lock()
	if s.gcCancel != nil {
		s.gcMu.Unlock()
		return
	}
	gcCtx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.gcCancel = cancel
	s.gcDone = done
	s.gcMu.Unlock()

	go func() {
		defer close(done)
		runPass := func() {
			passCtx, passCancel := context.WithTimeout(gcCtx, 5*time.Second)
			defer passCancel()
			deleted, err := s.CleanupExpiredPairings(passCtx, time.Now().UTC())
			if err != nil {
				if !errors.Is(err, context.Canceled) {
					s.logger.Warn("expired pairing cleanup failed", slog.String("error", err.Error()))
				}
				return
			}
			if deleted > 0 {
				s.logger.Info("cleaned up expired unclaimed pairings", slog.Int64("deleted", deleted))
			}
		}

		runPass()
		ticker := time.NewTicker(s.cfg.PairingGCInterval)
		defer ticker.Stop()
		for {
			select {
			case <-gcCtx.Done():
				return
			case <-ticker.C:
				runPass()
			}
		}
	}()
}

func (s *Server) stopPairingGC() {
	s.gcMu.Lock()
	cancel := s.gcCancel
	done := s.gcDone
	s.gcCancel = nil
	s.gcDone = nil
	s.gcMu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

// Shutdown gracefully stops the HTTP server.
// It notifies active WebSocket connections with server.draining, closes them, and shuts down HTTP.
func (s *Server) Shutdown(ctx context.Context) error {
	s.stopPairingGC()
	s.logger.Info("initiating graceful shutdown: sending server.draining to all connections")

	// 1. Mark server as draining
	s.registry.SetDraining(true)

	// 2. Broadcast server.draining frame to all active admin and host connections
	drainingEnv := protocol.NewServerDrainingEnvelope(protocol.GenerateConnectionID(), "shutdown", 1000)
	for _, admin := range s.registry.GetAdmins() {
		_ = admin.SendEnvelope(drainingEnv)
	}
	for _, host := range s.registry.GetHosts() {
		_ = host.SendEnvelope(drainingEnv)
	}

	// 3. Allow a brief moment for pending writes to flush
	select {
	case <-time.After(50 * time.Millisecond):
	case <-ctx.Done():
	}

	// 4. Explicitly close all active upgraded WebSocket connections
	s.registry.CloseAll("server_draining")

	// 5. Shutdown underlying HTTP server
	return s.httpServer.Shutdown(ctx)
}
