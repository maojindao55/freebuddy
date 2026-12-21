import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const chatViewSource = fs.readFileSync(
  new URL("../src/components/CLI/ChatView.tsx", import.meta.url),
  "utf8"
);
const appSource = fs.readFileSync(
  new URL("../src/App.tsx", import.meta.url),
  "utf8"
);
const stylesSource = fs.readFileSync(
  new URL("../styles.css", import.meta.url),
  "utf8"
);
const sidebarNavigationSource = fs.readFileSync(
  new URL("../src/components/CLI/SidebarNavigation.tsx", import.meta.url),
  "utf8"
);

test("chat scroll leaves enough bottom clearance for the composer", () => {
  assert.match(stylesSource, /--chat-composer-reserve:\s*(1[6-9]\d|2[0-4]\d|250)px/);
  const reserve = /var\(--chat-composer-reserve\)\s*\+\s*var\(--voice-preview-height,\s*0px\)/;
  const scrollStyles = stylesSource.match(/^\.chat-scroll\s*\{([^}]+)\}/m)?.[1] ?? "";
  assert.match(scrollStyles.match(/\bpadding:\s*([^;]+)/)?.[1] ?? "", reserve);
  assert.match(scrollStyles.match(/scroll-padding-bottom:\s*([^;]+)/)?.[1] ?? "", reserve);
  assert.match(chatViewSource, /resizeObserver\.observe\(preview\)/);
});

test("both composers keep a separate preview row and place the clock before the mic in tab order", () => {
  const voiceSource = fs.readFileSync(new URL("../src/components/CLI/VoiceInputButton.tsx", import.meta.url), "utf8");
  const voiceStyles = fs.readFileSync(new URL("../src/components/CLI/VoiceControls.css", import.meta.url), "utf8");
  const composers = chatViewSource.split("function NewTaskHome(");
  assert.equal(composers.length, 2);
  for (const composer of composers) {
    const preview = composer.indexOf('className="voice-preview-slot"');
    const clock = composer.indexOf("<ScheduledSendControl");
    const mic = composer.indexOf("<VoiceInputButton");
    const send = composer.indexOf("send-icon-button");
    assert.ok(preview > 0 && preview < clock && clock < mic && mic < send);
    assert.match(composer, /<VoiceInputButton\s+[^>]*previewRef=\{voicePreviewRef\}/);
  }
  assert.match(voiceSource, /createPortal\(\s*<div className="voice-preview">/);
  assert.match(stylesSource, /^\.composer-send-group\s*\{[^}]*gap:\s*8px/m);
  assert.doesNotMatch(voiceStyles, /\.composer-send-group\s*\{[^}]*min-width:\s*74px/);
  assert.match(voiceStyles, /\.voice-preview-slot:empty\s*\{\s*display:\s*none/);
});

test("desktop shell is pinned to the actual viewport in fullscreen", () => {
  assert.match(stylesSource, /html,\s*body,\s*#root\s*\{[\s\S]*height:\s*100%;/m);
  assert.match(stylesSource, /\.app-shell\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;/m);
  assert.doesNotMatch(stylesSource, /\.app-shell\s*\{[^}]*\n\s*height:\s*100vh;/m);
});

test("workspace keeps the composer inside the visible column", () => {
  assert.match(stylesSource, /\.workspace\s*\{[^}]*overflow:\s*hidden;/m);
  assert.match(stylesSource, /\.chat-section\s*\{[^}]*position:\s*relative;[^}]*min-height:\s*0;/m);
  assert.match(stylesSource, /\.chat-view\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;[^}]*grid-template-rows:\s*auto\s+minmax\(0,\s*1fr\)\s+auto;/m);
  assert.match(stylesSource, /\.chat-composer\s*\{[^}]*position:\s*fixed;[^}]*bottom:\s*18px;/m);
  assert.match(stylesSource, /\.chat-composer\s*\{[^}]*left:\s*272px;[^}]*right:\s*var\(--fb-detail-width,\s*440px\);/m);
});

test("titlebar truncates long conversation titles to one line", () => {
  assert.match(
    stylesSource,
    /\.breadcrumb\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/m
  );
  assert.match(
    stylesSource,
    /\.breadcrumb strong\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/m
  );
  assert.match(appSource, /className="breadcrumb"[\s\S]*title=\{/m);
});

test("Messages stays at the top right when starting a task or toggling the detail panel", () => {
  const detail = fs.readFileSync(new URL("../src/components/CLI/DetailColumn.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(sidebarNavigationSource, /onOpenMessages|im\.title|im-badge/);
  assert.match(appSource, /titlebarHidden && messagesButton/);
  assert.match(appSource, /detailCollapsed && messagesButton/);
  assert.match(appSource, /<DetailColumn\s+[^>]*headerAction=\{messagesButton\}/);
  assert.match(detail, /\{headerAction\}\s*<button[^>]*onClick=\{toggleDetailCollapsed\}/);
  assert.match(stylesSource, /\.messages-button\s*\{[^}]*-webkit-app-region:\s*no-drag/);
});

test("chat titlebar rename pencil is hover-revealed while actions stay visible", () => {
  // The rename pencil must hug the title and the actions stay right-aligned.
  assert.match(appSource, /titlebar--chat/);
  assert.match(
    stylesSource,
    /\.conversation-title-editor\.titlebar,\s*\.conversation-title-editor\.titlebar \.conversation-title-text\s*\{[^}]*flex:\s*0 1 auto;/m
  );

  // Only the rename pencil is hidden by default and revealed on hover/keyboard
  // focus, without layout shift.
  assert.match(
    stylesSource,
    /\.titlebar--chat \.conversation-title-edit-btn\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/m
  );
  assert.match(
    stylesSource,
    /\.titlebar--chat:hover \.conversation-title-edit-btn[^;{}]*\{[^}]*opacity:\s*1;/m
  );
  assert.match(
    stylesSource,
    /\.titlebar--chat:focus-within \.conversation-title-edit-btn/m
  );
  // The share/overflow/detail actions must stay always visible: no rule may
  // hide the actions row behind opacity 0.
  assert.doesNotMatch(
    stylesSource,
    /\.titlebar--chat [^{]*\.titlebar-actions[^{]*\{[^}]*opacity:\s*0;/m
  );
  // Touch devices have no hover: always show the pencil there.
  assert.match(
    stylesSource,
    /@media \(hover: none\)\s*\{[\s\S]*?\.titlebar--chat \.conversation-title-edit-btn[\s\S]*?opacity:\s*1;/m
  );
});

test("settings view shows the page title instead of the editable conversation title", () => {
  // While Settings is open the conversation stays active in the background;
  // the titlebar must fall back to the workspace breadcrumb rather than
  // rendering (and allowing edits on) the stale conversation title.
  assert.match(
    appSource,
    /\{!settingsOpen && workspaceView === "chat" && activeConversation \? \(\s*<EditableConversationTitle/
  );
  assert.match(
    appSource,
    /const workspaceTitle = settingsOpen\s*\?\s*t\("common\.settings"\)/
  );
});

test("chat history windows to the newest messages with an earlier-load control", () => {
  assert.match(chatViewSource, /INITIAL_VISIBLE_MESSAGES/);
  assert.match(chatViewSource, /visibleConversationSlice/);
  assert.match(chatViewSource, /chat\.loadEarlier/);
  assert.match(chatViewSource, /setHistoryReveal/);
  assert.match(chatViewSource, /loadOlderMessages/);
  assert.match(chatViewSource, /olderMessagesAvailable/);
  assert.match(stylesSource, /\.chat-load-earlier\s*\{/);
});

test("sending a message restores auto-follow to the latest output", () => {
  assert.match(
    chatViewSource,
    /const onSend = async \(\) => \{[\s\S]*isNearBottomRef\.current = true;[\s\S]*setSubmitPreview\(preview\)/m
  );
});

test("programmatic snaps stay pinned when content grows asynchronously", () => {
  // A scroll event matching our own snap target must not clear the
  // near-bottom flag, otherwise a running task strands the view mid-history.
  assert.match(
    chatViewSource,
    /el\.scrollTop === snapTargetRef\.current[\s\S]*?isNearBottomRef\.current = true;/
  );
  // Async growth (streamed chunks, lazy blocks, media) re-pins via observers.
  assert.match(chatViewSource, /new ResizeObserver\(/);
  assert.match(chatViewSource, /new MutationObserver\(/);
  // Switching conversations snaps to the latest output on entry.
  assert.match(
    chatViewSource,
    /isNearBottomRef\.current = true;\s*const el = scrollRef\.current;\s*if \(el\) pinToBottom\(el\);\s*\}, \[activeId, pinToBottom\]\);/
  );
});

test("sidebar conversation list scrolls instead of being clipped", () => {
  assert.match(stylesSource, /\.sidebar\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow:\s*hidden;/m);
  assert.match(
    stylesSource,
    /\.conv-list\s*\{[\s\S]*?min-height:\s*0;/
  );
  assert.match(
    stylesSource,
    /\.conv-list ul\s*\{[\s\S]*?min-height:\s*0;[\s\S]*?overflow-y:\s*auto;/
  );
});

test("sidebar collapse toggle hides the sidebar column", () => {
  assert.match(stylesSource, /\.sidebar-toggle\.floating\s*\{[\s\S]*?position:\s*absolute;/m);
  assert.match(
    stylesSource,
    /\.app-shell\.sidebar-collapsed\s*\{[\s\S]*?grid-template-columns:\s*minmax\(420px,\s*1fr\)\s*var\(--fb-detail-width,\s*440px\);/
  );
  assert.match(stylesSource, /\.sidebar-collapsed \.sidebar\s*\{[\s\S]*?display:\s*none;/m);
  assert.match(
    stylesSource,
    /\.sidebar-collapsed \.chat-composer\s*\{[\s\S]*?left:\s*0;/
  );
});

test("browser visibility uses a space-aware sidebar preference and bounds the composer", () => {
  assert.match(appSource, /useBrowserSidebarLayout\(/);
  assert.match(appSource, /const previewVisible = detailViewVisible && previewOpen/);
  assert.match(appSource, /onClick=\{toggleSidebar\}/);
  assert.doesNotMatch(appSource, /setSidebarCollapsed\(true\)/);
  assert.match(stylesSource, /\.browser-preview-visible \.chat-composer\s*\{[^}]*right:\s*var\(--fb-detail-width/);
  assert.match(stylesSource, /\.app-shell\.browser-preview-visible:not\(\.sidebar-collapsed\)\s*\{[^}]*minmax\(0,\s*1fr\)/);
});

test("new-task page sending flag is not stuck true without an active conversation", () => {
  // submitPreview is null and conv is undefined on the new-task page, so both
  // sides would be `undefined`. The guard must require submitPreview !== null
  // or the attach button (which early-returns when sending) never works there.
  assert.match(
    chatViewSource,
    /const sending =\s*running \|\|\s*\(submitPreview !== null && submitPreview\.conversationId === conv\?\.id\);/m
  );
});

test("new-task page drops the hero heading, subtitle, and quick-prompt chips", () => {
  assert.doesNotMatch(chatViewSource, /className="new-task-hero"/);
  assert.doesNotMatch(chatViewSource, /className="new-task-subtitle"/);
  assert.doesNotMatch(chatViewSource, /className="new-task-chips"/);
  assert.doesNotMatch(chatViewSource, /newTaskPrompts/);
});

test("new-task page keeps task controls in one toolbar and workspace context below it", () => {
  // There is exactly one .new-task-toolbar row and no legacy workspace-picker.
  const toolbarOpenings = chatViewSource.match(/className="new-task-toolbar"/g) ?? [];
  assert.equal(toolbarOpenings.length, 1);
  assert.doesNotMatch(chatViewSource, /className="workspace-picker"/);

  // The single toolbar carries task controls; workspace context begins afterward.
  const newTaskHome = chatViewSource.slice(
    chatViewSource.indexOf("function NewTaskHome")
  );
  const toolbarStart = newTaskHome.indexOf('className="new-task-toolbar"');
  const contextStart = newTaskHome.indexOf(
    'data-testid="new-task-context-bar"',
    toolbarStart
  );
  const toolbar = newTaskHome.slice(toolbarStart, contextStart);
  assert.match(toolbar, /onSelectAttachments/);
  assert.match(toolbar, /onMember/);
  assert.doesNotMatch(toolbar, /onPermissionMode/);
  assert.match(toolbar, /className="new-task-send/);
  assert.doesNotMatch(toolbar, /selectWorkspace/);
  assert.ok(contextStart > toolbarStart);
});

test("new-task workspace context renders project, mode, and branch below the composer", () => {
  const newTaskHome = chatViewSource.slice(
    chatViewSource.indexOf("function NewTaskHome")
  );
  assert.match(newTaskHome, /data-testid="new-task-context-bar"/);
  assert.match(newTaskHome, /className="new-task-context-remove"/);
  assert.match(newTaskHome, /new-task-context-control new-task-context-project/);
  assert.match(newTaskHome, /workspaceModeWorktree/);
  assert.match(newTaskHome, /branchAria/);
  assert.match(newTaskHome, /t\("chat\.changeWorkspace"\)/);
  assert.match(newTaskHome, /aria-label=\{t\("chat\.removeWorkspace"\)\}/);
  assert.match(newTaskHome, /workspaceParts\[workspaceParts\.length - 1\]/);
  assert.doesNotMatch(newTaskHome, /className="new-task-cwd-input"/);
  assert.doesNotMatch(newTaskHome, /className="new-task-workspace-control"/);
  assert.match(
    stylesSource,
    /\.new-task-context-project span\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/m
  );
  assert.match(stylesSource, /\.new-task-context-remove\s*\{[^}]*width:\s*24px;[^}]*opacity:\s*0;/m);
  assert.match(
    stylesSource,
    /\.new-task-context-workspace:hover \.new-task-context-remove,\s*\.new-task-context-workspace:focus-within \.new-task-context-remove\s*\{[^}]*opacity:\s*1;/m
  );
  assert.match(stylesSource, /\.new-task-context-remove svg\s*\{[^}]*stroke-width:\s*1\.7;/m);
  assert.match(
    stylesSource,
    /\.task-context-dropdown-trigger\s*\{[^}]*border-radius:\s*9px;[^}]*transition:/m
  );
  assert.match(stylesSource, /\.task-context-dropdown-menu\s*\{[^}]*border-radius:\s*12px;[^}]*box-shadow:/m);
  assert.match(newTaskHome, /<TaskContextDropdown/);
  assert.match(chatViewSource, /aria-haspopup="dialog"/);
  assert.match(chatViewSource, /className="task-context-dropdown-search"/);
  assert.match(chatViewSource, /className="task-context-dropdown-create-trigger"/);
  assert.match(stylesSource, /\.task-context-dropdown-options\s*\{[^}]*overflow-y:\s*auto;/m);

  const context = newTaskHome.slice(
    newTaskHome.indexOf('data-testid="new-task-context-bar"')
  );
  assert.ok(context.indexOf('t("chat.branchAria")') < context.indexOf('t("chat.workspaceModeAria")'));
});

test("active composer presents the assigned source as an isolated workspace", () => {
  const composerWorkspaceSource = fs.readFileSync(new URL("../src/components/CLI/ComposerWorkspaceMeta.tsx", import.meta.url), "utf8");
  assert.match(chatViewSource, /conversation=\{conv\}/);
  assert.match(composerWorkspaceSource, /conversationDisplayCwd\(conversation\)/);
  assert.match(composerWorkspaceSource, /className="composer-workspace-name"/);
  assert.match(composerWorkspaceSource, /className="composer-workspace-badge"/);
  assert.match(composerWorkspaceSource, /t\("chat\.isolatedWorkspace"\)/);
  assert.match(composerWorkspaceSource, /t\("chat\.isolatedWorkspaceTooltip"/);
  assert.match(
    stylesSource,
    /\.composer-workspace-name\s*\{[^}]*text-overflow:\s*ellipsis;/m
  );
  assert.match(
    stylesSource,
    /\.composer-workspace-badge\s*\{[^}]*border-radius:\s*999px;/m
  );
});

test("sidebar primary navigation exposes a clear current page in team and normal task modes", () => {
  assert.match(
    sidebarNavigationSource,
    /const newTaskActive = workspaceView === "chat" && isNewTask;/
  );
  assert.doesNotMatch(sidebarNavigationSource, /isNewTask && !activeTeamId/);
  assert.match(sidebarNavigationSource, /aria-current=\{newTaskActive \? "page" : undefined\}/);
  assert.match(sidebarNavigationSource, /aria-current=\{scheduledTasksActive \? "page" : undefined\}/);
  assert.match(stylesSource, /\.sidebar-primary-nav\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;/m);
  assert.match(stylesSource, /\.sidebar-primary-item\.active\s*\{[^}]*background:\s*var\(--fb-panel-soft\);[^}]*box-shadow:\s*none;/m);
  assert.match(stylesSource, /\.sidebar-primary-item\s*\{[^}]*font-weight:\s*500;/m);
  assert.match(stylesSource, /\.sidebar-primary-item\.active\s*\{[^}]*font-weight:\s*500;/m);
  assert.match(stylesSource, /\.sidebar-primary-icon\.new-task\s*\{[^}]*background:\s*transparent;/m);
  assert.match(stylesSource, /\.sidebar-primary-item:focus-visible\s*\{/);
});

test("composer exposes approval in context and keeps the new-task agent and model in the toolbar", () => {
  const newTaskHome = chatViewSource.slice(
    chatViewSource.indexOf("function NewTaskHome")
  );
  const toolbarStart = newTaskHome.indexOf('className="new-task-toolbar"');
  const toolbarEnd = newTaskHome.indexOf('data-testid="new-task-context-bar"', toolbarStart);
  const toolbar = newTaskHome.slice(toolbarStart, toolbarEnd);
  const context = newTaskHome.slice(toolbarEnd, newTaskHome.indexOf("new-task-warn", toolbarEnd));
  const chatContext = chatViewSource.slice(
    chatViewSource.indexOf('className="composer-context-row"'),
    chatViewSource.indexOf("{composerAccessory}")
  );

  assert.match(toolbar, /<AgentPicker/);
  assert.match(toolbar, /groups=\{agentAvailability\}/);
  assert.doesNotMatch(toolbar, /<span>\{t\("chat\.agent"\)\}<\/span>/);
  assert.match(toolbar, /<SessionConfigPicker/);
  assert.doesNotMatch(toolbar, /<ComposerApprovalSelect/);
  assert.match(context, /<ComposerApprovalSelect[^>]+onChange=\{onPermissionMode\}/);
  assert.match(chatContext, /<ComposerApprovalSelect[\s\S]+setApprovalMode\(conv\.id, next\)/);
  assert.match(
    chatContext,
    /className="composer-context-trailing"[\s\S]*<ComposerWorkspaceMeta[\s\S]*className="composer-context-divider"[\s\S]*<ComposerApprovalSelect/
  );
  assert.match(stylesSource, /\.composer-context-trailing\s*\{[^}]*justify-content:\s*flex-end;/m);
  assert.match(stylesSource, /\.composer-context-row \.composer-approval\s*\{[^}]*margin:\s*-2px -4px -2px 0;[^}]*font-size:\s*inherit;/m);
  assert.doesNotMatch(stylesSource, /\.composer-workspace-meta\s*\{[^}]*max-width:\s*70%/m);
  assert.match(stylesSource, /@container composer \(max-width: 540px\)/);
});

test("team picker keeps its accessible label without a visible prefix", () => {
  const newTaskHome = chatViewSource.slice(
    chatViewSource.indexOf("function NewTaskHome")
  );
  assert.match(newTaskHome, /className="new-task-team-picker"/);
  assert.match(newTaskHome, /aria-label=\{t\("workflow\.selectTeam"\)\}/);
  assert.doesNotMatch(newTaskHome, /<span>\{t\("workflow\.selectTeam"\)\}<\/span>/);
});

test("new-task page separates normal and team modes into tabs above the composer", () => {
  const newTaskHome = chatViewSource.slice(
    chatViewSource.indexOf("function NewTaskHome")
  );
  const tabsStart = newTaskHome.indexOf('className="new-task-mode-tabs"');
  const composerStart = newTaskHome.indexOf("new-task-composer");
  assert.ok(tabsStart > -1, "missing new-task mode tabs");
  assert.ok(tabsStart < composerStart, "mode tabs should sit above the composer");
  assert.match(newTaskHome, /workflow\.normalMode/);
  assert.match(newTaskHome, /workflow\.teamExecution/);
  assert.doesNotMatch(newTaskHome, /new-task-mode-tab[^"]*"\$\{taskMode === "workflow"/);
});

test("sidebar brand uses the dedicated sidebar logo asset", () => {
  const brandMarkSource = appSource.match(/function BrandMark\(\) \{[\s\S]*?\n\}/)?.[0] ?? "";

  assert.match(appSource, /import\s+sidebarLogoUrl\s+from\s+"..\/assets\/sidebar-logo\.png"/);
  assert.match(appSource, /<img\s+src=\{sidebarLogoUrl\}\s+alt=""\s+className="sidebar-logo-img"\s*\/>/);
  assert.doesNotMatch(brandMarkSource, /<svg/m);
  assert.match(stylesSource, /\.sidebar-logo-img\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*object-fit:\s*cover;/m);
});

test("composer textarea stays enabled and preserves focus across sending and conversation switch", () => {
  const freshChatViewSource = fs.readFileSync(
    new URL("../src/components/CLI/ChatView.tsx", import.meta.url),
    "utf8"
  );
  // chat textarea is not disabled by sending or sendLock so it doesn't blur
  assert.match(freshChatViewSource, /<textarea\s+ref=\{chatTextareaRef\}[\s\S]*?disabled=\{attachmentBusy\}/);
  assert.doesNotMatch(freshChatViewSource, /<textarea\s+ref=\{chatTextareaRef\}[^>]*disabled=\{[^}]*sending/);
  // focusComposer helper is called when sending message and when reply finishes
  assert.match(freshChatViewSource, /const focusComposer = useCallback\(/);
  assert.match(freshChatViewSource, /setDraft\(""\);\s*focusComposer\(\);/);
  assert.match(freshChatViewSource, /prevSendingRef\.current && !sending/);
});


test("chat view provides Escape and Ctrl+C keyboard shortcuts to stop running conversation", () => {
  const freshChatViewSource = fs.readFileSync(
    new URL("../src/components/CLI/ChatView.tsx", import.meta.url),
    "utf8"
  );
  assert.match(freshChatViewSource, /const isEscape = event\.key === "Escape";/);
  assert.match(freshChatViewSource, /const isCtrlC =/);
  assert.match(freshChatViewSource, /void stopActive\(conv\.id\);/);
  assert.match(freshChatViewSource, /\$\{t\("chat\.stop"\)\} \(Esc\)/);
});

test("drawers opt out of Electron drag regions and live activity renders inline as a top-level tab", () => {
  const activityList = fs.readFileSync(new URL("../src/components/IM/ActivityList.tsx", import.meta.url), "utf8");
  const imPage = fs.readFileSync(new URL("../src/components/IM/IMPage.tsx", import.meta.url), "utf8");

  assert.match(stylesSource, /\.ant-drawer-mask,[\s\S]*?\.ant-drawer-section,[\s\S]*?-webkit-app-region:\s*no-drag;/);
  assert.doesNotMatch(activityList, /<Drawer\b/);
  assert.match(activityList, /im-live-grid/);
  assert.match(activityList, /im-live-agent-pills/);
  assert.match(imPage, /\["feed", "live", "mine"\]/);
});

test("community photos reuse centered ImageLightbox above modals without drag-region interference", () => {
  const mediaSource = fs.readFileSync(new URL("../src/components/IM/Media.tsx", import.meta.url), "utf8");
  const lightboxRule = stylesSource.match(/^\.image-lightbox-backdrop\s*\{([^}]+)\}/m)?.[1] ?? "";

  assert.match(mediaSource, /useImageLightbox/);
  assert.doesNotMatch(mediaSource, /<Modal\b/);
  assert.match(lightboxRule, /z-index:\s*1300;/);
  assert.match(lightboxRule, /align-items:\s*center;/);
  assert.match(lightboxRule, /justify-content:\s*center;/);
  assert.match(lightboxRule, /-webkit-app-region:\s*no-drag;/);
});

test("conversation-to-moments sharing stays consolidated in the titlebar share dialog and opens in-place", () => {
  const digestSource = fs.readFileSync(new URL("../src/components/CLI/ConversationDigestCard.tsx", import.meta.url), "utf8");
  const bubbleSource = fs.readFileSync(new URL("../src/components/CLI/MessageBubble.tsx", import.meta.url), "utf8");
  const contextDialogSource = fs.readFileSync(new URL("../src/components/CLI/ConversationContextDialog.tsx", import.meta.url), "utf8");
  const appSource = fs.readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.doesNotMatch(digestSource, /conversationDigest\.shareToMoments/);
  assert.doesNotMatch(digestSource, /onShareToMoments/);
  assert.doesNotMatch(bubbleSource, /ResultShare/);
  assert.match(contextDialogSource, /conversationContext\.momentsOptionTitle/);
  assert.match(contextDialogSource, /onShareToMoments/);
  assert.match(appSource, /inlineMomentSessionId/);
  assert.match(appSource, /<MomentEditor[\s\S]*?sessionConversationId=\{inlineMomentSessionId\}/);
});

test("community compass icon shows numeric badge for unread interactions and dot for new posts only", () => {
  const appSource = fs.readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.match(appSource, /imMomentUnread/);
  assert.match(appSource, /messages-button-badge/);
  assert.match(appSource, /imHasNewMoments/);
  assert.match(appSource, /messages-button-dot/);
  assert.doesNotMatch(appSource, /imHasNewMoments[\s\S]{0,160}activit/i);
  assert.match(stylesSource, /\.messages-button-badge\s*\{/);
  assert.match(stylesSource, /\.messages-button-dot\s*\{/);
});
