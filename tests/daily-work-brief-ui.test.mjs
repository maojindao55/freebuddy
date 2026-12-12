import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), "utf8");
const loadTs = async (path) => {
  const output = ts.transpileModule(read(path), {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022
    }
  }).outputText;
  return import(
    `data:text/javascript;base64,${Buffer.from(output).toString("base64")}`
  );
};

function makeBrief(localDate, overrides = {}) {
  return {
    id: `brief-${localDate}`,
    ownerId: "",
    localDate,
    status: "ready",
    source: "llm",
    headline: `Headline ${localDate}`,
    summary: `Summary ${localDate}`,
    items: [],
    metrics: {
      requestCount: 1,
      conversationCount: 1,
      fileCount: 1,
      inputTokens: 100,
      outputTokens: 50,
      agents: []
    },
    conversationCount: 1,
    createdAt: `${localDate}T09:00:00.000Z`,
    updatedAt: `${localDate}T09:00:00.000Z`,
    ...overrides
  };
}

test("briefHelpers sortFollowUpItems puts blocked items before in-progress items", async () => {
  const helpers = await loadTs("../src/components/DailyBrief/briefHelpers.ts");
  const items = [
    { id: "1", kind: "done", title: "Shipped", detail: "", files: [] },
    { id: "2", kind: "progress", title: "WIP one", detail: "", files: [] },
    { id: "3", kind: "blocked", title: "Blocked one", detail: "", files: [] },
    { id: "4", kind: "progress", title: "WIP two", detail: "", files: [] },
    { id: "5", kind: "blocked", title: "Blocked two", detail: "", files: [] }
  ];
  const sorted = helpers.sortFollowUpItems(items);
  assert.deepEqual(
    sorted.map((item) => item.id),
    ["3", "5", "2", "4"]
  );
});

test("briefHelpers buildDateNavEntries avoids initial flicker and keeps descending chronological order", async () => {
  const helpers = await loadTs("../src/components/DailyBrief/briefHelpers.ts");

  assert.deepEqual(
    helpers.buildDateNavEntries([], "2026-04-10", {
      loaded: false,
      isActiveRunning: false
    }),
    []
  );

  assert.deepEqual(
    helpers.buildDateNavEntries([], "2026-04-10", {
      loaded: true,
      isActiveRunning: false
    }),
    []
  );

  assert.deepEqual(
    helpers
      .buildDateNavEntries([], "2026-04-10", {
        loaded: true,
        isActiveRunning: true
      })
      .map((entry) => entry.localDate),
    ["2026-04-10"]
  );

  const history = [makeBrief("2026-04-10"), makeBrief("2026-04-08")];
  assert.deepEqual(
    helpers
      .buildDateNavEntries(history, "2026-04-09", {
        loaded: true,
        isActiveRunning: false
      })
      .map((entry) => [entry.localDate, entry.brief !== null]),
    [
      ["2026-04-10", true],
      ["2026-04-09", false],
      ["2026-04-08", true]
    ]
  );

  assert.deepEqual(
    helpers
      .buildDateNavEntries(history, "2026-04-05", {
        loaded: true,
        isActiveRunning: false
      })
      .map((entry) => entry.localDate),
    ["2026-04-10", "2026-04-08", "2026-04-05"]
  );
});

test("the selected brief outside the recent 60 keeps its content and chronological position", async () => {
  const { buildDateNavEntries } = await loadTs("../src/components/DailyBrief/briefHelpers.ts");
  const history = Array.from({ length: 60 }, (_, index) =>
    makeBrief(new Date(Date.UTC(2026, 11, 11 - index)).toISOString().slice(0, 10))
  );
  const activeBrief = makeBrief("2026-10-12");
  const options = { loaded: true, isActiveRunning: false, activeBrief };
  const entries = buildDateNavEntries(history, activeBrief.localDate, options);
  assert.equal(entries.length, 61);
  assert.equal(entries.at(-1).brief, activeBrief);
  assert.equal(history.length, 60);
  assert.equal(buildDateNavEntries(history, history[0].localDate, options).length, 60);
  assert.equal(buildDateNavEntries(history, "2026-10-11", options).at(-1).brief, null);
});

test("briefHelpers formatBriefMarkdown emits structured Markdown with sorted follow-ups", async () => {
  const helpers = await loadTs("../src/components/DailyBrief/briefHelpers.ts");
  const brief = makeBrief("2026-04-10", {
    headline: "Fixed auth flow",
    summary: "Resolved login redirects and queued tests.",
    items: [
      {
        id: "p1",
        kind: "progress",
        title: "Polish styles",
        detail: "Pending dark theme check",
        next: "Verify contrast",
        conversationTitle: "UI polish",
        agentName: "Codex",
        files: ["styles.css"]
      },
      {
        id: "b1",
        kind: "blocked",
        title: "CI runner",
        detail: "Failing on macOS timeout",
        next: "Inspect runner logs",
        files: []
      },
      {
        id: "d1",
        kind: "done",
        title: "Auth redirect fix",
        detail: "Stopped infinite loop",
        conversationTitle: "Auth",
        agentName: "Claude",
        files: ["auth.ts", "login.tsx"]
      }
    ]
  });

  const md = helpers.formatBriefMarkdown(brief, {
    dateLabel: "Yesterday",
    followUpSection: "Follow up",
    doneSection: "Done",
    kindLabel: (kind) =>
      kind === "done" ? "Done" : kind === "blocked" ? "Blocked" : "In progress",
    nextStep: (next) => `Next: ${next}`,
    metricsLine: "2 conversations · 4 requests"
  });

  assert.match(md, /^# Yesterday \(2026-04-10\)/);
  assert.match(md, /## Fixed auth flow/);
  assert.match(md, /> 2 conversations · 4 requests/);
  assert.match(md, /### Follow up\n\n- \*\*\[Blocked\] CI runner\*\*/);
  assert.ok(
    md.indexOf("[Blocked] CI runner") < md.indexOf("[In progress] Polish styles")
  );
  assert.match(md, /  - Next: Inspect runner logs/);
  assert.match(md, /  - styles\.css · UI polish · Codex/);
  assert.match(md, /### Done\n\n- \*\*\[Done\] Auth redirect fix\*\*/);
  assert.match(md, /  - auth\.ts, login\.tsx · Auth · Claude/);

  const plain = helpers.formatBriefPlainText(brief, {
    plainHeader: "Daily Work Brief · Yesterday (2026-04-10)",
    dateLabel: "Yesterday",
    followUpSection: "Follow up",
    doneSection: "Done",
    kindLabel: (kind) =>
      kind === "done" ? "Done" : kind === "blocked" ? "Blocked" : "In progress",
    nextStep: (next) => `Next: ${next}`,
    metricsLine: "2 conversations · 4 requests"
  });

  assert.match(plain, /^Daily Work Brief · Yesterday \(2026-04-10\)/);
  assert.equal(/(^|\n)[#>]|(\*\*)/.test(plain), false);
  assert.ok(
    plain.indexOf("1. [Blocked] CI runner") <
      plain.indexOf("2. [In progress] Polish styles")
  );
  assert.match(plain, /   → Next: Inspect runner logs/);
  assert.match(plain, /• Auth redirect fix — Stopped infinite loop/);
  assert.match(plain, /— 2 conversations · 4 requests$/);
});

test("short reports keep all outcomes and next steps without technical metadata", async () => {
  const { formatBriefPlainText } = await loadTs("../src/components/DailyBrief/briefHelpers.ts");
  const labels = {
    plainHeader: "Report 2026-12-08",
    followUpSection: "Pending",
    doneSection: "Done",
    kindLabel: (kind) => kind,
    nextStep: (next) => `Next: ${next}`,
    metricsLine: "100 Tokens"
  };
  const brief = makeBrief("2026-12-08", {
    items: [
      { kind: "progress", title: "Trial", detail: "Waiting for review" },
      { kind: "blocked", title: "Login", detail: "Network error", next: "Check DNS" },
      ...Array.from({ length: 5 }, (_, i) => ({
        kind: "done", title: `Fix ${i}`, detail: "Implementation", files: ["auth.ts"]
      }))
    ]
  });
  const short = formatBriefPlainText(brief, labels, "short");
  assert.match(short, /1\. \[blocked\] Login\n   → Next: Check DNS/);
  assert.match(short, /Waiting for review/);
  assert.match(short, /• Fix 4$/);
  assert.doesNotMatch(short, /Implementation|auth.ts|Tokens|Summary|Network error/);
  assert.match(formatBriefPlainText(brief, labels, "full"), /Fix 4 — Implementation/);
  assert.match(formatBriefPlainText({ ...brief, items: [] }, labels, "short"), /Summary/);
});

test("DailyBriefPage covers all status states, interactions, and settings links", () => {
  const page = read("../src/components/DailyBrief/DailyBriefPage.tsx");
  const general = read("../src/components/Settings/GeneralTab.tsx");
  const settings = read("../src/components/Settings/SettingsModal.tsx");
  const app = read("../src/App.tsx");
  const palette = read("../src/components/CLI/ConversationCommandPalette.tsx");

  assert.match(page, /if \(!loaded\)/);
  assert.match(page, /cliClient\.getDailyWorkBrief\(activeDate\)/);
  assert.match(page, /daily-brief-entry-error" role="alert"/);
  assert.match(page, /aria-current=\{entry\.localDate === activeDate/);
  assert.match(page, /daily-brief-updating-banner/);
  assert.match(page, /is-updating/);
  assert.match(page, /brief\.status === "error"/);
  assert.match(page, /daily-brief-error-card/);
  assert.match(page, /brief\.status === "empty"/);
  assert.match(page, /daily-brief-empty-card/);
  assert.match(page, /handleCopyMarkdown/);
  assert.match(page, /handleCopyPlainText/);
  assert.match(page, /setConversationTodo\(conversationId, todo\)/);
  assert.match(page, /aria-pressed=\{inTodo\}/);
  assert.match(page, /doneItems.slice\(0, DONE_PREVIEW_LIMIT\)/);
  assert.match(page, /scrollTo\(\{ top: position.scrollTop \}\)/);
  assert.match(app, /briefReturn\?\.conversationId === activeConversation\.id/);
  assert.match(settings, /onOpenConversation\(conversationId, messageId, position\)/);
  assert.match(page, /formatBriefPlainText/);
  assert.match(page, /daily-brief-masthead/);
  assert.match(page, /daily-brief-colophon/);
  assert.match(page, /copyToClipboard/);
  assert.match(page, /onOpenDigestSettings/);
  assert.match(page, /disabled=\{!config\.enabled\}/);
  assert.match(page, /dailyBrief\.conversationMissing/);
  assert.match(page, /<article/);
  assert.match(page, /window\.getSelection\(\)\?\.toString\(\)\.trim\(\)/);

  assert.match(general, /id="conversation-digest-settings"/);
  assert.match(general, /focusSection/);
  assert.match(settings, /onOpenDigestSettings=\{openDigestSettings\}/);
  assert.match(settings, /generalSectionRequest/);
  assert.match(app, /daily-brief-workspace-page/);
  assert.match(app, /onOpenDigestSettings=\{openDigestSettings\}/);
  assert.match(palette, /label:\s*t\("dailyBrief\.title"\)/);
});

test("styles.css supports dark controls, container queries, layered surfaces, and focus rings", () => {
  const css = read("../styles.css");
  assert.match(css, /\[data-theme="dark"\][\s\S]*?color-scheme:\s*dark;/);
  assert.match(css, /\.daily-brief-workspace-page\s*\{/);
  assert.match(css, /@container\s+daily-brief\s*\(max-width:\s*680px\)/);
  assert.match(css, /\.daily-brief-btn:focus-visible/);
  assert.match(css, /\.daily-brief-entry-go:focus-visible/);
});

test("en and zh-CN locales document daily brief in sidebar shortcuts and expose all UI keys", () => {
  const en = JSON.parse(read("../src/locales/en.json"));
  const zh = JSON.parse(read("../src/locales/zh-CN.json"));

  assert.match(en.general.sidebarShortcutsDescription, /daily brief/i);
  assert.match(zh.general.sidebarShortcutsDescription, /简报/);

  const requiredKeys = [
    "loading",
    "loadFailed",
    "refreshFailed",
    "reload",
    "unavailable",
    "firstBriefHint",
    "openItemLabel",
    "copyPrevious",
    "copyPreviousMarkdown",
    "regenerating",
    "retry",
    "prevDay",
    "nextDay",
    "generateToday",
    "generateYesterday",
    "copyMarkdown",
    "copyText",
    "copied",
    "copyFailed",
    "copyFull",
    "copyPreviousFull",
    "copyOptions",
    "back",
    "addTodo",
    "inTodo",
    "addConversation",
    "todoLabel",
    "todoFailed",
    "collapseDone",
    "colophon",
    "plainHeader",
    "configureProvider",
    "changeProvider",
    "warningLlmFailedSummary",
    "showDetails",
    "hideDetails",
    "generateFailedTitle",
    "conversationMissing",
    "saveConfigFailed",
    "settingsUnavailable",
    "checkedAt",
    "moreFiles"
  ];
  for (const key of requiredKeys) {
    assert.ok(en.dailyBrief?.[key], `en missing dailyBrief.${key}`);
    assert.ok(zh.dailyBrief?.[key], `zh-CN missing dailyBrief.${key}`);
  }
  assert.ok(en.dailyBrief?.followUpCount_one);
  assert.ok(en.dailyBrief?.followUpCount_other);
  assert.ok(zh.dailyBrief?.followUpCount);
  assert.ok(en.dailyBrief?.showMoreDone_one && en.dailyBrief?.showMoreDone_other);
  assert.ok(zh.dailyBrief?.showMoreDone);
});
