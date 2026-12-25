import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const streamItemSource = fs.readFileSync(
  new URL("../src/components/CLI/StreamItem.tsx", import.meta.url),
  "utf8"
);
const stylesSource = fs.readFileSync(
  new URL("../styles.css", import.meta.url),
  "utf8"
);

test("StreamItem renders ACP content-block variants", () => {
  assert.match(streamItemSource, /case "content-block":/);
  assert.match(streamItemSource, /function StreamContentBlock/);
  assert.match(streamItemSource, /case "image":/);
  assert.match(streamItemSource, /case "audio":/);
  assert.match(streamItemSource, /case "resource_link":/);
  assert.match(streamItemSource, /case "resource":/);
});

test("MarkdownText supports links and blockquotes", () => {
  assert.match(streamItemSource, /\[[^\]]+\]\([^)]+\)/);
  assert.match(streamItemSource, /markdown-blockquote/);
  assert.match(streamItemSource, /resolveLinkHref/);
  assert.match(streamItemSource, /resolveLocalBrowserTarget/);
  assert.match(streamItemSource, /openTargetInBuiltinBrowser/);
  assert.match(streamItemSource, /splitAutolinkSegments/);
  assert.match(streamItemSource, /message-autolink/);
});

test("MarkdownText recursively renders inline markup inside emphasis and links", () => {
  assert.match(streamItemSource, /function renderInline\(\s*text: string,\s*keyPrefix = "i",\s*depth = 0,\s*cwd = ""\s*\)/);
  assert.match(streamItemSource, /renderNested\(part\.slice\(2, -2\), `\$\{key\}-strong`\)/);
  assert.match(streamItemSource, /renderNested\(label, `\$\{key\}-link`\)/);
});

test("styles include content-block and markdown quote rules", () => {
  assert.match(stylesSource, /\.markdown-blockquote\b/);
  assert.match(stylesSource, /\.stream-content-block\b/);
  assert.match(stylesSource, /\.stream-audio\b/);
  assert.match(stylesSource, /\.markdown-body a\b/);
  assert.match(stylesSource, /\.message-autolink\b/);
  assert.match(stylesSource, /--fb-chat-font:\s*-apple-system,/);
  assert.match(stylesSource, /\.markdown-body\s*\{[^}]*font-family:\s*var\(--fb-chat-font\);[^}]*font-size:\s*var\(--fb-chat-font-size, 14px\);[^}]*line-height:\s*var\(--fb-chat-line-height, 22px\);/);
  assert.match(stylesSource, /\.markdown-body p\s*\{[\s\S]*?white-space:\s*normal;/);
  assert.match(stylesSource, /\.markdown-body a\s*,\s*\.message-autolink\s*\{[\s\S]*?color:\s*var\(--fb-link,/);
  assert.match(stylesSource, /\.markdown-body p\s*\{[\s\S]*?margin:\s*0 0 11px;/);
  assert.match(stylesSource, /\.markdown-body \.markdown-heading\s*\{[\s\S]*?margin:\s*20px 0 10px;/);
  assert.match(stylesSource, /\.markdown-blockquote\s*\{[\s\S]*?border-left:\s*4px solid var\(--fb-border-strong\);/);
});

test("tool invocation rows avoid disclosure arrows", () => {
  assert.match(streamItemSource, /case "thinking":[\s\S]*<ToolKindIcon toolKind="think" \/>/);
  assert.match(stylesSource, /\.stream-thinking summary::-webkit-details-marker/);
  assert.match(stylesSource, /\.stream-tool-result summary::-webkit-details-marker/);
  assert.match(stylesSource, /\.stream-file-edit summary::-webkit-details-marker/);
  assert.match(stylesSource, /\.stream-tool-invocation summary::marker/);
  assert.match(stylesSource, /\.stream-tool-invocation\.has-body > summary/);
  assert.match(stylesSource, /\.stream-tool-invocation\.has-body > summary:hover/);
  assert.match(stylesSource, /\.stream-thinking > summary:hover/);
  assert.match(stylesSource, /\.stream-tool-body\s*\{[\s\S]*border-left:\s*1px solid rgba\(148,\s*163,\s*184,\s*0\.22\)/);
  assert.match(stylesSource, /\.stream-thinking \.markdown-body\s*\{[\s\S]*border-left:\s*1px solid rgba\(148,\s*163,\s*184,\s*0\.22\)/);
  assert.doesNotMatch(stylesSource, /\.stream-thinking summary::before/);
  assert.doesNotMatch(stylesSource, /\.stream-thinking\[open\] summary::before/);
  assert.doesNotMatch(stylesSource, /\.stream-tool-invocation summary::before/);
  assert.doesNotMatch(stylesSource, /\.stream-tool-invocation\.has-body summary::after/);
  assert.doesNotMatch(stylesSource, /\.stream-tool-invocation\.has-body\[open\] summary::after/);
});
