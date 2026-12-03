import { createHash } from "node:crypto";
import { parseStoredStreamItems } from "@freebuddy/cli-stream";
import type { ConversationModel, RemoteMethodResultMap } from "@freebuddy/protocol/remote";
import { getActiveAccountContext } from "../cli/accounts/accountContext.js";
import { getAdapterDefinition } from "../cli/adapters.js";
import { getCallerUserId } from "../cli/callerContext.js";
import { listMessagesForIpc, requireOwnedConversation, type Conversation } from "../cli/conversations.js";
import { listCliMembers, type CLIMember } from "../cli/members.js";
import { getCachedSessionConfigOptions, inspectSessionConfigOptions, type SessionConfigOption } from "../cli/sessionConfigProbe.js";
import { getToolSession, listOverrides } from "../cli/store.js";
import { sanitizeRemoteSummaryText } from "./streamProjection.js";

export function getMemberDefaultModel(member: CLIMember): string | undefined {
  const overrides = listOverrides();
  const memberOverrideId = member.id.startsWith("cli-") ? member.id.slice(4) : member.cli.adapter;
  const config = overrides.find((item) => item.id === memberOverrideId) ??
    overrides.find((item) => item.id === member.cli.adapter);
  if (member.cli.adapter === "codex-acp" && config?.codexByok?.enabled) {
    return config.codexByok.models?.[0]?.id;
  }
  if (member.cli.adapter === "pi-acp" && config?.piByok?.enabled) {
    const model = config.piByok.models?.[0]?.id?.trim();
    return model ? `freebuddy-relay/${model}` : undefined;
  }
  return undefined;
}

function modelOption(options: readonly SessionConfigOption[]): SessionConfigOption | undefined {
  return options.find(option => option.id === "model") ?? options.find(option =>
    option.id !== "provider" && (option.category === "model" || option.category === "model_config")
  );
}

function recentModelOption(conversation: Conversation, member: CLIMember, accountId?: string): SessionConfigOption | undefined {
  const session = getToolSession(member.id, `conversation:${conversation.id}`);
  if (session?.accountId !== accountId && (session?.accountId || accountId)) return undefined;
  const { messages } = listMessagesForIpc(conversation.id, { limit: 16 });
  for (const message of messages.reverse()) {
    if (message.role !== "assistant" || (message.agentId && message.agentId !== member.id) ||
        (message.adapter && message.adapter !== member.cli.adapter)) continue;
    const items = parseStoredStreamItems(message.content, message.id) ?? [];
    for (const item of items.reverse()) {
      if (item.kind !== "config-options") continue;
      const provider = item.options.find(option => option.id === "provider")?.currentValue;
      if (conversation.configOptionOverrides?.provider && provider !== conversation.configOptionOverrides.provider) continue;
      const option = modelOption(item.options);
      if (option?.values?.length) return option;
    }
  }
  return undefined;
}

export function modelContext(conversationId: string) {
  const ownerId = getCallerUserId();
  if (!ownerId) return undefined;
  const conversation = requireOwnedConversation(conversationId);
  if (!conversation || conversation.ownerId !== ownerId) return undefined;
  const member = listCliMembers().find(candidate => candidate.id === conversation.agentId && candidate.enabled !== false);
  if (conversation.archived || conversation.kind === "workflow" || conversation.kind === "delegation" ||
      !member || getAdapterDefinition(member.cli.adapter)?.protocol !== "acp") return { conversation };
  const config = {
    agentId: member.id,
    adapter: member.cli.adapter,
    binary: member.cli.binary,
    extraArgs: member.cli.extraArgs,
    env: member.cli.env,
    cwd: conversation.cwd,
    configOptionOverrides: conversation.configOptionOverrides
  };
  const account = getActiveAccountContext(config.adapter);
  const recent = recentModelOption(conversation, member, account.accountId);
  const cached = modelOption(getCachedSessionConfigOptions(config));
  const option = recent ?? cached;
  const choices = new Map<string, { model: ConversationModel; value: string }>();
  if (!option) return { conversation, config, choices };

  const currentValue = conversation.configOptionOverrides?.[option.id] ??
    (option.id === "model" ? getMemberDefaultModel(member)?.trim() : undefined) ?? option.currentValue;
  const scope = [conversation.id, member.id, config.adapter, config.configOptionOverrides?.provider,
    account.accountId, account.revision, option.id];
  function project(value: string, label: string): ConversationModel {
    const modelId = createHash("sha256").update(JSON.stringify([...scope, value])).digest("hex");
    const name = sanitizeRemoteSummaryText(label, 120, { cwd: conversation?.cwd }) || "模型";
    return { modelId, name };
  }
  for (const value of option.values ?? []) {
    if (!value || typeof value.id !== "string" || !value.id.trim()) continue;
    const model = project(value.id, typeof value.name === "string" ? value.name : value.id);
    choices.set(model.modelId, { model, value: value.id });
    if (choices.size >= 100) break;
  }
  const current = currentValue ? project(currentValue, option.currentLabel && currentValue === option.currentValue
    ? option.currentLabel : currentValue) : undefined;
  return { conversation, config, choices, optionId: option.id, current: current && (choices.get(current.modelId)?.model ?? current) };
}

export async function listConversationModels(conversationId: string): Promise<RemoteMethodResultMap["conversation.models"] | undefined> {
  let context = modelContext(conversationId);
  if (context?.config && !context.choices?.size) {
    await inspectSessionConfigOptions(context.config);
    context = modelContext(conversationId);
  }
  if (!context) return undefined;
  return {
    models: Array.from(context.choices?.values() ?? [], choice => choice.model),
    ...(context.current ? { current: context.current } : {})
  };
}
