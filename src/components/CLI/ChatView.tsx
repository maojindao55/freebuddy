import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode
} from "react";
import { createSafeId } from "../../../electron/shared/safeId";
import { parseStoredStreamItems } from "@freebuddy/cli-stream";
import {
  Check,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Folder,
  GitBranch,
  Laptop,
  Layers,
  ListPlus,
  MessagesSquare,
  Plus,
  Search,
  Shield,
  Sparkles,
  X
} from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  BUTLERBUDDY_AGENT_ID,
  ONBOARDING_GUIDE_AGENT_ID
} from "@/config/agentProfiles";
import { chatFontStyle } from "@/config/chatFontSize";
import { useSettingsStore } from "@/store/settingsStore";
import { ButlerCompanionBar } from "@/components/ButlerBuddy/ButlerCompanionBar";
import { ButlerProactiveMessageFooter } from "@/components/ButlerBuddy/ButlerProactiveMessageFooter";
import { OnboardingGuideSetupCard } from "@/components/Onboarding/OnboardingGuideSetupCard";
import { useConversationStore } from "@/store/conversationStore";
import { useMessageQueueStore } from "@/store/messageQueueStore";
import { MessageQueueControl } from "./MessageQueueControl";
import { VoiceInputButton } from "./VoiceInputButton";
import { useAutoResizeTextarea } from "./useAutoResizeTextarea";
import { supportsMessageQueue } from "../../../electron/shared/messageQueueTypes";
import { startMessageQueueRunner } from "@/services/messageQueue/runner";
import { useCliExecutorStore } from "@/store/cliExecutorStore";
import { useGuideInstallStore } from "@/store/guideInstallStore";
import { useWorkflowStore } from "@/store/workflowStore";
import { useWorkflowTeamStore } from "@/store/workflowTeamStore";
import { useDelegationTeamStore } from "@/store/delegationStore";
import { delegationClient } from "@/services/delegation/client";
import { resolveDelegationFollowupMember } from "@/services/delegation/followupMember";
import { useNewTaskUiStore } from "@/store/newTaskUiStore";
import { useProviderStore } from "@/store/providerStore";
import { useAgentBridgeStore } from "@/store/agentBridgeStore";
import { useProjectStore } from "@/store/projectStore";
import { cliClient } from "@/services/cli/client";
import {
  findMainModelConfigOption,
  pruneConfigOptionOverrides,
  snapshotSessionConfigOptionOverrides
} from "@/utils/sessionConfigOptions";
import type {
  AttachmentPrepareRejection,
  ChatAttachment,
  Conversation,
  ConversationContextReference,
  ConversationMessage,
  GitWorkspaceInfo,
  PreparedTaskWorkspace,
  SessionConfigOption,
  TaskWorkspaceMode
} from "@/services/cli/types";
import type {
  AnyTeam,
  WorkflowTeam,
  WorkflowTeamPreview
} from "@/services/workflowTeams/types";
import type {
  NativePluginAgent,
  NativePluginRecord
} from "@/services/plugins/types";
import { isDelegationTeam, workflowTeamName } from "@/services/workflowTeams/types";
import {
  workflowFollowupAgentId,
  type WorkflowPlan
} from "@/services/workflows/types";
import { pendingManualGatePhaseId } from "@/services/workflows/planning";
import { workflowClient } from "@/services/workflows/client";
import { displayAgentName } from "@/config/agentDisplay";
import {
  attachmentPreviewUrl,
  composeMessageWithAttachments,
  formatBytes,
  MAX_ATTACHMENTS_PER_MESSAGE
} from "@/utils/chatAttachments";
import { assignShareReferencesToMessages } from "@/utils/conversationShareLinks";
import {
  mergeSelectedAttachments as mergePendingAttachments,
  shouldDiscardCreatedManagedCandidate
} from "@/utils/mergeSelectedAttachments";
import { MessageBubble } from "./MessageBubble";
import { MarkdownCodeBlockContext } from "./StreamItem";
import { AgentAvatar } from "./AgentAvatar";
import { CodeWhipOverlay } from "./CodeWhipOverlay";
import { DelegationTeamPreviewCard } from "../Workflows/DelegationTeamPreviewCard";
import { DelegationApprovalCard } from "../Workflows/DelegationApprovalCard";
import { SlashCommandMenu } from "./SlashCommandMenu";
import { MessageSkillTags } from "./MessageSkillTags";
import { ConversationReferencePicker, ConversationReferenceTags } from "./ConversationReferencePicker";
import { buildReferencedPrompt, mergeConversationReferences, type ConversationReferenceDraft } from "@/utils/conversationReferences";
import { useSkillCommands } from "@/hooks/useSkillCommands";
import type { SkillSnapshot } from "@/services/skills/types";
import { mergeMessageSkills } from "@/utils/skillCommands";
import {
  mergeSessionMetaItems,
  type ConfigOptionItem
} from "@/store/sessionMetaUtils";
import {
  buildConversationTitle,
  upsertConversationMessage,
  visibleConversationSlice,
  INITIAL_VISIBLE_MESSAGES,
  VISIBLE_MESSAGE_STEP
} from "@/store/conversationUtils";
import { SessionConfigPicker } from "./SessionConfigPicker";
import {
  ScheduledSendControl,
  ScheduledSendMeta
} from "./ScheduledSendControl";
import { useScheduledSendStore } from "@/store/scheduledSendStore";
import type { ScheduledSendTriggerKind } from "@/utils/scheduledSend";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { AgentPicker } from "./AgentPicker";
import { NewTaskUnreadConversations } from "./NewTaskUnreadConversations";
import { conversationVisibleTitle } from "./conversationTitle";
import { useSkillStore } from "@/store/skillStore";
import { useConversationReferenceDrop } from "@/hooks/useConversationReferenceDrop";
import { useAttachmentImport } from "@/hooks/useAttachmentImport";
import { useWorkspaceFileMentions } from "@/hooks/useWorkspaceFileMentions";
import { resolveDeferredAttachmentImport } from "@/utils/attachmentImport";
import {
  isManagedAttachmentPathProtected,
  protectManagedAttachments,
  unprotectManagedAttachments
} from "@/utils/managedAttachmentProtection";
import { WorkspaceFileMentionMenu } from "./WorkspaceFileMentionMenu";
import { ComposerWorkspaceMeta } from "./ComposerWorkspaceMeta";
import { useComposerGitInfo } from "@/hooks/useComposerGitInfo";
import {
  agentEntriesNeedingDetection,
  agentEntriesNeedingRefresh,
  agentRuntimeKey,
  buildAgentAvailabilityGroups,
  preferredAvailableAgentId,
  type AgentAvailabilityGroups
} from "@/utils/agentAvailability";
import { useAgentAvailabilityChecks } from "./useAgentAvailabilityChecks";

const EMPTY_MESSAGES: never[] = [];

type TaskContextDropdownOption = {
  value: string;
  label: string;
};

function TaskContextDropdown({
  ariaLabel,
  className,
  createCancelLabel,
  createConfirmLabel,
  createLabel,
  createNameLabel,
  disabled,
  emptyLabel,
  icon,
  options,
  optionIcon,
  searchableAfter = Number.POSITIVE_INFINITY,
  searchPlaceholder,
  sectionLabel,
  value,
  onChange,
  onCreate
}: {
  ariaLabel: string;
  className?: string;
  createCancelLabel?: string;
  createConfirmLabel?: string;
  createLabel?: string;
  createNameLabel?: string;
  disabled?: boolean;
  emptyLabel?: string;
  icon: ReactNode;
  options: TaskContextDropdownOption[];
  optionIcon?: ReactNode;
  searchableAfter?: number;
  searchPlaceholder?: string;
  sectionLabel?: string;
  value: string;
  onChange: (value: string) => void;
  onCreate?: (name: string) => Promise<void>;
}) {
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [createMode, setCreateMode] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");
  const showSearch = options.length > searchableAfter;
  const filteredOptions = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return options;
    return options.filter((option) =>
      option.label.toLocaleLowerCase().includes(normalized)
    );
  }, [options, query]);
  const selectedIndex = Math.max(
    0,
    filteredOptions.findIndex((option) => option.value === value)
  );
  const selected = options.find((option) => option.value === value);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsidePointer = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setCreateMode(false);
      setCreateName("");
      setCreateError("");
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      if (createMode) createInputRef.current?.focus();
      else if (showSearch) searchRef.current?.focus();
      else optionRefs.current[selectedIndex]?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [createMode, open, selectedIndex, showSearch]);

  useEffect(() => {
    optionRefs.current = optionRefs.current.slice(0, filteredOptions.length);
  }, [filteredOptions.length]);

  const moveFocus = (direction: 1 | -1) => {
    const available = optionRefs.current.filter(
      (option): option is HTMLButtonElement => Boolean(option)
    );
    if (available.length === 0) return;
    const currentIndex = available.indexOf(
      document.activeElement as HTMLButtonElement
    );
    const nextIndex =
      currentIndex < 0
        ? selectedIndex
        : (currentIndex + direction + available.length) % available.length;
    available[Math.min(nextIndex, available.length - 1)]?.focus();
  };

  const submitCreate = async (event: FormEvent) => {
    event.preventDefault();
    const name = createName.trim();
    if (!onCreate || !name || createBusy) return;
    setCreateBusy(true);
    setCreateError("");
    try {
      await onCreate(name);
      setOpen(false);
      triggerRef.current?.focus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setCreateError(
        message.replace(
          /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
          ""
        )
      );
    } finally {
      setCreateBusy(false);
    }
  };

  return (
    <div
      className={["task-context-dropdown", className].filter(Boolean).join(" ")}
      ref={rootRef}
    >
      <button
        ref={triggerRef}
        className="task-context-dropdown-trigger"
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={menuId}
        disabled={disabled || options.length === 0}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="task-context-dropdown-icon" aria-hidden="true">
          {icon}
        </span>
        <span className="task-context-dropdown-value">
          {selected?.label || value}
        </span>
        <ChevronDown className="task-context-dropdown-chevron" aria-hidden="true" />
      </button>

      {open ? (
        <div
          className="task-context-dropdown-menu"
          id={menuId}
          role="dialog"
          aria-label={ariaLabel}
        >
          {showSearch && searchPlaceholder ? (
            <label className="task-context-dropdown-search">
              <Search aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                value={query}
                aria-label={searchPlaceholder}
                placeholder={searchPlaceholder}
                onChange={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown" && filteredOptions.length > 0) {
                    event.preventDefault();
                    optionRefs.current[0]?.focus();
                  }
                }}
              />
            </label>
          ) : null}

          {sectionLabel ? (
            <div className="task-context-dropdown-section-label">
              {sectionLabel}
            </div>
          ) : null}

          <div
            className="task-context-dropdown-options"
            role="listbox"
            aria-label={ariaLabel}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveFocus(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveFocus(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                optionRefs.current[0]?.focus();
              } else if (event.key === "End") {
                event.preventDefault();
                optionRefs.current[filteredOptions.length - 1]?.focus();
              }
            }}
          >
            {filteredOptions.map((option, index) => {
              const active = option.value === value;
              return (
                <button
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  key={option.value}
                  className={`task-context-dropdown-option${
                    optionIcon ? " with-icon" : ""
                  }${active ? " active" : ""}`}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onClick={() => {
                    onChange(option.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
                  {optionIcon ? (
                    <span
                      className="task-context-dropdown-option-leading"
                      aria-hidden="true"
                    >
                      {optionIcon}
                    </span>
                  ) : null}
                  <span className="task-context-dropdown-option-label">
                    {option.label}
                  </span>
                  {active ? <Check aria-hidden="true" /> : null}
                </button>
              );
            })}
            {filteredOptions.length === 0 ? (
              <div className="task-context-dropdown-empty">{emptyLabel}</div>
            ) : null}
          </div>

          {onCreate && createLabel ? (
            <div className="task-context-dropdown-footer">
              {createMode ? (
                <form className="task-context-dropdown-create" onSubmit={submitCreate}>
                  <input
                    ref={createInputRef}
                    value={createName}
                    aria-label={createNameLabel || createLabel}
                    placeholder={createNameLabel}
                    disabled={createBusy}
                    onChange={(event) => setCreateName(event.currentTarget.value)}
                  />
                  <button
                    type="button"
                    aria-label={createCancelLabel || createLabel}
                    disabled={createBusy}
                    onClick={() => {
                      setCreateMode(false);
                      setCreateError("");
                    }}
                  >
                    <X aria-hidden="true" />
                  </button>
                  <button
                    type="submit"
                    aria-label={createConfirmLabel || createLabel}
                    disabled={createBusy || !createName.trim()}
                  >
                    <Check aria-hidden="true" />
                  </button>
                  {createError ? (
                    <div className="task-context-dropdown-create-error" role="alert">
                      {createError}
                    </div>
                  ) : null}
                </form>
              ) : (
                <button
                  className="task-context-dropdown-create-trigger"
                  type="button"
                  onClick={() => {
                    setCreateName(query.trim());
                    setCreateMode(true);
                  }}
                >
                  <Plus aria-hidden="true" />
                  <span>{createLabel}</span>
                </button>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function preparedTaskWorkspaceMetadata(
  workspace: PreparedTaskWorkspace
): Record<string, unknown> {
  return {
    taskWorkspace: {
      mode: workspace.mode,
      sourceCwd: workspace.sourceCwd,
      branch: workspace.branch,
      gitRoot: workspace.gitRoot,
      worktreeRoot: workspace.worktreeRoot
    }
  };
}

function buildNewTaskMetadata(
  preparedWorkspace: PreparedTaskWorkspace | null | undefined,
  mcpServerIds: string[]
): Record<string, unknown> | undefined {
  const metadata: Record<string, unknown> = {
    ...(preparedWorkspace
      ? preparedTaskWorkspaceMetadata(preparedWorkspace)
      : {})
  };
  if (mcpServerIds.length) {
    metadata.mcpServerIds = mcpServerIds;
  }
  return Object.keys(metadata).length ? metadata : undefined;
}

function pluginAgentForAdapter(adapter?: string): NativePluginAgent | undefined {
  const normalized = adapter?.trim().toLowerCase();
  if (normalized?.startsWith("codex")) return "codex";
  if (normalized?.startsWith("claude")) return "claude";
  return undefined;
}

function pluginMention(plugin: NativePluginRecord): string {
  const label = `@${plugin.name}`;
  const uri = plugin.mentionUri
    ?? (plugin.marketplace ? `plugin://${plugin.name}@${plugin.marketplace}` : undefined);
  return uri ? `[${label}](${uri})` : label;
}

function insertPluginMention(
  value: string,
  plugin: NativePluginRecord,
  textarea: HTMLTextAreaElement | null,
  onChange: (value: string) => void
) {
  const start = textarea?.selectionStart ?? value.length;
  const end = textarea?.selectionEnd ?? start;
  const before = value.slice(0, start);
  const after = value.slice(end);
  const leadingSpace = before && !/\s$/.test(before) ? " " : "";
  const trailingSpace = after && /^\s/.test(after) ? "" : " ";
  const insertion = `${leadingSpace}${pluginMention(plugin)}${trailingSpace}`;
  onChange(`${before}${insertion}${after}`);
  const caret = before.length + insertion.length;
  requestAnimationFrame(() => {
    textarea?.focus();
    textarea?.setSelectionRange(caret, caret);
  });
}

function detachAttachmentsForSend(
  snapshot: ChatAttachment[],
  current: ChatAttachment[]
): ChatAttachment[] {
  if (snapshot.length === 0) return current;
  const snapshotPaths = new Set(snapshot.map((attachment) => attachment.path));
  return current.filter((attachment) => !snapshotPaths.has(attachment.path));
}

function restoreAttachmentsForSend(
  snapshot: ChatAttachment[],
  current: ChatAttachment[]
): ChatAttachment[] {
  const byPath = new Map(current.map((attachment) => [attachment.path, attachment]));
  for (const attachment of snapshot) {
    byPath.set(attachment.path, attachment);
  }
  return Array.from(byPath.values());
}

function attachmentSummary(attachment: ChatAttachment): string {
  return [
    attachment.mimeType || attachment.extension || attachment.kind,
    typeof attachment.size === "number" ? formatBytes(attachment.size) : ""
  ]
    .filter(Boolean)
    .join(" - ");
}

function StopIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="6" y="6" width="12" height="12" rx="1.5" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="7" y="5" width="3" height="14" rx="1" />
      <rect x="14" y="5" width="3" height="14" rx="1" />
    </svg>
  );
}

function ResumeIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polygon points="7 4 19 12 7 20 7 4" fill="currentColor" />
    </svg>
  );
}

function AttachmentTray({
  attachments,
  onRemove,
  removeDisabled = false
}: {
  attachments: ChatAttachment[];
  onRemove: (id: string) => void;
  removeDisabled?: boolean;
}) {
  const { t } = useTranslation();
  if (attachments.length === 0) return null;

  return (
    <div className="attachment-tray" aria-label={t("chat.pendingAttachmentsAria")}>
      {attachments.map((attachment) => (
        <div className="attachment-chip" key={attachment.id} title={attachment.path}>
          <span className="attachment-chip-icon">
            {attachment.kind === "image" ? (
              <>
                <img
                  src={attachmentPreviewUrl(attachment.path)}
                  alt=""
                  loading="lazy"
                  className="attachment-chip-icon-img"
                  onError={(event) => {
                    event.currentTarget.style.display = "none";
                    const sibling = event.currentTarget
                      .nextElementSibling as HTMLElement | null;
                    if (sibling) sibling.style.display = "inline";
                  }}
                />
                <span
                  className="attachment-chip-icon-fallback"
                  style={{ display: "none" }}
                >
                  IMG
                </span>
              </>
            ) : attachment.kind === "code" ? (
              "CODE"
            ) : (
              "FILE"
            )}
          </span>
          <span
            className="attachment-chip-main"
            title={t("docStudio.openInStudio", "Open in DocStudio")}
            onClick={() => {
              if (attachment.path && window.freebuddy?.docStudio) {
                void window.freebuddy.docStudio.openWindow(attachment.path);
              }
            }}
          >
            <span className="attachment-chip-name">{attachment.name}</span>
            <span className="attachment-chip-meta">{attachmentSummary(attachment)}</span>
          </span>
          <button
            type="button"
            className="attachment-chip-remove"
            aria-label={t("chat.removeAttachmentAria", { name: attachment.name })}
            disabled={removeDisabled}
            onClick={() => onRemove(attachment.id)}
          >
            x
          </button>
        </div>
      ))}
    </div>
  );
}

function teamConversationMember(
  team: WorkflowTeam,
  members: ReturnType<typeof useConversationStore.getState>["members"]
) {
  const preferredRole =
    team.roles.find((role) => role.kind === "summarizer") ??
    team.roles.find((role) => !role.canWrite) ??
    team.roles[0];
  if (!preferredRole) return members[0];
  return (
    members.find((member) => member.id === preferredRole.agentId) ?? members[0]
  );
}

function WorkflowApprovalCard({
  phaseTitle,
  onApprove,
  onRequestChanges,
  onStop
}: {
  phaseTitle: string;
  onApprove: () => void;
  onRequestChanges: () => void;
  onStop: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="msg msg-assistant workflow-approval-msg">
      <div className="workflow-approval-spacer" aria-hidden="true" />
      <div className="msg-content-wrapper">
        <div className="msg-bubble workflow-approval-card">
          <div className="workflow-approval-card-main">
            <span className="workflow-approval-eyebrow">
              {t("workflow.approvalCardEyebrow", { phase: phaseTitle })}
            </span>
            <p>{t("workflow.approvalCardBody")}</p>
          </div>
          <div className="workflow-approval-card-actions">
            <button type="button" onClick={onRequestChanges}>
              {t("workflow.requestChanges")}
            </button>
            <button type="button" className="primary" onClick={onApprove}>
              {t("workflow.approveGate")}
            </button>
            <button type="button" className="danger" onClick={onStop}>
              {t("workflow.stop")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function ContextReferenceCard({
  label,
  title,
  meta,
  description,
  sourceAdapter,
  sourceAgentId,
  sourceAgentName,
  sourceAvailable,
  onOpenSource
}: {
  label: string;
  title: string;
  meta?: string;
  description: string;
  sourceAdapter?: string;
  sourceAgentId?: string;
  sourceAgentName?: string;
  sourceAvailable: boolean;
  onOpenSource(): void;
}) {
  const { t } = useTranslation();
  const initial =
    (sourceAgentName?.trim().charAt(0) || sourceAdapter?.trim().charAt(0) || "?").toUpperCase();
  const openLabel = sourceAvailable
    ? t("handoff.openSource")
    : t("handoff.sourceDeleted");
  return (
    <article
      className={`context-reference-card${sourceAvailable ? "" : " is-unavailable"}`}
      aria-label={label}
    >
      <AgentAvatar
        adapter={sourceAdapter}
        agentId={sourceAgentId}
        className="context-reference-card-avatar"
        fallback={<span aria-hidden="true">{initial}</span>}
      />
      <div className="context-reference-card-body">
        <div className="context-reference-card-head">
          <span className="context-reference-card-label">{label}</span>
          <button
            type="button"
            className="context-reference-card-open"
            disabled={!sourceAvailable}
            title={openLabel}
            aria-label={openLabel}
            onClick={onOpenSource}
          >
            <ExternalLink size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
        <strong className="context-reference-card-title">{title}</strong>
        {meta ? (
          <span className="context-reference-card-meta">{meta}</span>
        ) : null}
        <span className="context-reference-card-description">{description}</span>
      </div>
    </article>
  );
}

function HandoffConversationCard({
  conversation,
  contextAvailable,
  sourceAvailable,
  onOpenSource
}: {
  conversation: Conversation;
  contextAvailable: boolean;
  sourceAvailable: boolean;
  onOpenSource(): void;
}) {
  const { t } = useTranslation();
  const metaParts = [
    `${conversation.sourceAgentName ?? "?"} → ${conversation.agentName}`
  ];
  return (
    <ContextReferenceCard
      label={t("handoff.referenceLabel")}
      title={conversationVisibleTitle(
        conversation,
        t("workflow.delegation.sessionTitleFallback")
      )}
      meta={metaParts.join(" · ")}
      description={t(
        contextAvailable
          ? "handoff.referenceDescription"
          : "handoff.referenceDescriptionUnavailable"
      )}
      sourceAdapter={conversation.sourceAdapter}
      sourceAgentId={conversation.sourceAgentId}
      sourceAgentName={conversation.sourceAgentName}
      sourceAvailable={sourceAvailable}
      onOpenSource={onOpenSource}
    />
  );
}

function SharedConversationReferences({
  references,
  conversations
}: {
  references: ConversationContextReference[];
  conversations: Conversation[];
}) {
  const { t } = useTranslation();
  if (references.length === 0) return null;
  return (
    <div
      className="context-reference-tray"
      aria-label={t("contextShare.referencesLabel")}
    >
      {references.map((reference) => {
        const sourceAvailable = conversations.some(
          (conversation) => conversation.id === reference.source.conversationId
        );
        return (
          <ContextReferenceCard
            key={reference.id}
            label={t("contextShare.referenceTypeShare")}
            title={reference.source.title}
            meta={t("contextShare.chipMeta", {
              agent: reference.source.agentName,
              count: reference.source.messageCount
            })}
            description={t(
              reference.transcriptAvailable
                ? reference.transcriptTruncated
                  ? "contextShare.historyTruncated"
                  : "contextShare.historyAvailable"
                : "contextShare.historyUnavailable"
            )}
            sourceAdapter={reference.source.adapter}
            sourceAgentId={reference.source.agentId}
            sourceAgentName={reference.source.agentName}
            sourceAvailable={sourceAvailable}
            onOpenSource={() => {
              if (!sourceAvailable) return;
              void useConversationStore
                .getState()
                .setActive(reference.source.conversationId);
            }}
          />
        );
      })}
    </div>
  );
}

export function ChatView({
  onOpenAgentSettings,
  onOpenMcpSettings,
  onOpenSpeechSettings,
  messageFocus,
  onMessageFocused,
  variant = "default",
  hideHeader = false,
  conversationId,
  getPromptContext,
  composerAccessory,
  renderMessageFooter,
  renderCodeBlock,
  emptyState,
  placeholder
}: {
  onOpenAgentSettings?: () => void;
  onOpenMcpSettings?: () => void;
  onOpenSpeechSettings?: () => void;
  messageFocus?: { conversationId: string; messageId: string } | null;
  onMessageFocused?: () => void;
  variant?: "default" | "mini";
  hideHeader?: boolean;
  conversationId?: string;
  getPromptContext?: () => string | undefined;
  composerAccessory?: ReactNode;
  renderMessageFooter?: (m: ConversationMessage) => ReactNode;
  renderCodeBlock?: (lang: string, code: string, closed: boolean) => ReactNode | null;
  emptyState?: ReactNode;
  placeholder?: string;
}) {
  const { t } = useTranslation();
  const storeActiveId = useConversationStore((s) => s.activeId);
  const activeId = conversationId ?? storeActiveId;
  const conversations = useConversationStore((s) => s.conversations);
  const members = useConversationStore((s) => s.members);
  // Select only the active conversation's slices so a background conversation
  // streaming events (which always rebuilds the messages/live maps) does not
  // re-render this component.
  const messages = useConversationStore((s) =>
    activeId ? s.messages[activeId] ?? EMPTY_MESSAGES : EMPTY_MESSAGES
  );
  const olderMessagesAvailable = useConversationStore((s) =>
    activeId ? Boolean(s.olderMessagesAvailable[activeId]) : false
  );
  const live = useConversationStore((s) =>
    activeId ? s.live[activeId] : undefined
  );
  const createConversation = useConversationStore((s) => s.newConversation);
  const sendMessage = useConversationStore((s) => s.sendMessage);
  const stopActive = useConversationStore((s) => s.stopActive);
  const messageQueue = useMessageQueueStore(s => activeId ? s.queues[activeId] : undefined);
  const enqueueMessage = useMessageQueueStore(s => s.enqueue);
  const queueSubmissionRef = useRef(new Map<string, { fingerprint: string; id: string }>());
  useEffect(() => startMessageQueueRunner(), []);
  const notify = useAgentBridgeStore((s) => s.notify);
  const scheduledSend = useScheduledSendStore((s) =>
    activeId ? s.entries[activeId] : undefined
  );
  const scheduledSendNow = useScheduledSendStore((s) =>
    activeId && s.entries[activeId] ? s.now : 0
  );
  const scheduleSend = useScheduledSendStore((s) => s.schedule);
  const removeScheduledSend = useScheduledSendStore((s) => s.remove);
  const fireScheduledSendNow = useScheduledSendStore((s) => s.fireNow);
  const retryScheduledSend = useScheduledSendStore((s) => s.retry);
  const setApprovalMode = useConversationStore(
    (s) => s.setConversationApprovalMode
  );
  const setConfigOptionOverrides = useConversationStore(
    (s) => s.setConversationConfigOptionOverrides
  );
  const skills = useSkillStore((s) => s.skills);
  const skillsLoaded = useSkillStore((s) => s.loaded);
  const skillsLoading = useSkillStore((s) => s.loading);
  const skillsError = useSkillStore((s) => s.error);
  const loadSkills = useSkillStore((s) => s.load);

  const taskMode = useNewTaskUiStore((s) => s.taskMode);
  const preferredAgentId = useNewTaskUiStore((s) => s.preferredAgentId);
  const setPreferredAgentId = useNewTaskUiStore((s) => s.setPreferredAgentId);
  const setTaskMode = useNewTaskUiStore((s) => s.setTaskMode);
  const requestedTeamId = useNewTaskUiStore((s) => s.requestedTeamId);
  const setRequestedTeamId = useNewTaskUiStore((s) => s.setRequestedTeamId);
  const requestedCwd = useNewTaskUiStore((s) => s.requestedCwd);
  const requestedProjectId = useNewTaskUiStore((s) => s.requestedProjectId);
  const requestedDraft = useNewTaskUiStore((s) => s.requestedDraft);
  const requestedAgentId = useNewTaskUiStore((s) => s.requestedAgentId);
  const requestedAttachments = useNewTaskUiStore((s) => s.requestedAttachments);
  const cwdRequestToken = useNewTaskUiStore((s) => s.cwdRequestToken);
  const teamMode = taskMode === "team";
  const workflowMode = false;
  const createAndStartTeam = useWorkflowStore((s) => s.createAndStartTeam);
  const loadWorkflowForConversation = useWorkflowStore((s) => s.loadForConversation);
  const workflowSteps = useWorkflowStore((s) => s.steps);
  const approveGate = useWorkflowStore((s) => s.approveGate);
  const requestGateChanges = useWorkflowStore((s) => s.requestGateChanges);
  const stopWorkflow = useWorkflowStore((s) => s.stop);
  const activeConversationId = useConversationStore((s) => s.activeId);

  const teams = useWorkflowTeamStore((s) => s.teams);
  const teamsLoaded = useWorkflowTeamStore((s) => s.loaded);
  const loadTeams = useWorkflowTeamStore((s) => s.load);
  const pendingTeamPreview = useWorkflowTeamStore((s) => s.pendingTeamPreview);
  const pendingTeamErrors = useWorkflowTeamStore((s) => s.pendingErrors);
  const previewTeam = useWorkflowTeamStore((s) => s.previewTeam);
  const clearTeamPreview = useWorkflowTeamStore((s) => s.clearPreview);
  const delegationTeams = useDelegationTeamStore((s) => s.teams);
  const delegationTeamsLoaded = useDelegationTeamStore((s) => s.loaded);
  const loadDelegationTeams = useDelegationTeamStore((s) => s.load);
  const allTeams = useMemo<AnyTeam[]>(
    () => [...teams, ...delegationTeams],
    [teams, delegationTeams]
  );
  const [selectedTeamId, setSelectedTeamId] = useState<string>("");

  const refreshRuntimes = useCliExecutorStore((s) => s.refreshRuntimes);
  const executorsLoaded = useCliExecutorStore((s) => s.loaded);
  const executorOverrides = useCliExecutorStore((s) => s.overrides);
  const executorRuntimes = useCliExecutorStore((s) => s.runtimes);
  const providers = useProviderStore((s) => s.providers);

  const [draft, setDraft] = useState("");
  const [messageSkillDrafts, setMessageSkillDrafts] = useState<Record<string, SkillSnapshot[]>>({});
  const messageSkills = activeId ? messageSkillDrafts[activeId] ?? [] : [];
  const setMessageSkills = useCallback((selected: SkillSnapshot[]) => {
    if (activeId) setMessageSkillDrafts(current => ({ ...current, [activeId]: selected }));
  }, [activeId]);
  const referenceScope = activeId ?? "new-task";
  const [referenceDrafts, setReferenceDrafts] = useState<Record<string, ConversationReferenceDraft[]>>({});
  const selectedReferences = referenceDrafts[referenceScope] ?? [];
  const setSelectedReferences = useCallback((references: ConversationReferenceDraft[]) => {
    setReferenceDrafts(current => ({ ...current, [referenceScope]: references }));
  }, [referenceScope]);
  const [referencePickerScope, setReferencePickerScope] = useState<string>();
  useEffect(() => setReferencePickerScope(undefined), [referenceScope]);
  const referencePicker = referencePickerScope === referenceScope ? <ConversationReferencePicker
    key={referenceScope} targetId={activeId} selected={selectedReferences} onChange={setSelectedReferences}
    onClose={() => setReferencePickerScope(undefined)} /> : null;
  const [newTaskMessageSkills, setNewTaskMessageSkills] = useState<SkillSnapshot[]>([]);
  const [historyReveal, setHistoryReveal] = useState(INITIAL_VISIBLE_MESSAGES);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [newTaskDraft, setNewTaskDraft] = useState("");
  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([]);
  const [newTaskPendingAttachments, setNewTaskPendingAttachments] = useState<ChatAttachment[]>([]);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [sendLock, setSendLock] = useState(false);
  // Guard both UI and asynchronous/programmatic submission paths.
  const voiceLock = useRef(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const onVoiceActive = useCallback((active: boolean) => {
    voiceLock.current = active;
    setVoiceActive(active);
  }, []);
  const [newTaskSendLock, setNewTaskSendLock] = useState(false);
  const sendInFlightRef = useRef(false);
  const newTaskSendInFlightRef = useRef(false);
  const [selectedMemberId, setSelectedMemberId] = useState("");
  const { checkingAgentIds, checkAgentEntries } = useAgentAvailabilityChecks();
  const initialAgentDetectionStartedRef = useRef(false);
  const memberSelectionTouchedRef = useRef(false);
  const [newTaskMcpServerIds, setNewTaskMcpServerIds] = useState<string[]>([]);
  const [newTaskCwd, setNewTaskCwd] = useState("");
  const [newTaskProjectId, setNewTaskProjectId] = useState<string | undefined>();
  const applyNewTaskWorkspace = useCallback(async (cwd: string) => {
    setNewTaskCwd(cwd);
    const trimmed = cwd.trim();
    if (!trimmed) {
      setNewTaskProjectId(undefined);
      return;
    }
    try {
      const project = await useProjectStore.getState().ensureForCwd(trimmed);
      setNewTaskProjectId(project.id);
    } catch {
      setNewTaskProjectId(undefined);
    }
  }, []);
  const [newTaskWorkspaceMode, setNewTaskWorkspaceMode] =
    useState<TaskWorkspaceMode>("local");
  const [newTaskBranch, setNewTaskBranch] = useState("");
  const [newTaskGitInfo, setNewTaskGitInfo] =
    useState<GitWorkspaceInfo | null>(null);
  const [newTaskGitInfoLoading, setNewTaskGitInfoLoading] = useState(false);
  const [newTaskConfigOptions, setNewTaskConfigOptions] = useState<
    SessionConfigOption[]
  >([]);
  const [newTaskConfigOptionOverrides, setNewTaskConfigOptionOverrides] =
    useState<Record<string, string>>({});
  const [newTaskConfigLoading, setNewTaskConfigLoading] = useState(false);
  const [activeConversationConfigOptions, setActiveConversationConfigOptions] =
    useState<SessionConfigOption[] | null>(null);
  const newTaskConfigProbeGenerationRef = useRef(0);
  const [permissionMode, setPermissionMode] = useState<"auto" | "ask">("auto");
  const [preflightMsg, setPreflightMsg] = useState<string | null>(null);
  const [contextReferencesByConversation, setContextReferencesByConversation] =
    useState<Record<string, ConversationContextReference[]>>({});
  const contextReferences = useMemo(
    () => activeId ? contextReferencesByConversation[activeId] ?? [] : [],
    [activeId, contextReferencesByConversation]
  );
  const contextReferenceVersionsRef = useRef(new Map<string, number>());
  const updateContextReferences = useCallback((
    id: string,
    references: ConversationContextReference[]
  ) => {
    contextReferenceVersionsRef.current.set(
      id,
      (contextReferenceVersionsRef.current.get(id) ?? 0) + 1
    );
    setContextReferencesByConversation((current) => ({
      ...current,
      [id]: references
    }));
  }, []);
  const [submitPreview, setSubmitPreview] = useState<{
    conversationId: string;
    prompt: string;
    attachments: ChatAttachment[];
    createdAt: string;
    userMessageId: string;
    assistantMessageId: string;
    skillSnapshot?: SkillSnapshot[];
  } | null>(null);
  const [pendingWorkflowAction, setPendingWorkflowAction] = useState<{
    runId: string;
    phaseId: string;
    type: "request_changes";
  } | null>(null);
  const [approvedWorkflowGate, setApprovedWorkflowGate] = useState<{
    runId: string;
    phaseId: string;
  } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const chatTextareaRef = useRef<HTMLTextAreaElement>(null);
  const voicePreviewRef = useRef<HTMLDivElement>(null);
  const focusComposer = useCallback(() => {
    const activeEl = document.activeElement;
    const isTypingElsewhere =
      activeEl &&
      activeEl !== chatTextareaRef.current &&
      activeEl !== document.body &&
      (activeEl.tagName === "INPUT" ||
        activeEl.tagName === "TEXTAREA" ||
        activeEl.tagName === "SELECT" ||
        (activeEl as HTMLElement).isContentEditable);
    if (!isTypingElsewhere) {
      chatTextareaRef.current?.focus();
    }
  }, []);
  const pendingAttachmentsRef = useRef(pendingAttachments);
  const draftRef = useRef(draft);
  const conversationDraftsRef = useRef(new Map<string, string>());
  const conversationAttachmentsRef = useRef(new Map<string, ChatAttachment[]>());
  const previousConversationIdRef = useRef(activeId);
  const newTaskPendingAttachmentsRef = useRef(newTaskPendingAttachments);
  const attachmentImportGenerationRef = useRef(0);
  const isNearBottomRef = useRef(true);
  const snapTargetRef = useRef<number | null>(null);
  const emptyStateVisibleRef = useRef(false);
  const pinToBottom = useCallback((el: HTMLDivElement) => {
    // When the custom empty state is showing there is no history to pin to:
    // keep the scroll origin at the top so the block isn't clipped upward.
    if (emptyStateVisibleRef.current) {
      snapTargetRef.current = 0;
      el.scrollTop = 0;
      return;
    }
    snapTargetRef.current = el.scrollHeight - el.clientHeight;
    el.scrollTop = el.scrollHeight;
  }, []);
  const conv = conversations.find((c) => c.id === activeId);
  const chatFontSize = useSettingsStore((s) => variant === "mini" ? undefined : s.chatFontSize);
  useAutoResizeTextarea(chatTextareaRef, draft, `${conv?.id ?? ""}:${variant}:${chatFontSize}`);

  const conversationMcpServerIds = useMemo(() => {
    const metadata = conv?.metadata;
    if (metadata && Array.isArray(metadata.mcpServerIds)) {
      return (metadata.mcpServerIds as unknown[]).filter(
        (id): id is string => typeof id === "string"
      );
    }
    return [];
  }, [conv?.metadata]);

  const setConversationMcpServerIds = useConversationStore(
    (s) => s.setConversationMcpServerIds
  );

  const handleMcpServerIdsChange = useCallback(
    async (ids: string[]) => {
      if (!conv?.id) return;
      try {
        await setConversationMcpServerIds(conv.id, ids);
      } catch {
        notify(t("mcp.saveSelectionFailed"));
      }
    },
    [conv?.id, setConversationMcpServerIds, notify, t]
  );

  useEffect(() => {
    let active = true;
    if (!activeId) return;
    const version = contextReferenceVersionsRef.current.get(activeId) ?? 0;
    const isCurrent = () =>
      active && (contextReferenceVersionsRef.current.get(activeId) ?? 0) === version;
    void cliClient
      .listConversationContextReferences(activeId)
      .then((references) => {
        if (!isCurrent()) return;
        setContextReferencesByConversation((current) => {
          // An attach response may already identify a message still being saved.
          // Keep that pending binding until the persisted history can resolve it.
          const previous = new Map(
            (current[activeId] ?? []).map((reference) => [reference.id, reference])
          );
          return {
            ...current,
            [activeId]: references.map((reference) => {
              const targetMessageId = reference.targetMessageId ??
                previous.get(reference.id)?.targetMessageId;
              return targetMessageId ? { ...reference, targetMessageId } : reference;
            })
          };
        });
      })
      .catch(() => {
        // Keep cached refs if this read fails; a successful attach may already
        // have supplied everything needed to render the current conversation.
      });
    return () => {
      active = false;
    };
  }, [activeId, messages.length]);
  const activeRun = useWorkflowStore((s) => s.activeRun);
  const workflowFollowupAgent =
    activeRun && activeRun.conversationId === conv?.id
      ? workflowFollowupAgentId(activeRun)
      : undefined;
  const member = conv
    ? members.find((m) => m.id === (workflowFollowupAgent ?? conv.agentId))
    : undefined;
  const membersById = useMemo(
    () => new Map(members.map((entry) => [entry.id, entry])),
    [members]
  );
  const membersByName = useMemo(
    () => new Map(members.map((entry) => [entry.name, entry])),
    [members]
  );
  const agentAvailability = useMemo(
    () => buildAgentAvailabilityGroups(members, executorRuntimes),
    [executorRuntimes, members]
  );
  const availableAgentIds = useMemo(
    () => new Set(agentAvailability.available.map((entry) => entry.member.id)),
    [agentAvailability.available]
  );
  const agentDisplayName = displayAgentName(member?.name ?? conv?.agentName, member?.cli.adapter ?? conv?.adapter);
  const hasRunningMessage = useMemo(
    () =>
      messages.some(
        (message) =>
          message.role === "assistant" &&
          (message.status === "running" || message.status === "starting")
      ),
    [messages]
  );
  const running =
    live?.status === "running" ||
    live?.status === "starting" ||
    hasRunningMessage;
  const sending =
    running ||
    (submitPreview !== null && submitPreview.conversationId === conv?.id);
  const queueSupported = Boolean(conv && supportsMessageQueue(conv) &&
    messageQueue?.supported !== false && activeRun?.conversationId !== conv.id &&
    !pendingWorkflowAction && cliClient.isMessageQueueAvailable());
  const queueSend = queueSupported && Boolean(sending || messageQueue?.entries.length || messageQueue?.busy || (conv && queueSubmissionRef.current.has(conv.id)));
  const prevSendingRef = useRef(sending);
  useEffect(() => {
    if (prevSendingRef.current && !sending) {
      focusComposer();
    }
    prevSendingRef.current = sending;
  }, [sending, focusComposer]);
  const isGuide =
    member?.profile === "guide" ||
    conv?.agentId === ONBOARDING_GUIDE_AGENT_ID ||
    member?.id === ONBOARDING_GUIDE_AGENT_ID;
  const starterPrompts = isGuide
    ? [
        t("onboarding.starter.tour"),
        t("onboarding.starter.installAgent"),
        t("onboarding.starter.freebie"),
        t("onboarding.starter.tryCoding")
      ]
    : [
        t("chat.starter.one"),
        t("chat.starter.two"),
        t("chat.starter.three")
      ];

  const [setupCardExpanded, setSetupCardExpanded] = useState(false);

  // Guide sessions may install agents from chat via bash, so the setup card
  // must re-detect after each completed turn to reflect what the assistant
  // actually installed (otherwise it keeps showing stale "not installed").
  const [guideTurnCount, setGuideTurnCount] = useState(0);
  const prevGuideSendingRef = useRef(sending);
  useEffect(() => {
    if (!isGuide) {
      prevGuideSendingRef.current = sending;
      return;
    }
    if (prevGuideSendingRef.current && !sending) {
      setGuideTurnCount((count) => count + 1);
      // A completed guide turn may have installed agents via bash. Settle any
      // pending hand-off through FreeBuddy's own check pipeline so the CLI
      // agent list shows verified state, not the assistant's claim.
      void useGuideInstallStore
        .getState()
        .settleGuideTurn(useConversationStore.getState().activeId);
    }
    prevGuideSendingRef.current = sending;
  }, [isGuide, sending]);

  const handleAskGuide = useCallback(
    (prompt: string) => {
      if (activeId) {
        setSetupCardExpanded(true);
        void sendMessage({
          conversationId: activeId,
          prompt
        });
      } else {
        setDraft(prompt);
        setTimeout(() => {
          chatTextareaRef.current?.focus();
        }, 50);
      }
    },
    [activeId, sendMessage]
  );

  const sessionMeta = useMemo(() => {
    if (!conv) {
      return {
        commands: [],
        configOptions: [] as ConfigOptionItem[]
      };
    }
    return mergeSessionMetaItems(
      messages
        .filter((message) => message.role === "assistant")
        .flatMap((message) => {
          try {
            const items = parseStoredStreamItems(message.content, message.id);
            return Array.isArray(items) ? items : [];
          } catch {
            return [];
          }
        }),
      live?.items
    );
  }, [conv, live?.items, messages]);
  const sessionConfigOptions = sessionMeta.configOptions;

  // Persist the thought_level candidates an agent reports for each model while
  // a real conversation runs. The new-task picker probes with the agent's
  // default model, so model-dependent candidates (e.g. [high, max] on glm-5.2
  // vs [none, high] on the default) are missing there until this backfills
  // them — without spawning an extra probe per model.
  useEffect(() => {
    const agentId = conv?.agentId;
    if (!agentId) return;
    const modelOption = sessionConfigOptions.find(
      (option) => option.id === "model" || option.category === "model"
    );
    const thoughtOption = sessionConfigOptions.find(
      (option) =>
        option.category === "thought_level" || option.id === "thought_level"
    );
    const modelId = modelOption?.currentValue;
    const values = thoughtOption?.values;
    if (!modelId || !values || values.length === 0) return;
    void cliClient
      .setSetting(
        `seen-thought-level:${agentId}:${modelId}`,
        JSON.stringify(values)
      )
      .catch(() => {});
  }, [conv?.agentId, sessionConfigOptions]);

  useEffect(() => {
    if (!running || !conv?.id) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      const isEscape = event.key === "Escape";
      const isCtrlC =
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "c";

      if (!isEscape && !isCtrlC) return;

      // Do not interrupt if an overlay, modal, menu, or lightbox is open
      const hasOverlay = [
        ...document.querySelectorAll(
          '[role="dialog"], [role="menu"], .modal, .modal-backdrop, .image-lightbox'
        )
      ].some(
        (element) =>
          element.getClientRects().length > 0 &&
          getComputedStyle(element).visibility !== "hidden"
      );
      if (hasOverlay) return;

      // Do not hijack typing in other inputs outside this chat view
      const target = event.target as HTMLElement | null;
      if (
        target &&
        target.tagName === "INPUT" &&
        target !== chatTextareaRef.current
      ) {
        return;
      }

      // For Ctrl+C, only stop if no text is selected (to preserve normal copy)
      if (isCtrlC) {
        const hasSelection = Boolean(
          window.getSelection()?.toString() ||
            (document.activeElement instanceof HTMLInputElement &&
              document.activeElement.selectionStart !==
                document.activeElement.selectionEnd) ||
            (document.activeElement instanceof HTMLTextAreaElement &&
              document.activeElement.selectionStart !==
                document.activeElement.selectionEnd)
        );
        if (hasSelection) return;
      }

      event.preventDefault();
      void stopActive(conv.id);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [running, conv?.id, stopActive]);

  const projects = useProjectStore((s) => s.projects);
  const conversationProject = useMemo(() => {
    if (!conv?.projectId) return undefined;
    return projects.find((entry) => entry.id === conv.projectId);
  }, [conv?.projectId, projects]);
  const conversationMentionRoots = useMemo(() => {
    if (!conversationProject?.folders?.length) return undefined;
    const folders = conversationProject.folders
      .map((folder) => folder.trim())
      .filter(Boolean);
    return folders.length > 0 ? folders : undefined;
  }, [conversationProject]);
  const composerGitInfo = useComposerGitInfo(conv?.cwd, `${conv?.id}:${running}`);
  useEffect(() => {
    setHistoryReveal(INITIAL_VISIBLE_MESSAGES);
    setLoadingEarlier(false);
  }, [conv?.id]);
  const newTaskMentionRoots = useMemo(() => {
    if (!newTaskProjectId) return undefined;
    const project = projects.find((entry) => entry.id === newTaskProjectId);
    if (!project?.folders?.length) return undefined;
    const folders = project.folders.map((folder) => folder.trim()).filter(Boolean);
    return folders.length > 0 ? folders : undefined;
  }, [newTaskProjectId, projects]);
  const chatFileMentions = useWorkspaceFileMentions({
    value: draft,
    cwd: conv?.cwd,
    roots: conversationMentionRoots,
    onChange: setDraft,
    textareaRef: chatTextareaRef
  });
  const messageSkillsDisabled = Boolean((sending && !queueSupported) || sendLock || pendingWorkflowAction ||
    conv?.kind === "workflow" || conv?.kind === "delegation");
  const referenceTags = <ConversationReferenceTags references={selectedReferences} disabled={sendLock || newTaskSendLock || (sending && !queueSupported) || Boolean(pendingWorkflowAction)}
    onRemove={id => {
      setSelectedReferences(selectedReferences.filter(reference => reference.id !== id));
      window.requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".chat-composer textarea, .new-task-composer textarea")?.focus());
    }} />;
  const skillCommands = useSkillCommands({
    draft, onDraft: setDraft, skills, selected: messageSkills, onSelected: setMessageSkills,
    textareaRef: chatTextareaRef, scopeKey: activeId, disabled: messageSkillsDisabled
  });
  const workflowPlan = useMemo<WorkflowPlan | null>(() => {
    if (!activeRun || activeRun.conversationId !== conv?.id) return null;
    try {
      return JSON.parse(activeRun.planJson) as WorkflowPlan;
    } catch {
      return null;
    }
  }, [activeRun, conv?.id]);

  const gatingPhaseId = useMemo(() => {
    if (!workflowPlan) return undefined;
    return pendingManualGatePhaseId(
      workflowPlan.phases,
      workflowSteps.map((s) => ({ stepId: s.stepId, status: s.status }))
    );
  }, [workflowPlan, workflowSteps]);

  const gatingPhase = workflowPlan?.phases.find(
    (phase) => phase.id === gatingPhaseId
  );
  const workflowGateApprovedLocally =
    approvedWorkflowGate !== null &&
    approvedWorkflowGate.runId === activeRun?.id &&
    approvedWorkflowGate.phaseId === gatingPhaseId;
  const workflowGateIsActionable =
    activeRun?.status === "running" ||
    activeRun?.status === "paused" ||
    activeRun?.status === "blocked" ||
    activeRun?.status === "pending_approval";

  useEffect(() => {
    if (!approvedWorkflowGate) return;
    if (
      activeRun?.id !== approvedWorkflowGate.runId ||
      gatingPhaseId !== approvedWorkflowGate.phaseId
    ) {
      setApprovedWorkflowGate(null);
    }
  }, [activeRun?.id, approvedWorkflowGate, gatingPhaseId]);

  const currentUser = useConversationStore((s) => s.currentUser);
  const previewMessages = useMemo<ConversationMessage[]>(() => {
    if (!conv || submitPreview?.conversationId !== conv.id) return [];
    const existing = new Set(messages.map((m) => m.id));
    const previewMember = member;
    const preview: ConversationMessage[] = [
      {
        id: submitPreview.userMessageId,
        conversationId: conv.id,
        role: "user",
        status: "sent",
        content: submitPreview.prompt,
        attachments: submitPreview.attachments,
        skillSnapshot: submitPreview.skillSnapshot,
        authorUsername: currentUser?.username ?? null,
        createdAt: submitPreview.createdAt,
        updatedAt: submitPreview.createdAt
      },
      {
        id: submitPreview.assistantMessageId,
        conversationId: conv.id,
        role: "assistant",
        status: "running",
        content: "[]",
        agentId: previewMember?.id ?? conv.agentId,
        agentName: previewMember?.name ?? conv.agentName,
        adapter: previewMember?.cli.adapter ?? conv.adapter,
        createdAt: submitPreview.createdAt,
        updatedAt: submitPreview.createdAt
      }
    ];
    // Once the real (same-id) message is in the store, drop the preview copy so
    // the same React element (stable key) takes over without a remount/flash.
    return preview.filter((m) => !existing.has(m.id));
  }, [conv, submitPreview, messages, member, currentUser?.username]);

  const displayMessages = useMemo<ConversationMessage[]>(() => {
    const current = [...messages, ...previewMessages];
    if (!live) return current;
    const liveContent = JSON.stringify(live.items);
    return current.map((message) =>
      message.id === live.messageId
        ? {
            ...message,
            status: live.status,
            content: liveContent
          }
        : message
    );
  }, [messages, previewMessages, live]);
  const historyWindow = useMemo(
    () => visibleConversationSlice(displayMessages, historyReveal),
    [displayMessages, historyReveal]
  );
  const renderedMessages = historyWindow.items;
  emptyStateVisibleRef.current =
    renderedMessages.length === 0 && variant === "mini" && emptyState != null;
  const hiddenHistoryCount = historyWindow.hiddenCount;
  const shareReferencesByMessageId = useMemo(
    () => assignShareReferencesToMessages(displayMessages, contextReferences),
    [displayMessages, contextReferences]
  );

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    // Scroll events fired by our own snap-to-bottom must not unpin the view:
    // content can grow asynchronously below the snap point before the event
    // is dispatched, which would otherwise leave the user stranded mid-history.
    if (
      snapTargetRef.current !== null &&
      el.scrollTop === snapTargetRef.current
    ) {
      isNearBottomRef.current = true;
      return;
    }
    snapTargetRef.current = null;
    const offset = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = offset < 120;
  };

  useEffect(() => {
    if (activeId || taskMode !== "normal" || !executorsLoaded) return;
    const entries = initialAgentDetectionStartedRef.current
      ? agentEntriesNeedingRefresh(agentAvailability)
      : agentEntriesNeedingDetection(agentAvailability);
    initialAgentDetectionStartedRef.current = true;
    void checkAgentEntries(entries);
  }, [
    activeId,
    agentAvailability,
    checkAgentEntries,
    executorsLoaded,
    taskMode
  ]);

  useEffect(() => {
    if (activeId || taskMode !== "normal" || memberSelectionTouchedRef.current) {
      return;
    }
    const preferred = preferredAvailableAgentId(agentAvailability, preferredAgentId);
    if (preferred !== selectedMemberId) {
      setSelectedMemberId(preferred);
      const preferredMember = members.find((entry) => entry.id === preferred);
      if (preferredMember?.cli.approvalMode) {
        setPermissionMode(preferredMember.cli.approvalMode);
      }
    }
  }, [
    activeId,
    agentAvailability.available,
    members,
    preferredAgentId,
    selectedMemberId,
    taskMode
  ]);

  useEffect(() => {
    if (activeId) memberSelectionTouchedRef.current = false;
  }, [activeId]);

  useEffect(() => {
    if (!skillsLoaded) void loadSkills();
  }, [loadSkills, skillsLoaded]);

  useEffect(() => {
    if (teamMode) setNewTaskMessageSkills([]);
  }, [teamMode]);

  useEffect(() => {
    const generation = ++newTaskConfigProbeGenerationRef.current;
    setNewTaskConfigOptions([]);
    setNewTaskConfigOptionOverrides({});
    setNewTaskConfigLoading(false);
    if (activeId || taskMode !== "normal" || !executorsLoaded) return;

    const selectedMember = members.find(
      (entry) => entry.id === selectedMemberId
    );
    if (
      !selectedMember ||
      !availableAgentIds.has(selectedMember.id) ||
      !cliClient.isAvailable()
    ) {
      return;
    }

    const timer = window.setTimeout(() => {
      const resolved = useCliExecutorStore
        .getState()
        .resolve(selectedMember.cli.adapter);
      const probeInput = {
        agentId: selectedMember.id,
        adapter: selectedMember.cli.adapter,
        binary: selectedMember.cli.binary || resolved?.binary,
        extraArgs: [
          ...(resolved?.extraArgs ?? []),
          ...(selectedMember.cli.extraArgs ?? [])
        ],
        env: { ...(resolved?.env ?? {}), ...(selectedMember.cli.env ?? {}) },
        cwd: newTaskCwd.trim() || undefined
      };
      setNewTaskConfigLoading(true);
      void (async () => {
        const restoreLastOverrides = async (opts: SessionConfigOption[]) => {
          if (opts.length === 0) return;
          try {
            const raw = await cliClient.getSetting(
              `last-session-config:${selectedMember.id}`
            );
            if (newTaskConfigProbeGenerationRef.current !== generation) return;
            if (!raw) return;
            const stored = JSON.parse(raw) as Record<string, string>;
            // The probe ran with the agent's default model, so model-dependent
            // candidates (e.g. thought_level [high, max] on glm-5.2 vs
            // [none, high] on the default) are wrong until we substitute the
            // values seen for the remembered model in a real conversation.
            let effective = opts;
            if (stored.provider) {
              try {
                const providerCached =
                  await cliClient.getCachedSessionConfigOptions({
                    ...probeInput,
                    configOptionOverrides: { provider: stored.provider }
                  });
                if (
                  newTaskConfigProbeGenerationRef.current === generation &&
                  providerCached.length > 0
                ) {
                  effective = providerCached;
                  setNewTaskConfigOptions(providerCached);
                }
              } catch {
                /* ignore: provider cache lookup is best-effort */
              }
            }
            if (stored.model) {
              try {
                const seenRaw = await cliClient.getSetting(
                  `seen-thought-level:${selectedMember.id}:${stored.model}`
                );
                if (newTaskConfigProbeGenerationRef.current !== generation) return;
                if (seenRaw) {
                  const seen = JSON.parse(seenRaw) as {
                    id: string;
                    name?: string;
                  }[];
                  if (Array.isArray(seen) && seen.length > 0) {
                    effective = opts.map((option) =>
                      option.category === "thought_level" ||
                      option.id === "thought_level"
                        ? { ...option, values: seen }
                        : option
                    );
                    setNewTaskConfigOptions(effective);
                  }
                }
              } catch {
                /* ignore: seen-values lookup is best-effort */
              }
            }
            const restored = pruneConfigOptionOverrides(stored, effective);
            if (Object.keys(restored).length > 0) {
              setNewTaskConfigOptionOverrides(restored);
            }
          } catch {
            /* ignore: best-effort restore */
          }
        };
        let hasCachedOptions = false;
        try {
          const cached = await cliClient.getCachedSessionConfigOptions(probeInput);
          if (newTaskConfigProbeGenerationRef.current !== generation) return;
          if (cached.length > 0) {
            hasCachedOptions = true;
            setNewTaskConfigOptions(cached);
            setNewTaskConfigLoading(false);
            void restoreLastOverrides(cached);
          }

          const fresh = await cliClient.inspectSessionConfigOptions(probeInput);
          if (newTaskConfigProbeGenerationRef.current !== generation) return;
          if (fresh.length > 0) {
            setNewTaskConfigOptions(fresh);
            void restoreLastOverrides(fresh);
          }
        } catch {
          if (
            newTaskConfigProbeGenerationRef.current === generation &&
            !hasCachedOptions
          ) {
            setNewTaskConfigOptions([]);
          }
        } finally {
          if (newTaskConfigProbeGenerationRef.current !== generation) return;
          setNewTaskConfigLoading(false);
        }
      })();
    }, 150);

    return () => window.clearTimeout(timer);
  }, [
    activeId,
    taskMode,
    executorsLoaded,
    executorOverrides,
    availableAgentIds,
    members,
    selectedMemberId,
    providers
  ]);

  useLayoutEffect(() => {
    isNearBottomRef.current = true;
    const el = scrollRef.current;
    if (el) pinToBottom(el);
  }, [activeId, pinToBottom]);

  // Keep active conversation composer options in sync when providers or agent config changes
  useEffect(() => {
    if (!activeId || !conv?.agentId) {
      setActiveConversationConfigOptions(null);
      return;
    }
    const member = members.find((entry) => entry.id === conv.agentId);
    if (!member) return;
    let cancelled = false;

    void (async () => {
      try {
        const resolved = useCliExecutorStore.getState().resolve(member.cli.adapter);
        const probeInput = {
          agentId: member.id,
          adapter: member.cli.adapter,
          binary: member.cli.binary || resolved?.binary,
          extraArgs: [
            ...(resolved?.extraArgs ?? []),
            ...(member.cli.extraArgs ?? [])
          ],
          env: {
            ...(resolved?.env ?? {}),
            ...(member.cli.env ?? {})
          },
          cwd: conv.cwd || undefined,
          configOptionOverrides: conv.configOptionOverrides
        };

        const cached = await cliClient.getCachedSessionConfigOptions(probeInput);
        if (!cancelled && cached.length > 0) {
          setActiveConversationConfigOptions(cached);
        }

        const fresh = await cliClient.inspectSessionConfigOptions(probeInput);
        if (!cancelled && fresh.length > 0) {
          setActiveConversationConfigOptions(fresh);
        }
      } catch {
        // ignore best-effort probe failure
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeId,
    conv?.agentId,
    conv?.cwd,
    conv?.configOptionOverrides,
    providers,
    executorOverrides,
    members
  ]);

  useEffect(() => {
    if (activeId) void loadWorkflowForConversation(activeId);
  }, [activeId, loadWorkflowForConversation]);

  useEffect(() => {
    clearTeamPreview();
  }, [activeConversationId, clearTeamPreview]);

  useEffect(() => {
    if (!teamsLoaded) void loadTeams();
  }, [teamsLoaded, loadTeams]);

  useEffect(() => {
    if (!delegationTeamsLoaded) void loadDelegationTeams();
  }, [delegationTeamsLoaded, loadDelegationTeams]);

  useEffect(() => {
    if (!selectedTeamId && allTeams.length > 0) {
      const firstEnabled = allTeams.find((t) => t.enabled);
      if (firstEnabled) setSelectedTeamId(firstEnabled.id);
    }
  }, [allTeams, selectedTeamId]);

  useEffect(() => {
    if (
      requestedTeamId &&
      requestedTeamId !== selectedTeamId &&
      allTeams.some((team) => team.id === requestedTeamId && team.enabled)
    ) {
      setSelectedTeamId(requestedTeamId);
    }
  }, [requestedTeamId, selectedTeamId, allTeams]);

  useEffect(() => {
    if (activeId) return;
    if (cwdRequestToken === 0) return;
    setNewTaskDraft(requestedDraft ?? "");
    setNewTaskMessageSkills([]);
    if (requestedAttachments !== undefined) {
      setNewTaskPendingAttachments(requestedAttachments);
    }
    if (requestedProjectId) {
      setNewTaskCwd(requestedCwd ?? "");
      setNewTaskProjectId(requestedProjectId);
      return;
    }
    void applyNewTaskWorkspace(requestedCwd ?? "");
  }, [
    activeId,
    applyNewTaskWorkspace,
    cwdRequestToken,
    requestedAttachments,
    requestedCwd,
    requestedDraft,
    requestedProjectId
  ]);

  // Preselect an agent requested by another page (e.g. right after a freebie
  // import). Applied once per request token, retrying until the member exists.
  const appliedAgentRequestTokenRef = useRef(0);
  useEffect(() => {
    if (activeId || cwdRequestToken === 0 || !requestedAgentId) return;
    if (appliedAgentRequestTokenRef.current === cwdRequestToken) return;
    const member = members.find((entry) => entry.id === requestedAgentId);
    if (!member) return;
    appliedAgentRequestTokenRef.current = cwdRequestToken;
    memberSelectionTouchedRef.current = true;
    setSelectedMemberId(requestedAgentId);
    if (member.cli.approvalMode) setPermissionMode(member.cli.approvalMode);
  }, [activeId, cwdRequestToken, members, requestedAgentId]);

  useEffect(() => {
    let cancelled = false;
    const cwd = newTaskCwd.trim();
    setNewTaskWorkspaceMode("local");
    setNewTaskBranch("");
    setNewTaskGitInfo(null);
    setNewTaskGitInfoLoading(false);
    if (
      activeId ||
      !cwd ||
      typeof window === "undefined"
    ) {
      return () => {
        cancelled = true;
      };
    }

    setNewTaskGitInfoLoading(true);
    void cliClient
      .inspectTaskWorkspace(cwd)
      .then((info) => {
        if (cancelled) return;
        setNewTaskGitInfo(info);
        setNewTaskBranch(info.currentBranch || info.branches[0] || "");
      })
      .catch(() => {
        if (!cancelled) {
          setNewTaskGitInfo({ isGitRepository: false, branches: [] });
        }
      })
      .finally(() => {
        if (!cancelled) setNewTaskGitInfoLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeId, newTaskCwd]);

  useEffect(() => {
    const resolved = conv?.approvalMode ?? member?.cli.approvalMode;
    if (resolved) {
      setPermissionMode(resolved);
    }
  }, [activeId, conv?.approvalMode, member?.cli.approvalMode]);

  // Keep the view pinned while content grows without a messages/live change:
  // streamed chunks inside the last message, lazily-rendered blocks, workflow
  // step panels and media can all increase scrollHeight after the last snap.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const seen = new WeakSet<Element>();
    const preview = voicePreviewRef.current;
    const textarea = chatTextareaRef.current;
    const syncComposerExtraHeight = () => {
      if (!textarea || variant === "mini") {
        el.style.setProperty("--composer-extra-height", "0px");
        return;
      }
      const minHeight = Number.parseFloat(window.getComputedStyle(textarea).minHeight) || 0;
      const extra = Math.max(0, Math.ceil(textarea.offsetHeight - minHeight));
      el.style.setProperty("--composer-extra-height", `${extra}px`);
    };
    const resizeObserver = new ResizeObserver(entries => {
      // The desktop composer floats over the thread. Leave room for its
      // preview without moving users who are reading older messages.
      if (preview && entries.some(entry => entry.target === preview)) {
        el.style.setProperty("--voice-preview-height", `${preview.offsetHeight}px`);
      }
      if (textarea && entries.some(entry => entry.target === textarea)) {
        syncComposerExtraHeight();
      }
      if (isNearBottomRef.current) pinToBottom(el);
    });
    syncComposerExtraHeight();
    if (preview) resizeObserver.observe(preview);
    if (textarea) resizeObserver.observe(textarea);
    const observeChildren = () => {
      for (const child of el.children) {
        if (!seen.has(child)) {
          seen.add(child);
          resizeObserver.observe(child);
        }
      }
    };
    const mutationObserver = new MutationObserver(() => {
      observeChildren();
      if (isNearBottomRef.current) pinToBottom(el);
    });
    mutationObserver.observe(el, { childList: true });
    observeChildren();
    return () => {
      mutationObserver.disconnect();
      resizeObserver.disconnect();
    };
  }, [activeId, conv?.id, variant, pinToBottom]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && isNearBottomRef.current) {
      pinToBottom(el);
    }
  }, [
    messages,
    live,
    submitPreview,
    chatFontSize,
    scheduledSend?.createdAt,
    gatingPhaseId
  ]);

  useLayoutEffect(() => {
    if (!messageFocus || messageFocus.conversationId !== activeId) return;
    const index = displayMessages.findIndex((message) => message.id === messageFocus.messageId);
    if (index < 0) return;
    const reveal = displayMessages.length - index;
    if (reveal > historyReveal) { setHistoryReveal(reveal); return; }
    const target = scrollRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageFocus.messageId)}"]`);
    if (!target) return;
    isNearBottomRef.current = false;
    snapTargetRef.current = null;
    target.scrollIntoView({ block: "center", behavior: "instant" });
    target.focus({ preventScroll: true });
    target.classList.remove("is-jump-highlighted");
    void target.offsetWidth;
    target.classList.add("is-jump-highlighted");
    const clearHighlight = () => target.classList.remove("is-jump-highlighted");
    target.addEventListener("animationend", clearHighlight, { once: true });
    window.setTimeout(clearHighlight, 1800);
    onMessageFocused?.();
  }, [messageFocus, activeId, displayMessages, historyReveal, onMessageFocused]);

  useEffect(() => {
    if (!pendingWorkflowAction) return;
    if (
      activeRun?.id !== pendingWorkflowAction.runId ||
      gatingPhaseId !== pendingWorkflowAction.phaseId
    ) {
      setPendingWorkflowAction(null);
    }
  }, [activeRun?.id, gatingPhaseId, pendingWorkflowAction]);

  useEffect(() => {
    const previousId = previousConversationIdRef.current;
    if (previousId === activeId) return;

    if (previousId) {
      conversationDraftsRef.current.set(previousId, draftRef.current);
      conversationAttachmentsRef.current.set(
        previousId,
        pendingAttachmentsRef.current
      );
    }

    setDraft(activeId ? conversationDraftsRef.current.get(activeId) ?? "" : "");
    setPendingAttachments(
      activeId
        ? conversationAttachmentsRef.current.get(activeId) ?? []
        : []
    );
    previousConversationIdRef.current = activeId;
    if (activeId) {
      const timer = window.setTimeout(focusComposer, 50);
      return () => window.clearTimeout(timer);
    }
  }, [activeId, focusComposer]);

  const formatMergeWarnings = (
    warnings: ReturnType<typeof mergePendingAttachments>["warnings"]
  ) =>
    warnings.map((warning) => {
      if (warning.code === "attachmentLimit") {
        return t("errors.attachmentLimit", { count: MAX_ATTACHMENTS_PER_MESSAGE });
      }
      const name = warning.name ?? "";
      return warning.code === "attachmentTooLarge"
        ? t("errors.attachmentTooLarge", { name })
        : t("errors.attachmentType", { name });
    });

  const applyAttachmentCandidates = (
    target: "chat" | "new",
    selected: Awaited<ReturnType<typeof cliClient.selectAttachments>>,
    extraWarnings: string[] = []
  ) => {
    const setter =
      target === "chat" ? setPendingAttachments : setNewTaskPendingAttachments;

    setter((current) => {
      const { attachments, warnings } = mergePendingAttachments(current, selected);
      const acceptedPaths = new Set(attachments.map((attachment) => attachment.path));
      for (const candidate of selected) {
        if (
          shouldDiscardCreatedManagedCandidate(candidate) &&
          !acceptedPaths.has(candidate.path)
        ) {
          void cliClient.discardManagedAttachmentIfUnreferenced(candidate.path);
        }
      }
      setPreflightMsg([...extraWarnings, ...formatMergeWarnings(warnings)][0] ?? null);
      return attachments;
    });
  };

  const attachmentRejectionWarnings = (rejections: AttachmentPrepareRejection[]) =>
    rejections.map((rejection) =>
      rejection.reason === "file_too_large"
        ? t("errors.attachmentTooLarge", { name: rejection.name })
        : t("errors.attachmentType", { name: rejection.name })
    );

  const discardRejectedManagedCandidates = (
    selected: Awaited<ReturnType<typeof cliClient.selectAttachments>>
  ) => {
    for (const candidate of selected) {
      if (shouldDiscardCreatedManagedCandidate(candidate)) {
        void cliClient.discardManagedAttachmentIfUnreferenced(candidate.path);
      }
    }
  };

  const discardAttachmentIfManaged = (attachment: ChatAttachment | undefined) => {
    if (attachment?.managed && attachment.created) {
      void cliClient.discardManagedAttachmentIfUnreferenced(attachment.path);
    }
  };

  const cleanupPendingManagedIfUnreferenced = () => {
    if (!cliClient.isAvailable()) return;
    const paths = Array.from(new Set([
      ...pendingAttachmentsRef.current,
      ...newTaskPendingAttachmentsRef.current,
      ...Array.from(conversationAttachmentsRef.current.values()).flat()
    ]
      .filter(
        (attachment) =>
          attachment.managed &&
          attachment.created &&
          !isManagedAttachmentPathProtected(attachment.path)
      )
      .map((attachment) => attachment.path)));
    if (paths.length > 0) {
      cliClient.discardManagedAttachments(paths);
    }
  };

  const canImportAttachments = (target: "chat" | "new") => {
    if (attachmentBusy) return false;
    if (target === "chat") {
      if ((sending && !queueSupported) || sendLock || sendInFlightRef.current) return false;
    } else if (newTaskSendLock || newTaskSendInFlightRef.current) {
      return false;
    }
    const current =
      target === "chat" ? pendingAttachments : newTaskPendingAttachments;
    return current.length < MAX_ATTACHMENTS_PER_MESSAGE;
  };

  const isImportBlockedBySendLock = (target: "chat" | "new") =>
    target === "chat"
      ? sendLock || sendInFlightRef.current
      : newTaskSendLock || newTaskSendInFlightRef.current;

  const handleImportAttachments = async (target: "chat" | "new", files: File[]) => {
    if (files.length === 0 || !canImportAttachments(target)) return;
    if (!cliClient.isAvailable()) {
      setPreflightMsg(t("errors.attachmentDesktopOnly"));
      return;
    }

    const currentAttachments =
      target === "chat"
        ? pendingAttachmentsRef.current
        : newTaskPendingAttachmentsRef.current;
    const remaining = MAX_ATTACHMENTS_PER_MESSAGE - currentAttachments.length;
    if (remaining <= 0) return;

    const existingPaths = currentAttachments.map((attachment) => attachment.path);

    const importGeneration = ++attachmentImportGenerationRef.current;

    setAttachmentBusy(true);
    try {
      const { candidates, rejections, overflow } = await cliClient.prepareAttachmentFiles(
        files,
        remaining,
        existingPaths
      );
      const rejectionWarnings = [
        ...(overflow
          ? [t("errors.attachmentLimit", { count: MAX_ATTACHMENTS_PER_MESSAGE })]
          : []),
        ...attachmentRejectionWarnings(rejections)
      ];
      if (
        importGeneration !== attachmentImportGenerationRef.current ||
        isImportBlockedBySendLock(target)
      ) {
        discardRejectedManagedCandidates(candidates);
        return;
      }
      if (candidates.length === 0) {
        setPreflightMsg(rejectionWarnings[0] ?? t("errors.attachmentImportEmpty"));
        return;
      }
      applyAttachmentCandidates(target, candidates, rejectionWarnings);
    } catch (error) {
      setPreflightMsg(
        t("errors.attachmentSelectFailed", {
          err: error instanceof Error ? error.message : String(error)
        })
      );
    } finally {
      if (importGeneration === attachmentImportGenerationRef.current) {
        setAttachmentBusy(false);
      }
    }
  };

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    pendingAttachmentsRef.current = pendingAttachments;
  }, [pendingAttachments]);

  useEffect(() => {
    newTaskPendingAttachmentsRef.current = newTaskPendingAttachments;
  }, [newTaskPendingAttachments]);

  useEffect(() => {
    const onBeforeUnload = () => cleanupPendingManagedIfUnreferenced();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      attachmentImportGenerationRef.current += 1;
      cleanupPendingManagedIfUnreferenced();
    };
  }, []);

  const handleSelectAttachments = async (target: "chat" | "new") => {
    if (!canImportAttachments(target)) return;
    if (!cliClient.isAvailable()) {
      setPreflightMsg(t("errors.attachmentDesktopOnly"));
      return;
    }

    const importGeneration = attachmentImportGenerationRef.current;

    try {
      const selected = await cliClient.selectAttachments();
      const deferredImport = resolveDeferredAttachmentImport({
        capturedGeneration: importGeneration,
        currentGeneration: attachmentImportGenerationRef.current,
        sendLockBlocked: isImportBlockedBySendLock(target),
        canImport: canImportAttachments(target),
        selected
      });
      if (!deferredImport.shouldApply) {
        discardRejectedManagedCandidates([...deferredImport.selected]);
        return;
      }
      applyAttachmentCandidates(target, [...deferredImport.selected]);
    } catch (error) {
      setPreflightMsg(
        t("errors.attachmentSelectFailed", {
          err: error instanceof Error ? error.message : String(error)
        })
      );
    }
  };

  const chatAttachmentImport = useAttachmentImport({
    disabled: !canImportAttachments("chat"),
    onImport: (files) => void handleImportAttachments("chat", files)
  });

  const newTaskAttachmentImport = useAttachmentImport({
    disabled: !canImportAttachments("new"),
    onImport: (files) => void handleImportAttachments("new", files)
  });

  const conversationDrop = useConversationReferenceDrop({
    conversations,
    targetId: conv?.id,
    scopeKey: referenceScope,
    disabled: attachmentBusy || (conv ? (sending && !queueSupported) || sendLock || Boolean(pendingWorkflowAction) : newTaskSendLock),
    onAdd: reference => setSelectedReferences(mergeConversationReferences(selectedReferences, [reference])),
    onReject: reason => notify(t(reason === "self" ? "contextShare.cannotReferenceSelf" : "contextShare.dragSourceUnavailable"))
  });
  const composerAttachmentImport = conv ? chatAttachmentImport : newTaskAttachmentImport;
  const composerDropHandlers = {
    onDragEnter: (event: DragEvent) => {
      if (!conversationDrop.handleDragEnter(event)) composerAttachmentImport.handleDragEnter(event);
    },
    onDragLeave: (event: DragEvent) => {
      if (!conversationDrop.handleDragLeave(event)) composerAttachmentImport.handleDragLeave(event);
    },
    onDragOver: (event: DragEvent) => {
      if (!conversationDrop.handleDragOver(event)) composerAttachmentImport.handleDragOver(event);
    },
    onDrop: (event: DragEvent) => {
      if (!conversationDrop.handleDrop(event)) composerAttachmentImport.handleDrop(event);
    }
  };

  const handleRemovePendingAttachment = (id: string) => {
    if (attachmentBusy || sendLock || sendInFlightRef.current) return;
    setPendingAttachments((prev) => {
      discardAttachmentIfManaged(prev.find((attachment) => attachment.id === id));
      return prev.filter((attachment) => attachment.id !== id);
    });
  };

  const handleRemoveNewTaskPendingAttachment = (id: string) => {
    if (attachmentBusy || newTaskSendLock || newTaskSendInFlightRef.current) return;
    setNewTaskPendingAttachments((prev) => {
      discardAttachmentIfManaged(prev.find((attachment) => attachment.id === id));
      return prev.filter((attachment) => attachment.id !== id);
    });
  };

  const preflightMember = async (targetMember: typeof members[number]) => {
    if (!cliClient.isAvailable()) {
      setPreflightMsg(t("errors.cliBridgeUnavailable"));
      return false;
    }
    try {
      const runtimeAdapter = agentRuntimeKey(targetMember);
      const r = await cliClient.check(
        targetMember.cli.adapter,
        targetMember.cli.binary,
        targetMember.cli.env,
        runtimeAdapter
      );
      await refreshRuntimes();
      if (!r.installed) {
        setPreflightMsg(
          t("errors.agentNotInstalled", { agent: targetMember.name ?? t("chat.agent") })
        );
        return false;
      }
      return true;
    } catch (err) {
      setPreflightMsg(t("errors.checkFailed", { err: err instanceof Error ? err.message : String(err) }));
      return false;
    }
  };

  const prepareWorkspaceForNewTask = async (): Promise<
    PreparedTaskWorkspace | null
  > => {
    const cwd = newTaskCwd.trim();
    if (!cwd) return null;
    if (typeof window === "undefined") {
      return { cwd, sourceCwd: cwd, mode: "local" };
    }
    return cliClient.prepareTaskWorkspace({
      cwd,
      mode: newTaskWorkspaceMode,
      branch: newTaskBranch || undefined,
      taskKey: createSafeId()
    });
  };

  const createBranchForNewTask = async (name: string) => {
    const cwd = newTaskCwd.trim();
    if (!cwd) throw new Error(t("chat.selectCwd"));
    const info = await cliClient.createTaskBranch({
      cwd,
      name,
      startPoint: newTaskBranch || undefined
    });
    setNewTaskGitInfo(info);
    setNewTaskBranch(info.currentBranch || name);
  };

  const onCreateAndSend = async () => {
    if (voiceLock.current) return;
    if (attachmentBusy || newTaskSendInFlightRef.current || newTaskSendLock) return;
    const prompt = newTaskDraft.trim();
    const attachmentsToSend = newTaskPendingAttachments;

    if (teamMode) {
      if ((!prompt && attachmentsToSend.length === 0) || !selectedTeamId) return;
      const team = allTeams.find((tt) => tt.id === selectedTeamId);
      if (!team) return;
      if (!isDelegationTeam(team) && !teamConversationMember(team, members)) return;
    } else {
      const selectedMember = members.find((m) => m.id === selectedMemberId);
      if (
        (!prompt && attachmentsToSend.length === 0) ||
        !selectedMember ||
        !availableAgentIds.has(selectedMember.id)
      ) {
        return;
      }
    }

    newTaskSendInFlightRef.current = true;
    setNewTaskSendLock(true);
    attachmentImportGenerationRef.current += 1;
    protectManagedAttachments(attachmentsToSend);
    setPreflightMsg(null);

    try {
      const outgoingPrompt = await buildReferencedPrompt(prompt, selectedReferences, cliClient.createConversationShare);
      if (teamMode) {
        const team = allTeams.find((tt) => tt.id === selectedTeamId)!;
        if (isDelegationTeam(team)) {
          const preparedWorkspace = await prepareWorkspaceForNewTask();
          const cwd = preparedWorkspace?.cwd;
          const goal = composeMessageWithAttachments(outgoingPrompt, attachmentsToSend);
          const res = await delegationClient.createRun({
            teamId: team.id,
            goal,
            cwd
          });
          if (!res.ok) {
            throw new Error(res.error);
          }
          setSelectedReferences([]);
          setNewTaskDraft("");
          setNewTaskPendingAttachments((prev) =>
            detachAttachmentsForSend(attachmentsToSend, prev)
          );
          await useConversationStore.getState().refreshList();
          await useConversationStore.getState().setActive(res.conversationId);
          return;
        }
        const teamMember = teamConversationMember(team, members)!;
        if (!(await preflightMember(teamMember))) return;
        const preparedWorkspace = await prepareWorkspaceForNewTask();
        const cwd = preparedWorkspace?.cwd;
        const newConv = await createConversation({
          member: teamMember,
          kind: "workflow",
          cwd,
          projectId: newTaskProjectId,
          metadata: buildNewTaskMetadata(
            preparedWorkspace,
            newTaskMcpServerIds
          ),
          title: buildConversationTitle({
            prompt,
            attachmentName: attachmentsToSend[0]?.name,
            fallback: team.name
          }),
          approvalMode: permissionMode,
          skillIds: teamMember.cli.skillIds
        });
        const userMsgId = createSafeId();
        const attached = await cliClient.attachConversationShares({
          targetConversationId: newConv.id,
          targetMessageId: userMsgId,
          text: outgoingPrompt
        });
        updateContextReferences(newConv.id, attached.references);
        setNewTaskDraft("");
        setNewTaskMessageSkills([]);
        setNewTaskPendingAttachments((prev) =>
          detachAttachmentsForSend(attachmentsToSend, prev)
        );
        const now = new Date().toISOString();
        const savedUser = await cliClient.appendMessage({
          id: userMsgId,
          conversationId: newConv.id,
          role: "user",
          status: "sent",
          content: outgoingPrompt,
          attachments: attachmentsToSend
        });
        useConversationStore.setState((s) => ({
          messages: {
            ...s.messages,
            [newConv.id]: upsertConversationMessage(
              s.messages[newConv.id] ?? [],
              {
                id: userMsgId,
                conversationId: newConv.id,
                role: "user",
                status: "sent",
                content: outgoingPrompt,
                ...(attachmentsToSend.length
                  ? { attachments: savedUser.attachments ?? attachmentsToSend }
                  : {}),
                createdAt: now,
                updatedAt: now
              }
            )
          }
        }));
        const started = await createAndStartTeam({
          teamId: team.id,
          conversationId: newConv.id,
          goal: composeMessageWithAttachments(outgoingPrompt, attachmentsToSend),
          cwd
        });
        if (!started) {
          const errors = useWorkflowStore.getState().pendingErrors;
          throw new Error(errors.length ? errors.join("; ") : "workflow did not start");
        }
        setSelectedReferences([]);
        await loadWorkflowForConversation(newConv.id);
        return;
      }

      const selectedMember = members.find((m) => m.id === selectedMemberId);
      if (!selectedMember || !availableAgentIds.has(selectedMember.id)) return;
      if (!(await preflightMember(selectedMember))) return;

      const preparedWorkspace = await prepareWorkspaceForNewTask();

      const newConv = await createConversation({
        member: selectedMember,
        cwd: preparedWorkspace?.cwd,
        projectId: newTaskProjectId,
        metadata: buildNewTaskMetadata(
          preparedWorkspace,
          newTaskMcpServerIds
        ),
        title: buildConversationTitle({
          prompt,
          attachmentName: attachmentsToSend[0]?.name,
          fallback: t("chat.defaultAttachmentTitle")
        }),
        approvalMode: permissionMode,
        configOptionOverrides: newTaskConfigOptionOverrides
      });
      setPreferredAgentId(selectedMember.id);
      const userMessageId = createSafeId();
      const attached = await cliClient.attachConversationShares({
        targetConversationId: newConv.id,
        targetMessageId: userMessageId,
        text: outgoingPrompt
      });
      updateContextReferences(newConv.id, attached.references);
      setNewTaskDraft("");
      setNewTaskMessageSkills([]);
      setNewTaskPendingAttachments((prev) =>
        detachAttachmentsForSend(attachmentsToSend, prev)
      );
      await sendMessage({
        conversationId: newConv.id,
        userMessageId,
        prompt: outgoingPrompt,
        attachments: attachmentsToSend,
        approvalModeOverride: permissionMode,
        messageSkills: newTaskMessageSkills
      });
      setSelectedReferences([]);
    } catch (e) {
      setNewTaskDraft(prompt);
      setNewTaskMessageSkills(newTaskMessageSkills);
      setNewTaskPendingAttachments((prev) =>
        restoreAttachmentsForSend(attachmentsToSend, prev)
      );
      setPreflightMsg(
        t("errors.taskFailed", {
          err: e instanceof Error ? e.message : String(e)
        })
      );
    } finally {
      unprotectManagedAttachments(attachmentsToSend);
      newTaskSendInFlightRef.current = false;
      setNewTaskSendLock(false);
      window.setTimeout(focusComposer, 0);
    }
  };

  const resolveWorkflowFollowupMember = async () => {
    // A delegation conversation may still reference its original, deleted agent.
    // Resolve the current team entry before validating the historical binding.
    if (conv && delegationClient.isAvailable()) {
      const delegationRun = await delegationClient.getRunByConversation(conv.id);
      if (delegationRun?.teamId) {
        const team = await delegationClient.get(delegationRun.teamId);
        const currentMember = resolveDelegationFollowupMember(team, members);
        if (!currentMember) throw new Error(t("errors.teamFollowupAgentMissing"));
        return currentMember;
      }
    }
    if (!conv || !workflowClient.isAvailable()) return member;
    const run =
      activeRun?.conversationId === conv.id
        ? activeRun
        : (await workflowClient.listRuns(conv.id))[0];
    const agentId = run ? workflowFollowupAgentId(run) : undefined;
    return members.find((m) => m.id === (agentId ?? conv.agentId));
  };

  const onSend = async () => {
    if (voiceLock.current) return;
    if (newTaskSendLock || attachmentBusy || sendInFlightRef.current || sendLock || !conv) return;
    if (!draft.trim() && !pendingAttachments.length) return;
    const refreshQueueSupport = async () => {
      const fresh = await cliClient.getConversation(conv.id);
      if (fresh) useConversationStore.setState(state => ({
        conversations: state.conversations.map(item => item.id === fresh.id ? {
          ...item, kind: fresh.kind, archived: fresh.archived, messageQueueSupported: fresh.messageQueueSupported
        } : item)
      }));
      return fresh;
    };
    let shouldEnqueue = queueSend;
    if (shouldEnqueue) {
      // A different window or a team run may have changed this conversation
      // since the composer rendered. Never route that stale view into the outbox.
      sendInFlightRef.current = true;
      setSendLock(true);
      protectManagedAttachments(pendingAttachments);
      try {
        const fresh = await refreshQueueSupport();
        if (!fresh || fresh.archived) {
          queueSubmissionRef.current.delete(conv.id);
          const message = t("messageQueue.conversationUnavailable");
          if (useConversationStore.getState().activeId === conv.id) setPreflightMsg(message);
          else notify(message);
          return;
        }
        shouldEnqueue = supportsMessageQueue(fresh);
        if (!shouldEnqueue) queueSubmissionRef.current.delete(conv.id);
      } catch (error) {
        setPreflightMsg(t("errors.sendFailed", { err: error instanceof Error ? error.message : String(error) }));
        return;
      } finally {
        unprotectManagedAttachments(pendingAttachments);
        sendInFlightRef.current = false;
        setSendLock(false);
      }
    }
    if (shouldEnqueue) {
      if (attachmentBusy || sendInFlightRef.current || sendLock) return;
      if (!draft.trim() && !pendingAttachments.length) return;
      const conversationId = conv.id;
      const originalDraft = draft;
      const attachments = pendingAttachments;
      const entry = {
        prompt: draft.trim(), attachments, messageSkills,
        conversationReferences: selectedReferences, approvalMode: permissionMode,
        configOptionOverrides: snapshotSessionConfigOptionOverrides(conv.configOptionOverrides, activeConversationConfigOptions ?? sessionConfigOptions), hiddenContext: getPromptContext?.()
      };
      const fingerprint = JSON.stringify({ conversationId, ...entry });
      if (queueSubmissionRef.current.get(conversationId)?.fingerprint !== fingerprint) {
        queueSubmissionRef.current.set(conversationId, { fingerprint, id: createSafeId() });
      }
      const submission = queueSubmissionRef.current.get(conversationId)!;
      sendInFlightRef.current = true;
      setSendLock(true);
      protectManagedAttachments(attachments);
      try {
        await enqueueMessage(conversationId, { ...entry, id: submission.id });
        queueSubmissionRef.current.delete(conversationId);
        setMessageSkillDrafts(current => ({ ...current, [conversationId]: (current[conversationId] ?? []).filter(skill => !entry.messageSkills.some(sent => sent.id === skill.id)) }));
        setReferenceDrafts(current => ({ ...current, [conversationId]: (current[conversationId] ?? []).filter(reference => !entry.conversationReferences.some(sent => sent.id === reference.id)) }));
        if (useConversationStore.getState().activeId === conversationId) {
          setDraft(current => current === originalDraft ? "" : current);
          setPendingAttachments(current => detachAttachmentsForSend(attachments, current));
          setPreflightMsg(null);
          focusComposer();
        } else {
          if (conversationDraftsRef.current.get(conversationId) === originalDraft) conversationDraftsRef.current.set(conversationId, "");
          conversationAttachmentsRef.current.set(conversationId, detachAttachmentsForSend(attachments, conversationAttachmentsRef.current.get(conversationId) ?? []));
        }
        notify(t("messageQueue.enqueued"));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const unavailable = /message_queue_unsupported|conversation_not_found/.test(detail);
        if (unavailable) {
          queueSubmissionRef.current.delete(conversationId);
          await refreshQueueSupport().catch(() => {});
        }
        const message = unavailable ? t("messageQueue.unavailable") : t("messageQueue.enqueueFailed", { error: detail });
        if (useConversationStore.getState().activeId === conversationId) setPreflightMsg(message);
        else notify(message);
      } finally {
        unprotectManagedAttachments(attachments);
        sendInFlightRef.current = false;
        setSendLock(false);
      }
      return;
    }
    if (attachmentBusy || sendInFlightRef.current || sendLock || sending) return;
    const prompt = draft.trim();
    const attachmentsToSend = pendingAttachments;
    const skillsToSend = messageSkills;

    if (pendingWorkflowAction) {
      if (!conv || !prompt || sending) return;
    } else if (!conv || (!prompt && attachmentsToSend.length === 0) || sending) {
      return;
    }

    sendInFlightRef.current = true;
    setSendLock(true);
    attachmentImportGenerationRef.current += 1;
    protectManagedAttachments(attachmentsToSend);

    try {
      if (pendingWorkflowAction) {
        const outgoingPrompt = await buildReferencedPrompt(prompt, selectedReferences, cliClient.createConversationShare, conv!.id);
        const userMessageId = createSafeId();
        const attached = await cliClient.attachConversationShares({
          targetConversationId: conv!.id,
          targetMessageId: userMessageId,
          text: outgoingPrompt
        });
        updateContextReferences(conv!.id, attached.references);
        setPreflightMsg(null);
        isNearBottomRef.current = true;
        const now = new Date().toISOString();
        setDraft("");
        focusComposer();
        setPendingAttachments((prev) => detachAttachmentsForSend(attachmentsToSend, prev));
        try {
          const savedUser = await cliClient.appendMessage({
            id: userMessageId,
            conversationId: conv!.id,
            role: "user",
            status: "sent",
            content: outgoingPrompt,
            attachments: attachmentsToSend
          });
          useConversationStore.setState((s) => ({
            messages: {
              ...s.messages,
              [conv!.id]: upsertConversationMessage(
                s.messages[conv!.id] ?? [],
                {
                  id: userMessageId,
                  conversationId: conv!.id,
                  role: "user",
                  status: "sent",
                  content: outgoingPrompt,
                  ...(attachmentsToSend.length
                    ? { attachments: savedUser.attachments ?? attachmentsToSend }
                    : {}),
                  createdAt: now,
                  updatedAt: now
                }
              )
            }
          }));
          const ok = await requestGateChanges(
            pendingWorkflowAction.runId,
            pendingWorkflowAction.phaseId,
            composeMessageWithAttachments(outgoingPrompt, attachmentsToSend)
          );
          if (ok) {
            setSelectedReferences([]);
            setPendingWorkflowAction(null);
          } else {
            setPreflightMsg(t("workflow.requestChangesFailed"));
          }
        } catch (e) {
          setDraft(prompt);
          setPendingAttachments((prev) =>
            restoreAttachmentsForSend(attachmentsToSend, prev)
          );
          setPreflightMsg(
            t("errors.sendFailed", { err: e instanceof Error ? e.message : String(e) })
          );
          focusComposer();
        }
        return;
      }

      const targetMember = await resolveWorkflowFollowupMember();
      if (!targetMember) throw new Error(t("errors.followupAgentMissing"));
      if (!conv || !targetMember || (!prompt && attachmentsToSend.length === 0) || sending) {
        return;
      }

      setPreflightMsg(null);
      isNearBottomRef.current = true;
      const userMessageId = createSafeId();
      const assistantMessageId = createSafeId();
      const preview = {
        conversationId: conv.id,
        prompt,
        attachments: attachmentsToSend,
        createdAt: new Date().toISOString(),
        userMessageId,
        assistantMessageId,
        skillSnapshot: skillsToSend
      };
      setSubmitPreview(preview);
      setDraft("");
      setMessageSkills([]);
      focusComposer();
      setPendingAttachments((prev) => detachAttachmentsForSend(attachmentsToSend, prev));

      if (!(await preflightMember(targetMember))) {
        setSubmitPreview(null);
        setDraft(prompt);
        setMessageSkills(skillsToSend);
        setPendingAttachments((prev) =>
          restoreAttachmentsForSend(attachmentsToSend, prev)
        );
        focusComposer();
        return;
      }

      const outgoingPrompt = await buildReferencedPrompt(prompt, selectedReferences, cliClient.createConversationShare, conv.id);
      const attached = await cliClient.attachConversationShares({
        targetConversationId: conv.id,
        targetMessageId: userMessageId,
        text: outgoingPrompt
      });
      updateContextReferences(conv.id, attached.references);
      setSubmitPreview({ ...preview, prompt: outgoingPrompt });
      if (attached.attachedCount > 0) {
        notify(t("contextShare.linkAttached"));
      }

      // Delegation conversations: follow-ups go through the async bus (park/wake),
      // not bare cli:run (which has no wake loop).
      if (
        delegationClient.isAvailable() &&
        (await delegationClient.hasRunForConversation(conv.id))
      ) {
        if (skillsToSend.length) throw new Error(t("chat.teamSkillsHint"));
        const res = await delegationClient.followUp({
          conversationId: conv.id,
          prompt: composeMessageWithAttachments(outgoingPrompt, attachmentsToSend)
        });
        if (!res.ok) {
          throw new Error(res.error);
        }
        setSelectedReferences([]);
        const [, references] = await Promise.allSettled([
          useConversationStore.getState().loadMessages(conv.id),
          cliClient.listConversationContextReferences(conv.id)
        ]);
        // Delegation persists its own message ID rather than the preview ID.
        // A refresh failure must not turn an accepted follow-up into a retry.
        if (references.status === "fulfilled") {
          updateContextReferences(conv.id, references.value);
        }
        setSubmitPreview(null);
        return;
      }

      const accepted = await sendMessage({
        conversationId: conv.id,
        prompt: outgoingPrompt,
        attachments: attachmentsToSend,
        userMessageId,
        assistantMessageId,
        approvalModeOverride: permissionMode,
        hiddenContext: getPromptContext?.(),
        messageSkills: skillsToSend
      });
      if (!accepted) throw new Error(t("messageQueue.busy"));
      setSelectedReferences([]);
      setSubmitPreview(null);
    } catch (e) {
      setSubmitPreview(null);
      setDraft(prompt);
      setMessageSkills(skillsToSend);
      setPendingAttachments((prev) =>
        restoreAttachmentsForSend(attachmentsToSend, prev)
      );
      setPreflightMsg(t("errors.sendFailed", { err: e instanceof Error ? e.message : String(e) }));
      focusComposer();
    } finally {
      unprotectManagedAttachments(attachmentsToSend);
      sendInFlightRef.current = false;
      setSendLock(false);
      window.setTimeout(focusComposer, 0);
    }
  };

  const formatScheduledSendError = (error: unknown): string => {
    const raw = error instanceof Error ? error.message : String(error);
    return raw
      .split(/\s*;\s*/)
      .filter(Boolean)
      .map((part) => (part.startsWith("scheduledTasks.errors.") ? t(part) : part))
      .join("; ");
  };

  const onScheduleSend = async (
    fireAt: number,
    triggerKind: ScheduledSendTriggerKind = "schedule"
  ) => {
    if (voiceLock.current) return;
    if (!conv || attachmentBusy || sendLock || pendingWorkflowAction) return;
    const prompt = draft.trim();
    const attachmentsToSend = pendingAttachments;
    const skillsToSend = messageSkills;
    const refsToSend = selectedReferences;
    if (!prompt && attachmentsToSend.length === 0) return;

    const convId = conv.id;
    const previous = useScheduledSendStore.getState().entries[convId];
    protectManagedAttachments(attachmentsToSend);
    try {
      const entry = await scheduleSend({
        conversationId: convId,
        agentId: conv.agentId,
        title: conv.title,
        prompt,
        attachments: attachmentsToSend,
        messageSkills: skillsToSend,
        conversationReferences: refsToSend,
        approvalMode: conv.approvalMode,
        triggerKind,
        fireAt
      });
      if (entry.taskId) {
        unprotectManagedAttachments(attachmentsToSend);
      }
      if (previous && !previous.taskId) {
        unprotectManagedAttachments(previous.attachments);
      }
      setPreflightMsg(null);
      if (useConversationStore.getState().activeId === convId) {
        setDraft("");
        setMessageSkills([]);
        setSelectedReferences([]);
        setPendingAttachments((prev) => detachAttachmentsForSend(attachmentsToSend, prev));
        window.setTimeout(focusComposer, 0);
      }
    } catch (e) {
      unprotectManagedAttachments(attachmentsToSend);
      setPreflightMsg(
        t("errors.sendFailed", {
          err: formatScheduledSendError(e)
        })
      );
    }
  };

  const onScheduleNewTask = async (
    fireAt: number,
    triggerKind: ScheduledSendTriggerKind = "schedule"
  ) => {
    if (voiceLock.current) return;
    if (newTaskSendLock || newTaskSendInFlightRef.current || attachmentBusy || teamMode) return;
    const prompt = newTaskDraft.trim();
    const attachmentsToSend = newTaskPendingAttachments;
    const skillsToSend = newTaskMessageSkills;
    const refsToSend = selectedReferences;
    if (!prompt && attachmentsToSend.length === 0) return;

    const selectedMember = members.find((m) => m.id === selectedMemberId);
    if (!selectedMember || !availableAgentIds.has(selectedMember.id)) return;

    newTaskSendInFlightRef.current = true;
    setNewTaskSendLock(true);
    setPreflightMsg(null);
    protectManagedAttachments(attachmentsToSend);
    let keepMemoryProtection = false;
    let createdConvId: string | null = null;
    try {
      if (!(await preflightMember(selectedMember))) return;
      const preparedWorkspace = await prepareWorkspaceForNewTask();
      const newConv = await createConversation({
        member: selectedMember,
        cwd: preparedWorkspace?.cwd,
        projectId: newTaskProjectId,
        metadata: buildNewTaskMetadata(preparedWorkspace, newTaskMcpServerIds),
        title: buildConversationTitle({
          prompt,
          attachmentName: attachmentsToSend[0]?.name,
          fallback: t("chat.defaultAttachmentTitle")
        }),
        approvalMode: permissionMode,
        configOptionOverrides: newTaskConfigOptionOverrides
      });
      createdConvId = newConv.id;
      setPreferredAgentId(selectedMember.id);
      const entry = await scheduleSend({
        conversationId: newConv.id,
        agentId: selectedMember.id,
        title: newConv.title,
        prompt,
        attachments: attachmentsToSend,
        messageSkills: skillsToSend,
        conversationReferences: refsToSend,
        approvalMode: permissionMode,
        triggerKind,
        fireAt
      });
      createdConvId = null;
      if (!entry.taskId) {
        keepMemoryProtection = true;
      }
      setNewTaskDraft("");
      setNewTaskMessageSkills([]);
      setSelectedReferences([]);
      setNewTaskPendingAttachments((prev) =>
        detachAttachmentsForSend(attachmentsToSend, prev)
      );
    } catch (e) {
      if (createdConvId) {
        const convStore = useConversationStore.getState();
        if (convStore.activeId === createdConvId) {
          await convStore.setActive(undefined).catch(() => {});
        }
        await convStore.deleteConversation(createdConvId).catch(() => {});
      }
      setPreflightMsg(
        t("errors.taskFailed", {
          err: formatScheduledSendError(e)
        })
      );
    } finally {
      if (!keepMemoryProtection) {
        unprotectManagedAttachments(attachmentsToSend);
      }
      newTaskSendInFlightRef.current = false;
      setNewTaskSendLock(false);
      window.setTimeout(focusComposer, 0);
    }
  };

  const onEditScheduledSend = async () => {
    if (!conv) return;
    const entry = await removeScheduledSend(conv.id, { preserveAttachments: true });
    if (!entry) return;
    if (!entry.taskId) {
      unprotectManagedAttachments(entry.attachments);
    }
    setMessageSkills(mergeMessageSkills(messageSkills, entry.messageSkills ?? []));
    setSelectedReferences(
      mergeConversationReferences(selectedReferences, entry.conversationReferences ?? [])
    );
    setDraft((current) =>
      current.trim() ? `${entry.prompt}\n${current}` : entry.prompt
    );
    setPendingAttachments((prev) => restoreAttachmentsForSend(entry.attachments, prev));
    window.setTimeout(() => chatTextareaRef.current?.focus(), 0);
  };

  const onCancelScheduledSend = async () => {
    if (!conv) return;
    const entry = await removeScheduledSend(conv.id);
    if (entry && !entry.taskId) {
      unprotectManagedAttachments(entry.attachments);
    }
  };

  const handleGeneratePlan = async () => {
    if (voiceLock.current) return;
    const prompt = newTaskDraft.trim();
    if (!prompt) return;
    try {
      if (teamMode && selectedTeamId) {
        await previewTeam({
          teamId: selectedTeamId,
          goal: prompt,
          cwd: newTaskCwd || undefined
        });
      }
    } catch (e) {
      setPreflightMsg(t("errors.sendFailed", { err: e instanceof Error ? e.message : String(e) }));
    }
  };

  const onCreateTeamConversation = async () => {
    if (!teamMode) return;
    if (!pendingTeamPreview) return;
    const team = allTeams.find((tt) => tt.id === pendingTeamPreview.teamId);
    if (!team) return;
    if (isDelegationTeam(team)) {
      setPreflightMsg(null);
      try {
        const preparedWorkspace = await prepareWorkspaceForNewTask();
        const cwd = preparedWorkspace?.cwd ?? pendingTeamPreview.cwd;
        const res = await delegationClient.createRun({
          teamId: team.id,
          goal: pendingTeamPreview.goal,
          cwd
        });
        if (!res.ok) {
          throw new Error(res.error);
        }
        setNewTaskDraft("");
        setNewTaskPendingAttachments([]);
        clearTeamPreview();
        await useConversationStore.getState().refreshList();
        await useConversationStore.getState().setActive(res.conversationId);
      } catch (e) {
        setPreflightMsg(t("errors.taskFailed", { err: e instanceof Error ? e.message : String(e) }));
      }
      return;
    }
    const teamMember = teamConversationMember(team, members);
    if (!teamMember) return;
    setPreflightMsg(null);
    try {
      if (!(await preflightMember(teamMember))) return;
      const preparedWorkspace = await prepareWorkspaceForNewTask();
      const cwd = preparedWorkspace?.cwd ?? pendingTeamPreview.cwd;
      const newConv = await createConversation({
        member: teamMember,
        kind: "workflow",
        cwd,
        projectId: newTaskProjectId,
        metadata: buildNewTaskMetadata(
          preparedWorkspace,
          newTaskMcpServerIds
        ),
        title: buildConversationTitle({
          prompt: pendingTeamPreview.goal,
          fallback: pendingTeamPreview.teamName
        }),
        approvalMode: permissionMode
      });
      setNewTaskDraft("");
      setNewTaskPendingAttachments([]);
      const started = await createAndStartTeam({
        teamId: pendingTeamPreview.teamId,
        conversationId: newConv.id,
        goal: pendingTeamPreview.goal,
        cwd
      });
      if (!started) {
        const errors = useWorkflowStore.getState().pendingErrors;
        throw new Error(errors.length ? errors.join("; ") : "workflow did not start");
      }
      clearTeamPreview();
      await loadWorkflowForConversation(newConv.id);
    } catch (e) {
      setPreflightMsg(t("errors.taskFailed", { err: e instanceof Error ? e.message : String(e) }));
    }
  };

  if (!conv) {
    return (
      <NewTaskHome
        voiceActive={voiceActive}
        onVoiceActive={onVoiceActive}
        hasReferences={selectedReferences.length > 0}
        draft={newTaskDraft}
        agentAvailability={agentAvailability}
        checkingAgentIds={checkingAgentIds}
        selectedMemberId={selectedMemberId}
        cwd={newTaskCwd}
        workspaceMode={newTaskWorkspaceMode}
        branch={newTaskBranch}
        gitInfo={newTaskGitInfo}
        gitInfoLoading={newTaskGitInfoLoading}
        workspaceRoots={newTaskMentionRoots}
        permissionMode={permissionMode}
        pendingAttachments={newTaskPendingAttachments}
        taskMode={taskMode}
        teams={allTeams}
        selectedTeamId={selectedTeamId}
        configOptions={newTaskConfigOptions}
        configOptionOverrides={newTaskConfigOptionOverrides}
        configOptionsLoading={newTaskConfigLoading}
        skills={skills}
        skillsLoading={skillsLoading}
        skillsError={skillsError}
        onReloadSkills={loadSkills}
        messageSkills={newTaskMessageSkills}
        onMessageSkills={setNewTaskMessageSkills}
        referenceTags={referenceTags}
        referencePicker={referencePicker}
        onSelectConversationReference={() => setReferencePickerScope(referenceScope)}
        mcpServerIds={newTaskMcpServerIds}
        onMcpServerIds={setNewTaskMcpServerIds}
        onOpenMcpSettings={onOpenMcpSettings}
        onOpenSpeechSettings={onOpenSpeechSettings}
        pluginAgent={pluginAgentForAdapter(
          members.find((entry) => entry.id === selectedMemberId)?.cli.adapter
        )}
        preflightMsg={preflightMsg}
        onDraft={setNewTaskDraft}
        onMember={(id) => {
          memberSelectionTouchedRef.current = true;
          setSelectedMemberId(id);
          setPreferredAgentId(id);
          const selectedMember = members.find((entry) => entry.id === id);
          if (selectedMember?.cli.approvalMode) {
            setPermissionMode(selectedMember.cli.approvalMode);
          }
        }}
        onRefreshAgents={() =>
          void checkAgentEntries(agentEntriesNeedingDetection(agentAvailability))
        }
        onManageAgents={() => onOpenAgentSettings?.()}
        onConfigOptionOverrides={async (next) => {
          const prevModel = newTaskConfigOptionOverrides.model;
          const prevProvider = newTaskConfigOptionOverrides.provider;
          const currentProvider = next.provider;
          const member = members.find((entry) => entry.id === selectedMemberId);

          if (member && currentProvider !== prevProvider) {
            const resolved = useCliExecutorStore
              .getState()
              .resolve(member.cli.adapter);
            const providerProbeInput = {
              agentId: member.id,
              adapter: member.cli.adapter,
              binary: member.cli.binary || resolved?.binary,
              extraArgs: [
                ...(resolved?.extraArgs ?? []),
                ...(member.cli.extraArgs ?? [])
              ],
              env: { ...(resolved?.env ?? {}), ...(member.cli.env ?? {}) },
              cwd: newTaskCwd.trim() || undefined,
              configOptionOverrides: currentProvider
                ? { provider: currentProvider }
                : undefined
            };
            try {
              let targetOptions =
                await cliClient.getCachedSessionConfigOptions(providerProbeInput);
              if (targetOptions.length === 0 && currentProvider) {
                targetOptions =
                  await cliClient.inspectSessionConfigOptions(providerProbeInput);
              }
              if (targetOptions.length > 0) {
                setNewTaskConfigOptions(targetOptions);
                const modelOpt = findMainModelConfigOption(targetOptions);
                if (modelOpt?.currentValue) {
                  next = { ...next, model: modelOpt.currentValue };
                }
              }
            } catch {
              /* best-effort live refresh on provider switch */
            }
          }

          setNewTaskConfigOptionOverrides(next);
          if (member) {
            void cliClient
              .setSetting(
                `last-session-config:${member.id}`,
                JSON.stringify(next)
              )
              .catch(() => {});
          }
          // Picking a model changes which thought_level candidates are valid.
          // The probe ran with the default model, so substitute the values seen
          // for the chosen model in a real conversation (best-effort, no probe).
          if (
            next.model &&
            next.model !== prevModel &&
            newTaskConfigOptions.length > 0
          ) {
            void cliClient
              .getSetting(`seen-thought-level:${selectedMemberId}:${next.model}`)
              .then((raw) => {
                if (!raw) return;
                let seen: { id: string; name?: string }[] = [];
                try {
                  const parsed = JSON.parse(raw);
                  if (Array.isArray(parsed)) seen = parsed;
                } catch {
                  return;
                }
                if (seen.length === 0) return;
                setNewTaskConfigOptions((prev) =>
                  prev.map((option) =>
                    option.category === "thought_level" ||
                    option.id === "thought_level"
                      ? { ...option, values: seen }
                      : option
                  )
                );
              })
              .catch(() => {});
          }
        }}
        onCwd={(cwd) => {
          void applyNewTaskWorkspace(cwd);
        }}
        onWorkspaceMode={setNewTaskWorkspaceMode}
        onBranch={setNewTaskBranch}
        onCreateBranch={createBranchForNewTask}
        onPermissionMode={setPermissionMode}
        onSelectAttachments={() => void handleSelectAttachments("new")}
        onRemoveAttachment={handleRemoveNewTaskPendingAttachment}
        attachmentBusy={attachmentBusy}
        conversationDropActive={conversationDrop.dragActive}
        attachmentDropActive={newTaskAttachmentImport.dragActive}
        onAttachmentDragEnter={composerDropHandlers.onDragEnter}
        onAttachmentDragLeave={composerDropHandlers.onDragLeave}
        onAttachmentDragOver={composerDropHandlers.onDragOver}
        onAttachmentDrop={composerDropHandlers.onDrop}
        onAttachmentPaste={newTaskAttachmentImport.handlePaste}
        onTaskMode={(m) => {
          setTaskMode(m);
          clearTeamPreview();
        }}
        onTeam={(teamId) => {
          setSelectedTeamId(teamId);
          setRequestedTeamId(teamId);
        }}
        sendLocked={newTaskSendLock}
        selectedAdapter={
          members.find((entry) => entry.id === selectedMemberId)?.cli.adapter
        }
        onScheduleSend={(fireAt, triggerKind) =>
          void onScheduleNewTask(fireAt, triggerKind)
        }
        onSubmit={() => void onCreateAndSend()}
        variant={variant}
      />
    );
  }



  return (
    <div
      className={`chat-view${variant === "mini" ? " chat-view-mini" : ""}`}
      style={chatFontStyle(chatFontSize)}
    >
      {referencePicker}
      {variant !== "mini" && <CodeWhipOverlay />}
      {conv?.agentId === BUTLERBUDDY_AGENT_ID && variant !== "mini" && (
        <ButlerCompanionBar
          conversationId={conv.id}
          hasMessages={displayMessages.length > 0}
        />
      )}
      <div className="chat-scroll" ref={scrollRef} onScroll={handleScroll}>
        {isGuide && variant !== "mini" && (
          <div className="guide-chat-banner" role="status">
            <div className="guide-chat-banner-info">
              <Sparkles size={15} className="guide-chat-banner-icon" />
              <span>{t("onboarding.guideBannerText")}</span>
            </div>
            <div className="guide-chat-banner-actions">
              {messages.length > 0 && (
                <button
                  type="button"
                  className={`guide-chat-banner-btn guide-chat-banner-btn--setup${setupCardExpanded ? " is-active" : ""}`}
                  onClick={() => setSetupCardExpanded((prev) => !prev)}
                  title={t("onboarding.guideBannerSetup")}
                >
                  <Layers size={13} />
                  <span>{t("onboarding.guideBannerSetup")}</span>
                  {setupCardExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
              )}
              {onOpenAgentSettings && (
                <button
                  type="button"
                  className="guide-chat-banner-btn"
                  onClick={onOpenAgentSettings}
                >
                  {t("onboarding.guideBannerSettings")}
                </button>
              )}

            </div>
          </div>
        )}
        {isGuide && messages.length > 0 && setupCardExpanded && (
          <div className="guide-chat-floating-card">
            <OnboardingGuideSetupCard
              onOpenSettings={onOpenAgentSettings}
              onAskGuide={handleAskGuide}
              refreshKey={guideTurnCount}
            />
          </div>
        )}
        {messages.length === 0 && !conv?.sourceConversationId && variant !== "mini" && (
          <div className={`chat-empty chat-empty-hero${isGuide ? " chat-empty-hero--guide" : ""}`}>
            <p className="eyebrow">
              {isGuide ? t("onboarding.guideEyebrow") : t("chat.newAgentChat")}
            </p>
            <h2>
              {isGuide
                ? t("onboarding.guideHeroHeading")
                : t("chat.emptyHeroHeading", { name: member?.name ?? "" })}
            </h2>
            <p className="muted">
              {isGuide ? t("onboarding.guideHeroBody") : t("chat.emptyHeroBody")}
            </p>
            {isGuide && (
              <OnboardingGuideSetupCard
                onOpenSettings={onOpenAgentSettings}
                onAskGuide={handleAskGuide}
                refreshKey={guideTurnCount}
              />
            )}
            <div className="starter-prompts">
              {starterPrompts.map((prompt) => (
                <button key={prompt} onClick={() => {
                  if (isGuide && prompt === t("onboarding.starter.installAgent")) {
                    setSetupCardExpanded(true);
                    scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
                    return;
                  }
                  setDraft(prompt);
                  chatTextareaRef.current?.focus();
                }}>
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        )}
        {conv?.sourceConversationId && (
          <HandoffConversationCard
            conversation={conv}
            contextAvailable={Boolean(conv.sourceBriefId)}
            sourceAvailable={Boolean(
              conv.sourceConversationId &&
              conversations.some((entry) => entry.id === conv.sourceConversationId)
            )}
            onOpenSource={() => {
              if (
                conv.sourceConversationId &&
                conversations.some((entry) => entry.id === conv.sourceConversationId)
              ) {
                void useConversationStore.getState().setActive(conv.sourceConversationId);
              } else {
                notify(t("handoff.sourceUnavailable"));
              }
            }}
          />
        )}
        {hiddenHistoryCount > 0 || olderMessagesAvailable ? (
          <button
            type="button"
            className="chat-load-earlier"
            disabled={loadingEarlier}
            onClick={() => {
              if (hiddenHistoryCount > 0) {
                setHistoryReveal(
                  (count) =>
                    count + Math.min(VISIBLE_MESSAGE_STEP, hiddenHistoryCount)
                );
                return;
              }
              if (!conv?.id || loadingEarlier) return;
              setLoadingEarlier(true);
              void useConversationStore
                .getState()
                .loadOlderMessages(conv.id)
                .then((loaded) => {
                  if (loaded > 0) {
                    setHistoryReveal((count) => count + loaded);
                  }
                })
                .finally(() => {
                  setLoadingEarlier(false);
                });
            }}
          >
            {t("chat.loadEarlier", {
              count:
                hiddenHistoryCount > 0
                  ? Math.min(VISIBLE_MESSAGE_STEP, hiddenHistoryCount)
                  : VISIBLE_MESSAGE_STEP
            })}
          </button>
        ) : null}
        {renderedMessages.length === 0 &&
          variant === "mini" &&
          (emptyState ?? (
          <div className="chat-empty-state">
            <AgentAvatar
              agentId={conv.agentId ?? member?.id}
              adapter={conv.adapter ?? member?.cli.adapter}
              iconKey={member?.avatar}
            />
            <strong className="chat-empty-title">
              {conv.agentName ?? member?.name ?? "FreeBuddy"}
            </strong>
            <span className="chat-empty-desc">
              {t("butler.emptyPrompt")}
            </span>
          </div>
          ))}
        <MarkdownCodeBlockContext.Provider value={renderCodeBlock ?? null}>
        {renderedMessages.map((m, idx) => {
          const messageMember =
            (m.agentId ? membersById.get(m.agentId) : undefined) ??
            (m.agentName ? membersByName.get(m.agentName) : undefined);
          const shareReferences = shareReferencesByMessageId.get(m.id);
          const prevMessage = idx > 0 ? renderedMessages[idx - 1] : undefined;
          const showHandoff =
            !!prevMessage &&
            prevMessage.role === "assistant" &&
            m.role === "assistant" &&
            !!prevMessage.roleLabel &&
            !!m.roleLabel &&
            prevMessage.roleLabel !== m.roleLabel;
          return (
            <Fragment key={m.id}>
              {showHandoff && (
                <div className="delegation-handoff">
                  <span className="delegation-handoff-rule" />
                  <span className="delegation-handoff-text">
                    {t("workflow.delegation.handoffTo", { defaultValue: "handoff to" })} {m.roleLabel}
                  </span>
                  <span className="delegation-handoff-rule" />
                </div>
              )}
              <MessageBubble
                message={m}
                adapter={m.adapter ?? messageMember?.cli.adapter ?? conv?.adapter}
                agentName={m.agentName ?? messageMember?.name ?? conv?.agentName}
                agentIconKey={messageMember?.avatar}
                cwd={conv?.cwd || conv?.sourceCwd}
                afterContent={
                  (shareReferences && shareReferences.length > 0) ||
                  (m.role === "assistant" &&
                    (renderMessageFooter ||
                      conv?.agentId === BUTLERBUDDY_AGENT_ID)) ? (
                    <>
                      {shareReferences && shareReferences.length > 0 ? (
                        <SharedConversationReferences
                          references={shareReferences}
                          conversations={conversations}
                        />
                      ) : null}
                      {m.role === "assistant" &&
                      conv?.agentId === BUTLERBUDDY_AGENT_ID ? (
                        <ButlerProactiveMessageFooter
                          messageId={m.id}
                          variant={variant}
                        />
                      ) : null}
                      {m.role === "assistant" ? renderMessageFooter?.(m) : null}
                    </>
                  ) : undefined
                }
              />
            </Fragment>
          );
        })}
        </MarkdownCodeBlockContext.Provider>
        {scheduledSend && scheduledSend.conversationId === conv.id ? (
          <div
            className={`scheduled-send-bubble scheduled-send-bubble-${scheduledSend.status}`}
          >
            <MessageBubble
              message={{
                id: `scheduled-send:${conv.id}`,
                conversationId: conv.id,
                role: "user",
                status: "sent",
                content: scheduledSend.prompt,
                attachments: scheduledSend.attachments,
                skillSnapshot: scheduledSend.messageSkills,
                authorUsername: currentUser?.username ?? null,
                createdAt: new Date(scheduledSend.createdAt).toISOString(),
                updatedAt: new Date(scheduledSend.createdAt).toISOString()
              }}
              cwd={conv.cwd || conv.sourceCwd}
              afterContent={<>
                <ConversationReferenceTags references={scheduledSend.conversationReferences ?? []} />
                <ScheduledSendMeta
                  entry={scheduledSend}
                  now={scheduledSendNow}
                  onSendNow={() => void fireScheduledSendNow(conv.id)}
                  onRetry={() => void retryScheduledSend(conv.id)}
                  onEdit={() => void onEditScheduledSend()}
                  onCancel={() => void onCancelScheduledSend()}
                />
              </>}
            />
          </div>
        ) : null}
        {activeRun?.conversationId === conv.id &&
          workflowGateIsActionable &&
          gatingPhaseId &&
          gatingPhase &&
          !workflowGateApprovedLocally && (
          <WorkflowApprovalCard
            phaseTitle={gatingPhase.title}
            onApprove={() => {
              const runId = activeRun.id;
              const phaseId = gatingPhaseId;
              setApprovedWorkflowGate({ runId, phaseId });
              void approveGate(runId, phaseId)
                .then((ok) => {
                  if (!ok) setApprovedWorkflowGate(null);
                })
                .catch(() => setApprovedWorkflowGate(null));
            }}
            onRequestChanges={() => {
              setPendingWorkflowAction({
                runId: activeRun.id,
                phaseId: gatingPhaseId,
                type: "request_changes"
              });
              window.setTimeout(() => chatTextareaRef.current?.focus(), 0);
            }}
            onStop={() => void stopWorkflow(activeRun.id)}
          />
        )}
      </div>

      {preflightMsg && <div className="preflight-warn">{preflightMsg}</div>}

      {conv && <DelegationApprovalCard conversationId={conv.id} />}

      <div
        className={`chat-composer${variant === "mini" ? " chat-composer-mini" : ""}${queueSupported ? " message-queue-enabled" : ""}${chatAttachmentImport.dragActive ? " attachment-drop-active" : ""}${conversationDrop.dragActive ? " conversation-drop-active" : ""}`}
        onDragEnter={composerDropHandlers.onDragEnter}
        onDragLeave={composerDropHandlers.onDragLeave}
        onDragOver={composerDropHandlers.onDragOver}
        onDrop={composerDropHandlers.onDrop}
      >
        {(queueSupported || Boolean(messageQueue?.entries.length)) && <MessageQueueControl key={conv.id} conversationId={conv.id} supported={queueSupported} />}
        {conversationDrop.dragActive && <div className="conversation-drop-overlay" role="status">
          <MessagesSquare size={20} aria-hidden="true" />{t("contextShare.dropToReference")}
        </div>}
        {chatAttachmentImport.dragActive ? (
          <div className="attachment-drop-overlay" aria-hidden="true">
            {t("chat.dropAttachmentsHint")}
          </div>
        ) : null}
        {variant !== "mini" && (
          <div className="composer-context-row">
            <span>{agentDisplayName}</span>
            <div className="composer-context-trailing">
              <ComposerWorkspaceMeta
                key={conv.id}
                conversation={conv}
                project={conversationProject}
                gitInfo={composerGitInfo}
                running={running}
              />
              <span className="composer-context-divider" aria-hidden="true" />
              <ComposerApprovalSelect
                value={permissionMode}
                disabled={sending}
                onChange={(next) => {
                  setPermissionMode(next);
                  void setApprovalMode(conv.id, next);
                }}
              />
            </div>
          </div>
        )}
        {composerAccessory}
        <AttachmentTray
          attachments={pendingAttachments}
          onRemove={handleRemovePendingAttachment}
          removeDisabled={attachmentBusy || sendLock}
        />
        {referenceTags}
        <MessageSkillTags skills={messageSkills} disabled={messageSkillsDisabled}
          onRemove={skillCommands.remove} />
        <div className="composer-input-wrap">
          {chatFileMentions.active ? (
            <WorkspaceFileMentionMenu
              matches={chatFileMentions.matches}
              selectedIndex={chatFileMentions.selectedIndex}
              loading={chatFileMentions.loading}
              onSelect={chatFileMentions.selectMatch}
            />
          ) : skillCommands.active ? (
            <SlashCommandMenu anchorRef={chatTextareaRef} id={skillCommands.id} skills={skillCommands.matches} query={skillCommands.query}
              selectedIndex={skillCommands.selectedIndex} onSelect={skillCommands.select} onHighlight={skillCommands.setSelectedIndex}
              loading={skillsLoading} error={skillsError} onRetry={loadSkills} />
          ) : null}
          <textarea
            ref={chatTextareaRef}
            rows={variant === "mini" ? 2 : 3}
            value={draft}
            disabled={attachmentBusy}
            placeholder={
              placeholder ??
              (pendingWorkflowAction
                ? t("workflow.requestChangesPlaceholder")
                : queueSend ? t("messageQueue.placeholder") : sending
                ? t("chat.agentRunning")
                : messageSkills.length ? t("chat.skillTaskPlaceholder")
                : !messageSkillsDisabled && skills.some(skill => skill.enabled && skill.trusted)
                  ? t("chat.inputPlaceholderWithSlash")
                  : t("chat.inputPlaceholder"))
            }
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-controls={skillCommands.active ? skillCommands.id : undefined}
            aria-activedescendant={skillCommands.active && skillCommands.matches.length ? `${skillCommands.id}-${skillCommands.selectedIndex}` : undefined}
            onChange={event => { chatFileMentions.handleChange(event); skillCommands.handleChange(event); }}
            onBlur={skillCommands.handleBlur}
            onClick={chatFileMentions.handleCaretChange}
            onKeyUp={chatFileMentions.handleCaretChange}
            onPaste={event => { skillCommands.handlePaste(); chatAttachmentImport.handlePaste(event); }}
            onKeyDown={(e) => {
              if (chatFileMentions.handleKeyDown(e)) return;
              if (skillCommands.handleKeyDown(e)) return;
              // Keyboard navigation can return focus here while a popover is still open.
              if (running && (e.key === "Escape" || e.ctrlKey || e.metaKey) &&
                  document.querySelector(":popover-open")) return;
              if (running && conv?.id && e.key === "Escape") {
                e.preventDefault();
                void stopActive(conv.id);
                return;
              }
              if (
                running &&
                conv?.id &&
                (e.ctrlKey || e.metaKey) &&
                !e.altKey &&
                !e.shiftKey &&
                e.key.toLowerCase() === "c" &&
                e.currentTarget.selectionStart === e.currentTarget.selectionEnd
              ) {
                e.preventDefault();
                void stopActive(conv.id);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                if (!e.repeat && !voiceActive && !attachmentBusy && !sendLock && !newTaskSendLock && (!sending || queueSend)) void onSend();
              }
            }}
          />
        </div>
        <div className="voice-preview-slot" ref={voicePreviewRef} />
        <div className="chat-composer-actions">
          <div className="composer-tools">
            <ComposerAddMenu
              onOpenSpeechSettings={currentUser?.isOwner !== false && !voiceActive ? onOpenSpeechSettings : undefined}
              skills={skills}
              selectedIds={messageSkills.map(skill => skill.id)}
              requiredIds={[]}
              pluginAgent={pluginAgentForAdapter(member?.cli.adapter ?? conv?.adapter)}
              mcp={currentUser?.isOwner !== false
                ? {
                    selectedIds: conversationMcpServerIds,
                    onSelectionChange: handleMcpServerIdsChange,
                    disabled: sending,
                    cwd: conv.cwd,
                    onOpenSettings: onOpenMcpSettings
                  }
                : undefined}
              mcpUnavailable={currentUser?.isOwner === false && conversationMcpServerIds.length > 0}
              attachmentDisabled={
                (sending && !queueSupported) ||
                attachmentBusy ||
                pendingAttachments.length >= MAX_ATTACHMENTS_PER_MESSAGE
              }
              skillsDisabled={messageSkillsDisabled}
              pluginsDisabled={sending && !queueSupported}
              onSelectConversationReference={() => setReferencePickerScope(referenceScope)}
              referencesDisabled={(sending && !queueSupported) || sendLock || attachmentBusy || Boolean(pendingWorkflowAction)}
              onSelectAttachments={() => void handleSelectAttachments("chat")}
              onSelectPlugin={(plugin) =>
                insertPluginMention(draft, plugin, chatTextareaRef.current, setDraft)
              }
              onSkillsChange={skillCommands.selectIds}
            />
            <SessionConfigPicker
              className="composer-session-config"
              options={activeConversationConfigOptions ?? sessionConfigOptions}
              overrides={conv?.configOptionOverrides}
              disabled={sending}
              fallback={
                <span className="composer-hint">{t(queueSend ? "messageQueue.enterHint" : "chat.enterHint")}</span>
              }
              onChange={async (next) => {
                const prevProvider = conv?.configOptionOverrides?.provider;
                const currentProvider = next.provider;
                const member = members.find(
                  (entry) => entry.id === conv?.agentId
                );
                if (member && currentProvider !== prevProvider) {
                  const resolved = useCliExecutorStore
                    .getState()
                    .resolve(member.cli.adapter);
                  const providerProbeInput = {
                    agentId: member.id,
                    adapter: member.cli.adapter,
                    binary: member.cli.binary || resolved?.binary,
                    extraArgs: [
                      ...(resolved?.extraArgs ?? []),
                      ...(member.cli.extraArgs ?? [])
                    ],
                    env: {
                      ...(resolved?.env ?? {}),
                      ...(member.cli.env ?? {})
                    },
                    cwd: conv?.cwd || undefined,
                    configOptionOverrides: currentProvider
                      ? { provider: currentProvider }
                      : undefined
                  };
                  try {
                    let targetOptions =
                      await cliClient.getCachedSessionConfigOptions(
                        providerProbeInput
                      );
                    if (targetOptions.length === 0 && currentProvider) {
                      targetOptions =
                        await cliClient.inspectSessionConfigOptions(
                          providerProbeInput
                        );
                    }
                    if (targetOptions.length > 0) {
                      setActiveConversationConfigOptions(targetOptions);
                      const modelOpt = findMainModelConfigOption(targetOptions);
                      if (modelOpt?.currentValue) {
                        next = { ...next, model: modelOpt.currentValue };
                      }
                    }
                  } catch {
                    /* best-effort live refresh on provider switch */
                  }
                }
                if (conv?.id) {
                  void setConfigOptionOverrides(conv.id, next).catch(() => {});
                }
              }}
            />
          </div>
          <div className="composer-tail">
            {!voiceActive && variant !== "mini" && !sending && !pendingWorkflowAction && (
              <ScheduledSendControl
                adapter={member?.cli.adapter ?? conv.adapter}
                disabled={attachmentBusy || sendLock || newTaskSendLock}
                canSchedule={!!(draft.trim() || pendingAttachments.length > 0)}
                onSchedule={(fireAt, triggerKind) => void onScheduleSend(fireAt, triggerKind)}
              />
            )}
            <div className="composer-send-group">
              <VoiceInputButton
                key={conv.id}
                previewRef={voicePreviewRef}
                onActiveChange={onVoiceActive}
                hasContext={!!(pendingAttachments.length || selectedReferences.length || messageSkills.length || pendingWorkflowAction || sending || queueSend)}
                draft={draft}
                textareaRef={chatTextareaRef}
                onDraft={setDraft}
                onAutoSend={() => {
                  if (!attachmentBusy && !sendLock && !newTaskSendLock && (!sending || queueSend)) {
                    void onSend();
                  }
                }}
                onOpenSpeechSettings={onOpenSpeechSettings}
                disabled={attachmentBusy || sendLock}
              />
              {sending ? (
                <button
                  className="danger stop-icon-button"
                  type="button"
                  disabled={!running}
                  title={running ? `${t("chat.stop")} (Esc)` : t("status.starting")}
                  aria-label={running ? `${t("chat.stopAria")} (Esc)` : t("chat.startingAria")}
                  onClick={() => void stopActive(conv.id)}
                >
                  {running ? <StopIcon /> : <span className="starting-spinner">…</span>}
                </button>
              ) : null}
              {!voiceActive && (!sending || queueSupported) && (
                <button
                  className="primary send-icon-button"
                  type="button"
                  disabled={
                    sendLock ||
                    newTaskSendLock ||
                    attachmentBusy ||
                    !(draft.trim() || pendingAttachments.length > 0)
                  }
                  title={t(queueSend ? "messageQueue.enqueue" : "chat.send")}
                  aria-label={t(queueSend ? "messageQueue.enqueue" : "chat.sendAria")}
                  onClick={onSend}
                >
                  {queueSend ? <ListPlus size={17} /> : "↑"}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ComposerApprovalSelect({
  value,
  disabled,
  onChange
}: {
  value: "auto" | "ask";
  disabled?: boolean;
  onChange: (value: "auto" | "ask") => void;
}) {
  const { t } = useTranslation();
  return (
    <label className="composer-approval" title={t("chat.permissionHint")}>
      <Shield size={14} aria-hidden="true" />
      <select
        className="composer-permission-select"
        aria-label={t("chat.permission")}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value === "auto" ? "auto" : "ask")}
      >
        <option value="auto">{t("chat.approvalAuto")}</option>
        <option value="ask">{t("chat.approvalAsk")}</option>
      </select>
    </label>
  );
}

function NewTaskHome({
  voiceActive, onVoiceActive, hasReferences,
  draft,
  agentAvailability,
  checkingAgentIds,
  selectedMemberId,
  cwd,
  workspaceMode,
  branch,
  gitInfo,
  gitInfoLoading,
  workspaceRoots,
  permissionMode,
  pendingAttachments,
  taskMode,
  teams,
  selectedTeamId,
  configOptions,
  configOptionOverrides,
  configOptionsLoading,
  skills,
  skillsLoading,
  skillsError,
  onReloadSkills,
  messageSkills,
  onMessageSkills,
  referenceTags,
  referencePicker,
  onSelectConversationReference,
  mcpServerIds = [],
  onMcpServerIds,
  onOpenMcpSettings,
  onOpenSpeechSettings,
  pluginAgent,
  preflightMsg,
  onDraft,
  onMember,
  onRefreshAgents,
  onManageAgents,
  onConfigOptionOverrides,
  onCwd,
  onWorkspaceMode,
  onBranch,
  onCreateBranch,
  onPermissionMode,
  onSelectAttachments,
  onRemoveAttachment,
  attachmentBusy,
  sendLocked,
  conversationDropActive,
  attachmentDropActive,
  onAttachmentDragEnter,
  onAttachmentDragLeave,
  onAttachmentDragOver,
  onAttachmentDrop,
  onAttachmentPaste,
  onTaskMode,
  onTeam,
  selectedAdapter,
  onScheduleSend,
  onSubmit,
  variant = "default"
}: {
  voiceActive: boolean;
  onVoiceActive: (active: boolean) => void;
  hasReferences: boolean;
  draft: string;
  agentAvailability: AgentAvailabilityGroups;
  checkingAgentIds: Set<string>;
  selectedMemberId: string;
  cwd: string;
  workspaceMode: TaskWorkspaceMode;
  branch: string;
  gitInfo: GitWorkspaceInfo | null;
  gitInfoLoading: boolean;
  workspaceRoots?: string[];
  permissionMode: "auto" | "ask";
  pendingAttachments: ChatAttachment[];
  taskMode: "normal" | "team";
  teams: AnyTeam[];
  selectedTeamId: string;
  configOptions: SessionConfigOption[];
  configOptionOverrides: Record<string, string>;
  configOptionsLoading: boolean;
  skills: ReturnType<typeof useSkillStore.getState>["skills"];
  skillsLoading: boolean;
  skillsError?: string;
  onReloadSkills: () => void;
  messageSkills: SkillSnapshot[];
  onMessageSkills: (value: SkillSnapshot[]) => void;
  referenceTags: ReactNode;
  referencePicker: ReactNode;
  onSelectConversationReference: () => void;
  mcpServerIds?: string[];
  onMcpServerIds?: (ids: string[]) => void;
  onOpenMcpSettings?: () => void;
  onOpenSpeechSettings?: () => void;
  pluginAgent?: NativePluginAgent;
  preflightMsg: string | null;
  onDraft: (value: string) => void;
  onMember: (value: string) => void;
  onRefreshAgents: () => void;
  onManageAgents: () => void;
  onConfigOptionOverrides: (value: Record<string, string>) => void;
  onCwd: (value: string) => void;
  onWorkspaceMode: (value: TaskWorkspaceMode) => void;
  onBranch: (value: string) => void;
  onCreateBranch: (name: string) => Promise<void>;
  onPermissionMode: (value: "auto" | "ask") => void;
  onSelectAttachments: () => void;
  onRemoveAttachment: (id: string) => void;
  attachmentBusy: boolean;
  sendLocked: boolean;
  conversationDropActive: boolean;
  attachmentDropActive: boolean;
  onAttachmentDragEnter: (event: DragEvent) => void;
  onAttachmentDragLeave: (event: DragEvent) => void;
  onAttachmentDragOver: (event: DragEvent) => void;
  onAttachmentDrop: (event: DragEvent) => void;
  onAttachmentPaste: (event: ClipboardEvent) => void;
  onTaskMode: (value: "normal" | "team") => void;
  onTeam: (id: string) => void;
  selectedAdapter?: string;
  onScheduleSend?: (fireAt: number, triggerKind: ScheduledSendTriggerKind) => void;
  onSubmit: () => void;
  variant?: "default" | "mini";
}) {
  const { t } = useTranslation();
  const currentUser = useConversationStore((s) => s.currentUser);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const voicePreviewRef = useRef<HTMLDivElement>(null);
  const chatFontSize = useSettingsStore((s) => variant === "mini" ? undefined : s.chatFontSize);
  useAutoResizeTextarea(textareaRef, draft, `${variant}:${chatFontSize}`);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 50);
    return () => window.clearTimeout(timer);
  }, []);
  const teamMode = taskMode === "team";
  const selectedTeam = teams.find((tt) => tt.id === selectedTeamId);
  const delegationPreviewTeam =
    teamMode &&
    selectedTeam &&
    isDelegationTeam(selectedTeam) &&
    draft.trim()
      ? selectedTeam
      : undefined;
  const fileMentions = useWorkspaceFileMentions({
    value: draft,
    cwd,
    roots: workspaceRoots,
    onChange: onDraft,
    textareaRef
  });
  const skillCommands = useSkillCommands({
    draft, onDraft, skills, selected: messageSkills, onSelected: onMessageSkills,
    textareaRef, scopeKey: selectedMemberId, disabled: sendLocked || teamMode
  });
  const workspaceParts = cwd.trim().split(/[\\/]/).filter(Boolean);
  const workspaceName = workspaceParts[workspaceParts.length - 1] || cwd.trim();
  const selectWorkspace = async () => {
    try {
      const path = await cliClient.selectDirectory(cwd || undefined);
      if (path) onCwd(path);
    } catch (e) {
      console.error("Error picking directory:", e);
    }
  };

  return (
    <div
      className={`new-task-view${variant === "mini" ? " new-task-view-mini" : ""}`}
      style={chatFontStyle(chatFontSize)}
    >
      <div className="new-task-stack">
        <h1 className="new-task-title">{t("chat.heroTitle")}</h1>
        <div className="new-task-mode-tabs">
          <div
            className="new-task-mode-choices"
            role="tablist"
            aria-label={t("workflow.modeTabsAria")}
          >
            <button
              className={`new-task-mode-tab${taskMode === "normal" ? " active" : ""}`}
              type="button"
              role="tab"
              aria-selected={taskMode === "normal"}
              onClick={() => onTaskMode("normal")}
            >
              {t("workflow.normalMode")}
            </button>
            <button
              className={`new-task-mode-tab${taskMode === "team" ? " active" : ""}`}
              type="button"
              role="tab"
              aria-selected={taskMode === "team"}
              onClick={() => onTaskMode("team")}
            >
              {t("workflow.teamExecution")}
            </button>
          </div>
          {window.freebuddy?.docStudio?.openWindow && (
            <button
              className="new-task-mode-tab"
              type="button"
              onClick={() => void window.freebuddy?.docStudio?.openWindow()}
            >
              {t("docStudio.documentMode")}
            </button>
          )}
        </div>

        <section
          className={`new-task-composer${attachmentDropActive ? " attachment-drop-active" : ""}${conversationDropActive ? " conversation-drop-active" : ""}`}
          aria-label={t("chat.newTaskAria")}
          onDragEnter={onAttachmentDragEnter}
          onDragLeave={onAttachmentDragLeave}
          onDragOver={onAttachmentDragOver}
          onDrop={onAttachmentDrop}
        >
        {conversationDropActive && <div className="conversation-drop-overlay" role="status">
          <MessagesSquare size={20} aria-hidden="true" />{t("contextShare.dropToReference")}
        </div>}
        {attachmentDropActive ? (
          <div className="attachment-drop-overlay" aria-hidden="true">
            {t("chat.dropAttachmentsHint")}
          </div>
        ) : null}
        <AttachmentTray
          attachments={pendingAttachments}
          onRemove={onRemoveAttachment}
          removeDisabled={attachmentBusy || sendLocked}
        />
        {referencePicker}
        {referenceTags}
        <MessageSkillTags skills={messageSkills} disabled={sendLocked || teamMode}
          onRemove={skillCommands.remove} />
        {fileMentions.active ? (
          <WorkspaceFileMentionMenu
            matches={fileMentions.matches}
            selectedIndex={fileMentions.selectedIndex}
            loading={fileMentions.loading}
            onSelect={fileMentions.selectMatch}
          />
        ) : skillCommands.active ? (
          <SlashCommandMenu anchorRef={textareaRef} id={skillCommands.id} skills={skillCommands.matches} query={skillCommands.query}
            selectedIndex={skillCommands.selectedIndex} onSelect={skillCommands.select} onHighlight={skillCommands.setSelectedIndex}
            loading={skillsLoading} error={skillsError} onRetry={onReloadSkills} />
        ) : null}
        <textarea
          ref={textareaRef}
          autoFocus
          rows={4}
          value={draft}
          disabled={attachmentBusy}
          placeholder={t(messageSkills.length ? "chat.skillTaskPlaceholder" : !teamMode && skills.some(skill => skill.enabled && skill.trusted) ? "chat.inputPlaceholderWithSlash" : "chat.inputPlaceholder")}
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-controls={skillCommands.active ? skillCommands.id : undefined}
          aria-activedescendant={skillCommands.active && skillCommands.matches.length ? `${skillCommands.id}-${skillCommands.selectedIndex}` : undefined}
          onChange={event => { fileMentions.handleChange(event); skillCommands.handleChange(event); }}
          onBlur={skillCommands.handleBlur}
          onClick={fileMentions.handleCaretChange}
          onKeyUp={fileMentions.handleCaretChange}
          onPaste={event => { skillCommands.handlePaste(); onAttachmentPaste(event); }}
          onKeyDown={(event) => {
            if (fileMentions.handleKeyDown(event)) return;
            if (skillCommands.handleKeyDown(event)) return;
            if (event.key === "Enter" && !event.shiftKey) {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              if (!event.repeat && !voiceActive && !attachmentBusy && !sendLocked) onSubmit();
            }
          }}
        />

        <div className="voice-preview-slot" ref={voicePreviewRef} />
        <div className="new-task-toolbar">
          <div className="composer-tools">
            <ComposerAddMenu
              onOpenSpeechSettings={currentUser?.isOwner !== false && !voiceActive ? onOpenSpeechSettings : undefined}
              skills={skills}
              selectedIds={messageSkills.map(skill => skill.id)}
              pluginAgent={pluginAgent}
              mcp={currentUser?.isOwner !== false &&
                !(teamMode && selectedTeam && isDelegationTeam(selectedTeam))
                ? {
                    selectedIds: mcpServerIds,
                    onSelectionChange: (ids) => onMcpServerIds?.(ids),
                    disabled: sendLocked,
                    cwd,
                    onOpenSettings: onOpenMcpSettings
                  }
                : undefined}
              attachmentDisabled={
                attachmentBusy || pendingAttachments.length >= MAX_ATTACHMENTS_PER_MESSAGE
              }
              skillsDisabled={sendLocked || teamMode}
              pluginsDisabled={sendLocked}
              onSelectConversationReference={onSelectConversationReference}
              referencesDisabled={sendLocked || attachmentBusy}
              onSelectAttachments={onSelectAttachments}
              onSelectPlugin={(plugin) =>
                insertPluginMention(draft, plugin, textareaRef.current, onDraft)
              }
              onSkillsChange={skillCommands.selectIds}
            />
            {teamMode ? (
              <label className="new-task-team-picker" title={t("workflow.selectTeam")}>
                {teams.filter((tt) => tt.enabled).length === 0 ? (
                  <select aria-label={t("workflow.selectTeam")} disabled value="">
                    <option value="">{t("workflow.noTeams")}</option>
                  </select>
                ) : (
                  <select
                    aria-label={t("workflow.selectTeam")}
                    value={selectedTeamId}
                    onChange={(event) => onTeam(event.target.value)}
                  >
                    {teams
                      .filter((tt) => tt.enabled)
                      .map((tt) => (
                        <option key={tt.id} value={tt.id}>
                          {isDelegationTeam(tt)
                            ? `${tt.name}（${t("workflow.delegation.kindBadge")}）`
                            : workflowTeamName(tt, t)}
                        </option>
                      ))}
                  </select>
                )}
              </label>
            ) : (
              <AgentPicker
                groups={agentAvailability}
                selectedId={selectedMemberId}
                checkingIds={checkingAgentIds}
                disabled={sendLocked}
                onChange={onMember}
                onOpen={onRefreshAgents}
                onManage={onManageAgents}
              />
            )}
            {!teamMode ? (
              <SessionConfigPicker
                className="composer-session-config new-task-session-config"
                options={configOptions}
                overrides={configOptionOverrides}
                disabled={sendLocked || configOptionsLoading}
                fallback={
                  configOptionsLoading ? (
                    <span className="composer-hint">{t("chat.modelLoading")}</span>
                  ) : null
                }
                onChange={onConfigOptionOverrides}
              />
            ) : null}
          </div>
          <div className="new-task-toolbar-tail">
            {!voiceActive && variant !== "mini" && !teamMode && onScheduleSend ? (
              <ScheduledSendControl
                adapter={selectedAdapter}
                disabled={
                  sendLocked ||
                  attachmentBusy ||
                  !agentAvailability.available.some(
                    (entry) => entry.member.id === selectedMemberId
                  )
                }
                canSchedule={!!(draft.trim() || pendingAttachments.length > 0)}
                onSchedule={onScheduleSend}
              />
            ) : null}
            <div className="composer-send-group">
              <VoiceInputButton
                previewRef={voicePreviewRef}
                onActiveChange={onVoiceActive}
                hasContext={!!(pendingAttachments.length || hasReferences || messageSkills.length || teamMode)}
                draft={draft}
                textareaRef={textareaRef}
                onDraft={onDraft}
                onAutoSend={() => {
                  if (!attachmentBusy && !sendLocked) onSubmit();
                }}
                onOpenSpeechSettings={onOpenSpeechSettings}
                disabled={sendLocked || attachmentBusy}
              />
              {!voiceActive && (
                <button
                  className="new-task-send send-icon-button"
                  type="button"
                  disabled={
                    sendLocked ||
                    attachmentBusy ||
                    !(draft.trim() || pendingAttachments.length > 0) ||
                    (teamMode
                      ? !selectedTeamId
                      : !agentAvailability.available.some(
                          (entry) => entry.member.id === selectedMemberId
                        ))
                  }
                  title={
                    teamMode ? t("workflow.teamExecution") : t("chat.startTask")
                  }
                  aria-label={
                    teamMode ? t("workflow.teamExecution") : t("chat.startTask")
                  }
                  onClick={onSubmit}
                >
                  ↑
                </button>
              )}
            </div>
          </div>
        </div>

      </section>

      <div
        className={`new-task-context-bar${cwd ? " has-workspace" : ""}`}
        data-testid="new-task-context-bar"
        aria-label={t("chat.taskContextAria")}
      >
        <div className="new-task-context-workspace" title={cwd || t("chat.selectCwd")}>
          <button
            className="new-task-context-control new-task-context-project"
            type="button"
            title={cwd ? t("chat.changeWorkspace") : t("chat.selectCwd")}
            onClick={selectWorkspace}
          >
            <Folder aria-hidden="true" />
            <span>{cwd ? workspaceName : t("chat.workspace")}</span>
          </button>
          {cwd ? (
            <button
              className="new-task-context-remove"
              type="button"
              title={t("chat.removeWorkspace")}
              aria-label={t("chat.removeWorkspace")}
              onClick={() => onCwd("")}
            >
              <X aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {cwd ? (
          <>
            <TaskContextDropdown
              ariaLabel={t("chat.branchAria")}
              className="task-context-dropdown-branch"
              createCancelLabel={t("chat.createBranchCancel")}
              createConfirmLabel={t("chat.createBranchConfirm")}
              createLabel={t("chat.createBranch")}
              createNameLabel={t("chat.createBranchName")}
              disabled={
                sendLocked ||
                gitInfoLoading ||
                !gitInfo?.isGitRepository ||
                gitInfo.branches.length === 0
              }
              icon={<GitBranch />}
              emptyLabel={t("chat.branchNoMatches")}
              options={
                gitInfo?.isGitRepository
                  ? gitInfo.branches.map((entry) => ({
                      value: entry,
                      label: entry
                    }))
                  : []
              }
              value={
                gitInfoLoading
                  ? t("chat.branchLoading")
                  : gitInfo?.isGitRepository
                    ? branch
                    : t("chat.notGitRepository")
              }
              optionIcon={<GitBranch />}
              searchableAfter={7}
              searchPlaceholder={t("chat.branchSearch", {
                workspace: workspaceName
              })}
              sectionLabel={t("chat.branches")}
              onChange={onBranch}
              onCreate={onCreateBranch}
            />

            <TaskContextDropdown
              ariaLabel={t("chat.workspaceModeAria")}
              disabled={
                sendLocked ||
                gitInfoLoading ||
                !gitInfo?.isGitRepository
              }
              icon={<Laptop />}
              options={[
                { value: "local", label: t("chat.workspaceModeLocal") },
                {
                  value: "worktree",
                  label: t("chat.workspaceModeWorktree")
                }
              ]}
              value={workspaceMode}
              onChange={(value) =>
                onWorkspaceMode(value as TaskWorkspaceMode)
              }
            />
          </>
        ) : null}
        <ComposerApprovalSelect
          value={permissionMode}
          disabled={sendLocked}
          onChange={onPermissionMode}
        />
      </div>

      {preflightMsg && <div className="preflight-warn new-task-warn">{preflightMsg}</div>}

      <NewTaskUnreadConversations />
      </div>
    </div>
  );
}
