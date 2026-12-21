package httpapi

import (
	"log/slog"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
)

const (
	defaultMaxRateLimitEntries = 10000
	defaultRateLimitStaleAfter = 10 * time.Minute
	defaultRateLimitSweepEvery = 1 * time.Minute
)

// clientIP extracts a normalized client IP address from an incoming HTTP request.
// Proxy headers (X-Forwarded-For, X-Real-IP) are only honored when trustProxy is true.
func clientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			// Scan right-to-left: the trusted edge reverse proxy (e.g. Caddy) appends the
			// direct peer IP as the rightmost entry, preventing spoofed leftmost headers
			// from bypassing per-IP limits.
			parts := strings.Split(xff, ",")
			for i := len(parts) - 1; i >= 0; i-- {
				if ip := normalizeIP(parts[i]); ip != "" {
					return ip
				}
			}
		}
		if xri := r.Header.Get("X-Real-IP"); xri != "" {
			if ip := normalizeIP(xri); ip != "" {
				return ip
			}
		}
	}
	if ip := normalizeIP(r.RemoteAddr); ip != "" {
		return ip
	}
	return "unknown"
}

func normalizeIP(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if host, _, err := net.SplitHostPort(s); err == nil {
		s = host
	}
	s = strings.Trim(s, "[]")
	if ip := net.ParseIP(s); ip != nil {
		return ip.String()
	}
	return ""
}

type tokenBucket struct {
	tokens   float64
	lastSeen time.Time
}

// IPRateLimiter implements a bounded-memory, per-IP token bucket rate limiter.
type IPRateLimiter struct {
	mu         sync.Mutex
	ratePerSec float64
	burst      float64
	maxEntries int
	staleAfter time.Duration
	sweepEvery time.Duration
	lastSweep  time.Time
	now        func() time.Time
	buckets    map[string]*tokenBucket
}

// NewIPRateLimiter creates a per-IP token bucket allowing up to perMinute requests per minute
// (with burst equal to perMinute). A non-positive perMinute disables limiting.
func NewIPRateLimiter(perMinute int) *IPRateLimiter {
	if perMinute <= 0 {
		return &IPRateLimiter{}
	}
	return &IPRateLimiter{
		ratePerSec: float64(perMinute) / 60.0,
		burst:      float64(perMinute),
		maxEntries: defaultMaxRateLimitEntries,
		staleAfter: defaultRateLimitStaleAfter,
		sweepEvery: defaultRateLimitSweepEvery,
		now:        time.Now,
		buckets:    make(map[string]*tokenBucket),
	}
}

// Allow checks whether key may perform one action at the current time.
// When denied, retryAfter is at least 1 second.
func (l *IPRateLimiter) Allow(key string) (bool, time.Duration) {
	if l == nil || l.ratePerSec <= 0 {
		return true, 0
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	nowFn := l.now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()

	if l.buckets == nil {
		l.buckets = make(map[string]*tokenBucket)
	}

	if l.lastSweep.IsZero() {
		l.lastSweep = now
	} else if now.Sub(l.lastSweep) >= l.sweepEvery || (l.maxEntries > 0 && len(l.buckets) >= l.maxEntries) {
		l.sweepLocked(now)
	}

	b, exists := l.buckets[key]
	if !exists {
		if l.maxEntries > 0 && len(l.buckets) >= l.maxEntries {
			l.evictOldestLocked()
		}
		l.buckets[key] = &tokenBucket{
			tokens:   l.burst - 1.0,
			lastSeen: now,
		}
		return true, 0
	}

	elapsed := now.Sub(b.lastSeen).Seconds()
	if elapsed > 0 {
		b.tokens = math.Min(l.burst, b.tokens+elapsed*l.ratePerSec)
	}
	b.lastSeen = now

	if b.tokens >= 1.0 {
		b.tokens -= 1.0
		return true, 0
	}

	deficit := 1.0 - b.tokens
	waitSeconds := math.Ceil(deficit / l.ratePerSec)
	if waitSeconds < 1 {
		waitSeconds = 1
	}
	return false, time.Duration(waitSeconds) * time.Second
}

func (l *IPRateLimiter) sweepLocked(now time.Time) {
	cutoff := now.Add(-l.staleAfter)
	for k, b := range l.buckets {
		if b.lastSeen.Before(cutoff) {
			delete(l.buckets, k)
		}
	}
	l.lastSweep = now
}

func (l *IPRateLimiter) evictOldestLocked() {
	var oldestKey string
	var oldestTime time.Time
	for k, b := range l.buckets {
		if oldestKey == "" || b.lastSeen.Before(oldestTime) {
			oldestKey = k
			oldestTime = b.lastSeen
		}
	}
	if oldestKey != "" {
		delete(l.buckets, oldestKey)
	}
}

// RouteRateLimiter groups per-route IP rate limiters for the Relay HTTP API.
type RouteRateLimiter struct {
	trustProxy   bool
	pairingStart *IPRateLimiter
	pairingClaim *IPRateLimiter
	auth         *IPRateLimiter
	api          *IPRateLimiter
}

// NewRouteRateLimiter constructs route-scoped limiters from server configuration.
func NewRouteRateLimiter(cfg config.Config) *RouteRateLimiter {
	return &RouteRateLimiter{
		trustProxy:   cfg.TrustProxy,
		pairingStart: NewIPRateLimiter(cfg.RateLimitPairingStartPerMin),
		pairingClaim: NewIPRateLimiter(cfg.RateLimitPairingClaimPerMin),
		auth:         NewIPRateLimiter(cfg.RateLimitAuthPerMin),
		api:          NewIPRateLimiter(cfg.RateLimitAPIPerMin),
	}
}

func (rl *RouteRateLimiter) selectLimiter(path string) (string, *IPRateLimiter) {
	switch path {
	case "/healthz", "/readyz", "/v1/transfers/upload", "/v1/transfers/download":
		return "", nil
	case "/v1/pairings/start":
		return "pairing_start", rl.pairingStart
	case "/v1/pairings/claim", "/v1/pairings/preview", "/v1/pairings/cancel":
		return "pairing_claim", rl.pairingClaim
	case "/v1/auth/wechat", "/v1/auth/refresh", "/v1/account/start", "/v1/account/confirm", "/v1/account/host-session":
		return "auth", rl.auth
	default:
		return "api", rl.api
	}
}

// Middleware enforces per-IP rate limits and returns protocol-compliant 429 responses.
func (rl *RouteRateLimiter) Middleware(logger *slog.Logger) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if rl == nil {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			bucketName, limiter := rl.selectLimiter(r.URL.Path)
			if limiter == nil {
				next.ServeHTTP(w, r)
				return
			}
			ip := clientIP(r, rl.trustProxy)
			if allowed, retryAfter := limiter.Allow(ip); !allowed {
				retrySec := int(math.Ceil(retryAfter.Seconds()))
				if retrySec < 1 {
					retrySec = 1
				}
				w.Header().Set("Retry-After", strconv.Itoa(retrySec))
				if logger != nil {
					logger.Warn("http rate limit exceeded",
						slog.String("bucket", bucketName),
						slog.String("method", r.Method),
						slog.String("path", r.URL.Path),
						slog.Int("retry_after_seconds", retrySec),
					)
				}
				writeStructuredError(w, http.StatusTooManyRequests, protocol.ErrCodeBackpressure, "rate limit exceeded; please retry later", true)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// WSConnLimiter bounds concurrent WebSocket connections globally and per client IP.
type WSConnLimiter struct {
	mu       sync.Mutex
	maxPerIP int
	maxTotal int
	total    int
	perIP    map[string]int
}

// NewWSConnLimiter constructs a concurrent WebSocket connection limiter.
// Non-positive limits disable the corresponding cap.
func NewWSConnLimiter(maxPerIP, maxTotal int) *WSConnLimiter {
	return &WSConnLimiter{
		maxPerIP: maxPerIP,
		maxTotal: maxTotal,
		perIP:    make(map[string]int),
	}
}

// Acquire reserves a WebSocket connection slot for ip. Call the returned release function
// when the connection handler exits.
func (l *WSConnLimiter) Acquire(ip string) (func(), bool, string) {
	if l == nil || (l.maxPerIP <= 0 && l.maxTotal <= 0) {
		return func() {}, true, ""
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	if l.maxTotal > 0 && l.total >= l.maxTotal {
		return nil, false, "server websocket connection limit reached"
	}
	if l.maxPerIP > 0 && l.perIP[ip] >= l.maxPerIP {
		return nil, false, "per-ip websocket connection limit reached"
	}

	l.total++
	l.perIP[ip]++

	var once sync.Once
	release := func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			if l.total > 0 {
				l.total--
			}
			if count := l.perIP[ip]; count <= 1 {
				delete(l.perIP, ip)
			} else {
				l.perIP[ip] = count - 1
			}
		})
	}
	return release, true, ""
}

// ActiveTotal returns the current number of active WebSocket slots held.
func (l *WSConnLimiter) ActiveTotal() int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.total
}

// ActiveForIP returns the current number of active WebSocket slots held for ip.
func (l *WSConnLimiter) ActiveForIP(ip string) int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.perIP[ip]
}

// wsConnGuard enforces concurrent WebSocket caps prior to upgrading the HTTP connection.
func wsConnGuard(limiter *WSConnLimiter, trustProxy bool, logger *slog.Logger, next http.HandlerFunc) http.HandlerFunc {
	if limiter == nil {
		return next
	}
	return func(w http.ResponseWriter, r *http.Request) {
		ip := clientIP(r, trustProxy)
		release, ok, reason := limiter.Acquire(ip)
		if !ok {
			w.Header().Set("Retry-After", "5")
			if logger != nil {
				logger.Warn("websocket connection rejected by concurrency limiter",
					slog.String("path", r.URL.Path),
					slog.String("reason", reason),
				)
			}
			writeStructuredError(w, http.StatusTooManyRequests, protocol.ErrCodeBackpressure, reason, true)
			return
		}
		defer release()
		next(w, r)
	}
}
