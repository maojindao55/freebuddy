package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	defaultWeChatBaseURL   = "https://api.weixin.qq.com"
	defaultWeChatTimeout   = 5 * time.Second
	maxWeChatResponseBytes = 65536 // 64 KiB
)

var (
	// ErrWeChatAuthFailed indicates WeChat returned an authentication or business error.
	ErrWeChatAuthFailed = errors.New("wechat authentication failed")
	// ErrWeChatInvalidCode indicates the provided js_code was invalid or expired (errcode 40029).
	ErrWeChatInvalidCode = errors.New("invalid or expired wechat code")
	// ErrWeChatRateLimited indicates WeChat API rate limit was exceeded (errcode 45011).
	ErrWeChatRateLimited = errors.New("wechat rate limit reached")
	// ErrWeChatUpstream indicates a network or upstream server error connecting to WeChat.
	ErrWeChatUpstream = errors.New("wechat upstream service error")
	// ErrWeChatContentRisky indicates WeChat content moderation rejected the submitted content.
	ErrWeChatContentRisky = errors.New("wechat content moderation rejected content")
	// ErrWeChatOpenIDUnavailable indicates an ephemeral OpenID is absent and requires a fresh wx.login code.
	ErrWeChatOpenIDUnavailable = errors.New("wechat openid unavailable; fresh login code required")
)

// WeChatClientConfig configures the WeChat HTTP client.
type WeChatClientConfig struct {
	BaseURL    string
	AppID      string
	AppSecret  string
	HTTPClient *http.Client
	Now        func() time.Time
}

// WeChatClient handles interaction with WeChat's code2Session and content moderation endpoints.
type WeChatClient struct {
	baseURL              string
	appID                string
	appSecret            string
	httpClient           *http.Client
	now                  func() time.Time
	tokenMu              sync.Mutex
	accessToken          string
	accessTokenExpiresAt time.Time
}

// NewWeChatClient initializes a new WeChat API client.
func NewWeChatClient(cfg WeChatClientConfig) *WeChatClient {
	baseURL := strings.TrimRight(cfg.BaseURL, "/")
	if baseURL == "" {
		baseURL = defaultWeChatBaseURL
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{
			Timeout: defaultWeChatTimeout,
		}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &WeChatClient{
		baseURL:    baseURL,
		appID:      cfg.AppID,
		appSecret:  cfg.AppSecret,
		httpClient: client,
		now:        nowFn,
	}
}

// Code2SessionResult contains the safe extracted identity returned by WeChat.
// Note: session_key is intentionally discarded to prevent secret retention.
type Code2SessionResult struct {
	OpenID  string
	UnionID string
}

type wechatRawResponse struct {
	OpenID     string `json:"openid"`
	SessionKey string `json:"session_key"`
	UnionID    string `json:"unionid"`
	ErrCode    int    `json:"errcode"`
	ErrMsg     string `json:"errmsg"`
}

// Code2Session exchanges an authorization code for OpenID via WeChat's jscode2session endpoint.
// Invariant: This function NEVER prints, logs, or formats errors containing AppSecret, code, or session_key.
func (c *WeChatClient) Code2Session(ctx context.Context, code string) (*Code2SessionResult, error) {
	if strings.TrimSpace(code) == "" {
		return nil, ErrWeChatInvalidCode
	}

	u, err := url.Parse(c.baseURL + "/sns/jscode2session")
	if err != nil {
		return nil, fmt.Errorf("invalid wechat endpoint url: %w", err)
	}

	q := u.Query()
	q.Set("appid", c.appID)
	q.Set("secret", c.appSecret)
	q.Set("js_code", code)
	q.Set("grant_type", "authorization_code")
	u.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("failed to create wechat request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		// Strictly avoid wrapping req or u which contains secrets
		return nil, fmt.Errorf("%w: transport failure", ErrWeChatUpstream)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: status %d", ErrWeChatUpstream, resp.StatusCode)
	}

	if resp.ContentLength > maxWeChatResponseBytes {
		return nil, fmt.Errorf("%w: response exceeded size limit", ErrWeChatUpstream)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxWeChatResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read response failed", ErrWeChatUpstream)
	}

	if int64(len(body)) > maxWeChatResponseBytes {
		return nil, fmt.Errorf("%w: response exceeded size limit", ErrWeChatUpstream)
	}

	var raw wechatRawResponse
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, fmt.Errorf("%w: decode response failed", ErrWeChatUpstream)
	}

	// SessionKey is discarded and never retained or logged

	if raw.ErrCode != 0 {
		switch raw.ErrCode {
		case 40029:
			return nil, ErrWeChatInvalidCode
		case 45011:
			return nil, ErrWeChatRateLimited
		default:
			return nil, fmt.Errorf("%w (errcode %d)", ErrWeChatAuthFailed, raw.ErrCode)
		}
	}

	if raw.OpenID == "" {
		return nil, fmt.Errorf("%w: response missing openid", ErrWeChatAuthFailed)
	}

	return &Code2SessionResult{
		OpenID:  raw.OpenID,
		UnionID: raw.UnionID,
	}, nil
}

type wechatStableTokenResponse struct {
	AccessToken string `json:"access_token"`
	ExpiresIn   int    `json:"expires_in"`
	ErrCode     int    `json:"errcode"`
	ErrMsg      string `json:"errmsg"`
}

type wechatMsgSecCheckResponse struct {
	ErrCode int    `json:"errcode"`
	ErrMsg  string `json:"errmsg"`
	Result  struct {
		Suggest string `json:"suggest"`
		Label   int    `json:"label"`
	} `json:"result"`
}

type wechatMediaCheckAsyncResponse struct {
	ErrCode int    `json:"errcode"`
	ErrMsg  string `json:"errmsg"`
	TraceID string `json:"trace_id"`
}

func (c *WeChatClient) postJSON(ctx context.Context, targetURL string, payload any, out any) error {
	rawReq, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("%w: marshal request failed", ErrWeChatUpstream)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(rawReq))
	if err != nil {
		return fmt.Errorf("%w: create request failed", ErrWeChatUpstream)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("%w: transport failure", ErrWeChatUpstream)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: status %d", ErrWeChatUpstream, resp.StatusCode)
	}
	if resp.ContentLength > maxWeChatResponseBytes {
		return fmt.Errorf("%w: response exceeded size limit", ErrWeChatUpstream)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxWeChatResponseBytes+1))
	if err != nil {
		return fmt.Errorf("%w: read response failed", ErrWeChatUpstream)
	}
	if int64(len(body)) > maxWeChatResponseBytes {
		return fmt.Errorf("%w: response exceeded size limit", ErrWeChatUpstream)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("%w: decode response failed", ErrWeChatUpstream)
	}
	return nil
}

// GetStableAccessToken fetches or returns a cached WeChat stable access_token.
// Invariant: Never logs or formats errors containing AppSecret or access_token.
func (c *WeChatClient) GetStableAccessToken(ctx context.Context, forceRefresh bool) (string, error) {
	now := c.now()
	c.tokenMu.Lock()
	if !forceRefresh && c.accessToken != "" && now.Before(c.accessTokenExpiresAt) {
		tok := c.accessToken
		c.tokenMu.Unlock()
		return tok, nil
	}
	c.tokenMu.Unlock()

	var raw wechatStableTokenResponse
	if err := c.postJSON(ctx, c.baseURL+"/cgi-bin/stable_token", map[string]any{
		"grant_type":    "client_credential",
		"appid":         c.appID,
		"secret":        c.appSecret,
		"force_refresh": forceRefresh,
	}, &raw); err != nil {
		return "", err
	}
	if raw.ErrCode != 0 {
		return "", fmt.Errorf("%w: stable_token failed (errcode %d)", ErrWeChatUpstream, raw.ErrCode)
	}
	if raw.AccessToken == "" {
		return "", fmt.Errorf("%w: stable_token returned empty token", ErrWeChatUpstream)
	}

	ttl := time.Duration(raw.ExpiresIn) * time.Second
	if ttl > 6*time.Minute {
		ttl -= 5 * time.Minute
	} else if ttl > 2*time.Second {
		ttl /= 2
	} else {
		ttl = 0
	}

	c.tokenMu.Lock()
	c.accessToken = raw.AccessToken
	c.accessTokenExpiresAt = c.now().Add(ttl)
	c.tokenMu.Unlock()
	return raw.AccessToken, nil
}

func isWeChatTokenExpiredErr(errCode int) bool {
	return errCode == 40001 || errCode == 42001 || errCode == 40014
}

// MsgSecCheck invokes WeChat wxa/msg_sec_check (v2, scene=1 profile) synchronously.
func (c *WeChatClient) MsgSecCheck(ctx context.Context, openID, content string) error {
	if strings.TrimSpace(content) == "" {
		return nil
	}
	if strings.TrimSpace(openID) == "" {
		return ErrWeChatOpenIDUnavailable
	}

	for attempt := 0; attempt < 2; attempt++ {
		tok, err := c.GetStableAccessToken(ctx, attempt > 0)
		if err != nil {
			return err
		}
		target := fmt.Sprintf("%s/wxa/msg_sec_check?access_token=%s", c.baseURL, url.QueryEscape(tok))
		var raw wechatMsgSecCheckResponse
		if err := c.postJSON(ctx, target, map[string]any{
			"content": content,
			"version": 2,
			"scene":   1,
			"openid":  openID,
		}, &raw); err != nil {
			return err
		}
		if isWeChatTokenExpiredErr(raw.ErrCode) && attempt == 0 {
			continue
		}
		if raw.ErrCode != 0 {
			return fmt.Errorf("%w: msg_sec_check failed (errcode %d)", ErrWeChatUpstream, raw.ErrCode)
		}
		if raw.Result.Suggest != "pass" {
			return ErrWeChatContentRisky
		}
		return nil
	}
	return fmt.Errorf("%w: msg_sec_check failed", ErrWeChatUpstream)
}

// MediaCheckAsync invokes WeChat wxa/media_check_async (v2, media_type=2 image, scene=1 profile).
func (c *WeChatClient) MediaCheckAsync(ctx context.Context, openID, mediaURL string) (string, error) {
	if strings.TrimSpace(openID) == "" {
		return "", ErrWeChatOpenIDUnavailable
	}
	if strings.TrimSpace(mediaURL) == "" {
		return "", fmt.Errorf("%w: mediaURL is required", ErrWeChatUpstream)
	}

	for attempt := 0; attempt < 2; attempt++ {
		tok, err := c.GetStableAccessToken(ctx, attempt > 0)
		if err != nil {
			return "", err
		}
		target := fmt.Sprintf("%s/wxa/media_check_async?access_token=%s", c.baseURL, url.QueryEscape(tok))
		var raw wechatMediaCheckAsyncResponse
		if err := c.postJSON(ctx, target, map[string]any{
			"media_url":  mediaURL,
			"media_type": 2,
			"version":    2,
			"scene":      1,
			"openid":     openID,
		}, &raw); err != nil {
			return "", err
		}
		if isWeChatTokenExpiredErr(raw.ErrCode) && attempt == 0 {
			continue
		}
		if raw.ErrCode != 0 || raw.TraceID == "" {
			return "", fmt.Errorf("%w: media_check_async failed (errcode %d)", ErrWeChatUpstream, raw.ErrCode)
		}
		return raw.TraceID, nil
	}
	return "", fmt.Errorf("%w: media_check_async failed", ErrWeChatUpstream)
}
