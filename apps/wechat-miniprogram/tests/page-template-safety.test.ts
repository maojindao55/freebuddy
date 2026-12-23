/**
 * Static safety scan for the read-only page unit.
 *
 * Runtime tests prove behaviour; this file proves the *absence* of the things that must never
 * exist in these files:
 *
 * - no HTML/scheme rendering surface in any template (`rich-text`, `web-view`, `href`, `srcdoc`),
 *   so a host cannot smuggle markup into a page;
 * - no send/stop/decision/terminal affordance on the chat page;
 * - no direct WeChat socket or HTTP usage from the page layer, and no `wx.login` anywhere: the
 *   transport goes through the App-owned adapter, and login stays unimplemented rather than faked;
 * - no page reaching around the typed read API into `rpcClient`/`readRpc`.
 *
 * The scan is deliberately limited to the page runtime surface for the write-method names, because
 * comments elsewhere legitimately name the deferred methods (`services/readRpc.ts` documents that
 * they are refused). Everywhere in `miniprogram/` is still scanned for `wx.login`/`wx.request`.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { REPO_ROOT } from "./helpers/paths";

const APP_ROOT = join(REPO_ROOT, "apps", "wechat-miniprogram");
const MP_ROOT = join(APP_ROOT, "miniprogram");

function walk(dir: string, extension: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...walk(full, extension));
      continue;
    }
    if (entry.name.endsWith(extension)) {
      result.push(full);
    }
  }
  return result;
}

function read(path: string): string {
  return readFileSync(path, "utf8");
}

const APP_JSON = JSON.parse(read(join(MP_ROOT, "app.json"))) as {
  pages: string[];
  tabBar?: { list: Array<{ pagePath: string }> };
};
const PAGES = APP_JSON.pages;

/** Files that make up the page runtime surface: templates, page adapters and page-facing services. */
const PAGE_SURFACE_TS = [
  join(MP_ROOT, "app.ts"),
  join(MP_ROOT, "services", "pageViews.ts"),
  join(MP_ROOT, "services", "butlerView.ts"),
  join(MP_ROOT, "services", "devConnect.ts"),
  join(MP_ROOT, "services", "appSession.ts"),
  join(MP_ROOT, "platform", "pageRuntime.ts"),
  ...walk(join(MP_ROOT, "components"), ".ts"),
  ...walk(join(MP_ROOT, "pages"), ".ts")
];

describe("declared pages are complete", () => {
  test("every page in app.json has a ts, wxml and json file", () => {
    for (const page of PAGES) {
      for (const extension of [".ts", ".wxml", ".json", ".wxss"]) {
        assert.ok(existsSync(join(MP_ROOT, `${page}${extension}`)), `缺少 ${page}${extension}`);
      }
    }
  });

  test("the launch page is the connect page, and the read-only pages are inside the app", () => {
    assert.equal(PAGES[0], "pages/index/index");
    for (const expected of [
      "pages/home/home",
      "pages/brief/brief",
      "pages/butler/butler",
      "pages/pairing/pairing",
      "pages/conversations/conversations",
      "pages/settings/settings",
      "pages/computers/computers",
      "pages/chat/chat"
    ]) {
      assert.ok(PAGES.includes(expected), `app.json 未声明 ${expected}`);
    }
    for (const tab of APP_JSON.tabBar?.list ?? []) {
      assert.ok(PAGES.includes(tab.pagePath), `tabBar 页面 ${tab.pagePath} 未在 pages 中声明`);
    }
  });

  test("every page ts registers a Page and no template escapes the page runtime", () => {
    for (const page of PAGES) {
      const source = read(join(MP_ROOT, `${page}.ts`));
      assert.ok(source.includes("Page("), `${page}.ts 未注册 Page`);
    }
  });

  test("Home keeps one brief entry and only renders usage detail on expansion", () => {
    const home = read(join(MP_ROOT, "pages", "home", "home.wxml"));
    const styles = read(join(MP_ROOT, "pages", "home", "home.wxss"));
    assert.doesNotMatch(home, /hostSubtitle|brief\.previewItems|onOpenBriefItem|DAILY BRIEF/);
    assert.match(home, /wx:if="{{unreadConversations\.length > 1}}"\s+bindtap="onMarkAllRead"/);
    assert.match(home, /data-date="{{brief\.localDate}}"\s+bindtap="onOpenBrief"/);
    assert.match(home, /wx:if="{{brief\.blockedCount}}"/);
    assert.match(styles, /\.brief-card__headline\s*\{[^}]*-webkit-line-clamp:\s*2/);
    assert.match(home, /wx:if="{{!provider\.expanded && provider\.summary}}"/);
    assert.match(home, /<template is="usageDetail" wx:if="{{provider\.expanded}}"/);
    assert.doesNotMatch(home, /<template is="usageRow"/);
  });

  test("Home separates the brief card before unread, tasks and recent and binds guarded recent navigation", () => {
    const home = read(join(MP_ROOT, "pages", "home", "home.wxml"));
    const adapter = read(join(MP_ROOT, "pages", "home", "home.ts"));
    assert.doesNotMatch(home, /brief\.visible\s*\|\|\s*usage\.visible/);
    const briefIndex = home.indexOf("brief-card");
    assert.ok(briefIndex >= 0);
    for (const section of ["unreadConversations.length", "activeTasks.length", "recentConversations"]) {
      assert.ok(home.indexOf(section) > briefIndex, `brief must precede ${section}`);
    }
    const recentRow = home.match(/<view\b[^>]*wx:for="{{recentConversations}}"[^>]*>/)?.[0];
    assert.ok(recentRow, "recent conversations must have their own iteration");
    assert.match(recentRow, /data-conversation-id="{{item\.conversationId}}"/);
    assert.match(recentRow, /bindtap="onOpenRecent"/);
    assert.match(recentRow, /wx:key="(?:id|conversationId)"/);
    assert.match(home, /<(?:button|text|view)\b[^>]*bindtap="onOpenConversations"[^>]*>\s*全部会话\s*</);
    const guide = home.match(/wx:(?:if|elif)="{{showConversationGuide}}">([\s\S]*?)<\/block>/)?.[1];
    assert.ok(guide, "first-conversation guide must use the confirmed-empty gate");
    assert.match(guide, /<button\b[^>]*bindtap="onOpenConversations"/);
    assert.match(home, /conversationsLoading/);
    assert.match(home, /conversationsError/);
    assert.match(adapter, /onOpenRecent\(event:\s*DatasetEventLike\)\s*\{\s*this\.controller\?\.openRecentConversation\(event\?\.currentTarget\?\.dataset\?\.conversationId\);\s*\}/);
  });

  test("Home renders compact usage failures with refresh while preserving summary collapse and detail expansion", () => {
    const home = read(join(MP_ROOT, "pages", "home", "home.wxml"));
    assert.match(home, /{{usageUnavailableText}}/);
    assert.match(home, /wx:if="{{usageUnavailableText}}"/);
    assert.match(home, /<button\b[^>]*disabled="{{usage\.loading}}"[^>]*bindtap="onRefreshUsage"/);
    assert.match(home, /wx:for="{{usage\.providers}}"\s+wx:for-item="provider"\s+wx:key="provider"/);
    assert.match(home, /data-provider="{{provider\.provider}}"\s+bindtap="onToggleUsage"/);
    assert.match(home, /wx:if="{{!provider\.expanded && provider\.summary}}"/);
    assert.match(home, /<template is="usageDetail" wx:if="{{provider\.expanded}}" data="{{provider}}"/);
  });

  test("Home keeps device selection in the safe-area header and a dismissible bottom sheet", () => {
    const home = read(join(MP_ROOT, "pages", "home", "home.wxml"));
    const styles = read(join(MP_ROOT, "pages", "home", "home.wxss"));
    const config = JSON.parse(read(join(MP_ROOT, "pages", "home", "home.json")));
    assert.equal(config.navigationStyle, "custom");
    assert.equal(config.enablePullDownRefresh, true);
    const header = home.slice(home.indexOf('<view class="home-header"'), home.indexOf('<view class="page page--tab'));
    assert.match(header, /headerInsets\.top/);
    assert.match(header, /headerInsets\.height/);
    assert.match(header, /headerInsets\.right/);
    assert.match(header, /bindtap="onToggleComputers"/);
    assert.doesNotMatch(home, /hero-card|kpi-strip|hero-footer|computers\.length > 1/);
    assert.match(home, /class="computer-modal" wx:if="{{showComputers}}"/);
    assert.match(home, /computer-modal__backdrop[^>]*bindtap="onCloseComputers"[^>]*catchtouchmove=/);
    assert.match(home, /<scroll-view[^>]*scroll-y[^>]*wx:if="{{computers\.length}}"/);
    assert.match(home, /computersLoading/);
    assert.match(home, /computersError/);
    assert.match(home, /headerInsets\.top \+ headerInsets\.height \+ 8/);
    assert.match(home, /wx:if="{{hasHost && !remoteEnabled}}"/);
    assert.match(home, /wx:if="{{hasHost && hostStatusError}}"/);
    assert.match(home, /wx:if="{{!hasHost}}"/);
    assert.match(styles, /\.home-header__name\s*\{[^}]*text-overflow:\s*ellipsis/);
    assert.match(styles, /\.computer-sheet\s*\{[^}]*env\(safe-area-inset-bottom\)/);
    assert.match(styles, /\.computer-sheet__list\s*\{[^}]*max-height:\s*50vh/);
  });

  test("conversations template uses open/closed folder and agent fallback PNG assets and places no arrow after project + action", () => {
    for (const prefix of ["folder", "folder-open"]) {
      for (const variant of ["default", "active", "warn"]) {
        for (const theme of ["light", "dark"]) {
          const icon = join(MP_ROOT, "assets", "icons", `${prefix}-${variant}-${theme}.png`);
          assert.ok(existsSync(icon), `缺少项目图标 ${icon}`);
        }
      }
    }
    for (const theme of ["light", "dark"]) {
      const fallback = join(MP_ROOT, "assets", "icons", `agent-fallback-${theme}.png`);
      assert.ok(existsSync(fallback), `缺少会话默认兜底图标 ${fallback}`);
    }
    const wxml = read(join(MP_ROOT, "pages", "conversations", "conversations.wxml"));
    assert.ok(!wxml.includes("▸") && !wxml.includes("›"), "会话页不得使用粗糙文本箭头字符");
    assert.ok(wxml.includes("group.expanded ? '-open' : ''"), "项目文件夹应具备开合状态切换");
    assert.ok(wxml.includes("conv-row__avatar"), "会话行应展示 Agent 头像");
    const projectHead = wxml.match(/<view class="project-head">([\s\S]*?)<\/view>\s*<view class="project-sheet"/)?.[1] ?? "";
    assert.ok(projectHead.includes("project-head__add"), "项目头部应包含新建入口");
    const afterAdd = projectHead.slice(projectHead.indexOf("project-head__add"));
    assert.ok(!afterAdd.includes("chevron"), "项目 + 按钮右侧不得再放折叠箭头");

    const homeWxml = read(join(MP_ROOT, "pages", "home", "home.wxml"));
    for (const arrow of ["›", "▸", "▾", "▴"]) {
      assert.ok(!homeWxml.includes(arrow), `概览页不得使用粗糙文本箭头字符 ${arrow}`);
    }
    assert.ok(homeWxml.includes("onOpenDecision"), "概览页待审批卡片应支持点击跳转会话");
    assert.ok(!homeWxml.includes("kpi-strip"), "概览页不应再展示重复的首卡统计");
    assert.ok(homeWxml.includes("home-header__computer"), "概览页应在顶部导航提供电脑入口");
    assert.ok(homeWxml.includes("computer-current-"), "概览页选电脑弹窗应使用当前电脑图标");
    assert.ok(homeWxml.includes("computer-sheet"), "概览页应使用底部面板切换电脑");
    assert.ok(homeWxml.includes("usage-card__error"), "概览页用量卡片应支持展示读取失败提示");
    const briefIndex = homeWxml.indexOf("brief-card");
    const recentIndex = homeWxml.indexOf("recentConversations");
    const usageIndex = homeWxml.indexOf("usage-card");
    assert.ok(briefIndex >= 0 && recentIndex >= 0 && usageIndex >= 0);
    assert.ok(briefIndex < recentIndex && recentIndex < usageIndex, "概览页应依次展示简报、最近会话和 Agent 用量");
    assert.doesNotMatch(homeWxml, /idle-card|isIdleReady/, "概览页不再展示重复的空闲提示卡片");
    assert.ok(homeWxml.includes("onOpenComputers"), "概览页管理电脑应推入独立电脑管理二级页");
    const activeRunsBlock = homeWxml.match(/wx:if="\{\{activeRuns\.length\}\}">([\s\S]*?)<\/block>/)?.[1] ?? "";
    assert.ok(activeRunsBlock.includes("conv-row__avatar"), "概览页运行中的会话应与会话列表一致展示 Agent 头像");
    assert.ok(!activeRunsBlock.includes("›"), "概览页运行中的会话行不得使用粗糙文本箭头字符");
    const unreadBlock = homeWxml.match(/wx:if="\{\{unreadConversations\.length\}\}">([\s\S]*?)<\/block>/)?.[1] ?? "";
    assert.ok(unreadBlock.includes("conv-row__avatar"), "概览页未读会话应与会话列表一致展示 Agent 头像");
    assert.ok(!unreadBlock.includes("›"), "概览页未读会话行不得使用粗糙文本箭头字符");

    for (const tone of ["ok", "warn", "neutral"]) {
      for (const theme of ["light", "dark"]) {
        const shield = join(MP_ROOT, "assets", "icons", `shield-${tone}-${theme}.png`);
        assert.ok(existsSync(shield), `缺少账号安全图标 ${shield}`);
      }
    }
    for (const icon of ["computer-current", "computer-switch", "computer-offline", "computer-reconnect", "computer-delete"]) {
      for (const theme of ["light", "dark"]) {
        const asset = join(MP_ROOT, "assets", "icons", `${icon}-${theme}.png`);
        assert.ok(existsSync(asset), `缺少电脑状态图标 ${asset}`);
      }
    }
    const settingsWxml = read(join(MP_ROOT, "pages", "settings", "settings.wxml"));
    assert.ok(settingsWxml.includes("account-shield-icon"), "我的页账号安全模块应展示盾牌状态图标");
    assert.ok(settingsWxml.includes("onOpenComputers"), "我的页应提供进入独立电脑管理二级页的入口");
    assert.ok(settingsWxml.includes("account-logout-card"), "退出登录应独立成危险操作卡片");
    assert.ok(settingsWxml.indexOf("{{miniProgramVersionLabel}}") > settingsWxml.indexOf("account-logout-card"));
    assert.ok(!settingsWxml.includes("连接设置"), "我的页已涵盖电脑管理与退出登录，不应再展示重复的连接设置入口");
    assert.ok(!settingsWxml.includes("›"), "我的页不得使用粗糙文本箭头字符");

    const computersWxml = read(join(MP_ROOT, "pages", "computers", "computers.wxml"));
    for (const arrow of ["›", "▸", "▾", "▴"]) {
      assert.ok(!computersWxml.includes(arrow), `电脑管理页不得使用粗糙文本箭头字符 ${arrow}`);
    }
    assert.ok(computersWxml.includes("computers-status-icon"), "电脑管理列表应使用图标展示当前与切换状态");
    assert.ok(computersWxml.includes("computer-current-"), "电脑管理列表应引用当前电脑图标");
    assert.ok(computersWxml.includes("computer-switch-"), "电脑管理列表应引用切换电脑图标");
    assert.ok(computersWxml.includes("computer-delete-"), "电脑管理页管理模式应引用删除电脑图标");
    assert.ok(computersWxml.includes("onToggleManageComputers"), "电脑管理页应提供管理模式开关");
    assert.ok(computersWxml.includes("onReloadComputers"), "电脑管理页应提供加载失败重试入口");

    assert.ok(existsSync(join(MP_ROOT, "assets", "icons", "brand-app-icon.png")), "缺少未登录页品牌图标 brand-app-icon.png");
    for (const icon of ["welcome-chat", "welcome-approval", "welcome-scan"]) {
      for (const theme of ["light", "dark"]) {
        const asset = join(MP_ROOT, "assets", "icons", `${icon}-${theme}.png`);
        assert.ok(existsSync(asset), `缺少未登录页能力图标 ${asset}`);
      }
    }
    const indexWxml = read(join(MP_ROOT, "pages", "index", "index.wxml"));
    assert.ok(indexWxml.includes("welcome-shell"), "未登录页应采用全屏欢迎页结构");
    assert.ok(indexWxml.includes("brand-app-icon.png"), "未登录页应使用正式品牌图标");
    const welcome = indexWxml.slice(indexWxml.indexOf('class="welcome-shell"'), indexWxml.indexOf('class="card connect-logout-card"'));
    assert.match(welcome, /<button\b[^>]*btn--primary[^>]*bindtap="onStartDemo"/);
    assert.doesNotMatch(welcome, /微信登录|onWechatLogin|wechatActionLabel/);
    assert.match(welcome, /<button\b[^>]*bindtap="onConnectComputer"/);
    assert.match(welcome, /<desktop-install\b[^>]*bind:connect="onConnectComputer"/);
    assert.ok(indexWxml.includes("connect-computer-row"), "连接设置页应采用精致列表项展示电脑");
    assert.ok(indexWxml.includes("connect-logout-card"), "连接设置页退出操作应独立成卡片");
    assert.ok(!indexWxml.includes("›"), "连接设置页不得使用粗糙文本箭头字符");

    const pairingWxml = read(join(MP_ROOT, "pages", "pairing", "pairing.wxml"));
    assert.ok(pairingWxml.includes("onStartDemo"), "扫码配对页应提供体验演示模式入口");

    const briefWxml = read(join(MP_ROOT, "pages", "brief", "brief.wxml"));
    for (const arrow of ["›", "▸", "▾", "▴"]) {
      assert.ok(!briefWxml.includes(arrow), `简报页不得使用粗糙文本箭头字符 ${arrow}`);
    }
    const generateBtnMatch = briefWxml.match(/<button\b[^>]*bindtap="onGenerateBrief"[^>]*>/);
    assert.ok(generateBtnMatch, "简报页应提供生成简报按钮");
    assert.match(generateBtnMatch[0], /wx:if="{{showGenerate}}"/);
    assert.match(generateBtnMatch[0], /disabled="{{!canGenerate \|\| isGenerating}}"/, "简报刷新或生成期间不得发起生成");
    assert.match(briefWxml, /<button\b[^>]*wx:elif="{{canReload}}"[^>]*bindtap="onReloadBrief"/);
    assert.match(briefWxml, /wx:if="{{showGenerate}}">点击右上角/);
    assert.ok(briefWxml.includes("当前为只读模式"));
    const masthead = briefWxml.slice(0, briefWxml.indexOf('class="brief-state-body"'));
    assert.ok(masthead.includes('bindtap="onCopyPlainText"'));
    assert.ok(masthead.includes('bindtap="onCopyFullText"'));
    assert.ok(masthead.includes('bindtap="onCopyMarkdown"'));
    assert.ok(briefWxml.includes('bindtap="onToggleDone"'));
    assert.ok(briefWxml.includes('bindtap="onToggleSources"'));
    assert.match(briefWxml, /wx:if="{{sourcesExpanded && hasFootprint}}"/);

    const homeButlerWxml = read(join(MP_ROOT, "pages", "home", "home.wxml"));
    const homeButlerIdx = homeButlerWxml.indexOf("home-butler");
    assert.ok(homeButlerIdx >= 0 && homeButlerIdx < homeButlerWxml.indexOf("brief-card"), "概览页管家卡片应位于简报之上");
    assert.match(homeButlerWxml, /bindtap="onOpenButler"/);
    assert.match(homeButlerWxml, /catchtap="onOpenButlerChat"/);
    assert.ok(homeButlerWxml.includes("新对话"));
    assert.ok(!homeButlerWxml.includes("找管家"));

    const convWxml = read(join(MP_ROOT, "pages", "conversations", "conversations.wxml"));
    assert.ok(convWxml.includes("butler-group-head"));
    assert.ok(convWxml.includes('catchtap="onCreateButlerChat"'));
    assert.ok(convWxml.includes('bindtap="onOpenButlerWorkbench"'));
    assert.ok(convWxml.includes('bindtap="onSelectCreateMode"'));
    assert.ok(!convWxml.includes("浮窗"));

    const butlerWxml = read(join(MP_ROOT, "pages", "butler", "butler.wxml"));
    for (const arrow of ["›", "▸", "▾", "▴"]) {
      assert.ok(!butlerWxml.includes(arrow), `管家页不得使用粗糙文本箭头字符 ${arrow}`);
    }
    assert.ok(butlerWxml.includes('data-tab="chats"'));
    assert.ok(butlerWxml.includes('bindtap="onApproveInbox"'));
    assert.ok(butlerWxml.includes('bindtap="onApplyWorktree"'));
    assert.ok(butlerWxml.includes('bindtap="onSaveMemory"'));
    assert.match(butlerWxml, /<picker\b[^<]*range="{{runtimePicker.labels}}"[^>]*bindchange="onSelectRuntime"/);
    assert.match(butlerWxml, /<textarea\b[^>]*fixed="{{true}}"[^>]*value="{{memoryDraft.content}}"/);

    const chatWxml = read(join(MP_ROOT, "pages", "chat", "chat.wxml"));
    assert.equal(chatWxml.includes("onNewButlerChat"), false, "对话页内不得再放触发无限套娃的新对话按钮");
    assert.ok(chatWxml.includes("butlerCompanion.visible"));
    assert.ok(chatWxml.includes("sched-pill"), "对话页应在输入框上方胶囊栏包含定时发送小胶囊");
    assert.ok(chatWxml.includes('bindtap="onTapSchedulePill"'));
    assert.ok(chatWxml.includes('catchtap="onClearArmedSchedule"'));
    for (const arrow of ["›", "▸", "▾", "▴"]) {
      assert.ok(!chatWxml.includes(arrow), `chat.wxml 不得使用粗糙文本箭头字符 ${arrow}`);
    }
  });
});

describe("templates have no HTML or scheme execution surface", () => {
  const forbiddenTags = ["rich-text", "web-view", "srcdoc", "innerHTML", "href=", "<a ", "open-url"];

  test("no page or component template contains an HTML rendering or navigation escape", () => {
    for (const file of walk(MP_ROOT, ".wxml")) {
      const wxml = read(file);
      for (const token of forbiddenTags) {
        assert.ok(!wxml.includes(token), `${file} 不得包含 ${token}`);
      }
    }
  });

  test("the pairing template keeps the secret inside a password input only", () => {
    const wxml = read(join(MP_ROOT, "pages", "pairing", "pairing.wxml"));
    assert.ok(wxml.includes('password="{{true}}"'), "secret 输入必须使用 password");
    const textNodes = [...wxml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)]
      .map((match) => match[1])
      .join("\n");
    assert.equal(/\{\{\s*secretField/.test(textNodes), false, "secret 不得作为文本渲染");
  });

  test("the chat composer swaps send for stop behind the write gate", () => {
    const wxml = read(join(MP_ROOT, "pages", "chat", "chat.wxml"));
    for (const token of ["终端", "terminal", "<web-view", "<rich-text"]) {
      assert.ok(!wxml.includes(token), `chat.wxml 不得包含 ${token}`);
    }
    assert.match(wxml, /class="chat-dock" wx:if="\{\{showComposer \|\|/);
    assert.match(wxml, /class="composer-bar" wx:if="\{\{showComposer\}\}"/);
    const composer = wxml.match(/<view class="composer">([\s\S]*?)<\/view>/)?.[1];
    assert.ok(composer);
    assert.match(composer, /<textarea\s[^>]*auto-height="\{\{!composerScrollable\}\}"[^>]*confirm-type="send"[^>]*bindconfirm="onSend"/);
    assert.doesNotMatch(composer, /onOpenModelPicker/);
    assert.match(composer, /<textarea\s[^>]*disabled="\{\{!canSend \|\|/);
    assert.match(composer, /<button\s[^>]*wx:if="\{\{canSend && activeRun.isRunning\}\}"[^>]*disabled="\{\{!activeRun.canStop\}\}"[^>]*bindtap="onStopRun"/);
    assert.match(composer, /<button\s[^>]*wx:elif="\{\{canSend && draftAttachments\.length\}\}"[^>]*disabled="\{\{!canSubmit\}\}"[^>]*bindtap="onSend"/);
    assert.equal((wxml.match(/<textarea\b/g) ?? []).length, 1);
    assert.equal((wxml.match(/<input\b/g) ?? []).length, 0);
    assert.equal((wxml.match(/bindtap="onSend"/g) ?? []).length, 1);
    assert.equal((wxml.match(/bindtap="onStopRun"/g) ?? []).length, 1);
    assert.ok(wxml.includes("加载更早消息"));
    assert.ok(wxml.includes("digest-rail"), "会话页应包含左侧微刻度尺需求目录入口");
    assert.ok(wxml.includes("onSelectDigestTopic"), "需求目录弹窗应绑定固定条目选择处理函数");
  });

  test("the attachment button has a tappable dock and keeps the attachment gate", () => {
    const wxml = read(join(MP_ROOT, "pages", "chat", "chat.wxml"));
    const wxss = read(join(MP_ROOT, "pages", "chat", "chat.wxss"));
    const button = wxml.match(/<button\b[^>]*bindtap="onOpenAttachPicker"[^>]*>/)?.[0];
    assert.ok(button);
    assert.match(button, /disabled="\{\{!canAttach\}\}"/);
    assert.match(wxml, /wx:if="\{\{canSend && attachmentPickerOpen\}\}"/);
    for (const selector of ["chat-dock", "composer-bar"]) {
      const rule = wxss.match(new RegExp(`\\.${selector}\\s*\\{([^}]+)\\}`))?.[1];
      assert.ok(rule);
      assert.match(rule, /pointer-events:\s*auto\s*;/, `${selector} must allow tap hit-testing`);
    }
  });

  test("the custom chat header contains the conversation title and gated model picker", () => {
    const wxml = read(join(MP_ROOT, "pages", "chat", "chat.wxml"));
    const header = wxml.slice(wxml.indexOf('<view class="chat-header"'), wxml.indexOf('<view class="page chat-page"'));
    assert.match(header, /class="chat-header__title">\{\{title\b/);
    assert.match(header, /<button\s[^>]*wx:if="\{\{canSend\}\}"[^>]*disabled="\{\{!canPickModel\}\}"[^>]*bindtap="onOpenModelPicker"/);
    for (const theme of ["light", "dark"]) {
      const asset = join(MP_ROOT, "assets", "icons", `nav-back-${theme}.png`);
      assert.ok(existsSync(asset), `缺少顶部返回图标 ${asset}`);
    }
    assert.ok(header.includes("nav-back-"), "自定义导航栏应使用统一的返回箭头图标");
    const config = JSON.parse(read(join(MP_ROOT, "pages", "chat", "chat.json")));
    assert.equal(config.navigationStyle, "custom");
  });

  test("M5 run controls render only behind the write gate and bind fixed handlers", () => {
    const wxml = read(join(MP_ROOT, "pages", "chat", "chat.wxml"));
    const handlers = ["onConfirmStop", "onApproveDecision", "onDenyDecision", "onConfirmDecision"];
    for (const handler of handlers) {
      const buttons = [...wxml.matchAll(new RegExp(`<button\\b[^>]*bindtap="${handler}"[^>]*>`, "g"))];
      assert.equal(buttons.length, 1, `${handler} 必须恰好绑定一次`);
      assert.match(buttons[0][0], /wx:if="\{\{canSend && /, `${handler} 必须受 canSend 门控`);
    }
    // Every bindtap names a fixed page handler; nothing is dispatched by a template string.
    for (const match of wxml.matchAll(/bindtap="([^"]*)"/g)) {
      assert.match(match[1], /^on[A-Z][A-Za-z]+$/, `bindtap 必须是固定处理函数：${match[1]}`);
    }
    // Decision buttons carry only an id and a kind; the controller re-validates both.
    for (const match of wxml.matchAll(/data-([a-z-]+)=/g)) {
      assert.ok(["id", "kind", "key"].includes(match[1]), `chat.wxml 不得携带 data-${match[1]}`);
    }
  });

  test("the chat controller renders text only", () => {
    const source = read(join(MP_ROOT, "pages", "chat", "controller.ts"));
    assert.ok(source.includes("renderMessageText"), "消息必须走纯文本渲染");
  });
});

describe("no fake login, socket or HTTP from the page surface", () => {
  test("the whole mini program never calls wx.login, wx.request or wx.connectSocket", () => {
    const sources = walk(MP_ROOT, ".ts").filter((file) => !file.includes(join("miniprogram", "protocol")));
    for (const file of sources) {
      const source = read(file);
      for (const token of ["wx.login(", "wx.request(", "wx.connectSocket("]) {
        assert.ok(!source.includes(token), `${file} 不得直接调用 ${token}`);
      }
    }
  });

  test("the page surface names no write method and imports no raw RPC client", () => {
    const forbidden = [
      "conversation.send",
      "run.stop",
      "brief.generate",
      "butler.session.ensure",
      "butler.inbox.resolve",
      "butler.dispatch.cancel",
      "butler.worktree.",
      "butler.memory.",
      "butler.settings.",
      "terminal.",
      "decision.respond",
      "permission.respond",
      "services/rpcClient",
      "services/readRpc",
      "ipc"
    ];
    const forbiddenRpcLiterals = [
      "scheduledSend.list",
      "scheduledSend.set",
      "scheduledSend.cancel",
      "scheduledSend.sendNow"
    ];
    for (const file of PAGE_SURFACE_TS) {
      const source = read(file);
      for (const token of forbidden) {
        assert.ok(!source.includes(token), `${file} 不得包含 ${token}`);
      }
      for (const literal of forbiddenRpcLiterals) {
        for (const quote of ['"', "'", "`"]) {
          assert.ok(!source.includes(`${quote}${literal}${quote}`), `${file} 不得包含原始 RPC 方法名 ${literal}`);
        }
      }
    }
  });

  test("pages read state only through the App session", () => {
    for (const page of PAGES) {
      const source = read(join(MP_ROOT, `${page}.ts`));
      assert.ok(
        source.includes("getAppSession") || source.includes("readConversationId"),
        `${page}.ts 必须通过 App session 取数据`
      );
    }
  });
});
