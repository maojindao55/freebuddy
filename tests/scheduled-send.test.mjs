import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");

const utilsJavascript = ts.transpileModule(read("../src/utils/scheduledSend.ts"), {
  compilerOptions: {
    module: ts.ModuleKind.ES2022,
    target: ts.ScriptTarget.ES2022
  }
}).outputText;
const utils = await import(
  `data:text/javascript;base64,${Buffer.from(utilsJavascript).toString("base64")}`
);

const chatViewSource = read("../src/components/CLI/ChatView.tsx");
const controlSource = read("../src/components/CLI/ScheduledSendControl.tsx");
const storeSource = read("../src/store/scheduledSendStore.ts");
const runnerSource = read("../src/services/scheduledSend/runner.ts");
const tasksTabSource = read("../src/components/Settings/ScheduledTasksTab.tsx");
const appSource = read("../src/App.tsx");
const stylesSource = read("../styles.css");
const en = JSON.parse(read("../src/locales/en.json"));
const zhCN = JSON.parse(read("../src/locales/zh-CN.json"));

const NOW = Date.UTC(2026, 8, 8, 12, 0, 0);

test("pickCodexUsageResetAt prefers the earliest exhausted window", () => {
  const resetAt = utils.pickCodexUsageResetAt(
    [
      { leftPercent: 40, resetAt: (NOW + 60_000) / 1000 },
      { leftPercent: 0, resetAt: (NOW + 3 * 3_600_000) / 1000 },
      { leftPercent: 0, resetAt: (NOW + 5 * 3_600_000) / 1000 }
    ],
    NOW
  );
  assert.equal(resetAt, NOW + 3 * 3_600_000);
});

test("pickCodexUsageResetAt falls back to the earliest future reset when nothing is exhausted", () => {
  const resetAt = utils.pickCodexUsageResetAt(
    [
      { leftPercent: 80, resetAt: NOW + 7 * 3_600_000 },
      { leftPercent: 55, resetAt: NOW + 2 * 3_600_000 },
      { leftPercent: 10, resetAt: NOW - 1_000 }
    ],
    NOW
  );
  assert.equal(resetAt, NOW + 2 * 3_600_000);
});

test("pickCodexUsageResetAt handles seconds and milliseconds and returns undefined when empty", () => {
  assert.equal(utils.normalizeCodexResetAtMs(1_800_000_000), 1_800_000_000_000);
  assert.equal(utils.normalizeCodexResetAtMs(1_800_000_000_000), 1_800_000_000_000);
  assert.equal(utils.normalizeCodexResetAtMs(0), undefined);
  assert.equal(utils.pickCodexUsageResetAt([], NOW), undefined);
  assert.equal(
    utils.pickCodexUsageResetAt([{ leftPercent: 0, resetAt: (NOW - 10_000) / 1000 }], NOW),
    undefined
  );
});

test("only Codex adapters expose the quota reset preset", () => {
  assert.equal(utils.supportsCodexUsageReset("codex"), true);
  assert.equal(utils.supportsCodexUsageReset("codex-acp"), true);
  assert.equal(utils.supportsCodexUsageReset("claude"), false);
  assert.equal(utils.supportsCodexUsageReset(undefined), false);
});

test("datetime-local values round-trip and future validation works", () => {
  const value = utils.toDateTimeLocalInputValue(NOW);
  assert.match(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.equal(utils.parseDateTimeLocalInputValue(value), NOW);
  assert.equal(utils.parseDateTimeLocalInputValue("garbage"), undefined);
  assert.equal(utils.isValidScheduledFireAt(NOW + 1, NOW), true);
  assert.equal(utils.isValidScheduledFireAt(NOW, NOW), false);
  assert.equal(utils.isValidScheduledFireAt(undefined, NOW), false);
  assert.equal(utils.presetFireAt(15, NOW), NOW + 15 * 60_000);
});

test("countdown and preview formatting are compact", () => {
  assert.equal(utils.formatCountdown(5 * 3_600_000 + 4 * 60_000 + 9_000), "5:04:09");
  assert.equal(utils.formatCountdown(4 * 60_000 + 9_000), "04:09");
  assert.equal(utils.formatCountdown(-5_000), "00:00");
  assert.equal(utils.truncatePromptPreview("  hello\n\nworld  "), "hello world");
  assert.equal(utils.truncatePromptPreview("a".repeat(100), 10).length, 10);
  assert.ok(utils.truncatePromptPreview("a".repeat(100), 10).endsWith("\u2026"));
});

test("presets cover the common 5h rate-limit window", () => {
  assert.deepEqual([...utils.SCHEDULED_SEND_PRESET_MINUTES], [15, 30, 60, 120, 300]);
  assert.equal(utils.SCHEDULED_SEND_RESET_BUFFER_MS, 60_000);
});

test("composer wires the scheduled send control, bubble, NewTaskHome, and persisted store", () => {
  assert.match(chatViewSource, /<ScheduledSendControl/);
  assert.match(chatViewSource, /<ScheduledSendMeta/);
  assert.doesNotMatch(chatViewSource, /ScheduledSendBanner/);
  assert.match(chatViewSource, /useScheduledSendStore/);
  assert.match(chatViewSource, /const formatScheduledSendError = \(/);
  assert.match(chatViewSource, /let createdConvId: string \| null = null;/);
  assert.match(chatViewSource, /deleteConversation\(createdConvId\)/);
  assert.match(chatViewSource, /const onScheduleSend = async \(/);
  assert.match(chatViewSource, /const onScheduleNewTask = async \(/);
  assert.match(chatViewSource, /protectManagedAttachments\(attachmentsToSend\)/);
  assert.match(chatViewSource, /removeScheduledSend\(conv\.id, \{ preserveAttachments: true \}\)/);
  assert.match(chatViewSource, /onEdit=\{\(\) => void onEditScheduledSend\(\)\}/);
  assert.match(chatViewSource, /onCancel=\{\(\) => void onCancelScheduledSend\(\)\}/);
  assert.match(chatViewSource, /onSendNow=\{\(\) => void fireScheduledSendNow\(conv\.id\)\}/);
  // NewTaskHome mounts ScheduledSendControl for normal single-agent tasks.
  const newTaskSection = chatViewSource.slice(chatViewSource.indexOf("function NewTaskHome("));
  assert.match(newTaskSection, /variant !== "mini" && !teamMode && onScheduleSend/);
  assert.match(newTaskSection, /<ScheduledSendControl/);
});

test("scheduled message renders as a user bubble in the thread with a countdown row", () => {
  assert.match(chatViewSource, /className=\{`scheduled-send-bubble scheduled-send-bubble-\$\{scheduledSend\.status\}`\}/);
  assert.match(chatViewSource, /id: `scheduled-send:\$\{conv\.id\}`,\s+conversationId: conv\.id,\s+role: "user"/);
  assert.match(chatViewSource, /content: scheduledSend\.prompt,\s+attachments: scheduledSend\.attachments/);
  assert.match(chatViewSource, /afterContent=\{<>\s*<ConversationReferenceTags[^>]+\/>\s*<ScheduledSendMeta/);
  assert.match(controlSource, /className=\{`scheduled-send-meta scheduled-send-meta-\$\{entry\.status\}`\}/);
  assert.match(controlSource, /countdown: formatCountdown\(entry\.fireAt - now\)/);
  assert.match(controlSource, /case "missed":/);
  assert.doesNotMatch(controlSource, /scheduled-send-banner/);
  assert.doesNotMatch(stylesSource, /scheduled-send-banner/);
  // The wrapper must share the centered 820px column with regular messages.
  assert.match(stylesSource, /\.chat-scroll > \.msg,\s+\.chat-scroll > \.scheduled-send-bubble,/);
});

test("scheduled send uses the Clock4 icon beside the primary action when there is something to schedule", () => {
  assert.match(controlSource, /className=\{`scheduled-send-trigger\$\{open \? " open" : ""\}`\}\s+title=\{t\("scheduledSend\.trigger"\)\}\s+aria-label=\{t\("scheduledSend\.trigger"\)\}\s+disabled=\{disabled\}/);
  assert.match(controlSource, /if \(!canSchedule\) return null/);
  assert.match(controlSource, /<Clock4 aria-hidden="true"/);
  assert.match(stylesSource, /\.voice-mic-btn,\s*\.scheduled-send-trigger\s*\{/);
  assert.equal((chatViewSource.match(/className="composer-send-group"/g) ?? []).length, 2);
  assert.doesNotMatch(stylesSource, /\.composer-send-group:has\(\.scheduled-send-trigger\)/);
  assert.doesNotMatch(controlSource, /<textarea/);
  assert.match(controlSource, /if \(!canSchedule \|\| disabled\) return;\s+onSchedule\(fireAt, triggerKind\)/);
  assert.match(controlSource, /disabled=\{codexReset\.kind !== "ready"\}/);
  // Compact panel: no explanatory paragraph or section labels.
  assert.doesNotMatch(controlSource, /scheduledSend\.panelHint|scheduled-send-section-label/);
});

test("scheduled send control offers presets, quota reset, and a custom time", () => {
  assert.match(controlSource, /SCHEDULED_SEND_PRESET_MINUTES\.map/);
  assert.match(controlSource, /const fireAt = presetFireAt\(minutes, now\);[\s\S]*commit\(fireAt, "delay"\)/);
  assert.match(controlSource, /formatScheduledFireTime\(fireAt, now, i18n\.language\)/);
  assert.match(controlSource, /cliClient\s*\.codexUsage\(\)/);
  assert.match(controlSource, /pickCodexUsageResetAt\(result\.windows\)/);
  assert.match(controlSource, /type="datetime-local"/);
  assert.match(controlSource, /showCustom \? \(/);
  assert.match(controlSource, /setShowCustom\(true\)/);
  assert.match(controlSource, /<button type="submit" className="scheduled-send-custom-confirm">/);
  assert.match(controlSource, /document\.addEventListener\("mousedown", onPointerDown\)/);
  assert.match(controlSource, /event\.key !== "Escape"/);
  assert.match(controlSource, /triggerRef\.current\?\.focus\(\)/);
  assert.match(controlSource, /createPortal\(/);
});

test("runner syncs with persisted scheduledTasks, claims dispatch atomically, and routes delegation follow-ups", () => {
  assert.match(runnerSource, /isRunning\(conv\.id\)/);
  assert.match(runnerSource, /setStatus\(conv\.id, "waiting"\)/);
  assert.match(runnerSource, /scheduledTasksClient\s*\.markWaiting/);
  assert.match(runnerSource, /scheduledTasksClient\s*\.claimDispatch/);
  assert.match(runnerSource, /scheduledTasksClient\s*\.completeDispatch/);
  assert.match(runnerSource, /scheduledTasksClient\s*\.onChanged/);
  assert.match(runnerSource, /delegationClient\.hasRunForConversation\(conv\.id\)/);
  assert.match(runnerSource, /delegationClient\.followUp\(/);
  assert.match(runnerSource, /if \(fresh\.archived\) \{\s+scheduled\.setStatus\(\s+entry\.conversationId,\s+"missed"/);
  assert.match(runnerSource, /approvalModeOverride: entry\.approvalMode \?\? conv\.approvalMode/);
  assert.match(runnerSource, /setStatus\(conv\.id, "failed", message\)/);
  assert.match(runnerSource, /setInterval\(\(\) => runScheduledSendTick\(\), TICK_MS\)/);
  assert.match(storeSource, /export function dueScheduledSends/);
  assert.match(storeSource, /export function scheduledTaskToScheduledSend/);
  assert.match(storeSource, /targetKind: "conversation_message"/);
  assert.match(appSource, /useEffect\(\(\) => startScheduledSendRunner\(\), \[\]\)/);
  assert.match(appSource, /if \(task\?\.targetKind === "conversation_message"\)/);
  assert.match(tasksTabSource, /pendingMessagesTitle/);
  assert.match(tasksTabSource, /task\.targetKind === "conversation_message"/);
});

test("scheduled send styles and translations exist in both locales", () => {
  for (const cls of [
    ".scheduled-send-trigger",
    ".scheduled-send-panel",
    ".scheduled-send-preset",
    ".scheduled-send-meta",
    ".composer-send-group"
  ]) {
    assert.ok(stylesSource.includes(`${cls} {`), `missing style ${cls}`);
  }
  const keys = Object.keys(en.scheduledSend);
  assert.ok(keys.length > 10);
  assert.deepEqual(Object.keys(zhCN.scheduledSend).sort(), keys.sort());
  const used = [...controlSource.matchAll(/t\("scheduledSend\.([a-zA-Z]+)"/g)].map(
    (match) => match[1]
  );
  for (const key of used) {
    const found =
      key in en.scheduledSend ||
      `${key}_one` in en.scheduledSend;
    assert.ok(found, `missing en translation for scheduledSend.${key}`);
  }
});
