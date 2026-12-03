import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { MessageSummary } from "../miniprogram/protocol/remote.generated";
import { buildChatView } from "../miniprogram/services/pageViews";
import { createConnectionStore } from "../miniprogram/stores/connectionStore";
import { createMessageStore } from "../miniprogram/stores/messageStore";
import { createRunStore } from "../miniprogram/stores/runStore";
import {
  MAX_INLINE_SPANS,
  MAX_MARKDOWN_BLOCKS,
  parseInlineMarkdown,
  parseMarkdown
} from "../miniprogram/utils/markdown";
import { messageSummary } from "./helpers/fakeTransport";

describe("inert markdown parser", () => {
  test("parses headings and mixed inline Chinese/English formatting without splitting snake_case", () => {
    const blocks = parseMarkdown(
      [
        "# 主标题",
        "### 次级 **加粗** 标题",
        "",
        "包含 **重点**、*斜体*、~~废弃~~、`npm run check`、_emphasis_ 与 host_dev_desktop 和 snake_case_name。"
      ].join("\n")
    );

    assert.equal(blocks.length, 3);
    assert.deepEqual(blocks[0], {
      type: "heading",
      level: 1,
      spans: [{ type: "text", text: "主标题" }]
    });
    assert.deepEqual(blocks[1], {
      type: "heading",
      level: 3,
      spans: [
        { type: "text", text: "次级 " },
        { type: "bold", text: "加粗" },
        { type: "text", text: " 标题" }
      ]
    });
    assert.equal(blocks[2]?.type, "paragraph");
    if (blocks[2]?.type === "paragraph") {
      assert.deepEqual(blocks[2].spans, [
        { type: "text", text: "包含 " },
        { type: "bold", text: "重点" },
        { type: "text", text: "、" },
        { type: "italic", text: "斜体" },
        { type: "text", text: "、" },
        { type: "strike", text: "废弃" },
        { type: "text", text: "、" },
        { type: "code", text: "npm run check" },
        { type: "text", text: "、" },
        { type: "italic", text: "emphasis" },
        { type: "text", text: " 与 host_dev_desktop 和 snake_case_name。" }
      ]);
    }
  });

  test("parses closed and streaming unclosed fenced code blocks verbatim", () => {
    const closed = parseMarkdown("```ts\nconst **a** = `1`;\n```");
    assert.deepEqual(closed, [
      {
        type: "code",
        language: "ts",
        code: "const **a** = `1`;"
      }
    ]);

    const streaming = parseMarkdown("~~~bash\nnpm run dev -- --lan\necho hi");
    assert.deepEqual(streaming, [
      {
        type: "code",
        language: "bash",
        code: "npm run dev -- --lan\necho hi"
      }
    ]);
  });

  test("parses unordered, task, ordered lists, blockquotes, horizontal rules, and tables", () => {
    const blocks = parseMarkdown(
      [
        "> 第一行引用",
        "> 第二行 **加粗**",
        "",
        "---",
        "",
        "- [x] 已完成项目",
        "- [ ] 待办项目",
        "  - 缩进项",
        "",
        "1. 第一步",
        "2. 第二步",
        "",
        "| 名称 | 状态 |",
        "| :--- | :---: |",
        "| Relay | `online` |",
        "| Host |"
      ].join("\n")
    );

    assert.equal(blocks.length, 5);
    assert.equal(blocks[0]?.type, "quote");
    assert.deepEqual(blocks[1], { type: "hr" });
    assert.deepEqual(blocks[2], {
      type: "list",
      ordered: false,
      items: [
        { marker: "☑", spans: [{ type: "text", text: "已完成项目" }] },
        { marker: "☐", spans: [{ type: "text", text: "待办项目" }] },
        { marker: "◦", spans: [{ type: "text", text: "缩进项" }] }
      ]
    });
    assert.deepEqual(blocks[3], {
      type: "list",
      ordered: true,
      items: [
        { marker: "1.", spans: [{ type: "text", text: "第一步" }] },
        { marker: "2.", spans: [{ type: "text", text: "第二步" }] }
      ]
    });
    assert.deepEqual(blocks[4], {
      type: "table",
      headers: [[{ type: "text", text: "名称" }], [{ type: "text", text: "状态" }]],
      rows: [
        [[{ type: "text", text: "Relay" }], [{ type: "code", text: "online" }]],
        [[{ type: "text", text: "Host" }], []]
      ]
    });
  });

  test("keeps links, images, and raw HTML strictly inert plain text", () => {
    const htmlAndLinks = parseInlineMarkdown(
      '点击 [文档](https://example.com/a_(b)) 与 ![img](http://example.com/x.png) 以及 <script>alert(1)</script>'
    );
    assert.deepEqual(htmlAndLinks, [
      { type: "text", text: "点击 " },
      { type: "link", text: "文档" },
      { type: "text", text: " 与 ![img](http://example.com/x.png) 以及 <script>alert(1)</script>" }
    ]);
    assert.equal(JSON.stringify(htmlAndLinks).includes("https://"), false);
  });

  test("bounds excessive blocks and inline spans without dropping tail content", () => {
    const manyBlocks = Array.from({ length: MAX_MARKDOWN_BLOCKS + 10 }, (_, idx) => `段落 ${idx}`).join("\n\n");
    const blocks = parseMarkdown(manyBlocks);
    assert.equal(blocks.length, MAX_MARKDOWN_BLOCKS);

    const manySpans = Array.from({ length: MAX_INLINE_SPANS + 5 }, (_, idx) => `**b${idx}**`).join(" ");
    const spans = parseInlineMarkdown(manySpans);
    assert.ok(spans.length <= MAX_INLINE_SPANS);
    assert.ok(spans.map((s) => s.text).join("").includes(`b${MAX_INLINE_SPANS + 4}`));
  });
});

describe("chat view markdown integration", () => {
  test("history and live replies attach inert Markdown blocks while keeping plain text", () => {
    const store = createMessageStore();
    store.upsert(
      messageSummary({
        messageId: "m1",
        role: "assistant",
        content: "## 结果\n请运行 `npm test`"
      }) as unknown as MessageSummary
    );
    const base = store.thread("c1");
    store.setState((previous) => ({
      ...previous,
      threads: { ...previous.threads, c1: { ...base, loaded: true } }
    }));

    const conn = createConnectionStore();
    const chat = buildChatView("c1", "Title", store.thread("c1"), conn.getState());
    assert.equal(chat.messages.length, 1);
    assert.equal(chat.messages[0]?.text, "## 结果\n请运行 `npm test`");
    assert.deepEqual(chat.messages[0]?.blocks, [
      { type: "heading", level: 2, spans: [{ type: "text", text: "结果" }] },
      {
        type: "paragraph",
        spans: [
          { type: "text", text: "请运行 " },
          { type: "code", text: "npm test" }
        ]
      }
    ]);

    const runs = createRunStore();
    runs.onRunStarted({ runId: "run-1", conversationId: "c1" });
    runs.onRunStream({ runId: "run-1", index: 0, item: { kind: "text", role: "assistant", content: "- **step 1**" } });
    const live = buildChatView("c1", "Title", store.thread("c1"), conn.getState(), undefined, {
      run: runs.latestRunForConversation("c1"),
      decisions: [],
      stopState: null,
      decisionState: () => null
    });
    assert.deepEqual(live.messages.find(message => message.id === live.activeRun?.replyMessageId)?.blocks, [
      {
        type: "list",
        ordered: false,
        items: [{ marker: "•", spans: [{ type: "bold", text: "step 1" }] }]
      }
    ]);
  });
});
