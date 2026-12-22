import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const momentsCss = fs.readFileSync(
  new URL("../src/components/IM/moments.css", import.meta.url),
  "utf8"
);
const briefCardSource = fs.readFileSync(
  new URL("../src/components/IM/BriefCard.tsx", import.meta.url),
  "utf8"
);
const agentMetaSource = fs.readFileSync(
  new URL("../src/components/IM/agentMeta.tsx", import.meta.url),
  "utf8"
);

test("BriefCard headline does not inherit horizontal flex-basis inside column container", () => {
  const titleBlock = momentsCss.match(/^\.im-session-title\s*\{([^}]+)\}/m)?.[1] ?? "";
  assert.ok(titleBlock.length > 0, "Expected .im-session-title rule");
  assert.doesNotMatch(titleBlock, /\bflex\s*:/);

  const headTitleBlock =
    momentsCss.match(/^\.im-session-head\s*>\s*\.im-session-title\s*\{([^}]+)\}/m)?.[1] ?? "";
  assert.match(headTitleBlock, /\bflex:\s*1 1 210px;/);
});

test("agent icon styles are unscoped so they work inside both feed and modal dialogs", () => {
  assert.match(momentsCss, /^\.im-agent-icon\s*\{/m);
  assert.match(momentsCss, /^\.im-agent-icon-avatar\s+\.agent-brand-img\s*\{/m);
  assert.doesNotMatch(momentsCss, /\.fb-im\s+\.im-agent-icon\b/);
});

test("BriefCard renders AgentIdentityIcon for item agents using full brief.agents adapter lookup", () => {
  assert.match(briefCardSource, /for\s*\(\s*const\s+agent\s+of\s+brief\.agents\s*\?\?\s*\[\]\s*\)/);
  assert.match(
    briefCardSource,
    /<AgentIdentityIcon\s+agent=\{item\.agent\}\s+adapter=\{agentAdapters\.get\(item\.agent\.trim\(\)\.toLowerCase\(\)\)\}\s*\/>/
  );
  assert.doesNotMatch(briefCardSource, /im-session-topic-turns/);
});

test("AgentIdentityIcon exposes accessible label tooltip and Bot fallback", () => {
  const iconFn = agentMetaSource.slice(agentMetaSource.indexOf("export function AgentIdentityIcon("));
  assert.match(iconFn, /title=\{label\}/);
  assert.match(iconFn, /role="img"/);
  assert.match(iconFn, /aria-label=\{label\}/);
  assert.match(iconFn, /<AgentAvatar\b[\s\S]*?fallback=\{<Bot\b/);
});
