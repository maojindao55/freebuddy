import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseStoredStreamItems, plainAssistantText } from "@freebuddy/cli-stream";

import type { ButlerSkillDraft } from "../shared/butlerDotTypes.js";
import {
  BUTLERBUDDY_AGENT_ID,
  isProtectedCoreSkill
} from "./agentProfiles.js";
import { addButlerLearnedSkillId } from "./butlerStore.js";
import { getConversationDigestConfig } from "./conversationDigest.js";
import {
  callProviderJson,
  resolveDigestProviders
} from "./conversationDigestLlm.js";
import {
  listMessagesForIpc,
  notifyConversationsChanged,
  requireOwnedConversation,
  setConversationSkills,
  type ConversationMessage
} from "./conversations.js";
import {
  installPreparedSkill,
  notifySkillsChanged,
  parseSkillMarkdown
} from "./skills.js";
import type { SkillRecord } from "./skillTypes.js";

const MAX_PROMPT_TURNS = 24;

interface ConversationDistillEvidence {
  userPrompts: string[];
  assistantReplies: string[];
  tools: string[];
  files: string[];
}

function stripInlineMedia(text: string): string {
  return text.replace(
    /data:[^;,\s]+;base64,[a-z0-9+/=]+/gi,
    "[inline media removed]"
  );
}

function sanitizeSingleLine(value: string, maxChars: number): string {
  const single = value
    .replace(/[\r\n]+/g, " ")
    .replace(/["`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (!single) return "";
  return single.length > maxChars ? `${single.slice(0, maxChars - 1)}…` : single;
}

export function toPortableSkillSlug(raw: string): string {
  const ascii = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  let slug = ascii.slice(0, 48).replace(/-+$/g, "");
  if (!slug || !/^[a-z0-9]/.test(slug)) {
    const suffix = raw.trim()
      ? crypto.createHash("sha256").update(raw.trim()).digest("hex").slice(0, 6)
      : "1";
    slug = `learned-workflow-${suffix}`;
  }
  if (isProtectedCoreSkill(slug)) {
    slug = `butler-${slug}`;
  }
  return slug;
}

function collectConversationEvidence(
  messages: ConversationMessage[]
): ConversationDistillEvidence {
  const userPrompts: string[] = [];
  const assistantReplies: string[] = [];
  const toolSet = new Set<string>();
  const fileSet = new Set<string>();

  for (const message of messages) {
    if (message.role === "user") {
      const text = stripInlineMedia(String(message.content ?? "")).trim();
      if (text) userPrompts.push(text.slice(0, 800));
      continue;
    }
    if (message.role !== "assistant") continue;
    const raw = String(message.content ?? "");
    let prose = "";
    try {
      const items = parseStoredStreamItems(raw) ?? [];
      prose = plainAssistantText(items);
      for (const item of items) {
        if (item.kind === "tool-call") {
          if (item.tool?.trim()) toolSet.add(item.tool.trim());
          for (const loc of item.locations ?? []) {
            if (loc?.path?.trim()) fileSet.add(loc.path.trim());
          }
        } else if (item.kind === "file-edit" && item.path?.trim()) {
          fileSet.add(item.path.trim());
        }
      }
    } catch {
      prose = raw;
    }
    const cleanProse = stripInlineMedia(prose).trim();
    if (cleanProse) {
      assistantReplies.push(cleanProse.slice(0, 1200));
    }
  }

  return {
    userPrompts,
    assistantReplies,
    tools: [...toolSet].slice(0, 12),
    files: [...fileSet].slice(0, 15)
  };
}

function buildSkillMarkdown(input: {
  name: string;
  description: string;
  body: string;
}): string {
  const name = toPortableSkillSlug(input.name);
  const description =
    sanitizeSingleLine(input.description, 220) ||
    "Reusable workflow distilled from a FreeBuddy conversation.";
  const body = input.body.trim();
  const markdown = [
    "---",
    `name: ${name}`,
    `description: "${description.replace(/"/g, "'")}"`,
    "version: 1.0.0",
    "---",
    "",
    body
  ].join("\n");
  parseSkillMarkdown(markdown);
  return markdown;
}

function parseSkillLlmJson(raw: string): {
  name: string;
  description: string;
  body: string;
} {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  let candidate = (fenced ? fenced[1] : trimmed).trim();
  if (!candidate.startsWith("{")) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      candidate = candidate.slice(start, end + 1);
    }
  }
  const parsed = JSON.parse(candidate) as {
    name?: unknown;
    description?: unknown;
    body?: unknown;
  };
  const body = typeof parsed.body === "string" ? parsed.body.trim() : "";
  const description =
    typeof parsed.description === "string" ? parsed.description.trim() : "";
  const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
  if (!body || !description) {
    throw new Error("Skill distillation JSON missing description or body");
  }
  return { name: toPortableSkillSlug(name || "learned-workflow"), description, body };
}

function buildHeuristicSkillDraft(input: {
  conversationTitle: string;
  hint?: string;
  evidence: ConversationDistillEvidence;
}): ButlerSkillDraft {
  const seedTitle =
    input.hint?.trim() ||
    input.conversationTitle.trim() ||
    input.evidence.userPrompts[0] ||
    "Learned Workflow";
  const name = toPortableSkillSlug(seedTitle);
  const description =
    sanitizeSingleLine(
      input.hint?.trim() ||
        input.evidence.userPrompts[0] ||
        input.conversationTitle ||
        "Reusable ButlerBuddy workflow.",
      200
    ) || "Reusable ButlerBuddy workflow.";

  const goalSteps =
    input.evidence.userPrompts.length > 0
      ? input.evidence.userPrompts
          .slice(0, 6)
          .map((prompt, index) => `${index + 1}. ${sanitizeSingleLine(prompt, 240)}`)
      : ["1. Execute the requested workflow carefully and verify the outcome."];

  const latestOutcome =
    input.evidence.assistantReplies[input.evidence.assistantReplies.length - 1];
  const bodyLines = [
    `# ${sanitizeSingleLine(seedTitle, 80) || name}`,
    "",
    "## When to use",
    "",
    `Use this skill when the user asks to perform: ${description}`,
    "",
    "## Steps",
    "",
    ...goalSteps
  ];

  if (input.evidence.tools.length > 0 || input.evidence.files.length > 0) {
    bodyLines.push("", "## Context & Resources", "");
    if (input.evidence.tools.length > 0) {
      bodyLines.push(`- Tools used: ${input.evidence.tools.join(", ")}`);
    }
    if (input.evidence.files.length > 0) {
      bodyLines.push(`- Relevant paths: ${input.evidence.files.join(", ")}`);
    }
  }

  if (latestOutcome) {
    bodyLines.push(
      "",
      "## Reference Output Pattern",
      "",
      latestOutcome.slice(0, 1_500)
    );
  }

  bodyLines.push(
    "",
    "## Guardrails & Output",
    "",
    "- Verify current workspace or application state before mutating files or settings.",
    "- Request confirmation before destructive or externally visible actions.",
    "- Summarize verified results clearly upon completion."
  );

  const markdown = buildSkillMarkdown({
    name,
    description,
    body: bodyLines.join("\n")
  });
  const parsed = parseSkillMarkdown(markdown);
  return {
    name: parsed.name,
    description: parsed.description,
    markdown,
    source: "heuristic"
  };
}

export async function draftSkillFromConversation(input: {
  conversationId: string;
  hint?: string;
  fetchImpl?: typeof fetch;
}): Promise<ButlerSkillDraft> {
  const conversation = requireOwnedConversation(input.conversationId);
  if (!conversation) {
    throw new Error("Conversation not found");
  }

  const { messages } = listMessagesForIpc(conversation.id, {
    limit: MAX_PROMPT_TURNS
  });
  const evidence = collectConversationEvidence(messages);

  const providers = resolveDigestProviders(getConversationDigestConfig());
  if (providers.length > 0) {
    const systemPrompt = [
      "You convert a completed FreeBuddy conversation into a reusable SKILL.md procedure for ButlerBuddy.",
      "Generalize specific one-off values into clear instructions, keep safety checks explicit, and exclude any secrets or credentials.",
      "Return JSON only with keys:",
      '- "name": lowercase kebab-case slug (a-z, 0-9, hyphens only, e.g. "weekly-pr-triage")',
      '- "description": concise one-line trigger description (<= 180 chars)',
      '- "body": clean Markdown body starting with "# Title" and including "## When to use", "## Steps", and "## Guardrails & Output"'
    ].join("\n");

    const transcriptLines: string[] = [
      `Conversation Title: ${conversation.title}`,
      ...(input.hint?.trim() ? [`User Skill Hint: ${input.hint.trim()}`] : []),
      ...(evidence.tools.length > 0
        ? [`Tools Observed: ${evidence.tools.join(", ")}`]
        : []),
      ...(evidence.files.length > 0
        ? [`Files Touched: ${evidence.files.join(", ")}`]
        : []),
      "",
      "User Prompts:",
      ...evidence.userPrompts.map((p, i) => `[U${i + 1}] ${p}`),
      "",
      "Assistant Responses:",
      ...evidence.assistantReplies.map((r, i) => `[A${i + 1}] ${r}`)
    ];

    try {
      const llmResult = await callProviderJson({
        resolved: providers[0],
        systemPrompt,
        userPrompt: transcriptLines.join("\n").slice(0, 12_000),
        parse: parseSkillLlmJson,
        fetchImpl: input.fetchImpl,
        errorPrefix: "ButlerSkillDistill"
      });
      const markdown = buildSkillMarkdown(llmResult);
      const parsed = parseSkillMarkdown(markdown);
      return {
        name: parsed.name,
        description: parsed.description,
        markdown,
        source: "llm"
      };
    } catch {
      // Fall back deterministically to the heuristic distiller when offline/unconfigured.
    }
  }

  return buildHeuristicSkillDraft({
    conversationTitle: conversation.title,
    hint: input.hint,
    evidence
  });
}

export function saveDistilledButlerSkill(input: {
  markdown: string;
  attachToButler?: boolean;
  conversationId?: string;
  allowOverwrite?: boolean;
}): SkillRecord {
  const parsed = parseSkillMarkdown(input.markdown);
  if (isProtectedCoreSkill(parsed.name)) {
    throw new Error(`Cannot overwrite protected core skill ${parsed.name}`);
  }

  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "freebuddy-butler-skill-")
  );
  try {
    fs.writeFileSync(path.join(tempDir, "SKILL.md"), input.markdown, "utf8");
    const { skill } = installPreparedSkill(tempDir, {
      source: "imported",
      trusted: true,
      allowLocalOverwrite: input.allowOverwrite ?? true
    });
    notifySkillsChanged();

    if (input.attachToButler !== false) {
      addButlerLearnedSkillId(skill.id);
      if (input.conversationId) {
        const conversation = requireOwnedConversation(input.conversationId);
        if (conversation && conversation.agentId === BUTLERBUDDY_AGENT_ID) {
          const currentIds = (conversation.skillSnapshot ?? []).map((s) => s.id);
          if (!currentIds.includes(skill.id)) {
            setConversationSkills(conversation.id, [...currentIds, skill.id]);
            notifyConversationsChanged();
          }
        }
      }
    }
    return skill;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
