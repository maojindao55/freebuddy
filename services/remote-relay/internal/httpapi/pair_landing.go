package httpapi

import (
	"net/http"
)

const pairLandingHTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>FreeBuddy 电脑配对</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      background: #f8fafc;
      color: #0f172a;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #0f172a; color: #f8fafc; }
      .card { background: #1e293b; border-color: rgba(148, 163, 184, 0.25); }
      .muted { color: #94a3b8; }
    }
    .card {
      max-width: 420px;
      width: 100%;
      padding: 28px 24px;
      border-radius: 16px;
      background: #ffffff;
      border: 1px solid rgba(15, 23, 42, 0.1);
      box-shadow: 0 10px 30px rgba(15, 23, 42, 0.06);
      text-align: center;
      box-sizing: border-box;
    }
    h1 { margin: 0 0 12px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 10px; font-size: 14px; line-height: 1.65; }
    .muted { color: #64748b; font-size: 13px; margin-top: 14px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>请使用微信「扫一扫」</h1>
    <p>打开微信，使用「扫一扫」扫描电脑端 FreeBuddy 设置页显示的二维码，即可直接进入微信小程序并绑定电脑。</p>
    <p class="muted">也可以在微信中搜索打开「FreeBuddy」小程序后，点击「扫描电脑二维码」或手动输入连接信息完成配对。</p>
  </main>
</body>
</html>
`

// PairLandingHandler serves a static, non-logging fallback guidance page at /pair/v1
// when a user opens the WeChat ordinary-link QR URL outside WeChat.
// It deliberately ignores and never reflects query parameters.
func PairLandingHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write([]byte(pairLandingHTML))
		}
	}
}

// WeChatVerifyFileHandler serves the static verification txt file required by WeChat MP
// "扫普通链接二维码打开小程序" domain ownership verification.
func WeChatVerifyFileHandler(content string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write([]byte(content))
		}
	}
}
