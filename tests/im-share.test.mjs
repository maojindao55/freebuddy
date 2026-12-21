import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

const { outputText } = ts.transpileModule(fs.readFileSync(new URL("../src/utils/imShare.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
});
const { redactIM, sanitizeActivityText, shareableActivityTitle, shareableTurn } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));

test("conversation selection exports only completed, visible dialogue", () => {
  const assistant = {
    role: "assistant", status: "done", content: JSON.stringify([
      { kind: "thinking", content: "private thoughts" },
      { kind: "tool-call", tool: "read_file", input: "secret" },
      { kind: "text", role: "assistant", content: "Summary" },
      { kind: "command-output", content: "token=abc" }
    ])
  };
  assert.deepEqual(shareableTurn(assistant), { role: "assistant", text: "Summary" });
  assert.equal(shareableTurn({ ...assistant, status: "running" }), null);
  assert.equal(shareableTurn({ ...assistant, role: "system" }), null);
  assert.equal(shareableTurn({ ...assistant, content: "partial tool result" }), null);
});

test("default preview hides code, credentials, private links and user paths while preserving ordinary URLs", () => {
  const text = [
    "```js\nconst secret = 1;\n```",
    "Read `private.ts` and /Users/alice/project/file.txt or C:\\work\\a.env",
    "https://example.com/docs and https://user:pass@example.com/a",
    "sk-1234567890abcdef and password=hunter2",
    "https://fb.okrd.cn/pair/v1?login=abc and freebuddy://conversation/123"
  ].join("\n");
  const redacted = redactIM(text);
  assert.ok(redacted.includes("https://example.com/docs"));
  assert.doesNotMatch(redacted, /const secret|private\.ts|alice|a\.env|hunter2|sk-123|login=abc|user:pass|conversation\/123/);
});

test("sanitizeActivityText normalizes whitespace/NUL, rejects placeholder-only strings, and truncates by Unicode code points", () => {
  assert.equal(sanitizeActivityText("  Fix\t\nlogin\0bug  "), "Fix loginbug");
  assert.equal(sanitizeActivityText("/Users/alice/secret/project"), "");
  assert.equal(sanitizeActivityText("sk-1234567890abcdef"), "");
  assert.equal(sanitizeActivityText("```js\nconst secret = 1;\n```"), "");
  assert.equal(sanitizeActivityText("freebuddy://conversation/123"), "");
  assert.equal(sanitizeActivityText("https://user:pass@example.com/a"), "[credentials]@example.com/a");
  assert.equal(sanitizeActivityText("修复 /Users/alice/project 登录"), "修复 [path] 登录");
  const emojiTitle = "修".repeat(79) + "🚀✨";
  const clipped = sanitizeActivityText(emojiTitle);
  assert.equal(Array.from(clipped).length, 80);
  assert.equal(clipped, "修".repeat(79) + "🚀");
});

test("shareableActivityTitle accepts agent/user/prompt titles while skipping default and internal skill titles", () => {
  assert.equal(shareableActivityTitle({ title: "重构状态广场", titleSource: "agent" }), "重构状态广场");
  assert.equal(shareableActivityTitle({ title: "给项目加暗色模式", titleSource: "user" }), "给项目加暗色模式");
  assert.equal(
    shareableActivityTitle({ title: "帮我排查 /Users/bob/app 崩溃 sk-1234567890abcdef", titleSource: "prompt" }),
    "帮我排查 [path] 崩溃 [secret]"
  );
  assert.equal(shareableActivityTitle({ title: "Codex · my-secret-repo", titleSource: "default" }), "");
  assert.equal(
    shareableActivityTitle({ title: "Codex · my-secret-repo", agentName: "Codex", cwd: "/Users/bob/my-secret-repo" }),
    ""
  );
  assert.equal(
    shareableActivityTitle({ title: "Codex", agentName: "Codex" }),
    ""
  );
  assert.equal(
    shareableActivityTitle({ title: "[FreeBuddy Active Skills] loaded", titleSource: "prompt" }),
    ""
  );
  assert.equal(
    shareableActivityTitle({ title: "Uses freebuddy-skills mcp helper", titleSource: "agent" }),
    ""
  );
  assert.equal(
    shareableActivityTitle({ title: "self-organizing delegation task", titleSource: "prompt" }),
    ""
  );
  assert.equal(
    shareableActivityTitle({ title: "- delegation (worker): inspect logs", titleSource: "prompt" }),
    ""
  );
  assert.equal(shareableActivityTitle(null), "");
});
