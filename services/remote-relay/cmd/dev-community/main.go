package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/freebuddy/freebuddy/services/remote-relay/internal/auth"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/config"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/httpapi"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/im"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/protocol"
	"github.com/freebuddy/freebuddy/services/remote-relay/internal/store"
)

const (
	defaultListenAddr = "127.0.0.1:29083"
	devAppID          = "dev_local_community_app"
	devAppSecret      = "dev_local_community_secret"
	devAdminOpenID    = "dev_local_community_admin"
	// Deterministic local-only pepper so desktop dev sessions survive restarts.
	devTokenHashPepper = "dev_local_community_pepper_0123456789"
	devConfirmPath     = "/__dev/account/confirm"
)

var confirmSecretRE = regexp.MustCompile(`^[A-Za-z0-9_-]{32,128}$`)

type devPeerSeed struct {
	key         string
	nickname    string
	bio         string
	agents      []string
	activeText  string
	activeAgent string
}

var devPeerSeeds = []devPeerSeed{
	{
		key:         "xiazhi",
		nickname:    "夏至",
		bio:         "做独立小工具，喜欢打磨交互细节。",
		agents:      []string{"Claude Code", "Codex"},
		activeText:  "死磕离线骑行地图的海拔坡度算法，刚压掉 70% GPS 漂移",
		activeAgent: "Claude Code",
	},
	{
		key:         "xiaochuan",
		nickname:    "小川",
		bio:         "关注效率工具与桌面应用开发。",
		agents:      []string{"Codex"},
		activeText:  "刚把被 AI 删白的 CSS 救回来，正在立防删死代码规矩",
		activeAgent: "Codex",
	},
	{
		key:         "qinghe",
		nickname:    "青禾",
		bio:         "探索多模态与自动化工作流。",
		agents:      []string{"Gemini", "Codex"},
		activeText:  "调教播客中英双语字幕断行，卡在长难句时间轴对齐",
		activeAgent: "Gemini",
	},
	{
		key:         "yunduo",
		nickname:    "云朵",
		bio:         "前端与设计系统爱好者。",
		agents:      []string{"OpenCode", "Codex"},
		activeText:  "通宵把 18 张 Figma 页面拆成可复用 React 组件",
		activeAgent: "OpenCode",
	},
	{
		key:         "milo",
		nickname:    "Milo",
		bio:         "维护几个小型开源项目。",
		agents:      []string{"Codex", "Claude Code"},
		activeText:  "让 Agent 给开源博客重写图片懒加载，正在跑压测对比",
		activeAgent: "",
	},
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "dev-community relay error: %v\n", err)
		os.Exit(1)
	}
}

func validateLoopbackListenAddr(addr string) error {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("invalid LISTEN_ADDR %q: %w", addr, err)
	}
	if host != "127.0.0.1" {
		return fmt.Errorf("LISTEN_ADDR must bind literally to 127.0.0.1, got %q", host)
	}
	if portStr == "" {
		return fmt.Errorf("LISTEN_ADDR must specify a numeric port")
	}
	for i := 0; i < len(portStr); i++ {
		if portStr[i] < '0' || portStr[i] > '9' {
			return fmt.Errorf("LISTEN_ADDR port must be numeric, got %q", portStr)
		}
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("LISTEN_ADDR port out of range: %q", portStr)
	}
	return nil
}

func buildDevConfig(listenAddr, sqlitePath, logLevel string) (config.Config, error) {
	if err := validateLoopbackListenAddr(listenAddr); err != nil {
		return config.Config{}, err
	}
	if strings.TrimSpace(sqlitePath) == "" {
		sqlitePath = ":memory:"
	}
	if strings.TrimSpace(logLevel) == "" {
		logLevel = "warn"
	}
	cfg := config.DefaultConfig()
	cfg.ListenAddr = listenAddr
	cfg.SQLitePath = sqlitePath
	cfg.DevAuthMode = false
	cfg.WeChatPublicSignIn = true
	cfg.WeChatAppID = devAppID
	cfg.WeChatAppSecret = devAppSecret
	cfg.AdminOpenID = devAdminOpenID
	cfg.TokenHashPepper = devTokenHashPepper
	cfg.RateLimitAPIPerMin = 600
	cfg.RateLimitPairingStartPerMin = 60
	cfg.LogLevel = logLevel
	if err := cfg.Validate(); err != nil {
		return config.Config{}, err
	}
	return cfg, nil
}

func setupLogger(cfg config.Config) *slog.Logger {
	var level slog.Level
	switch cfg.LogLevel {
	case "debug":
		level = slog.LevelDebug
	case "info":
		level = slog.LevelInfo
	case "error":
		level = slog.LevelError
	default:
		level = slog.LevelWarn
	}
	return slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: level}))
}

func run() error {
	listenAddr := strings.TrimSpace(os.Getenv("LISTEN_ADDR"))
	if listenAddr == "" {
		listenAddr = defaultListenAddr
	}
	confirmSecret := os.Getenv("DEV_CONFIRM_SECRET")
	if !confirmSecretRE.MatchString(confirmSecret) {
		return errors.New("DEV_CONFIRM_SECRET must match ^[A-Za-z0-9_-]{32,128}$")
	}

	cfg, err := buildDevConfig(listenAddr, os.Getenv("SQLITE_PATH"), os.Getenv("LOG_LEVEL"))
	if err != nil {
		return err
	}

	logger := setupLogger(cfg)
	slog.SetDefault(logger)

	db, err := store.Open(cfg.SQLitePath)
	if err != nil {
		return fmt.Errorf("database initialization failed: %w", err)
	}
	defer db.Close()

	migCtx, migCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer migCancel()
	if err := store.RunMigrations(migCtx, db.DB); err != nil {
		return fmt.Errorf("database migrations failed: %w", err)
	}

	imPath := cfg.SQLitePath
	if imPath != ":memory:" {
		imPath += ".im"
	}
	social, err := im.Open(imPath)
	if err != nil {
		return fmt.Errorf("IM database initialization failed: %w", err)
	}
	defer social.Close()

	srv := httpapi.NewServer(cfg, db, logger)
	srv.RegisterIM(social)

	seedCtx, seedCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer seedCancel()
	if err := seedCommunity(seedCtx, cfg, srv.ProfileStore(), social); err != nil {
		return fmt.Errorf("community seed failed: %w", err)
	}

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen %s failed: %w", cfg.ListenAddr, err)
	}

	httpSrv := &http.Server{
		Handler:           newDevHandler(cfg, db, srv, confirmSecret),
		ReadHeaderTimeout: cfg.HTTPReadHeaderTimeout,
		ReadTimeout:       cfg.HTTPReadTimeout,
		WriteTimeout:      cfg.HTTPWriteTimeout,
		IdleTimeout:       cfg.HTTPIdleTimeout,
		MaxHeaderBytes:    1 << 20,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	errCh := make(chan error, 1)
	go func() {
		logger.Info("dev-community relay listening", slog.String("addr", ln.Addr().String()))
		if serveErr := httpSrv.Serve(ln); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			errCh <- serveErr
			return
		}
		errCh <- nil
	}()

	select {
	case serveErr := <-errCh:
		return serveErr
	case <-ctx.Done():
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), cfg.ShutdownGracePeriod)
		defer shutdownCancel()
		_ = httpSrv.Shutdown(shutdownCtx)
		_ = srv.Shutdown(shutdownCtx)
		return nil
	}
}

func devAdminSubject(cfg config.Config) string {
	return auth.ComputeAdminSubject(cfg.WeChatAppID, cfg.AdminOpenID)
}

func devPublicSubject(cfg config.Config, key string) string {
	return "wechat:" + auth.ComputeAdminSubject(cfg.WeChatAppID, "public-signin") + ":" + auth.ComputeAdminSubject(cfg.WeChatAppID, key)
}

func devMemberSubject(cfg config.Config) string {
	return devPublicSubject(cfg, "dev-member-1")
}

func ensureSeedProfile(ctx context.Context, profiles store.ProfileStore, subject, nickname string, upsert bool) (uid string, created bool, err error) {
	uid, err = profiles.AccountID(ctx, subject)
	if err != nil {
		return "", false, err
	}
	_, err = profiles.GetProfile(ctx, subject)
	if err == nil {
		return uid, false, nil
	}
	if !errors.Is(err, store.ErrProfileNotFound) {
		return "", false, err
	}
	if upsert {
		if err := profiles.UpsertProfile(ctx, &store.OwnerProfileRecord{
			OwnerSubject: subject,
			Nickname:     nickname,
			AvatarStatus: "none",
			UpdatedAt:    time.Now().UTC(),
		}); err != nil {
			return "", false, err
		}
	}
	return uid, true, nil
}

func seedCommunity(ctx context.Context, cfg config.Config, profiles store.ProfileStore, social *im.Service) error {
	// Admin persona (林溪): create account & profile, intentionally leave IM unjoined
	// so developers can exercise the first-time community consent screen.
	if _, _, err := ensureSeedProfile(ctx, profiles, devAdminSubject(cfg), "林溪", true); err != nil {
		return err
	}

	// Regular member persona (阿远): upsert profile last so partial failures retry cleanly.
	memberSubject := devMemberSubject(cfg)
	memberUID, memberIsNew, err := ensureSeedProfile(ctx, profiles, memberSubject, "阿远", false)
	if err != nil {
		return err
	}
	member := im.Principal{UID: memberUID}
	if memberIsNew {
		if _, err := social.Do(ctx, member, "join", im.Request{UID: memberUID}); err != nil {
			return err
		}
		if _, err := social.Do(ctx, member, "profile", im.Request{
			UID:    memberUID,
			Bio:    "做独立产品，喜欢用 Agent 自动化日常开发。",
			Agents: []string{"Codex", "Claude Code"},
		}); err != nil {
			return err
		}
	}

	peerUIDs := make(map[string]string, len(devPeerSeeds))
	on := true
	for _, peer := range devPeerSeeds {
		uid, isNew, err := ensureSeedProfile(ctx, profiles, devPublicSubject(cfg, "dev-peer-"+peer.key), peer.nickname, true)
		if err != nil {
			return err
		}
		peerUIDs[peer.key] = uid
		principal := im.Principal{UID: uid}
		if isNew {
			if _, err := social.Do(ctx, principal, "join", im.Request{UID: uid}); err != nil {
				return err
			}
			if _, err := social.Do(ctx, principal, "profile", im.Request{
				UID:    uid,
				Bio:    peer.bio,
				Agents: peer.agents,
			}); err != nil {
				return err
			}
		}
		hasActive, err := peerHasActiveStatus(ctx, social, principal)
		if err != nil {
			return err
		}
		if !hasActive {
			nonce := fmt.Sprintf("dev-act-%s-%d", peer.key, time.Now().UnixNano())
			if len(nonce) > 64 {
				nonce = nonce[:64]
			}
			if _, err := social.Do(ctx, principal, "activity", im.Request{
				UID:     uid,
				Enable:  &on,
				Text:    peer.activeText,
				Agent:   peer.activeAgent,
				Minutes: 240,
				Nonce:   nonce,
			}); err != nil {
				return err
			}
		}
	}

	if memberIsNew {
		if err := seedPostsAndMoments(ctx, social, memberUID, peerUIDs); err != nil {
			return err
		}
		if err := profiles.UpsertProfile(ctx, &store.OwnerProfileRecord{
			OwnerSubject: memberSubject,
			Nickname:     "阿远",
			AvatarStatus: "none",
			UpdatedAt:    time.Now().UTC(),
		}); err != nil {
			return err
		}
	}

	return nil
}

func peerHasActiveStatus(ctx context.Context, social *im.Service, p im.Principal) (bool, error) {
	res, err := social.Do(ctx, p, "activityFeed", im.Request{UID: p.UID, Search: p.UID})
	if err != nil {
		return false, err
	}
	page, ok := res.(*im.ActivityPage)
	if !ok {
		return false, fmt.Errorf("unexpected activityFeed response type %T", res)
	}
	for _, a := range page.Activities {
		if a.UID == p.UID {
			return true, nil
		}
	}
	return false, nil
}

func fillRect(img *image.RGBA, x0, y0, x1, y1 int, c color.RGBA) {
	b := img.Bounds()
	if x0 < b.Min.X {
		x0 = b.Min.X
	}
	if y0 < b.Min.Y {
		y0 = b.Min.Y
	}
	if x1 > b.Max.X {
		x1 = b.Max.X
	}
	if y1 > b.Max.Y {
		y1 = b.Max.Y
	}
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			img.SetRGBA(x, y, c)
		}
	}
}

func fillCircle(img *image.RGBA, cx, cy, r int, c color.RGBA) {
	r2 := r * r
	for y := cy - r; y <= cy+r; y++ {
		for x := cx - r; x <= cx+r; x++ {
			dx, dy := x-cx, y-cy
			if dx*dx+dy*dy <= r2 && image.Pt(x, y).In(img.Bounds()) {
				img.SetRGBA(x, y, c)
			}
		}
	}
}

func drawThickLine(img *image.RGBA, x0, y0, x1, y1, radius int, c color.RGBA) {
	steps := absInt(x1 - x0)
	if dy := absInt(y1 - y0); dy > steps {
		steps = dy
	}
	if steps == 0 {
		fillCircle(img, x0, y0, radius, c)
		return
	}
	for i := 0; i <= steps; i++ {
		x := x0 + (x1-x0)*i/steps
		y := y0 + (y1-y0)*i/steps
		fillCircle(img, x, y, radius, c)
	}
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func renderMockScreenshot(variant string) string {
	const w, h = 640, 380
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	bg := color.RGBA{13, 17, 23, 255}
	surface := color.RGBA{22, 27, 38, 255}
	border := color.RGBA{42, 51, 68, 255}
	fillRect(img, 0, 0, w, h, bg)

	// Window chrome.
	fillRect(img, 0, 0, w, 34, color.RGBA{18, 23, 33, 255})
	fillRect(img, 0, 34, w, 35, border)
	fillCircle(img, 20, 17, 5, color.RGBA{244, 108, 108, 255})
	fillCircle(img, 36, 17, 5, color.RGBA{245, 190, 82, 255})
	fillCircle(img, 52, 17, 5, color.RGBA{74, 212, 134, 255})
	fillRect(img, 180, 10, 440, 24, surface)

	switch variant {
	case "map":
		// Dark map grid.
		mapBg := color.RGBA{15, 22, 32, 255}
		fillRect(img, 18, 52, 430, 270, mapBg)
		grid := color.RGBA{26, 36, 52, 255}
		for x := 48; x < 430; x += 36 {
			fillRect(img, x, 52, x+1, 270, grid)
		}
		for y := 78; y < 270; y += 32 {
			fillRect(img, 18, y, 430, y+1, grid)
		}
		// Subtle terrain bands.
		fillRect(img, 40, 88, 190, 146, color.RGBA{20, 38, 44, 255})
		fillRect(img, 250, 160, 398, 244, color.RGBA{22, 42, 40, 255})
		// Glowing GPS route polyline.
		pts := [][2]int{{52, 228}, {108, 196}, {154, 162}, {218, 176}, {264, 128}, {326, 108}, {388, 86}}
		glow := color.RGBA{26, 118, 148, 255}
		route := color.RGBA{76, 225, 210, 255}
		for i := 0; i < len(pts)-1; i++ {
			drawThickLine(img, pts[i][0], pts[i][1], pts[i+1][0], pts[i+1][1], 5, glow)
		}
		for i := 0; i < len(pts)-1; i++ {
			drawThickLine(img, pts[i][0], pts[i][1], pts[i+1][0], pts[i+1][1], 2, route)
		}
		fillCircle(img, pts[0][0], pts[0][1], 6, color.RGBA{74, 222, 128, 255})
		fillCircle(img, pts[len(pts)-1][0], pts[len(pts)-1][1], 7, color.RGBA{251, 146, 60, 255})
		// Elevation profile strip.
		fillRect(img, 18, 286, 622, 362, surface)
		fillRect(img, 18, 286, 622, 287, border)
		for i := 0; i < 42; i++ {
			barH := 14 + (i*7+absInt(i-20)*3)%44
			bx := 34 + i*14
			barColor := color.RGBA{56, 189, 248, 255}
			if i > 24 && i < 34 {
				barColor = color.RGBA{251, 146, 60, 255}
			}
			fillRect(img, bx, 350-barH, bx+9, 350, barColor)
		}
		// Right telemetry cards.
		fillRect(img, 448, 52, 622, 116, surface)
		fillRect(img, 464, 68, 540, 76, color.RGBA{100, 116, 139, 255})
		fillRect(img, 464, 86, 588, 102, color.RGBA{76, 225, 210, 255})

		fillRect(img, 448, 129, 622, 193, surface)
		fillRect(img, 464, 145, 526, 153, color.RGBA{100, 116, 139, 255})
		fillRect(img, 464, 163, 560, 179, color.RGBA{251, 146, 60, 255})

		fillRect(img, 448, 206, 622, 270, surface)
		fillRect(img, 464, 222, 550, 230, color.RGBA{100, 116, 139, 255})
		fillRect(img, 464, 240, 574, 256, color.RGBA{167, 139, 250, 255})
	default:
		// Bilingual podcast subtitle studio.
		// Video preview frame.
		fillRect(img, 20, 52, 412, 238, color.RGBA{20, 24, 36, 255})
		fillRect(img, 20, 52, 412, 53, border)
		fillRect(img, 86, 178, 346, 194, color.RGBA{241, 245, 249, 255})
		fillRect(img, 112, 204, 320, 216, color.RGBA{148, 163, 184, 255})
		// Highlighted subtitle pill bar.
		fillRect(img, 48, 72, 124, 88, color.RGBA{99, 102, 241, 255})
		fillRect(img, 300, 72, 384, 88, color.RGBA{45, 212, 191, 255})
		// Right transcript cues.
		fillRect(img, 430, 52, 620, 238, surface)
		cueColors := []color.RGBA{
			{99, 102, 241, 255},
			{71, 85, 105, 255},
			{71, 85, 105, 255},
			{71, 85, 105, 255},
		}
		for i, c := range cueColors {
			y := 68 + i*42
			if i == 0 {
				fillRect(img, 440, y-4, 610, y+30, color.RGBA{34, 42, 68, 255})
			}
			fillRect(img, 448, y+2, 454, y+22, c)
			fillRect(img, 464, y+2, 592-(i%2)*28, y+10, color.RGBA{203, 213, 225, 255})
			fillRect(img, 464, y+15, 566, y+22, color.RGBA{100, 116, 139, 255})
		}
		// Waveform timeline tracks.
		fillRect(img, 20, 254, 620, 362, surface)
		fillRect(img, 20, 254, 620, 255, border)
		fillRect(img, 148, 264, 294, 348, color.RGBA{39, 49, 78, 255})
		for i := 0; i < 66; i++ {
			bx := 36 + i*8 + i/3
			if bx > 602 {
				break
			}
			barH := 8 + (i*13+7)%26
			wc := color.RGBA{71, 85, 105, 255}
			if bx >= 148 && bx <= 294 {
				wc = color.RGBA{129, 140, 248, 255}
			}
			mid := 304
			fillRect(img, bx, mid-barH, bx+4, mid+barH, wc)
		}
		// Playhead.
		fillRect(img, 216, 256, 218, 360, color.RGBA{251, 146, 60, 255})
		// Export badge.
		fillRect(img, 526, 264, 606, 286, color.RGBA{16, 185, 129, 255})
	}

	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		return ""
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func seedPostsAndMoments(ctx context.Context, social *im.Service, memberUID string, peers map[string]string) error {
	on := true
	member := im.Principal{UID: memberUID}
	xiazhi := im.Principal{UID: peers["xiazhi"]}
	xiaochuan := im.Principal{UID: peers["xiaochuan"]}
	qinghe := im.Principal{UID: peers["qinghe"]}
	yunduo := im.Principal{UID: peers["yunduo"]}
	milo := im.Principal{UID: peers["milo"]}

	today := time.Now().Format("2006-01-02")

	// Moment 1 (brief) by 云朵: daily work brief.
	m1Res, err := social.Do(ctx, yunduo, "momentPublish", im.Request{
		UID:   yunduo.UID,
		Kind:  "brief",
		Text:  "通宵双开 Agent 拆完 18 张设计稿，组件库一次过审 ✨",
		Nonce: "dev-seed-moment-0001",
		Brief: &im.BriefShare{
			Date:          today,
			Headline:      "设计系统组件库批量拆分与暗色适配",
			Summary:       "完成表单、弹窗与导航三大基础模块的 Token 统一与暗色模式校对。",
			Source:        "llm",
			Runs:          14,
			Conversations: 3,
			Files:         12,
			Tokens:        980000,
			Agents: []im.BriefAgent{
				{Name: "OpenCode", Adapter: "opencode-acp", Runs: 9},
				{Name: "Codex", Adapter: "codex-acp", Runs: 5},
			},
			Items: []im.BriefItem{
				{Kind: "done", Title: "整理 Figma 设计变量并映射为 CSS 变量", Agent: "OpenCode"},
				{Kind: "done", Title: "批量拆分 Button / Input / Modal 原子组件", Agent: "OpenCode"},
				{Kind: "done", Title: "补齐暗色主题对比度校验与快照用例", Agent: "Codex"},
				{Kind: "progress", Title: "收尾复杂表格与筛选条的窄屏响应", Agent: "Codex"},
			},
		},
	})
	if err != nil {
		return err
	}
	m1ID := m1Res.(map[string]int64)["id"]
	for _, rx := range []struct {
		who  im.Principal
		kind string
	}{
		{milo, "fire"},
		{xiaochuan, "peek"},
	} {
		if _, err := social.Do(ctx, rx.who, "momentLike", im.Request{UID: rx.who.UID, ID: m1ID, Enable: &on, Kind: rx.kind}); err != nil {
			return err
		}
	}
	for _, who := range []im.Principal{milo, xiaochuan} {
		if _, err := social.Do(ctx, who, "momentPeek", im.Request{UID: who.UID, ID: m1ID}); err != nil {
			return err
		}
	}
	if _, err := social.Do(ctx, milo, "momentComment", im.Request{
		UID:   milo.UID,
		ID:    m1ID,
		Text:  "双持 OpenCode + Codex 这个分工好丝滑，回头抄作业！",
		Nonce: "dev-seed-comm-00001",
	}); err != nil {
		return err
	}

	// Moment 2 (session) by 青禾: subtitle studio screenshot + real session outline.
	m2Res, err := social.Do(ctx, qinghe, "momentPublish", im.Request{
		UID:   qinghe.UID,
		Kind:  "session",
		Text:  "给播客做了个中英双语自动字幕工作台，波形对齐拖一拖就能导出 SRT。",
		Image: renderMockScreenshot("studio"),
		Session: &im.SessionShare{
			Title:   "播客中英双语字幕工作台",
			Agent:   "Gemini",
			Adapter: "agy-acp",
			Model:   "gemini-2.5-pro",
			Seconds: 720,
			Tokens:  285000,
			Turns:   9,
			Files:   7,
			Source:  "llm",
			Topics: []im.SessionTopic{
				{Title: "解析音频波形并搭建暗色时间轴视图", Status: "done", Turns: 2},
				{Title: "实现按标点与音节权重的中英双语断行", Status: "done", Turns: 3},
				{Title: "拖拽调整字幕片段起止时间并实时预览", Status: "done", Turns: 2},
				{Title: "导出 SRT 前校验时间轴重叠与漂移", Status: "done", Turns: 1},
				{Title: "支持中英双轨分别调整字号与描边", Status: "open", Turns: 1},
			},
		},
		Nonce: "dev-seed-moment-0002",
	})
	if err != nil {
		return err
	}
	m2ID := m2Res.(map[string]int64)["id"]
	if _, err := social.Do(ctx, member, "momentLike", im.Request{UID: memberUID, ID: m2ID, Enable: &on, Kind: "fire"}); err != nil {
		return err
	}
	if _, err := social.Do(ctx, xiazhi, "momentLike", im.Request{UID: xiazhi.UID, ID: m2ID, Enable: &on, Kind: "peek"}); err != nil {
		return err
	}
	for _, who := range []im.Principal{member, xiazhi, xiaochuan} {
		if _, err := social.Do(ctx, who, "momentPeek", im.Request{UID: who.UID, ID: m2ID}); err != nil {
			return err
		}
	}
	if _, err := social.Do(ctx, member, "momentComment", im.Request{
		UID:   memberUID,
		ID:    m2ID,
		Text:  "界面太帅了！中英混排断行那段配方我直接偷学走了 👀",
		Nonce: "dev-seed-comm-00002",
	}); err != nil {
		return err
	}

	// Moment 3 (session) by 小川: hilarious AI fail + real session outline.
	m3Res, err := social.Do(ctx, xiaochuan, "momentPublish", im.Request{
		UID:  xiaochuan.UID,
		Kind: "session",
		Text: "让 Agent 清理无用 CSS，结果它把主布局样式删得干干净净，页面变成一片纯白，还自信汇报：「视觉噪声已降低 100%」。",
		Session: &im.SessionShare{
			Title:   "清理全站死代码与冗余 CSS",
			Agent:   "Codex",
			Adapter: "codex-acp",
			Model:   "gpt-5.4",
			Seconds: 95,
			Tokens:  64000,
			Turns:   4,
			Files:   14,
			Source:  "llm",
			Topics: []im.SessionTopic{
				{Title: "扫描 src/ 下疑似未引用的 CSS 选择器", Status: "done", Turns: 1},
				{Title: "批量移除全局样式变量与动态类名规则", Status: "done", Turns: 1},
				{Title: "自动验证暗色与窄屏布局是否保持正常", Status: "abandoned", Turns: 1},
				{Title: "从 git checkout 紧急回滚被删白的主布局", Status: "done", Turns: 1},
			},
		},
		Nonce: "dev-seed-moment-0003",
	})
	if err != nil {
		return err
	}
	m3ID := m3Res.(map[string]int64)["id"]
	for _, rx := range []struct {
		who  im.Principal
		kind string
	}{
		{member, "lol"},
		{xiazhi, "lol"},
		{yunduo, "lol"},
		{milo, "fire"},
	} {
		if _, err := social.Do(ctx, rx.who, "momentLike", im.Request{UID: rx.who.UID, ID: m3ID, Enable: &on, Kind: rx.kind}); err != nil {
			return err
		}
	}
	for _, who := range []im.Principal{member, xiazhi, yunduo, milo} {
		if _, err := social.Do(ctx, who, "momentPeek", im.Request{UID: who.UID, ID: m3ID}); err != nil {
			return err
		}
	}
	if _, err := social.Do(ctx, xiazhi, "momentComment", im.Request{
		UID:   xiazhi.UID,
		ID:    m3ID,
		Text:  "「不用逐条问我直接改」这句简直是赛博自爆咒语哈哈哈哈",
		Nonce: "dev-seed-comm-00003",
	}); err != nil {
		return err
	}
	if _, err := social.Do(ctx, yunduo, "momentComment", im.Request{
		UID:   yunduo.UID,
		ID:    m3ID,
		Text:  "某种意义上它确实把所有视觉噪声都干掉了 😂",
		Nonce: "dev-seed-comm-00004",
	}); err != nil {
		return err
	}

	// Moment 4 (brief) by 阿远: daily work brief.
	m4Res, err := social.Do(ctx, member, "momentPublish", im.Request{
		UID:   memberUID,
		Kind:  "brief",
		Text:  "今天把社区彻底瘦身了，去掉多余卡片，只保留真实会话动态和每日简报。",
		Nonce: "dev-seed-moment-0004",
		Brief: &im.BriefShare{
			Date:          today,
			Headline:      "开发者动态社区重构：聚焦会话分享与每日简报",
			Summary:       "完成动态流视觉降噪，打通真实 Agent 模型身份展示与本地简报一键分享。",
			Source:        "llm",
			Runs:          24,
			Conversations: 5,
			Files:         18,
			Tokens:        1680000,
			Agents: []im.BriefAgent{
				{Name: "Codex", Adapter: "codex-acp", Runs: 16},
				{Name: "ClaudeCode", Adapter: "claude-agent-acp", Runs: 8},
			},
			Items: []im.BriefItem{
				{Kind: "done", Title: "移除冗余炫耀卡与旧打卡接口", Agent: "Codex"},
				{Kind: "done", Title: "接入会话真实 Agent 头像、名称与模型名", Agent: "ClaudeCode"},
				{Kind: "done", Title: "新增 BriefCard 与每日简报一键分享弹窗", Agent: "Codex"},
				{Kind: "done", Title: "重构信息流排版与悬停操作降噪", Agent: "ClaudeCode"},
				{Kind: "progress", Title: "联调旧版 SQLite 数据库无损迁移测试", Agent: "Codex"},
			},
		},
	})
	if err != nil {
		return err
	}
	m4ID := m4Res.(map[string]int64)["id"]
	for _, rx := range []struct {
		who  im.Principal
		kind string
	}{
		{xiazhi, "fire"},
		{qinghe, "fire"},
		{yunduo, "peek"},
	} {
		if _, err := social.Do(ctx, rx.who, "momentLike", im.Request{UID: rx.who.UID, ID: m4ID, Enable: &on, Kind: rx.kind}); err != nil {
			return err
		}
	}
	for _, who := range []im.Principal{xiazhi, qinghe, yunduo} {
		if _, err := social.Do(ctx, who, "momentPeek", im.Request{UID: who.UID, ID: m4ID}); err != nil {
			return err
		}
	}
	if _, err := social.Do(ctx, qinghe, "momentComment", im.Request{
		UID:   qinghe.UID,
		ID:    m4ID,
		Text:  "368 万 Token！炼丹炉徽章实至名归。",
		Nonce: "dev-seed-comm-00005",
	}); err != nil {
		return err
	}

	// Moment 5 (session) by 夏至: offline cycling map screenshot + real session outline.
	m5Res, err := social.Do(ctx, xiazhi, "momentPublish", im.Request{
		UID:   xiazhi.UID,
		Kind:  "session",
		Text:  "周末一口气手搓了离线骑行地图，轨迹抽稀 + 爬坡坡度分析全在浏览器本地跑完。",
		Image: renderMockScreenshot("map"),
		Session: &im.SessionShare{
			Title:   "离线骑行地图与海拔爬坡分析",
			Agent:   "ClaudeCode",
			Adapter: "claude-agent-acp",
			Model:   "claude-sonnet-4-5",
			Seconds: 1860,
			Tokens:  612000,
			Turns:   15,
			Files:   11,
			Source:  "llm",
			Topics: []im.SessionTopic{
				{Title: "解析 GPX 轨迹并过滤异常漂移点", Status: "done", Turns: 2},
				{Title: "使用 Douglas-Peucker 算法抽稀长距离轨迹", Status: "done", Turns: 3},
				{Title: "纯 Canvas 深色网格与霓虹路线渲染", Status: "done", Turns: 4},
				{Title: "5 点滑动平均平滑海拔并标红 >6% 陡坡", Status: "done", Turns: 3},
				{Title: "底部联动海拔柱状图与右侧遥测卡片", Status: "done", Turns: 2},
				{Title: "离线瓦片缓存与发卡弯抽稀阈值调优", Status: "open", Turns: 1},
			},
		},
		Nonce: "dev-seed-moment-0005",
	})
	if err != nil {
		return err
	}
	m5ID := m5Res.(map[string]int64)["id"]
	for _, rx := range []struct {
		who  im.Principal
		kind string
	}{
		{xiaochuan, "fire"},
		{qinghe, "peek"},
		{milo, "peek"},
	} {
		if _, err := social.Do(ctx, rx.who, "momentLike", im.Request{UID: rx.who.UID, ID: m5ID, Enable: &on, Kind: rx.kind}); err != nil {
			return err
		}
	}
	for _, who := range []im.Principal{xiaochuan, qinghe, milo, yunduo} {
		if _, err := social.Do(ctx, who, "momentPeek", im.Request{UID: who.UID, ID: m5ID}); err != nil {
			return err
		}
	}
	if _, err := social.Do(ctx, xiaochuan, "momentComment", im.Request{
		UID:   xiaochuan.UID,
		ID:    m5ID,
		Text:  "5 点滑动平均这招太实用了，难怪曲线看着这么干净！",
		Nonce: "dev-seed-comm-00006",
	}); err != nil {
		return err
	}
	if _, err := social.Do(ctx, milo, "momentComment", im.Request{
		UID:   milo.UID,
		ID:    m5ID,
		Text:  "求问抽稀阈值设多少不会切掉发卡弯？",
		Nonce: "dev-seed-comm-00007",
	}); err != nil {
		return err
	}

	return nil
}

func writeDevJSON(w http.ResponseWriter, status int, payload any) {
	raw, _ := json.Marshal(payload)
	raw = append(raw, '\n')
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func isJSONContentType(r *http.Request) bool {
	ct := r.Header.Get("Content-Type")
	if ct == "" {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(ct)
	return err == nil && mediaType == "application/json"
}

func newDevHandler(cfg config.Config, db *store.DB, srv *httpapi.Server, confirmSecret string) http.Handler {
	base := srv.Handler()
	sessions := store.DesktopSessions{DB: db.DB}
	profiles := srv.ProfileStore()
	adminSubject := devAdminSubject(cfg)
	memberSubject := devMemberSubject(cfg)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != devConfirmPath {
			base.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			writeDevJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method_not_allowed"})
			return
		}
		supplied := r.Header.Get("X-Dev-Confirm-Secret")
		if subtle.ConstantTimeCompare([]byte(supplied), []byte(confirmSecret)) != 1 {
			writeDevJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		var req struct {
			Scan    string `json:"scan"`
			Persona string `json:"persona"`
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1024)
		if !isJSONContentType(r) || protocol.DecodeHTTPJSONBody(r.Body, &req) != nil ||
			len(req.Scan) != 43 || protocol.ValidateOpaqueToken(req.Scan) != nil {
			writeDevJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid"})
			return
		}
		var subject string
		switch req.Persona {
		case "", "admin":
			subject = adminSubject
		case "member":
			subject = memberSubject
		default:
			writeDevJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid"})
			return
		}
		if _, err := profiles.AccountID(r.Context(), subject); err != nil {
			writeDevJSON(w, http.StatusInternalServerError, map[string]string{"error": "unavailable"})
			return
		}
		now := time.Now()
		ok, err := sessions.Confirm(r.Context(), auth.HashToken(req.Scan, cfg.TokenHashPepper), subject, now, now.Add(30*24*time.Hour))
		if err != nil {
			writeDevJSON(w, http.StatusInternalServerError, map[string]string{"error": "unavailable"})
			return
		}
		if !ok {
			writeDevJSON(w, http.StatusConflict, map[string]string{"error": "expired"})
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
}
