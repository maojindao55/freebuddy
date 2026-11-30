import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { getParser } from "@freebuddy/cli-stream";

const testDirectory = fileURLToPath(new URL(".", import.meta.url));
let moduleCounter = 0;

async function loadConversationUtils() {
  const source = fs.readFileSync(
    new URL("../src/store/conversationUtils.ts", import.meta.url),
    "utf8"
  );
  const output = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022
    }
  }).outputText;
  const temporaryDirectory = fs.mkdtempSync(
    path.join(testDirectory, ".conversation-utils-")
  );
  const modulePath = path.join(temporaryDirectory, "conversationUtils.mjs");
  fs.writeFileSync(modulePath, output);
  try {
    moduleCounter += 1;
    return await import(`${pathToFileURL(modulePath).href}?${moduleCounter}`);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

test("renderer stream utilities re-export the sole shared accumulator", async () => {
  const renderer = await loadConversationUtils();
  const shared = await import("../packages/cli-stream/dist/index.js");
  const rendererSource = fs.readFileSync(
    new URL("../src/store/conversationUtils.ts", import.meta.url),
    "utf8"
  );
  const accumulatorSource = fs.readFileSync(
    new URL("../packages/cli-stream/src/accumulator.ts", import.meta.url),
    "utf8"
  );
  const chunks = [
    [{ kind: "text", role: "assistant", content: "Hello", messageId: "m-1" }],
    [{ kind: "text", role: "assistant", content: " world", append: true, messageId: "m-1" }]
  ];
  const rendererItems = chunks.reduce(renderer.appendItems, []);
  const sharedItems = chunks.reduce(shared.appendItems, []);

  assert.match(rendererSource, /\} from "@freebuddy\/cli-stream";/);
  assert.doesNotMatch(rendererSource, /function\s+appendItems\b/);
  assert.equal(
    (accumulatorSource.match(/function\s+appendItems\b/g) ?? []).length,
    1
  );
  assert.equal(renderer.appendItems, shared.appendItems);
  assert.deepEqual(rendererItems, sharedItems);
  assert.equal(
    renderer.plainAssistantText(rendererItems),
    shared.plainAssistantText(sharedItems)
  );
});

test("tool timing survives partial output and completion merges", async () => {
  const { appendItems } = await loadConversationUtils();
  const initial = [{ kind: "tool-call", id: "command", tool: "run_command", status: "running", startedAt: 100, lastProgressAt: 100 }];
  const progress = appendItems(initial, [{ kind: "tool-call", id: "command", tool: "tool", lastProgressAt: 300 }]);
  const final = appendItems(progress, [{ kind: "tool-call", id: "command", tool: "tool", status: "completed" }]);
  assert.equal(final[0].tool, "run_command");
  assert.equal(final[0].startedAt, 100);
  assert.equal(final[0].lastProgressAt, 300);
  assert.equal(final[0].status, "completed");
});

test("appendItems coalesces repeated updates for the same tool result", async () => {
  const { appendItems } = await loadConversationUtils();

  const items = appendItems(
    [
      { kind: "tool-call", id: "tool-1", tool: "bash", input: { command: "find ." } },
      { kind: "tool-result", id: "tool-1", tool: "bash", content: "find ." }
    ],
    [
      { kind: "tool-result", id: "tool-1", tool: "bash", content: "find .\nREADME.md" },
      { kind: "tool-result", id: "tool-1", tool: "bash", content: "" }
    ]
  );

  assert.deepEqual(items, [
    { kind: "tool-call", id: "tool-1", tool: "bash", input: { command: "find ." } },
    {
      kind: "tool-result",
      id: "tool-1",
      tool: "bash",
      content: "find .\nREADME.md"
    }
  ]);
});

test("appendItems deduplicates repeated bash result cards within one tool call", async () => {
  const { appendItems } = await loadConversationUtils();

  const command = "date '+%Y-%m-%d %H:%M:%S'";
  const items = appendItems(
    [
      { kind: "tool-call", id: "tool-1", tool: "bash", input: {} },
      { kind: "tool-result", id: "result-1", tool: "bash", content: command }
    ],
    [
      { kind: "tool-result", id: "result-2", tool: "bash", content: command },
      { kind: "tool-result", id: "result-3", tool: "bash", content: command }
    ]
  );

  assert.deepEqual(items, [
    { kind: "tool-call", id: "tool-1", tool: "bash", input: {} },
    { kind: "tool-result", id: "result-1", tool: "bash", content: command }
  ]);
});

test("dedupeToolResults collapses renderer duplicates with different result ids", async () => {
  const { dedupeToolResults } = await loadConversationUtils();
  const command = "date '+%Y-%m-%d %H:%M:%S %Z'";

  assert.deepEqual(
    dedupeToolResults([
      { kind: "tool-result", id: "result-1", tool: "bash", content: command },
      { kind: "tool-result", id: "result-2", tool: "bash", content: ` ${command} ` },
      { kind: "tool-result", id: "result-3", tool: "bash", content: command },
      { kind: "tool-result", id: "result-4", tool: "bash", content: command }
    ]),
    [{ kind: "tool-result", id: "result-1", tool: "bash", content: command }]
  );
});

test("appendItems deduplicates repeated command cards within one tool call", async () => {
  const { appendItems } = await loadConversationUtils();
  const command = "date '+%Y-%m-%d %H:%M:%S %Z'";

  const items = appendItems(
    [
      { kind: "tool-call", id: "tool-1", tool: "bash", input: {} },
      { kind: "command", command }
    ],
    [
      { kind: "command", command },
      { kind: "command", command },
      { kind: "command", command }
    ]
  );

  assert.deepEqual(items, [
    { kind: "tool-call", id: "tool-1", tool: "bash", input: {} },
    { kind: "command", command }
  ]);
});

test("appendItems replaces the current agent plan with the latest update", async () => {
  const { appendItems } = await loadConversationUtils();

  const items = appendItems(
    [
      {
        kind: "plan",
        entries: [
          { content: "Analyze", priority: "high", status: "in_progress" },
          { content: "Implement", priority: "medium", status: "pending" }
        ]
      },
      { kind: "text", role: "assistant", content: "Working..." }
    ],
    [
      {
        kind: "plan",
        entries: [
          { content: "Analyze", priority: "high", status: "completed" },
          { content: "Implement", priority: "medium", status: "in_progress" }
        ]
      }
    ]
  );

  assert.deepEqual(items, [
    {
      kind: "plan",
      entries: [
        { content: "Analyze", priority: "high", status: "completed" },
        { content: "Implement", priority: "medium", status: "in_progress" }
      ]
    },
    { kind: "text", role: "assistant", content: "Working..." }
  ]);
});

test("appendItems keeps a single session item, replacing with the latest", async () => {
  const { appendItems } = await loadConversationUtils();

  const items = appendItems(
    [{ kind: "session", sessionId: "sess-1" }],
    [
      { kind: "text", role: "assistant", content: "Hello" },
      { kind: "session", sessionId: "sess-1", title: "Renamed" }
    ]
  );

  assert.deepEqual(items, [
    { kind: "session", sessionId: "sess-1", title: "Renamed" },
    { kind: "text", role: "assistant", content: "Hello" }
  ]);
});

test("appendItems converts legacy todo tool calls into the current agent plan", async () => {
  const { appendItems } = await loadConversationUtils();

  const items = appendItems(
    [],
    [
      {
        kind: "tool-call",
        id: "call_todos",
        tool: "7 todos",
        input: {
          todos: [
            { content: "Explore", priority: "high", status: "completed" },
            { content: "Implement", priority: "medium", status: "in_progress" }
          ]
        }
      }
    ]
  );

  assert.deepEqual(items, [
    {
      kind: "plan",
      entries: [
        { content: "Explore", priority: "high", status: "completed" },
        { content: "Implement", priority: "medium", status: "in_progress" }
      ]
    }
  ]);
});

test("dedupeCommands collapses renderer duplicates", async () => {
  const { dedupeCommands } = await loadConversationUtils();
  const command = "date '+%Y-%m-%d %H:%M:%S %Z'";

  assert.deepEqual(
    dedupeCommands([
      { kind: "command", command },
      { kind: "command", command: ` ${command} ` },
      { kind: "command", command }
    ]),
    [{ kind: "command", command }]
  );
});

test("buildConversationTitle keeps meaningful workflow goals beyond sidebar length", async () => {
  const { buildConversationTitle } = await loadConversationUtils();
  const prompt = "查看工作流标题的逻辑，分析目前的问题并给出可执行的优化建议";

  assert.equal(
    buildConversationTitle({ prompt, fallback: "Build Review Team" }),
    prompt
  );
  assert.equal(
    buildConversationTitle({
      prompt: "   ",
      attachmentName: "screenshot-with-long-name.png",
      fallback: "New chat"
    }),
    "screenshot-with-long-name.png"
  );
});

test("buildConversationTitle normalizes whitespace and caps stored titles", async () => {
  const { buildConversationTitle } = await loadConversationUtils();
  const longPrompt = `Fix\n\n${"a".repeat(120)}`;

  const title = buildConversationTitle({ prompt: longPrompt, fallback: "Codex" });

  assert.equal(title.includes("\n"), false);
  assert.equal(title.length, 80);
  assert.equal(title.startsWith("Fix "), true);
});

test("agent session titles do not overwrite workflow conversation titles", async () => {
  const { shouldApplyAgentSessionTitle } = await loadConversationUtils();
  const conversation = { id: "conv-1", title: "排查图片预览失败" };

  assert.equal(
    shouldApplyAgentSessionTitle(conversation, [], "Agent generated title"),
    true
  );
  assert.equal(
    shouldApplyAgentSessionTitle(
      conversation,
      [{ role: "assistant", workflowRunId: "workflow-1" }],
      "Agent generated title"
    ),
    false
  );
});

test("shouldApplyAgentSessionTitle respects titleSource state machine", async () => {
  const {
    shouldApplyAgentSessionTitle,
    inferConversationTitleSource
  } = await loadConversationUtils();

  assert.equal(
    shouldApplyAgentSessionTitle(
      { title: "Codex · project", agentName: "Codex", cwd: "/tmp/project", titleSource: "default" },
      [],
      "Fix login bug"
    ),
    true
  );
  assert.equal(
    shouldApplyAgentSessionTitle(
      { title: "please fix the login bug for me today", titleSource: "prompt" },
      [],
      "Fix login bug"
    ),
    true
  );
  assert.equal(
    shouldApplyAgentSessionTitle(
      { title: "Fix login bug", titleSource: "agent" },
      [],
      "Another title"
    ),
    false
  );
  assert.equal(
    shouldApplyAgentSessionTitle(
      { title: "My custom name", titleSource: "user" },
      [],
      "Agent title"
    ),
    false
  );
  assert.equal(
    shouldApplyAgentSessionTitle(
      { title: "排查图片预览失败", titleSource: "prompt" },
      [{ role: "assistant", workflowRunId: "workflow-1" }],
      "Agent generated title"
    ),
    false
  );

  assert.equal(
    inferConversationTitleSource({
      title: "Kimi · project",
      agentName: "Kimi",
      cwd: "/Users/me/project"
    }),
    "default"
  );
  assert.equal(
    inferConversationTitleSource({
      title: "please implement auth",
      agentName: "Kimi",
      cwd: "/Users/me/project"
    }),
    "prompt"
  );
});

test("agent session titles do not override custom conversation titles", async () => {
  const { feedArticleTitleFromMessages, shouldApplyAgentSessionTitle } =
    await loadConversationUtils();

  assert.equal(
    shouldApplyAgentSessionTitle(
      {
        title: "Meta决定卖算力,真的是因为“产能过剩”吗?",
        agentName: "Kimi",
        cwd: "/Users/me/project",
        titleSource: "user"
      },
      "请解读这篇文章,提炼关键信息和可能影响。"
    ),
    false
  );
  assert.equal(
    shouldApplyAgentSessionTitle(
      {
        title: "Kimi · project",
        agentName: "Kimi",
        cwd: "/Users/me/project"
      },
      "Implement auth flow"
    ),
    true
  );
  assert.equal(
    feedArticleTitleFromMessages([
      {
        role: "user",
        content:
          "请解读这篇文章,提炼关键信息和可能影响。\n\n文章标题:Meta决定卖算力,真的是因为“产能过剩”吗?\n来源:MIT 科技评论 - 本周热榜"
      }
    ]),
    "Meta决定卖算力,真的是因为“产能过剩”吗?"
  );
});

test("stored assistant messages reuse appendItems normalization", () => {
  const source = fs.readFileSync(
    new URL("../src/components/CLI/MessageBubble.tsx", import.meta.url),
    "utf8"
  );

  assert.match(source, /import \{ appendItems \} from "@\/store\/conversationUtils"/);
  assert.match(source, /return appendItems\(\[\], items\.flatMap\(item =>/);
});

test("appendItems upserts enriched tool calls by toolCallId", async () => {
  const { appendItems } = await loadConversationUtils();

  const items = appendItems(
    [
      {
        kind: "tool-call",
        id: "tool-1",
        tool: "Run tests",
        status: "pending",
        toolKind: "execute",
        input: { command: "npm test" }
      }
    ],
    [
      {
        kind: "tool-call",
        id: "tool-1",
        tool: "Run tests",
        status: "completed",
        output: "ok"
      }
    ]
  );

  assert.deepEqual(items, [
    {
      kind: "tool-call",
      id: "tool-1",
      tool: "Run tests",
      status: "completed",
      toolKind: "execute",
      input: { command: "npm test" },
      output: "ok"
    }
  ]);
});

test("appendItems replaces toolOutputs when replaceToolOutputs is set", async () => {
  const { appendItems } = await loadConversationUtils();

  const items = appendItems(
    [
      {
        kind: "tool-call",
        id: "tool-2",
        tool: "Edit",
        toolOutputs: [{ kind: "command", command: "old" }]
      }
    ],
    [
      {
        kind: "tool-call",
        id: "tool-2",
        tool: "Edit",
        replaceToolOutputs: true,
        toolOutputs: [
          {
            kind: "file-edit",
            path: "/tmp/a.ts",
            action: "update",
            oldText: "a",
            newText: "b"
          }
        ]
      }
    ]
  );

  assert.deepEqual(items, [
    {
      kind: "tool-call",
      id: "tool-2",
      tool: "Edit",
      toolOutputs: [
        {
          kind: "file-edit",
          path: "/tmp/a.ts",
          action: "update",
          oldText: "a",
          newText: "b"
        }
      ]
    }
  ]);
});

test("tool block renderer groups command items with the tool call", () => {
  const blockSource = fs.readFileSync(
    new URL("../src/components/CLI/messageBlocks.ts", import.meta.url),
    "utf8"
  );
  const bubbleSource = fs.readFileSync(
    new URL("../src/components/CLI/MessageBubble.tsx", import.meta.url),
    "utf8"
  );

  assert.match(blockSource, /commands: Extract<CliStreamItem, \{ kind: "command" \}>\[\]/);
  assert.match(blockSource, /next\.kind !== "tool-result" && next\.kind !== "command"/);
  assert.match(bubbleSource, /commands=\{block\.commands\}/);
  assert.match(bubbleSource, /extras=\{block\.extras\}/);
});

test("an error card hides the redundant non-zero exit line", async () => {
  const source = ts.transpileModule(
    fs.readFileSync(new URL("../src/components/CLI/messageBlocks.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }
  ).outputText.replace(
    /import \{ appendItems \} from "@\/store\/conversationUtils";/,
    "const appendItems = (a, b) => [...a, ...b];"
  );
  const { filterVisibleItems } = await import(
    `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
  );
  const failedExit = { kind: "done", exitCode: -1 };
  const error = { kind: "error", message: "authentication failed or timed out" };
  assert.deepEqual(filterVisibleItems([error, failedExit]), [error]);
  assert.deepEqual(filterVisibleItems([failedExit]), [failedExit]);
  const stderr = { kind: "command-output", stream: "stderr", content: "noise" };
  assert.deepEqual(filterVisibleItems([stderr, { ...error, details: ["log"] }]).length, 1);
  assert.deepEqual(filterVisibleItems([stderr, error]).length, 2);
});

test("tool invocation renderer applies final result deduplication", () => {
  const source = fs.readFileSync(
    new URL("../src/components/CLI/StreamItem.tsx", import.meta.url),
    "utf8"
  );

  assert.match(source, /import \{ dedupeCommands, dedupeToolResults \} from "@\/store\/conversationUtils"/);
  assert.match(source, /const visibleResults = dedupeToolResults\(results\)/);
  assert.match(source, /const visibleCommands = dedupeCommands\(commands\)/);
});

test("tool invocation renderer shows ACP status and structured outputs", () => {
  const source = fs.readFileSync(
    new URL("../src/components/CLI/StreamItem.tsx", import.meta.url),
    "utf8"
  );

  assert.match(source, /stream-tool-status/);
  assert.match(source, /extras = \[\]/);
  assert.match(source, /function ToolKindIcon/);
  assert.match(source, /type LucideIcon/);
  assert.match(source, /Icon className="stream-step-icon-svg"/);
  assert.match(source, /hasBody \? " has-body" : ""/);
  assert.match(source, /stream-step-icon-svg/);
  assert.match(source, /case "terminal-embed":/);
});

test("tool invocation renderer hides empty object input payloads", () => {
  const source = fs.readFileSync(
    new URL("../src/components/CLI/StreamItem.tsx", import.meta.url),
    "utf8"
  );

  assert.match(source, /Object\.keys\(value\)\.length === 0/);
  assert.match(source, /return "";/);
});

test("mergeConversationMessages preserves in-memory attachments", async () => {
  const { mergeConversationMessages, upsertConversationMessage } =
    await loadConversationUtils();

  const attachment = {
    id: "att-1",
    kind: "image",
    name: "screen.png",
    path: "/tmp/screen.png",
    mimeType: "image/png"
  };
  const existing = [
    {
      id: "user-1",
      conversationId: "conv-1",
      role: "user",
      status: "sent",
      content: "see this",
      attachments: [attachment],
      createdAt: "2026-06-23T10:00:00.000Z",
      updatedAt: "2026-06-23T10:00:00.000Z"
    }
  ];
  const loaded = [
    {
      id: "user-1",
      conversationId: "conv-1",
      role: "user",
      status: "sent",
      content: "see this",
      createdAt: "2026-06-23T10:00:00.000Z",
      updatedAt: "2026-06-23T10:00:00.000Z"
    }
  ];

  const merged = mergeConversationMessages(existing, loaded);
  assert.deepEqual(merged[0].attachments, [attachment]);

  const upserted = upsertConversationMessage(loaded, {
    ...loaded[0],
    attachments: [attachment]
  });
  assert.deepEqual(upserted[0].attachments, [attachment]);
});

test("mergeConversationMessages keeps DB createdAt authoritative (no user/assistant flip)", async () => {
  const { mergeConversationMessages } = await loadConversationUtils();

  // Optimistic in-memory state: user + assistant share a placeholder createdAt
  // (`now`) captured before the DB append, so it predates the DB created_at.
  const now = "2026-07-31T11:17:27.000Z";
  const existing = [
    {
      id: "user-1",
      conversationId: "conv-1",
      role: "user",
      status: "sent",
      content: "你好",
      createdAt: now,
      updatedAt: now
    },
    {
      id: "assistant-1",
      conversationId: "conv-1",
      role: "assistant",
      status: "done",
      content: '[{"kind":"text","content":"你好！"}]',
      createdAt: now,
      updatedAt: "2026-07-31T11:17:27.700Z"
    }
  ];

  // DB rows: distinct created_at, both later than the in-memory placeholder.
  // The assistant's updated_at equals the in-memory mirror time, so without
  // reconciling createdAt it would short-circuit and keep the stale `now`.
  const loaded = [
    {
      id: "user-1",
      conversationId: "conv-1",
      role: "user",
      status: "sent",
      content: "你好",
      createdAt: "2026-07-31T11:17:27.605Z",
      updatedAt: "2026-07-31T11:17:27.605Z"
    },
    {
      id: "assistant-1",
      conversationId: "conv-1",
      role: "assistant",
      status: "done",
      content: '[{"kind":"text","content":"你好！"}]',
      createdAt: "2026-07-31T11:17:27.623Z",
      updatedAt: "2026-07-31T11:17:27.700Z"
    }
  ];

  const merged = mergeConversationMessages(existing, loaded);
  assert.equal(merged[0].id, "user-1");
  assert.equal(merged[1].id, "assistant-1");
  assert.equal(merged[0].createdAt, "2026-07-31T11:17:27.605Z");
  assert.equal(merged[1].createdAt, "2026-07-31T11:17:27.623Z");
});

test("appendItems upserts available-commands and config-options metadata", async () => {
  const { appendItems } = await loadConversationUtils();

  const items = appendItems(
    [
      {
        kind: "available-commands",
        commands: [{ name: "brainstorming", description: "Explore ideas" }]
      },
      {
        kind: "config-options",
        options: [
          {
            id: "model",
            name: "Model",
            type: "select",
            category: "model",
            currentValue: "gpt-5",
            currentLabel: "GPT-5",
            values: [{ id: "gpt-5", name: "GPT-5" }]
          }
        ]
      }
    ],
    [
      {
        kind: "available-commands",
        commands: [
          { name: "brainstorming", description: "Explore ideas" },
          { name: "commit", description: "Commit changes" }
        ]
      },
      {
        kind: "config-options",
        options: [
          {
            id: "model",
            name: "Model",
            type: "select",
            category: "model",
            currentValue: "gpt-4",
            currentLabel: "GPT-4",
            values: [
              { id: "gpt-5", name: "GPT-5" },
              { id: "gpt-4", name: "GPT-4" }
            ]
          }
        ]
      }
    ]
  );

  assert.equal(items.filter((item) => item.kind === "available-commands").length, 1);
  assert.equal(items.filter((item) => item.kind === "config-options").length, 1);
  assert.deepEqual(items[0], {
    kind: "available-commands",
    commands: [
      { name: "brainstorming", description: "Explore ideas" },
      { name: "commit", description: "Commit changes" }
    ]
  });
  assert.equal(items[1].kind, "config-options");
  assert.equal(items[1].options[0].currentValue, "gpt-4");
});

test("appendItems upserts text and thinking chunks by messageId", async () => {
  const { appendItems } = await loadConversationUtils();

  const items = appendItems(
    [
      {
        kind: "text",
        role: "assistant",
        content: "Hel",
        messageId: "msg-1"
      },
      {
        kind: "thinking",
        content: "Plan",
        messageId: "think-1"
      }
    ],
    [
      {
        kind: "text",
        role: "assistant",
        content: "lo",
        append: true,
        messageId: "msg-1"
      },
      {
        kind: "thinking",
        content: "ning",
        append: true,
        messageId: "think-1"
      }
    ]
  );

  assert.deepEqual(items, [
    {
      kind: "text",
      role: "assistant",
      content: "Hello",
      messageId: "msg-1"
    },
    {
      kind: "thinking",
      content: "Planning",
      messageId: "think-1"
    }
  ]);
});

test("appendItems bounds cumulative assistant chunks while retaining the latest tail", async () => {
  const {
    appendItems,
    MAX_MERGED_ASSISTANT_CHARS
  } = await loadConversationUtils();

  let items = appendItems(
    [
      {
        kind: "text",
        role: "assistant",
        content: "A".repeat(MAX_MERGED_ASSISTANT_CHARS - 100),
        messageId: "msg-large"
      }
    ],
    [
      {
        kind: "text",
        role: "assistant",
        content: "B".repeat(5_000),
        append: true,
        messageId: "msg-large"
      }
    ]
  );

  assert.ok(items[0].content.length <= MAX_MERGED_ASSISTANT_CHARS);
  assert.ok(items[0].content.startsWith("A"));
  assert.match(items[0].content, /stream truncated/);
  assert.ok(items[0].content.endsWith("B".repeat(5_000)));

  items = appendItems(items, [
    {
      kind: "text",
      role: "assistant",
      content: "C".repeat(5_000),
      append: true,
      messageId: "msg-large"
    }
  ]);

  assert.ok(items[0].content.length <= MAX_MERGED_ASSISTANT_CHARS);
  assert.ok(items[0].content.endsWith("C".repeat(5_000)));
});

test("appendItems coalesces a large batch of adjacent token chunks", async () => {
  const {
    appendItems,
    MAX_MERGED_ASSISTANT_CHARS
  } = await loadConversationUtils();
  const chunks = Array.from({ length: 200 }, (_, index) => ({
    kind: "text",
    role: "assistant",
    content: `token-${index}|`,
    append: true,
    messageId: "msg-batched"
  }));
  const items = appendItems(
    [
      {
        kind: "text",
        role: "assistant",
        content: "A".repeat(MAX_MERGED_ASSISTANT_CHARS - 1_000),
        messageId: "msg-batched"
      }
    ],
    chunks
  );

  assert.equal(items.length, 1);
  assert.ok(items[0].content.length <= MAX_MERGED_ASSISTANT_CHARS);
  assert.ok(items[0].content.endsWith("token-199|"));
});

test("appendItems bounds cumulative command output", async () => {
  const { appendItems, MAX_MERGED_OUTPUT_CHARS } = await loadConversationUtils();
  const items = appendItems(
    [{ kind: "command-output", content: "A".repeat(MAX_MERGED_OUTPUT_CHARS) }],
    [{ kind: "command-output", content: "latest output", stream: undefined }]
  );

  assert.ok(items[0].content.length <= MAX_MERGED_OUTPUT_CHARS);
  assert.match(items[0].content, /stream truncated/);
  assert.ok(items[0].content.endsWith("latest output"));
});

test("appendItems upserts terminal embed snapshots by terminalId", async () => {
  const { appendItems } = await loadConversationUtils();

  const items = appendItems(
    [{ kind: "terminal-embed", terminalId: "term-1", output: "line 1\n" }],
    [
      {
        kind: "terminal-embed",
        terminalId: "term-1",
        output: "line 1\nline 2\n",
        running: false,
        exitCode: 0,
        exited: true
      }
    ]
  );

  assert.deepEqual(items, [
    {
      kind: "terminal-embed",
      terminalId: "term-1",
      output: "line 1\nline 2\n",
      running: false,
      exitCode: 0,
      exited: true
    }
  ]);
});

test("collectStreamMessageIds gathers ids from stored assistant snapshots", async () => {
  const { collectStreamMessageIds } = await loadConversationUtils();

  assert.deepEqual(
    collectStreamMessageIds([
      {
        id: "assistant-1",
        conversationId: "conv-1",
        role: "assistant",
        status: "done",
        content: JSON.stringify([
          {
            kind: "text",
            role: "assistant",
            content: "Hi",
            messageId: "msg-a-1"
          },
          { kind: "thinking", content: "hmm", messageId: "msg-t-1" },
          { kind: "tool-call", id: "tool-1", tool: "Read" }
        ]),
        createdAt: "2026-06-23T10:00:00.000Z",
        updatedAt: "2026-06-23T10:00:00.000Z"
      }
    ]),
    ["msg-a-1", "msg-t-1", "tool-1"]
  );
});

test("collectStreamContentSignatures gathers assistant content only", async () => {
  const { collectStreamContentSignatures } = await loadConversationUtils();
  const timestamp = "2026-06-23T10:00:00.000Z";

  assert.deepEqual(
    collectStreamContentSignatures([
      {
        id: "user-1",
        conversationId: "conv-1",
        role: "user",
        status: "sent",
        content: "你好",
        createdAt: timestamp,
        updatedAt: timestamp
      },
      {
        id: "assistant-1",
        conversationId: "conv-1",
        role: "assistant",
        status: "done",
        content: JSON.stringify([
          { kind: "text", role: "assistant", content: "你好" },
          { kind: "thinking", content: "准备回复" }
        ]),
        createdAt: timestamp,
        updatedAt: timestamp
      }
    ]),
    ["你好", "准备回复"]
  );
});

test("fresh ACP turns do not derive replay signatures from the current user prompt", async () => {
  const { collectStreamContentSignatures } = await loadConversationUtils();
  const timestamp = "2026-07-29T10:00:00.000Z";

  assert.deepEqual(
    collectStreamContentSignatures([
      {
        id: "user-1",
        conversationId: "conv-1",
        role: "user",
        status: "sent",
        content: "你好",
        createdAt: timestamp,
        updatedAt: timestamp
      },
      {
        id: "assistant-1",
        conversationId: "conv-1",
        role: "assistant",
        status: "running",
        content: "[]",
        createdAt: timestamp,
        updatedAt: timestamp
      }
    ]),
    []
  );
});

test("collectStreamAgentMessageIds gathers only text/thinking messageIds (excludes tool ids)", async () => {
  const { collectStreamAgentMessageIds } = await loadConversationUtils();

  assert.deepEqual(
    collectStreamAgentMessageIds([
      {
        id: "assistant-1",
        conversationId: "conv-1",
        role: "assistant",
        status: "done",
        content: JSON.stringify([
          { kind: "text", role: "assistant", content: "Hi", messageId: "msg-a-1" },
          { kind: "thinking", content: "hmm", messageId: "msg-t-1" },
          { kind: "tool-call", id: "tool-1", tool: "Read" }
        ]),
        createdAt: "2026-06-23T10:00:00.000Z",
        updatedAt: "2026-06-23T10:00:00.000Z"
      }
    ]),
    ["msg-a-1", "msg-t-1"]
  );
});

test("collectStreamAgentMessageIds returns empty for Qoder-style turns without messageIds", async () => {
  const { collectStreamAgentMessageIds } = await loadConversationUtils();

  assert.deepEqual(
    collectStreamAgentMessageIds([
      {
        id: "assistant-1",
        conversationId: "conv-1",
        role: "assistant",
        status: "done",
        content: JSON.stringify([
          { kind: "thinking", content: "The user just said \"\"", append: true },
          { kind: "tool-call", id: "call_72c22954", tool: "tool", status: "completed" },
          { kind: "text", role: "assistant", content: "现在是…", append: true }
        ]),
        createdAt: "2026-06-23T10:00:00.000Z",
        updatedAt: "2026-06-23T10:00:00.000Z"
      }
    ]),
    []
  );
});

test("buildOrphanFollowupContext keeps unanswered user ask after a failed turn", async () => {
  const {
    buildOrphanFollowupContext,
    composeOrphanFollowupPrompt
  } = await loadConversationUtils();

  const context = buildOrphanFollowupContext(
    [
      {
        id: "user-1",
        conversationId: "conv-1",
        role: "user",
        status: "sent",
        content: "我现在手动测试可以听了,我需要关注哪些日志?",
        createdAt: "2026-07-22T11:43:00.000Z",
        updatedAt: "2026-07-22T11:43:00.000Z"
      },
      {
        id: "assistant-1",
        conversationId: "conv-1",
        role: "assistant",
        status: "failed",
        content: JSON.stringify([
          {
            kind: "error",
            message:
              "Codex process has exited with code 1: You are not logged in. Please run 'wecode codex login' first."
          }
        ]),
        createdAt: "2026-07-22T11:43:01.000Z",
        updatedAt: "2026-07-22T11:43:02.000Z"
      },
      {
        id: "user-2",
        conversationId: "conv-1",
        role: "user",
        status: "sent",
        content: "继续",
        createdAt: "2026-07-22T11:44:00.000Z",
        updatedAt: "2026-07-22T11:44:00.000Z"
      },
      {
        id: "assistant-2",
        conversationId: "conv-1",
        role: "assistant",
        status: "running",
        content: "[]",
        createdAt: "2026-07-22T11:44:00.000Z",
        updatedAt: "2026-07-22T11:44:00.000Z"
      }
    ],
    { excludeMessageIds: ["user-2", "assistant-2"] }
  );

  assert.match(context ?? "", /我现在手动测试可以听了/);
  assert.match(context ?? "", /not logged in/i);
  assert.match(context ?? "", /not successfully answered/i);
  assert.equal(
    composeOrphanFollowupPrompt("继续", context),
    `${context}\n\nUser follow-up:\n继续`
  );
});

test("buildOrphanFollowupContext returns undefined when there is no prior history", async () => {
  const { buildOrphanFollowupContext } = await loadConversationUtils();

  assert.equal(
    buildOrphanFollowupContext(
      [
        {
          id: "user-1",
          conversationId: "conv-1",
          role: "user",
          status: "sent",
          content: "hello",
          createdAt: "2026-07-22T11:43:00.000Z",
          updatedAt: "2026-07-22T11:43:00.000Z"
        },
        {
          id: "assistant-1",
          conversationId: "conv-1",
          role: "assistant",
          status: "running",
          content: "[]",
          createdAt: "2026-07-22T11:43:00.000Z",
          updatedAt: "2026-07-22T11:43:00.000Z"
        }
      ],
      { excludeMessageIds: ["user-1", "assistant-1"] }
    ),
    undefined
  );
});

test("Claude partial output and final snapshots share block identity without duplicating text or thinking", async () => {
  const { appendItems } = await loadConversationUtils();
  const parser = getParser("claude-json");
  const ctx = {};
  const events = [
    { type: "stream_event", event: { type: "message_start", message: { id: "native-message" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "thought" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hello" } } },
    { type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: " world" } } },
    { type: "assistant", message: { id: "native-message", content: [{ type: "thinking", thinking: "thought" }, { type: "text", text: "hello world" }] } }
  ];
  let items = [];
  for (const event of events) items = appendItems(items, parser.parseStdoutLine(JSON.stringify(event), ctx));
  assert.equal(items.filter(item => item.kind === "text").length, 1);
  assert.equal(items.find(item => item.kind === "text").content, "hello world");
  assert.equal(items.filter(item => item.kind === "thinking").length, 1);
});

test("skill announcement session titles are not applied or shown as conversation titles", async () => {
  const {
    shouldApplyAgentSessionTitle,
    isInternalSkillAnnouncementTitle,
    isDelegationConversation,
    displayConversationTitle,
    buildDelegationConversationTitle,
    recoverConversationTitleFromMessages
  } = await loadConversationUtils();

  const leaked =
    "[FreeBuddy active skills] - delegation (1.4.0): Collaborate with teammate agents in a self-organizing delegation run. Discover teammates and delegate sub-tasks asynchronously; the system ...";

  assert.equal(isInternalSkillAnnouncementTitle(leaked), true);
  assert.equal(
    isInternalSkillAnnouncementTitle(
      "delegation (1.4.0): Collaborate with teammate agents in a self-organizing delegation run."
    ),
    true
  );
  assert.equal(isInternalSkillAnnouncementTitle("Fix the login bug"), false);
  assert.equal(isDelegationConversation({ kind: "delegation", title: "Fix cwd" }), true);
  assert.equal(isDelegationConversation({ title: leaked }), true);
  assert.equal(
    isDelegationConversation({ title: "[FreeBuddy active skills] - verify-change (1.0.0): checks" }),
    false
  );

  assert.equal(
    shouldApplyAgentSessionTitle(
      { title: "你怎么在这个工作区搞的", titleSource: "prompt" },
      [],
      leaked
    ),
    false
  );
  assert.equal(
    shouldApplyAgentSessionTitle(
      { title: "Codex · project", agentName: "Codex", cwd: "/tmp/project", titleSource: "default" },
      [],
      "Fix workspace mapping"
    ),
    true
  );

  assert.equal(
    displayConversationTitle(
      { title: leaked, agentName: "Codex", cwd: "/tmp/zombie-workspace" },
      "自组织团队会话"
    ),
    "自组织团队会话"
  );
  assert.equal(
    displayConversationTitle({
      title: leaked,
      agentName: "Codex",
      cwd: "/tmp/zombie-workspace"
    }),
    "Codex · zombie-workspace"
  );
  assert.equal(
    displayConversationTitle({
      title: "你怎么在这个工作区搞的",
      agentName: "Codex",
      cwd: "/tmp/zombie-workspace"
    }),
    "你怎么在这个工作区搞的"
  );
  assert.equal(
    displayConversationTitle({
      title: "工作区映射",
      titleSource: "user",
      agentName: "Codex",
      cwd: "/tmp/zombie-workspace"
    }),
    "工作区映射"
  );

  assert.equal(
    buildDelegationConversationTitle("自组织：实现+评审", "你怎么在这个工作区搞的 没在我选的目录呢？"),
    "你怎么在这个工作区搞的 没在我选的目录呢？"
  );
  assert.equal(
    buildDelegationConversationTitle("自组织：实现+评审", leaked),
    "自组织：实现+评审"
  );
  assert.equal(
    recoverConversationTitleFromMessages(
      { title: leaked, titleSource: "agent", agentName: "Codex", cwd: "/tmp/zombie-workspace" },
      [{ role: "user", content: "你怎么在这个工作区搞的 没在我选的目录呢？" }]
    ),
    "你怎么在这个工作区搞的 没在我选的目录呢？"
  );
  assert.equal(
    recoverConversationTitleFromMessages(
      { title: "My custom name", titleSource: "user" },
      [{ role: "user", content: "ignore me" }]
    ),
    undefined
  );
});

test("user conversation titles are sanitized and kept as custom names", async () => {
  const {
    sanitizeUserConversationTitle,
    USER_CONVERSATION_TITLE_MAX,
    displayConversationTitle
  } = await loadConversationUtils();

  assert.equal(sanitizeUserConversationTitle("  修复  登录  "), "修复 登录");
  assert.equal(sanitizeUserConversationTitle("\n\t"), "");
  assert.equal(
    Array.from(sanitizeUserConversationTitle("😀".repeat(90))).length,
    USER_CONVERSATION_TITLE_MAX
  );
  assert.equal(
    displayConversationTitle({
      title: "[FreeBuddy active skills] - keep my name",
      titleSource: "user",
      agentName: "Codex",
      cwd: "/tmp/project"
    }),
    "[FreeBuddy active skills] - keep my name"
  );
});

test("terminal snapshots persist inside their owning tool without duplicate terminal blocks", async () => {
  const { appendItems } = await loadConversationUtils();
  const initial = [{ kind: "tool-call", id: "pi-tool", tool: "git status", toolKind: "execute",
    toolOutputs: [{ kind: "terminal-embed", terminalId: "pi-tool" }] }];
  const live = appendItems(initial, [{ kind: "terminal-embed", terminalId: "pi-tool", output: "first\n", running: true }]);
  const completed = appendItems(live, [{ kind: "terminal-embed", terminalId: "pi-tool", output: "first\nlast\n", running: false, exited: true, exitCode: 0 }]);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].toolOutputs.length, 1);
  assert.deepEqual(completed[0].toolOutputs[0], { kind: "terminal-embed", terminalId: "pi-tool", output: "first\nlast\n", running: false, exited: true, exitCode: 0 });
  assert.equal(initial[0].toolOutputs[0].output, undefined);
});

test("visibleConversationSlice keeps the newest messages", async () => {
  const { visibleConversationSlice } = await loadConversationUtils();
  const messages = Array.from({ length: 5 }, (_, i) => ({ id: String(i) }));
  assert.deepEqual(visibleConversationSlice(messages, 5), {
    hiddenCount: 0,
    items: messages
  });
  assert.deepEqual(visibleConversationSlice(messages, 2), {
    hiddenCount: 3,
    items: [{ id: "3" }, { id: "4" }]
  });
});

test("capPersistedStreamItems bounds bulky tool inputs while preserving tool identity", async () => {
  const { capPersistedStreamItems } = await loadConversationUtils();
  const bulky = {
    kind: "tool-call",
    id: "tool-1",
    tool: "Delegate",
    input: { task: "x".repeat(5000) },
    toolOutputs: [{ kind: "text", role: "assistant", content: "ok" }]
  };
  const capped = capPersistedStreamItems(
    [
      { kind: "text", role: "assistant", content: "done" },
      bulky
    ],
    800
  );
  assert.ok(JSON.stringify(capped).length <= 800);
  assert.match(capped[1].input, /truncated/);
  assert.equal(capped[0].kind, "text");
  assert.equal(capped[1].kind, "tool-call");
  assert.equal(capped[1].id, "tool-1");
});

test("persist cap handles oversized text, JSON escapes, and latest content", async () => {
  const { capPersistedStreamItems, MAX_PERSISTED_STREAM_JSON_CHARS } = await loadConversationUtils();
  const items = Array.from({ length: 3 }, (_, index) => ({
    kind: "text", role: "assistant", content: `${index}:` + "x".repeat(199_980)
  }));
  const capped = capPersistedStreamItems(items);
  assert.ok(JSON.stringify(capped).length <= MAX_PERSISTED_STREAM_JSON_CHARS);
  assert.ok(capped.some((item) => item.content?.startsWith("2:")));
  assert.match(capped[0].content, /truncated/);

  for (const content of ['"'.repeat(200_000), "\\\n".repeat(100_000), "🙂".repeat(100_000)]) {
    const small = capPersistedStreamItems([{ kind: "text", role: "assistant", content: content + "latest" }], 800);
    assert.ok(JSON.stringify(small).length <= 800);
    assert.match(small[0].content, /truncated/);
    assert.ok(small[0].content.endsWith("latest"));
  }
});

test("renderer persist cap avoids repeated whole-history serialization", async () => {
  const { capPersistedStreamItems } = await loadConversationUtils();
  const items = Array.from({ length: 600 }, (_, index) => ({
    kind: "tool-call", id: String(index), output: "x".repeat(12_000)
  }));
  const original = JSON.stringify;
  let historyEntries = 0;
  let result;
  try {
    JSON.stringify = (value, ...args) => {
      if (Array.isArray(value)) historyEntries += value.length;
      return original(value, ...args);
    };
    result = capPersistedStreamItems(items);
  } finally {
    JSON.stringify = original;
  }
  assert.ok(historyEntries <= items.length * 4);
  assert.equal(result.at(-1).id, "599");
});

test("merging equal-timestamp pages advances the oldest message in insertion order", async () => {
  const { mergeConversationMessages } = await loadConversationUtils();
  const make = (sequence) => ({
    id: `m${sequence}`, sequence, createdAt: "2026-09-15T00:00:00Z",
    updatedAt: "2026-09-15T00:00:00Z", status: "done", content: `${sequence}`
  });
  const newest = [make(3), make(4)];
  const merged = mergeConversationMessages(newest, [make(1), make(2)]);
  assert.deepEqual(merged.map((item) => item.id), ["m1", "m2", "m3", "m4"]);
  assert.equal(merged[0].id, "m1");
  const withoutSequence = [{ ...make(1), sequence: undefined }];
  assert.equal(mergeConversationMessages(withoutSequence, [make(1)])[0].sequence, 1);
});

test("persisted small inline images retain valid base64", async () => {
  const { capPersistedStreamItems } = await loadConversationUtils();
  const image = { kind: "content-block", blockType: "image", mimeType: "image/png", data: "A".repeat(16_000) };
  assert.deepEqual(capPersistedStreamItems([image]), [image]);
  const large = capPersistedStreamItems([{ ...image, data: "A".repeat(50_000) }]);
  assert.match(large[0].content, /inline image omitted/);
  assert.equal(large[0].data, undefined);
});

test("followup context budget keeps the latest unanswered question", async () => {
  const { buildOrphanFollowupContext } = await loadConversationUtils();
  const messages = Array.from({ length: 10 }, (_, index) => ({
    id: `old-${index}`, role: "user", status: "sent", content: "old history ".repeat(200)
  }));
  messages.push({ id: "latest", role: "user", status: "sent", content: "LATEST QUESTION: repair the remote connection" });
  messages.push({ id: "failure", role: "assistant", status: "failed", content: "[]" });
  const context = buildOrphanFollowupContext(messages);
  assert.ok(context.length <= 6000);
  assert.match(context, /LATEST QUESTION: repair the remote connection/);
  assert.match(context, /not successfully answered/);
});

test("mergeToolCalls preserves specific tool name when update provides generic fallback", async () => {
  const { mergeToolCalls } = await loadConversationUtils();
  const prev = {
    kind: "tool-call",
    id: "tool-1",
    tool: "replace_file_content",
    status: "running"
  };
  const next = {
    kind: "tool-call",
    id: "tool-1",
    tool: "tool",
    status: "completed"
  };
  const merged = mergeToolCalls(prev, next);
  assert.equal(merged.tool, "replace_file_content");
  assert.equal(merged.status, "completed");
});

test("run metrics upsert one summary per execution without replacing reported usage", async () => {
  const { appendItems, capPersistedStreamItems } = await loadConversationUtils();
  const summary = status => ({ kind: "usage", runId: "run", runMetrics: {
    runId: "run", status, elapsedMs: status === "done" ? 2_000 : 500, promptSubmitted: true
  } });
  const reported = { kind: "usage", usageScope: "turn", inputTokens: 0, outputTokens: 100 };
  const items = appendItems([summary("running"), reported], [summary("running"), summary("done")]);
  assert.equal(items.filter(item => item.runMetrics).length, 1);
  assert.equal(items.find(item => item.runMetrics).runMetrics.status, "done");
  assert.equal(items.includes(reported), true);
  assert.equal(capPersistedStreamItems(items).find(item => item.runMetrics).runMetrics.status, "done");
});
