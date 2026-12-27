package auth

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// YearReviewCode returns one public, reusable mini program code. Neither the page
// nor the scene comes from a request. It contains no pairing or account data.
func (c *WeChatClient) YearReviewCode(ctx context.Context) ([]byte, error) {
	if c.appID == "" || c.appSecret == "" {
		return nil, ErrWeChatUpstream
	}
	const payload = `{"scene":"year-review","page":"pages/year-review/year-review","width":430,"env_version":"release","check_path":true}`
	const maxSize = 256 << 10
	for attempt := 0; attempt < 2; attempt++ {
		token, err := c.GetStableAccessToken(ctx, attempt > 0)
		if err != nil {
			return nil, ErrWeChatUpstream
		}
		target := c.baseURL + "/wxa/getwxacodeunlimit?access_token=" + url.QueryEscape(token)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, strings.NewReader(payload))
		if err != nil {
			return nil, ErrWeChatUpstream
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := c.httpClient.Do(req)
		if err != nil {
			return nil, ErrWeChatUpstream
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, maxSize+1))
		resp.Body.Close()
		if err != nil || resp.StatusCode != http.StatusOK || len(body) > maxSize {
			return nil, ErrWeChatUpstream
		}
		// WeChat can return JSON errors with status 200. Don't relay or log them.
		switch http.DetectContentType(body) {
		case "image/png", "image/jpeg":
			return body, nil
		}
		var failure struct {
			Code int `json:"errcode"`
		}
		if json.Unmarshal(body, &failure) != nil || !isWeChatTokenExpiredErr(failure.Code) {
			break
		}
	}
	return nil, ErrWeChatUpstream
}
