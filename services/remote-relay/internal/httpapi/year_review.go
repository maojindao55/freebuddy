package httpapi

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
)

// One code for every visitor. Cache successes for the process lifetime, coalesce
// concurrent loads, and back off if WeChat has not published the page yet.
func yearReviewCodeHandler(client *auth.WeChatClient) http.HandlerFunc {
	var mu sync.Mutex
	var cached []byte
	var retryAt time.Time
	load := func(ctx context.Context) []byte {
		mu.Lock()
		defer mu.Unlock()
		if cached == nil && time.Now().After(retryAt) && ctx.Err() == nil {
			ctx, cancel := context.WithTimeout(ctx, 7*time.Second)
			defer cancel()
			cached, _ = client.YearReviewCode(ctx)
			retryAt = time.Now().Add(time.Minute)
		}
		return cached
	}
	return func(w http.ResponseWriter, r *http.Request) {
		data := load(r.Context())
		if len(data) == 0 {
			w.Header().Set("Retry-After", "60")
			http.Error(w, "mini program code unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=86400")
		w.Header().Set("Content-Type", http.DetectContentType(data))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Write(data)
	}
}
