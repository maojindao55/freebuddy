import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";

const { outputText } = ts.transpileModule(fs.readFileSync(new URL("../src/utils/imShare.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 }
});
const { shareableTurn, redactIM, forkDraft } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));

test("conversation selection exports only completed, visible dialogue", () => {
  const msg = { role: "assistant", status: "done", attachments: ["private"], content: JSON.stringify([
    {kind:"tool", content:"private"}, {kind:"text", role:"system", content:"private"},
    {kind:"reasoning", role:"assistant", content:"private"}, { kind:"text", role:"assistant",content:"visible"}
  ]) };
  assert.deepEqual(shareableTurn(msg), {role:"assistant", text:"visible"});
  assert.equal(shareableTurn({...msg, role:"system"}), null);
  assert.equal(shareableTurn({...msg, status:"running"}), null);
  assert.equal(shareableTurn({...msg, content:'[{"kind":"tool","content":"private'}), null);
  assert.deepEqual(shareableTurn({...msg, role:"user", content:"hello"}), {role:"user", text:"hello"});
});

test("default preview hides code, credentials, private links and user paths while preserving ordinary URLs", () => {
  const visible = "See https://example.org/docs";
  const output = redactIM([
    visible, "/Users/private/file.ts /home/private/dev C:\\Users\\private\\repo",
    'api_key="private" password=private Authorization: Bearer private',
    "freebuddy://conversation-share/v1/private https://fb.okrd.cn/pair/v1?login=private",
    "sk-private123456789", "-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----",
    "\x60\x60\x60js\nprivate\n\x60\x60\x60", "~~~\nprivate"
  ].join("\n"));
  assert.ok(output.includes(visible));
  assert.doesNotMatch(output, /private/i);
});

test("fork keeps a quoted transcript and never imports a nested FreeBuddy link", () => {
  const draft = forkDraft({ title:"demo", agent:"Codex", turns:[
    {role:"assistant",text:"hello\nfreebuddy://conversation-share/v1/secret\rnext"}
  ] }, "untrusted");
  assert.ok(draft.startsWith("untrusted\n\n> demo"));
  assert.match(draft, /> hello\n> \[link\]\n> next/);
  assert.doesNotMatch(draft, /freebuddy:|secret/);
});
