import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/components/CLI/useAutoResizeTextarea.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  define: { "process.env.NODE_ENV": '"production"' }
});
const { computeTextareaAutoHeight } = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);

const chatViewSource = fs.readFileSync(
  new URL("../src/components/CLI/ChatView.tsx", import.meta.url),
  "utf8"
);
const stylesSource = fs.readFileSync(
  new URL("../styles.css", import.meta.url),
  "utf8"
);

test("computeTextareaAutoHeight clamps, expands, caps, shrinks, and handles unbounded maxHeight", () => {
  assert.deepEqual(
    computeTextareaAutoHeight({ scrollHeight: 40, minHeight: 80, maxHeight: 360 }),
    { height: 80, overflowY: "hidden" }
  );
  assert.deepEqual(
    computeTextareaAutoHeight({ scrollHeight: 164.2, minHeight: 80, maxHeight: 360 }),
    { height: 165, overflowY: "hidden" }
  );
  assert.deepEqual(
    computeTextareaAutoHeight({ scrollHeight: 360.4, minHeight: 80, maxHeight: 360 }),
    { height: 360, overflowY: "hidden" }
  );
  assert.deepEqual(
    computeTextareaAutoHeight({ scrollHeight: 361, minHeight: 80, maxHeight: 360 }),
    { height: 360, overflowY: "auto" }
  );
  assert.deepEqual(
    computeTextareaAutoHeight({ scrollHeight: 112, minHeight: 80, maxHeight: 360 }),
    { height: 112, overflowY: "hidden" }
  );
  assert.deepEqual(
    computeTextareaAutoHeight({ scrollHeight: 520, minHeight: 120, maxHeight: 0 }),
    { height: 520, overflowY: "hidden" }
  );
});

test("ChatView wires useAutoResizeTextarea to both composers and tracks composer extra height", () => {
  assert.match(
    chatViewSource,
    /useAutoResizeTextarea\(chatTextareaRef,\s*draft,\s*`\$\{conv\?\.id \?\? ""\}:\$\{variant\}:\$\{chatFontSize\}`\);/
  );
  assert.match(
    chatViewSource,
    /useAutoResizeTextarea\(textareaRef,\s*draft,\s*`\$\{variant\}:\$\{chatFontSize\}`\);/
  );
  assert.match(
    chatViewSource,
    /el\.style\.setProperty\("--composer-extra-height",\s*`\$\{extra\}px`\);/
  );
  assert.match(chatViewSource, /if \(textarea\) resizeObserver\.observe\(textarea\);/);
  assert.match(chatViewSource, /\}, \[activeId, conv\?\.id, variant, pinToBottom\]\);/);
});

test("composer textarea styles use responsive max-heights and dynamic chat scroll clearance", () => {
  const chatRule =
    stylesSource.match(/^\.chat-composer textarea\s*\{([^}]+)\}/m)?.[1] ?? "";
  assert.match(chatRule, /max-height:\s*min\(42vh,\s*360px\);/);
  assert.match(chatRule, /resize:\s*none;/);
  assert.match(chatRule, /overflow-y:\s*auto;/);

  const newTaskRule =
    stylesSource.match(/^\.new-task-composer textarea\s*\{([^}]+)\}/m)?.[1] ?? "";
  assert.match(newTaskRule, /max-height:\s*min\(45vh,\s*420px\);/);
  assert.match(newTaskRule, /resize:\s*none;/);
  assert.match(newTaskRule, /overflow-y:\s*auto;/);

  const miniRule =
    stylesSource.match(
      /^\.chat-composer-mini textarea,\s*\.chat-composer\.chat-composer-mini textarea\s*\{([^}]+)\}/m
    )?.[1] ?? "";
  assert.match(miniRule, /max-height:\s*min\(32vh,\s*180px\);/);
  assert.match(miniRule, /overflow-y:\s*auto;/);

  const miniNewTaskRule =
    stylesSource.match(/^\.new-task-view-mini \.new-task-composer textarea\s*\{([^}]+)\}/m)?.[1] ??
    "";
  assert.match(miniNewTaskRule, /max-height:\s*min\(36vh,\s*220px\);/);

  const scrollRule = stylesSource.match(/^\.chat-scroll\s*\{([^}]+)\}/m)?.[1] ?? "";
  assert.match(scrollRule, /padding:[^;]*var\(--composer-extra-height,\s*0px\)/);
  assert.match(scrollRule, /scroll-padding-bottom:[^;]*var\(--composer-extra-height,\s*0px\)/);
});
