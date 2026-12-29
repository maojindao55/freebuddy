package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
)

func TestYearReviewCode(t *testing.T) {
	var calls, tokens atomic.Int32
	const img = "\x89PNG\r\n\x1a\ncode"
	wechat := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/cgi-bin/stable_token" {
			tokens.Add(1)
			w.Write([]byte(`{"access_token":"fake","expires_in":7200}`))
			return
		}
		if r.URL.Path != "/wxa/getwxacodeunlimit" || r.Method != "POST" || r.URL.Query().Get("access_token") != "fake" {
			t.Error("unexpected code endpoint")
		}
		var params map[string]any
		if json.NewDecoder(r.Body).Decode(&params) != nil || params["page"] != "pages/year-review/year-review" ||
			params["scene"] != "year-review" || params["check_path"] != true || params["env_version"] != "release" {
			t.Error("expected a fixed public page and scene")
		}
		if calls.Add(1) == 1 {
			w.Write([]byte(`{"errcode":42001}`))
			return
		}
		w.Write([]byte(img))
	}))
	defer wechat.Close()
	handler := yearReviewCodeHandler(auth.NewWeChatClient(auth.WeChatClientConfig{BaseURL: wechat.URL, AppID: "test", AppSecret: "example"}))
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rec := httptest.NewRecorder()
			handler(rec, httptest.NewRequest("GET", "/v1/wechat/year-review-code?scene=injected&page=other", nil))
			if rec.Code != 200 || rec.Body.String() != img || rec.Header().Get("Content-Type") != "image/png" {
				t.Error("unexpected image")
			}
		}()
	}
	wg.Wait()
	if calls.Load() != 2 || tokens.Load() != 2 {
		t.Fatal("expected just one refresh, then reuse")
	}
}

func TestYearReviewCodeBackoff(t *testing.T) {
	var calls atomic.Int32
	wechat := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/cgi-bin/stable_token" {
			w.Write([]byte(`{"access_token":"example","expires_in":7200}`))
			return
		}
		calls.Add(1)
		w.Write([]byte(`{"errcode":41030,"errmsg":"private"}`))
	}))
	defer wechat.Close()
	handler := yearReviewCodeHandler(auth.NewWeChatClient(auth.WeChatClientConfig{BaseURL: wechat.URL, AppID: "test", AppSecret: "example"}))
	for range 2 {
		rec := httptest.NewRecorder()
		handler(rec, httptest.NewRequestWithContext(context.Background(), "GET", "/v1/wechat/year-review-code", nil))
		if rec.Code != 503 || strings.Contains(rec.Body.String(), "private") {
			t.Fatal("unexpected public error")
		}
	}
	if calls.Load() != 1 {
		t.Fatal("retried during backoff")
	}
}
