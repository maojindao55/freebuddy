import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolveAgentDisplayName } from "../dist-electron/shared/agentPresentation.js";

const settingsSource = fs.readFileSync(
  new URL("../src/components/Settings/CLIAdaptersTab.tsx", import.meta.url),
  "utf8"
);
const storeSource = fs.readFileSync(
  new URL("../src/store/cliExecutorStore.ts", import.meta.url),
  "utf8"
);
const cliCheckSource = fs.readFileSync(
  new URL("../electron/cli/check.ts", import.meta.url),
  "utf8"
);
const preloadSource = fs.readFileSync(
  new URL("../electron/preload.ts", import.meta.url),
  "utf8"
);
const conversationStoreSource = fs.readFileSync(
  new URL("../src/store/conversationStore.ts", import.meta.url),
  "utf8"
);
const agentDisplaySource = fs.readFileSync(
  new URL("../src/config/agentDisplay.ts", import.meta.url),
  "utf8"
);
const zhLocale = JSON.parse(
  fs.readFileSync(new URL("../src/locales/zh-CN.json", import.meta.url), "utf8")
);
const enLocale = JSON.parse(
  fs.readFileSync(new URL("../src/locales/en.json", import.meta.url), "utf8")
);

test("coding agent settings hide protocol command details by default", () => {
  assert.equal(settingsSource.includes("placeholder={ex.defaultBinary}"), false);
  assert.equal(settingsSource.includes("rt.binaryPath"), false);
  assert.equal(/<a[^>]*>\s*\{ex\.docsUrl\}\s*<\/a>/s.test(settingsSource), false);
});

test("coding agent settings expose model as a first-class field", () => {
  assert.equal(settingsSource.includes("Model"), true);
  assert.equal(settingsSource.includes("extractModelArg"), true);
  assert.equal(settingsSource.includes("withModelArg"), true);
  assert.match(
    settingsSource,
    /const effectiveModel = model\.trim\(\) \|\| modelFromExtraArgs/
  );
  assert.match(
    settingsSource,
    /extraArgs: withModelArg\(cleanedExtraArgs, effectiveModel\)/
  );
});

test("coding agent settings expose Codex BYOK without echoing saved keys", () => {
  assert.equal(settingsSource.includes("settings.cli.byok.title"), true);
  assert.equal(settingsSource.includes("settings-choice-group"), true);
  assert.equal(settingsSource.includes("settings.cli.byok.modeCustom"), true);
  assert.equal(settingsSource.includes("settings.cli.byok.advanced"), true);
  assert.equal(settingsSource.includes("codexByok"), true);
  assert.equal(settingsSource.includes("claudeByok"), true);
  assert.equal(settingsSource.includes("deepseekByok"), true);
  assert.equal(settingsSource.includes("ANTHROPIC_API_KEY"), true);
  assert.equal(settingsSource.includes("DEEPSEEK_API_KEY"), true);
  assert.equal(settingsSource.includes("settings.cli.byok.baseUrlHintClaude"), true);
  assert.equal(settingsSource.includes("settings.cli.byok.baseUrlHintDeepSeek"), true);
  assert.equal(settingsSource.includes("type=\"password\""), true);
  assert.equal(settingsSource.includes("apiKeyPreview"), true);
  assert.equal(settingsSource.includes("value={codexApiKey}"), true);
  assert.equal(settingsSource.includes("value={savedByok?.apiKey"), false);
  assert.equal(settingsSource.includes("settings.cli.byok.models"), true);
  assert.equal(settingsSource.includes("settings.cli.byok.addModel"), true);
  assert.equal(settingsSource.includes("byokModels"), true);
  assert.equal(settingsSource.includes("compactionEnabled"), true);
  assert.equal(settingsSource.includes("contextWindow"), true);
  assert.equal(settingsSource.includes("byok-model-row--with-context"), true);
  assert.equal(settingsSource.includes("byok-model-header"), true);
  assert.equal(settingsSource.includes("modelVisionEnabled"), true);
  assert.equal(settingsSource.includes("supportsVision"), true);
  assert.equal(
    settingsSource.includes("settings.cli.byok.modelContextWindowPlaceholder"),
    true
  );
  assert.equal(
    enLocale.settings.cli.byok.modelContextWindowHeader,
    "Context window"
  );
  assert.equal(enLocale.settings.cli.byok.modelVisionHeader, "Vision");
  assert.equal(
    zhLocale.settings.cli.byok.modelContextWindowHeader,
    "上下文窗口"
  );
  assert.equal(zhLocale.settings.cli.byok.modelVisionHeader, "视觉");
  assert.equal(zhLocale.settings.cli.byok.title, "API Key");
  assert.equal(zhLocale.settings.cli.byok.addModel, "添加模型");
  assert.equal(zhLocale.settings.cli.byok.modeCustom, "使用自己的 API Key");
  assert.equal(enLocale.settings.cli.byok.title, "API Key");
  assert.equal(enLocale.settings.cli.byok.addModel, "Add model");
  assert.equal(enLocale.settings.cli.byok.modeCustom, "Use my own API key");
});

test("coding agent settings pair a docked agent list with the editor", () => {
  assert.equal(settingsSource.includes("adapter-master-detail"), true);
  assert.equal(settingsSource.includes("adapter-master-list"), true);
  assert.equal(settingsSource.includes("adapter-edit-workspace"), true);
  // Wide layouts auto-select an agent; narrow layouts keep list-only mode.
  assert.match(settingsSource, /if \(isNarrow \|\| editingId \|\| !defaultAgentId\) return;/);
  // Switching agents with unsaved edits asks before discarding them.
  assert.match(settingsSource, /editorDirtyRef\.current && !window\.confirm\(t\("settings\.cli\.unsavedConfirm"\)\)/);
  assert.equal(settingsSource.includes("onBackToList"), true);
  assert.equal(settingsSource.includes("settings.cli.backToList"), true);
  assert.equal(settingsSource.includes("EditOverridePanel"), true);
  assert.equal(settingsSource.includes("EditOverrideDialog"), false);
  assert.equal(settingsSource.includes("modal-backdrop"), false);
});

test("coding agent settings show save progress and reload public override state", () => {
  assert.equal(settingsSource.includes("saveStatus"), true);
  assert.equal(settingsSource.includes("settings.cli.saveSuccess"), true);
  assert.equal(settingsSource.includes("settings.cli.saveFailed"), true);
  assert.equal(settingsSource.includes("adapter-save-feedback"), true);
  assert.equal(storeSource.includes("await cliClient.listOverrides()"), true);
  assert.equal(zhLocale.common.saving, "保存中…");
  assert.equal(zhLocale.common.saved, "已保存");
  assert.equal(enLocale.common.saving, "Saving…");
  assert.equal(enLocale.common.saved, "Saved");
  assert.equal(zhLocale.settings.cli.saveSuccess, "已保存");
  assert.equal(enLocale.settings.cli.saveSuccess, "Saved");
});

test("coding agent reset and delete actions use the secondary footer style", () => {
  assert.equal(settingsSource.includes("adapter-secondary-action"), true);
  const footer = settingsSource.slice(settingsSource.indexOf("adapter-editor-actions"));
  assert.equal(footer.includes("onResetOrDelete"), true);
  assert.match(footer, /adapter-secondary-action/);
});

test("coding agent runtime stores Claude BYOK separately from Codex BYOK", () => {
  const electronStoreSource = fs.readFileSync(
    new URL("../electron/cli/store.ts", import.meta.url),
    "utf8"
  );
  const electronRuntimeSource = fs.readFileSync(
    new URL("../electron/cli/runtime.ts", import.meta.url),
    "utf8"
  );
  assert.equal(electronStoreSource.includes("claude_byok"), true);
  assert.equal(electronStoreSource.includes("resolveClaudeByokEnv"), true);
  assert.equal(
    electronStoreSource.includes("resolveClaudeByokSessionOptions"),
    true
  );
  assert.equal(electronStoreSource.includes("autoCompactEnabled"), true);
  // autoCompactWindow is intentionally not forwarded as a session option:
  // setting it switches the SDK to proactive compaction (~50-60% of the
  // window). The window itself is set via CLAUDE_CODE_MAX_CONTEXT_TOKENS, so
  // compaction triggers near the model's context limit instead.
  assert.equal(
    electronStoreSource.includes("autoCompactWindow: contextWindow"),
    false
  );
  assert.equal(electronStoreSource.includes("contextWindow"), true);
  assert.equal(electronStoreSource.includes("context_window"), true);
  assert.equal(
    electronStoreSource.includes("CLAUDE_CODE_MAX_CONTEXT_TOKENS"),
    true
  );
  assert.equal(electronStoreSource.includes("defaultContextWindow"), true);
  assert.match(
    electronStoreSource,
    /normalizeByokContextWindow\(model\.contextWindow\)/
  );
  assert.equal(electronStoreSource.includes("ANTHROPIC_API_KEY"), true);
  assert.equal(electronStoreSource.includes("ANTHROPIC_BASE_URL"), true);
  assert.match(
    electronStoreSource,
    /function normalizeClaudeByokForStorage[\s\S]*?providerId: providerRef/
  );
  assert.match(
    electronStoreSource,
    /function normalizeDeepSeekByokForStorage[\s\S]*?providerId: providerRef/
  );
  assert.equal(
    electronStoreSource.includes("model_supports_reasoning_summaries"),
    true
  );
  assert.equal(electronStoreSource.includes("model_catalog_json"), true);
  assert.equal(electronStoreSource.includes("codex-model-catalogs"), true);
  assert.equal(electronStoreSource.includes("CODEX_PATH"), true);
  assert.equal(electronStoreSource.includes("codex-wrappers"), true);
  assert.equal(electronStoreSource.includes("readCodexModelTemplate"), true);
  assert.equal(electronStoreSource.includes("readOverrideExtraArgs"), true);
  assert.equal(electronStoreSource.includes("normalizeByokModels"), true);
  assert.equal(electronStoreSource.includes("mergeCliByokModelOption"), true);
  assert.equal(electronStoreSource.includes("hasCliByokModels"), true);
  assert.equal(electronStoreSource.includes("CLAUDE_MODEL_CONFIG"), true);
  assert.equal(electronStoreSource.includes("ANTHROPIC_CUSTOM_MODEL_OPTION"), true);
  assert.equal(electronStoreSource.includes("secretDecryptCache"), true);
  assert.match(electronStoreSource, /secretDecryptCache\.get\(value\)/);
  assert.match(electronStoreSource, /secretDecryptCache\.set\(value, decrypted\)/);
  assert.equal(electronRuntimeSource.includes("resolveCliByokEnv"), true);
  assert.equal(
    electronRuntimeSource.includes("resolveClaudeByokSessionOptions"),
    true
  );
});

test("coding agent runtime stores DeepSeek BYOK separately and resolves env vars", () => {
  const electronStoreSource = fs.readFileSync(
    new URL("../electron/cli/store.ts", import.meta.url),
    "utf8"
  );
  assert.equal(electronStoreSource.includes("deepseek_byok"), true);
  assert.equal(electronStoreSource.includes("resolveDeepSeekByokEnv"), true);
  assert.equal(electronStoreSource.includes("readDeepSeekByokPrivate"), true);
  assert.equal(electronStoreSource.includes("normalizeDeepSeekByokForStorage"), true);
  assert.equal(electronStoreSource.includes("DEEPSEEK_BASE_URL"), true);
  assert.equal(electronStoreSource.includes("DEEPSEEK_API_KEY_ENV"), true);
  assert.equal(electronStoreSource.includes("DEEPSEEK_WIRE_API"), true);
  assert.equal(electronStoreSource.includes("DEEPSEEK_MODEL"), true);
  assert.equal(electronStoreSource.includes("DSH_MODEL"), true);
});

test("coding agent settings let only cloned agents rename their display label", () => {
  assert.equal(settingsSource.includes("settings.cli.name"), true);
  assert.equal(settingsSource.includes("const [label, setLabel]"), true);
  assert.equal(settingsSource.includes("const isClone = Boolean(ex.isClone)"), true);
  assert.match(settingsSource, /label:\s*isClone \? label\.trim\(\) \|\| ex\.label : undefined/);
  assert.match(settingsSource, /\{isClone && \(\s*<label[^>]*>[\s\S]*settings\.cli\.name/s);
  assert.equal(conversationStoreSource.includes("syncConversationAgentNames"), true);
  assert.equal(conversationStoreSource.includes("updateConversationAgentName"), true);
  assert.match(agentDisplaySource, /return resolveAgentDisplayName\(agentName,/);
  assert.equal(resolveAgentDisplayName("Release Captain", "Codex"), "Release Captain");
  assert.equal(resolveAgentDisplayName(undefined, "Codex"), "Codex");
  assert.match(conversationStoreSource, /agentId:\s*member\.id,\s*agentName:\s*member\.name,\s*adapter:\s*member\.cli\.adapter/s);
  assert.equal(zhLocale.settings.cli.name, "名称");
  assert.equal(enLocale.settings.cli.name, "Name");
});

test("coding agent settings let only cloned agents be deleted", () => {
  assert.equal(settingsSource.includes("onResetOrDelete"), true);
  assert.equal(settingsSource.includes("settings.cli.deleteAgentConfirm"), true);
  assert.match(settingsSource, /\{isClone \? t\("common\.delete"\) : t\("common\.reset"\)\}/);
  assert.equal(zhLocale.settings.cli.deleteAgentConfirm, "删除 1 个 Agent“{{label}}”？");
  assert.equal(enLocale.settings.cli.deleteAgentConfirm, "Delete 1 agent \"{{label}}\"?");
});

test("coding agent settings support bulk check and auto-check on load", () => {
  assert.equal(settingsSource.includes("checkAll"), true);
  assert.equal(settingsSource.includes("handleCheckAll"), true);
  assert.equal(settingsSource.includes("installJobs"), true);
  assert.equal(settingsSource.includes("installingIdSet"), true);
  assert.equal(settingsSource.includes("sortAdapters"), true);
  assert.equal(settingsSource.includes("categoryCounts"), true);
  assert.equal(settingsSource.includes("common.check"), true);
  assert.equal(settingsSource.includes("lastCheckAt"), false);
  assert.equal(storeSource.includes("async checkAll()"), true);
  assert.match(storeSource, /for \(const adapter of acpAdapters\)/);
  assert.equal(zhLocale.settings.cli.category.builtin, "内置");
  assert.equal(zhLocale.settings.cli.category.custom, "自定义");
  assert.equal(enLocale.settings.cli.category.builtin, "Built-in");
  assert.equal(enLocale.settings.cli.category.custom, "Custom");
});

test("cloned coding agents keep independent check status", () => {
  assert.equal(preloadSource.includes("runtimeAdapter"), true);
  assert.match(storeSource, /resolved\.env,\s*resolved\.id/s);
  assert.match(storeSource, /adapter\.env,\s*adapter\.id/s);
  assert.match(storeSource, /runtime:\s*isClone \? runtimes\[id\] : runtimes\[def\.id\]/);
  assert.match(cliCheckSource, /const runtimeKey = runtimeAdapter\?\.trim\(\) \|\| adapter/);
  assert.match(cliCheckSource, /upsertRuntime\(runtimeKey/);
});

test("coding agent checks search common desktop CLI install paths", () => {
  assert.equal(cliCheckSource.includes("mergedEnv.PATH"), true);
  assert.equal(cliCheckSource.includes("/opt/homebrew/bin"), true);
  assert.equal(cliCheckSource.includes("/usr/local/bin"), true);
});

test("coding agent settings explain binary lookup failures separately", () => {
  assert.equal(settingsSource.includes("cliRuntimeErrorKey"), true);
  assert.equal(settingsSource.includes("binary not found"), true);
  assert.equal(settingsSource.includes("settings.cli.commandNotFound"), true);
  assert.equal(settingsSource.includes("settings.cli.codexCliFoundAcpMissing"), true);
  assert.equal(settingsSource.includes("settings.cli.claudeCliFoundAcpMissing"), true);
  assert.equal(settingsSource.includes("settings.cli.dshAcpPluginTreeMissing"), true);
  assert.equal(settingsSource.includes("settings.cli.codexAcpUpgradeRequired"), true);
  assert.equal(settingsSource.includes("settings.cli.checkProbeFailed"), true);
  assert.equal(zhLocale.settings.cli.commandNotFound, "未找到命令");
  assert.match(zhLocale.settings.cli.codexCliFoundAcpMissing, /已找到 Codex CLI/);
  assert.match(zhLocale.settings.cli.claudeCliFoundAcpMissing, /已找到 Claude Code CLI/);
  assert.equal(
    zhLocale.settings.cli.dshAcpPluginTreeMissing,
    "已找到 dsh-acp-demo，但 ACP 插件包未安装。请再点一次安装。"
  );
  assert.equal(zhLocale.settings.cli.codexAcpUpgradeRequired, "需要新版 Codex ACP — 请安装");
  assert.equal(zhLocale.settings.cli.checkProbeFailed, "检测失败 — 请重试");
  assert.equal(enLocale.settings.cli.commandNotFound, "command not found");
  assert.match(enLocale.settings.cli.codexCliFoundAcpMissing, /Codex CLI was found/);
  assert.match(enLocale.settings.cli.claudeCliFoundAcpMissing, /Claude Code CLI was found/);
  assert.equal(
    enLocale.settings.cli.dshAcpPluginTreeMissing,
    "dsh-acp-demo is on PATH, but its ACP plugin packages are missing. Click Install again."
  );
  assert.equal(enLocale.settings.cli.codexAcpUpgradeRequired, "new Codex ACP required — install");
  assert.equal(enLocale.settings.cli.checkProbeFailed, "check failed — retry");
  assert.equal(
    zhLocale.settings.cli.claudeArchitectureMismatch,
    "ClaudeCode 运行架构不匹配。Apple Silicon Mac 请使用 ARM64 Node.js 后重新安装。"
  );
  assert.equal(
    zhLocale.settings.cli.checkTimedOut,
    "版本检测超时，请重试或检查安全软件是否阻止程序启动。"
  );
});

test("manual coding agent checks always surface a completion result", () => {
  assert.equal(settingsSource.includes("useAgentBridgeStore"), true);
  assert.equal(settingsSource.includes("settings.cli.checkInstalled"), true);
  assert.equal(settingsSource.includes("settings.cli.checkUnavailable"), true);
  assert.equal(settingsSource.includes("settings.cli.checkFailed"), true);
  assert.equal(
    zhLocale.settings.cli.checkInstalled,
    "{{label}} 检查完成：已安装{{version}}"
  );
  assert.equal(
    zhLocale.settings.cli.checkUnavailable,
    "{{label}} 检查完成：未安装（{{reason}}）"
  );
  assert.equal(
    enLocale.settings.cli.checkInstalled,
    "{{label}} check completed: installed{{version}}"
  );
});

test("coding agent settings force-install the new Codex ACP when the old package is detected", () => {
  assert.equal(settingsSource.includes("needsForcedInstall"), true);
  assert.equal(settingsSource.includes("codex-acp requires @agentclientprotocol/codex-acp"), true);
  assert.equal(settingsSource.includes("autoInstallAttemptedRef"), true);
  assert.match(settingsSource, /startInstall\(\{\s*adapterId: ex\.id,\s*label: ex\.label,\s*command: ex\.installHint!/s);
});

test("built-in agent list can hand missing installs to GuideBuddy", () => {
  const guideStoreSource = fs.readFileSync(
    new URL("../src/store/guideInstallStore.ts", import.meta.url),
    "utf8"
  );
  const appSource = fs.readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8"
  );
  const skillSource = fs.readFileSync(
    new URL("../assets/skills/onboarding-guide/SKILL.md", import.meta.url),
    "utf8"
  );
  const adaptersSource = fs.readFileSync(
    new URL("../src/config/cliAdapters.ts", import.meta.url),
    "utf8"
  );

  // Editor header: dedicated GuideBuddy action on uninstalled agents,
  // excluding the bundled Pi.
  assert.match(settingsSource, /selectedExecutor\.id !== "pi-acp"/);
  assert.match(settingsSource, /onAskGuideInstall/);
  assert.match(
    settingsSource,
    /useGuideInstallStore\s*\.\s*getState\(\)\s*\.\s*requestGuideInstall/
  );

  // Hand-off store: readiness pre-checks, find-or-create the guide
  // conversation, then send the prompt through the normal message pipeline.
  assert.match(guideStoreSource, /export async function executeGuideInstall/);
  assert.match(guideStoreSource, /ONBOARDING_GUIDE_AGENT_ID/);
  assert.match(guideStoreSource, /isRunning\(/);
  assert.match(guideStoreSource, /piByok\?\.enabled/);
  assert.match(guideStoreSource, /newConversation\(/);
  assert.match(guideStoreSource, /sendMessage\(/);

  // App consumes the request: close Settings, switch to chat, notify.
  assert.match(appSource, /useGuideInstallStore/);
  assert.match(appSource, /executeGuideInstall/);

  // SKILL.md approved commands stay in lockstep with the adapter registry:
  // every adapter installHint must be an approved GuideBuddy command.
  for (const match of adaptersSource.matchAll(/installHint:\s*\n?\s*"([^"]+)"/g)) {
    assert.ok(
      skillSource.includes(match[1]),
      `skill missing approved command: ${match[1]}`
    );
  }

  // Locale strings mirrored across zh-CN and en.
  for (const key of ["bannerAction", "actionHint", "requested", "prompt"]) {
    assert.ok(zhLocale.settings.cli.guideInstall?.[key], `zh missing guideInstall.${key}`);
    assert.ok(enLocale.settings.cli.guideInstall?.[key], `en missing guideInstall.${key}`);
  }  for (const key of [
    "no_member",
    "runtime_missing",
    "model_missing",
    "busy",
    "nothing_to_do",
    "send_failed"
  ]) {
    assert.ok(zhLocale.settings.cli.guideInstall?.error?.[key]);
    assert.ok(enLocale.settings.cli.guideInstall?.error?.[key]);
  }

  // Verification loop: pending hand-off ids are re-probed through the real
  // check pipeline (on guide turn completion + settings list mount), so the
  // agent list reflects verified state instead of the assistant's claim.
  assert.match(guideStoreSource, /awaitingVerification/);
  assert.match(guideStoreSource, /settleGuideTurn/);
  assert.match(guideStoreSource, /Promise\.allSettled/);
  const chatViewSource = fs.readFileSync(
    new URL("../src/components/CLI/ChatView.tsx", import.meta.url),
    "utf8"
  );
  assert.match(
    chatViewSource,
    /settleGuideTurn\(useConversationStore\.getState\(\)\.activeId\)/
  );
  assert.match(
    settingsSource,
    /useGuideInstallStore\s*\.\s*getState\(\)\s*\.\s*settleGuideTurn\(\)/
  );
});

test("uninstalled agents get a GuideBuddy install action in the editor header", () => {
  // The header action is wired only for uninstalled agents that carry an
  // installHint (the bundled Pi adapter is excluded at the call site).
  assert.match(
    settingsSource,
    /selectedExecutor\.id !== "pi-acp"[\s\S]*?selectedExecutor\.installHint[\s\S]*?!selectedExecutor\.runtime\?\.installed[\s\S]*?requestGuideInstall\(\[selectedExecutor\.id\]\)/
  );
  // Rendered as a visible header button (not hidden in the overflow menu):
  // the guide-install menu item is gone, the button uses the shared
  // adapter-editor-action style next to Install.
  assert.doesNotMatch(settingsSource, /key: "guide-install"/);
  assert.match(
    settingsSource,
    /\{onAskGuideInstall && \([\s\S]*?className="adapter-editor-action"[\s\S]*?guideInstall\.actionHint[\s\S]*?guideInstall\.bannerAction/
  );

  // The batch-selection banner is gone entirely: no selection state, no
  // checkboxes, no meta row, and no leftover styles.
  assert.doesNotMatch(settingsSource, /adapter-guide-install-banner/);
  assert.doesNotMatch(settingsSource, /guide-install-checkbox/);
  assert.doesNotMatch(settingsSource, /guideSelectionActive/);
  assert.doesNotMatch(settingsSource, /adapter-master-item--guide/);
  const stylesSource = fs.readFileSync(
    new URL("../styles.css", import.meta.url),
    "utf8"
  );
  assert.doesNotMatch(stylesSource, /\.adapter-list-meta/);
  assert.doesNotMatch(stylesSource, /guide-install-checkbox/);
  assert.doesNotMatch(stylesSource, /adapter-guide-install-banner/);
});

test("Codex CLI and ACP updates run in the background and surface runtime status", () => {
  assert.equal(cliCheckSource.includes("startCodexToolchainAutoUpdate"), true);
  assert.equal(cliCheckSource.includes("TOOLCHAIN_UPDATE_INTERVAL_MS"), true);
  assert.equal(cliCheckSource.includes("isNpmManagedBinary"), true);
  assert.equal(cliCheckSource.includes('CODEX_CLI_PACKAGE = "@openai/codex"'), true);
  assert.equal(
    cliCheckSource.includes(
      'CODEX_ACP_PACKAGE = "@agentclientprotocol/codex-acp"'
    ),
    true
  );
  assert.match(cliCheckSource, /NPM_CONFIG_OFFLINE:\s*"false"/);
  assert.match(cliCheckSource, /const npm = await which\("npm", env as Record<string, string>\)/);
  assert.match(cliCheckSource, /runProcess\(\s*npm,\s*\["view", packageName, "version", "--json", "--offline=false"\]/);
  assert.match(cliCheckSource, /"install",\s*"-g",\s*"--force"/);
  assert.equal(settingsSource.includes("Codex CLI:"), true);
  assert.equal(settingsSource.includes("settings.cli.autoUpdating"), true);
  assert.match(settingsSource, /case "updated":[\s\S]*?t\("settings\.cli\.updateVerified"/);
  assert.match(settingsSource, /case "error":[\s\S]*?t\("settings\.cli\.updateCheckFailed"/);
  assert.equal(
    enLocale.settings.cli.updateVerified,
    "{{target}} {{version}} verified and ready"
  );
  assert.equal(
    zhLocale.settings.cli.updateVerified,
    "{{target}} {{version}} 已验证可正常启动"
  );
  assert.equal(
    enLocale.settings.cli.updateCheckFailed,
    "{{target}} update check or verification failed"
  );
  assert.equal(
    zhLocale.settings.cli.updateCheckFailed,
    "{{target}} 更新检查或验证未通过"
  );
});

test("avatar picker is compact until users choose to change the icon", () => {
  const avatarSource = fs.readFileSync(
    new URL("../src/components/Settings/AvatarPicker.tsx", import.meta.url),
    "utf8"
  );
  assert.equal(avatarSource.includes("avatar-picker-current"), true);
  assert.equal(avatarSource.includes("setExpanded"), true);
  assert.match(avatarSource, /\{expanded && \(/);
  assert.equal(zhLocale.settings.cli.changeAvatar, "更换");
  assert.equal(enLocale.settings.cli.changeAvatar, "Change");
});

test("coding agent settings can clone agents from a base adapter", () => {
  assert.equal(settingsSource.includes("handleClone"), true);
  assert.equal(settingsSource.includes("baseAdapter"), true);
  assert.equal(settingsSource.includes("common.clone"), true);
  assert.equal(storeSource.includes("override.baseAdapter"), true);
  assert.equal(storeSource.includes("isClone"), true);
  assert.equal(conversationStoreSource.includes("buildConversationMembers"), true);
  assert.equal(conversationStoreSource.includes("executor.baseAdapter!"), true);
  assert.equal(zhLocale.common.clone, "克隆");
  assert.equal(enLocale.common.clone, "Clone");
});

test("coding agent settings allow manual typing of model context window without immediate reset", () => {
  assert.equal(settingsSource.includes("ByokModelDraft"), true);
  assert.match(
    settingsSource,
    /contextWindow:\s*event\.target\.value/
  );
  assert.match(
    settingsSource,
    /normalizedByokModels/
  );
  assert.match(
    settingsSource,
    /parseByokContextWindow\(entry\.contextWindow\)/
  );
});

test("coding agent settings toggle DeepSeek official vs custom provider properly", () => {
  assert.match(
    settingsSource,
    /const deepseekByokConfig = isDeepSeek\s*\?\s*codexByokEnabled\s*\?\s*selectedProviderId/
  );
  assert.match(
    settingsSource,
    /if \(savedByok\?\.enabled !== true\) return undefined;/
  );
  assert.match(
    settingsSource,
    /if \(!codexByokEnabled\) \{\s*setSelectedProviderId\(undefined\);\s*\}/
  );
});

