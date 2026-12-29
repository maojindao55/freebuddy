/**
 * Chat page controller (route `pages/chat/chat?conversationId=...`).
 *
 * Transcript (newest window first, older history through the store cursor) plus — only when the
 * App write gate is open — a plain-text composer, the live run card with a stop control, and
 * permission/authentication decision cards. Writes go through the App's typed APIs.
 * Live run state lives in the App `RunStore`, so leaving the page never loses streamed progress.
 *
 * Message text is rendered through `renderMessageText`: plain text, control characters removed,
 * length bounded. Nothing is interpreted as HTML, Markdown or a URL.
 *
 * Lifecycle notes: the page is torn down on `onUnload`; a message page that was already in flight
 * then resolves into the App-owned store but never calls `setData` here, because every render is
 * gated on `started`.
 */

import type { AdminConnection } from "../../services/adminConnection";
import { subscribeHostUpdates } from "../../services/pageSubscriptions";
import { describeErrorCode, isTransientReadError } from "../../stores/connectionStore";
import { buildChatView, butlerRoute, chatRoute, formatAttachmentSize, type ChatView } from "../../services/pageViews";
import type { ImagePreviewState } from "../../services/attachmentClient";
import { MAX_MESSAGES_PER_THREAD } from "../../stores/messageStore";
import type { InputEventLike, PageRuntime } from "../../platform/pageRuntime";
import type { WechatApi } from "../../platform/wechatApi";
import { MAX_MESSAGE_ATTACHMENTS, type ConversationModel, type MessageAttachment, type RemoteId } from "../../protocol/remote.generated";
import type { DecisionKind } from "../../services/actionFlow";
import { buildUsagePillView, type UsagePillView } from "../../services/usageView";
import {
  buildChatButlerCompanionView,
  EMPTY_CHAT_BUTLER_COMPANION,
  isButlerAgentId,
  type ChatButlerCompanionView
} from "../../services/butlerView";
import {
  buildScheduledSendView,
  EMPTY_CHAT_SCHEDULED_SEND,
  formatLocalDateInput,
  formatLocalTimeInput,
  parseLocalDateTimeMs,
  pickQuotaResetTargetMs,
  SCHEDULED_SEND_PRESET_MINUTES,
  type ArmedScheduleDraft,
  type ChatScheduledSendView
} from "../../services/scheduledSendView";
import {
  buildDigestView,
  EMPTY_DIGEST_RAIL,
  EMPTY_DIGEST_SHEET,
  type DigestRailView,
  type DigestSheetView
} from "../../services/digestView";
import { isAgentIconKey } from "../../utils/agentAvatar";

export { EMPTY_DIGEST_RAIL, EMPTY_DIGEST_SHEET, EMPTY_CHAT_BUTLER_COMPANION, EMPTY_CHAT_SCHEDULED_SEND };

export interface ChatModelPicker {
  readonly open: boolean;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly current: ConversationModel | null;
  readonly models: readonly ConversationModel[];
  readonly error: string;
}

export const EMPTY_MODEL_PICKER: ChatModelPicker = {
  open: false, loading: false, saving: false, current: null, models: [], error: ""
};

interface GalleryImage {
  readonly attachmentId: RemoteId;
  readonly src: string;
  readonly sizeLabel: string;
  readonly originalStatus?: ImagePreviewState["originalStatus"];
}

interface ImageGallery {
  readonly items: readonly GalleryImage[];
  readonly current: number;
}

export interface ChatPageData extends ChatView {
  /** Keep the existing input mounted but disabled while reconnecting to the same host. */
  readonly showComposer: boolean;
  readonly modelPicker: ChatModelPicker;
  readonly canPickModel: boolean;
  readonly attachmentPickerOpen: boolean;
  readonly imageGallery: ImageGallery | null;
  /** Plan usage of the provider behind this conversation's agent (Codex / Antigravity only). */
  readonly usagePill: UsagePillView | null;
  readonly usageSheetOpen: boolean;
  readonly digestRail: DigestRailView;
  readonly digestSheet: DigestSheetView;
  readonly butlerCompanion: ChatButlerCompanionView;
  readonly scheduledSend: ChatScheduledSendView;
  readonly highlightedMessageId: string;
}

export interface ChatControllerOptions {
  readonly connection: AdminConnection;
  readonly runtime: PageRuntime;
  readonly api?: WechatApi;
  readonly conversationId: RemoteId;
  readonly initialMessageId?: RemoteId | null;
  readonly setData: (data: ChatPageData) => void;
  readonly onScrollToAnchor?: (anchorId: string) => void;
  readonly scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  /** True when the credential in force is the WeChat administrator (labels only, not a gate). */
  readonly isWechatAdmin?: () => boolean;
  /** True when the local Demo Sandbox session is active (labels only, not a gate). */
  readonly isDemo?: () => boolean;
}

export interface ChatController {
  start(): void;
  stop(): void;
  render(): void;
  refresh(): void;
  retryMessages(): void;
  loadOlder(): void;
  onDraftInput(event: InputEventLike): void;
  onSend(event?: InputEventLike): void;
  onOpenAttachPicker(): void;
  onCloseAttachPicker(): void;
  onPickImageAttachment(): void;
  onPickFileAttachment(): void;
  onRemoveDraftAttachment(localId: unknown): void;
  onRetryDraftAttachment(localId: unknown): void;
  onPreviewMessageImage(attachmentId: unknown, messageId: unknown, original?: boolean): void;
  onGalleryChange(current: number): void;
  onDownloadGalleryOriginal(attachmentId: unknown): void;
  onCloseImageGallery(): void;
  onGalleryImageError(attachmentId: unknown): void;
  onMessageImageError(attachmentId: unknown, messageId: unknown): void;
  onOpenMessageAttachment(attachmentId: unknown, messageId: unknown): void;
  onForwardMessageAttachment(attachmentId: unknown, messageId: unknown): void;
  onOpenModelPicker(): void;
  onCloseModelPicker(): void;
  onSelectModel(modelId: unknown): void;
  onStopRun(): void;
  onConfirmStop(): void;
  onApproveDecision(decisionId: unknown, kind: unknown): void;
  onDenyDecision(decisionId: unknown, kind: unknown): void;
  onConfirmDecision(decisionId: unknown): void;
  onAgentAvatarError(iconKey: unknown): void;
  onToggleMessageExpand(messageId: unknown): void;
  onOpenUsage(): void;
  onRefreshUsage(): void;
  onCloseUsage(): void;
  onOpenDigest(): void;
  onCloseDigest(): void;
  onSelectDigestTopic(topicId: unknown): void;
  onScrubDigest(topicIndex: number | null): void;
  onCommitScrubDigest(topicIndex: number | null): void;
  setActiveTopicIndex(topicIndex: number): void;
  onOpenButlerWorkbench(): void;
  onApproveButlerInbox(inboxId: unknown): void;
  onDismissButlerInbox(inboxId: unknown): void;
  onOpenButlerTarget(targetConversationId: unknown): void;
  onInspectButlerWorktree(dispatchId: unknown): void;
  onCancelButlerDispatch(dispatchId: unknown): void;
  onApplyButlerWorktree(dispatchId: unknown): void;
  onTapSchedulePill(): void;
  onClearArmedSchedule(): void;
  onCloseSchedulePicker(): void;
  onSelectSchedulePreset(minutes: unknown): void;
  onSelectScheduleQuotaReset(): void;
  onScheduleDateChange(event: InputEventLike): void;
  onScheduleTimeChange(event: InputEventLike): void;
  onConfirmCustomSchedule(): void;
  onCloseScheduleDetail(): void;
  onSendScheduledNow(): void;
  onEditScheduledSend(): void;
  onCancelScheduledSend(): void;
}

import type { MessageSummary } from "../../protocol/remote.generated";

function asDecisionKind(value: unknown): DecisionKind | null {
  return value === "permission" || value === "authentication" ? value : null;
}

function findStoredAttachment(
  messages: readonly MessageSummary[],
  messageId: string,
  attachmentId: string
): MessageAttachment | null {
  const msg = messages.find((item) => item.messageId === messageId);
  if (!msg?.attachments) return null;
  return msg.attachments.find((att) => att.attachmentId === attachmentId) ?? null;
}

export function createChatController(options: ChatControllerOptions): ChatController {
  const { connection, runtime, conversationId } = options;
  let started = false;
  let lastStatus: string | null = null;
  let lastRunStatus: string | null = null;
  let lastThreadRef: unknown = undefined;
  let lastTitle: string | null | undefined = undefined;
  let lastAgentsRef: unknown = undefined;
  let lastDraftSnapshot: string | undefined = undefined;
  let lastSendStateRef: unknown = undefined;
  let lastDraftAttachmentsRef: unknown = undefined;
  let lastRunRef: unknown = undefined;
  let lastDecisionRefs: readonly unknown[] = [];
  let lastStopStateRef: unknown = undefined;
  let lastDecisionActionRefs: readonly unknown[] = [];
  let composerHostId: string | null = null;
  // The page survives onHide. Keep its scroll baseline until the controller is
  // discarded so an unchanged thread doesn't force a second initial scroll.
  let wasLoaded = false;
  let lastMessageCount = 0;
  let lastLiveRunId: string | null = null;
  let lastLiveReply = "";
  let lastDecisionCount = 0;
  let olderLoadsInFlight = 0;
  let loadInFlight = false;
  let pendingRefresh = false;
  let retryMessagesHost: RemoteId | null = null;
  let retryModelsHost: RemoteId | null = null;
  let unsubscribeConnection: (() => void) | null = null;
  let unsubscribeMessages: (() => void) | null = null;
  let unsubscribeConversations: (() => void) | null = null;
  let unsubscribeHost: (() => void) | null = null;
  let unsubscribeSends: (() => void) | null = null;
  let unsubscribeRuns: (() => void) | null = null;
  let unsubscribeActions: (() => void) | null = null;
  let unsubscribeEvents: (() => void) | null = null;
  let unsubscribeUsage: (() => void) | null = null;
  let unsubscribeDigest: (() => void) | null = null;
  let unsubscribeAttachments: (() => void) | null = null;
  let unsubscribeButler: (() => void) | null = null;
  let unsubscribeScheduledSend: (() => void) | null = null;
  let usageSheetOpen = false;
  let digestSheetOpen = false;
  let attachmentPickerOpen = false;
  let attachmentActionInFlight = false;
  let pendingImage: { hostId: string; messageId: string; attachmentId: string; original: boolean } | null = null;
  let gallery: { hostId: RemoteId; messageId: RemoteId; view: ImageGallery } | null = null;
  let previewTimer: ReturnType<typeof setTimeout> | null = null;
  let schedulePickerOpen = false;
  let scheduleDetailOpen = false;
  let armedSchedule: ArmedScheduleDraft | null = null;
  let scheduleCustomDate = "";
  let scheduleCustomTime = "";
  let scheduleCustomError = "";
  let scheduleTickTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduleHostId = connection.getHostId();
  let activeTopicIndex: number | null = null;
  let scrubTopicIndex: number | null = null;
  let jumpingTopicId = "";
  let highlightedMessageId = "";
  let jumpToken = 0;
  let pendingInitialMessageId: RemoteId | null = options.initialMessageId ?? null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let postRunDigestTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleTimer = options.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));
  const failedAgentIcons = new Set<string>();
  const expandedMessageIds = new Set<string>();
  let modelPicker = EMPTY_MODEL_PICKER;
  let modelHostId = connection.getHostId();
  let modelOperation = 0;

  function cancelImagePreview(): void {
    pendingImage = null;
    if (previewTimer !== null) clearTimer(previewTimer);
    previewTimer = null;
  }

  function showPendingImage(downloadedPath?: string): void {
    const request = pendingImage;
    if (!request || (request.original && !downloadedPath)) return;
    const { hostId, messageId, attachmentId } = request;
    if (!started || connection.getHostId() !== hostId) return cancelImagePreview();
    const message = connection.stores.messages.thread(conversationId).items.find(m => m.messageId === messageId);
    const images = message?.attachments?.filter(att => att.kind === "image") ?? [];
    if (!images.some(att => att.attachmentId === attachmentId)) return cancelImagePreview();

    // Freeze the swipe order at open time. New background thumbnails must not move the
    // current image, and passing a media ticket here would stream the original again.
    const items: GalleryImage[] = [];
    for (const image of images) {
      const id = image.attachmentId;
      const cached = connection.attachments.imageSrc?.(hostId, id);
      const src = (id === attachmentId && downloadedPath) || cached?.originalSrc || cached?.src;
      if (!src) continue;
      items.push({
        attachmentId: id,
        src,
        sizeLabel: formatAttachmentSize(image.size),
        ...(cached?.originalStatus ? { originalStatus: cached.originalStatus } : {})
      });
    }
    const current = items.findIndex(item => item.attachmentId === attachmentId);
    if (current < 0) return;
    cancelImagePreview();
    // Native preview has no slot for a download button. Keep it for all-local originals.
    if (items.some(item => item.originalStatus) || !options.api?.previewImage) {
      gallery = { hostId, messageId, view: { items, current } };
      render();
      return;
    }
    void options.api.previewImage({ current: items[current].src, urls: items.map(item => item.src) }).catch(() => {
      if (!started || connection.getHostId() !== hostId) return;
      connection.attachments.invalidateImagePreview?.(hostId, attachmentId);
      runtime.showToast({ title: "图片预览失败，请重试", icon: "none" });
    });
  }

  function onAttachmentChange(): void {
    if (gallery && gallery.hostId === connection.getHostId()) {
      const { hostId, view } = gallery;
      const items = view.items.map(item => {
        if (!item.originalStatus) return item;
        const cached = connection.attachments.imageSrc?.(hostId, item.attachmentId);
        if (cached?.originalSrc) {
          return { attachmentId: item.attachmentId, sizeLabel: item.sizeLabel, src: cached.originalSrc };
        }
        const originalStatus = cached?.originalStatus ?? "available";
        return originalStatus === item.originalStatus ? item : { ...item, originalStatus };
      });
      if (items.some((item, index) => item !== view.items[index])) {
        gallery.view = { ...view, items };
      }
    }
    if (pendingImage) {
      const { hostId, attachmentId, original } = pendingImage;
      if (connection.getHostId() !== hostId) cancelImagePreview();
      else if (!original) {
        const preview = connection.attachments.imageSrc?.(hostId, attachmentId);
        if (preview?.failed) cancelImagePreview();
        else if (preview?.src) showPendingImage();
      }
    }
    render();
  }

  function clearHighlightTimer(): void {
    if (highlightTimer !== null) {
      clearTimer(highlightTimer);
      highlightTimer = null;
    }
  }

  function clearPostRunDigestTimer(): void {
    if (postRunDigestTimer !== null) {
      clearTimer(postRunDigestTimer);
      postRunDigestTimer = null;
    }
  }

  function clearScheduleTickTimer(): void {
    if (scheduleTickTimer !== null) {
      clearTimer(scheduleTickTimer);
      scheduleTickTimer = null;
    }
  }

  function syncScheduleTickTimer(): void {
    const entry = connection.scheduledSend?.entry(conversationId) ?? null;
    const needsTick =
      started &&
      ((entry !== null && entry.status === "pending") ||
        schedulePickerOpen ||
        scheduleDetailOpen ||
        armedSchedule !== null);
    if (!needsTick) {
      clearScheduleTickTimer();
      return;
    }
    if (scheduleTickTimer !== null) return;
    scheduleTickTimer = scheduleTimer(() => {
      scheduleTickTimer = null;
      if (!started) return;
      render();
      syncScheduleTickTimer();
    }, 1_000);
  }

  function resetScheduleLocalUi(): void {
    schedulePickerOpen = false;
    scheduleDetailOpen = false;
    armedSchedule = null;
    scheduleCustomError = "";
    clearScheduleTickTimer();
  }

  function initScheduleCustomInputs(nowMs: number): void {
    const target = nowMs + 60 * 60_000;
    scheduleCustomDate = formatLocalDateInput(target);
    scheduleCustomTime = formatLocalTimeInput(target);
    scheduleCustomError = "";
  }

  function readyScheduleDraft(): { content: string; attachmentIds: RemoteId[]; hasDraft: boolean; uploading: boolean; failed: boolean } {
    const content = connection.sends.draft(conversationId);
    const attachments = connection.sends.attachments(conversationId);
    const uploading = attachments.some((item) => item.status === "uploading");
    const failed = attachments.some((item) => item.status === "error");
    const attachmentIds = attachments
      .map((item) => item.attachment?.attachmentId)
      .filter((id): id is RemoteId => typeof id === "string" && id.length > 0);
    return {
      content,
      attachmentIds,
      hasDraft: content.trim().length > 0 || attachmentIds.length > 0,
      uploading,
      failed
    };
  }

  function submitScheduledSend(params: {
    triggerKind: ArmedScheduleDraft["triggerKind"];
    delayMs?: number;
    fireAtMs: number;
  }): void {
    if (!started || !connection.canWrite()) return;
    const draftInfo = readyScheduleDraft();
    if (draftInfo.uploading) {
      runtime.showToast({ title: "附件正在上传，请稍候", icon: "none" });
      return;
    }
    if (draftInfo.failed) {
      runtime.showToast({ title: "有附件上传失败，请重试或移除", icon: "none" });
      return;
    }
    if (!draftInfo.hasDraft) {
      armedSchedule = {
        triggerKind: params.triggerKind,
        ...(params.delayMs !== undefined ? { delayMs: params.delayMs } : {}),
        fireAtMs: params.fireAtMs
      };
      schedulePickerOpen = false;
      scheduleCustomError = "";
      render();
      syncScheduleTickTimer();
      return;
    }
    const payload = {
      conversationId,
      content: draftInfo.content,
      ...(draftInfo.attachmentIds.length > 0 ? { attachmentIds: draftInfo.attachmentIds } : {}),
      triggerKind: params.triggerKind,
      ...(params.delayMs !== undefined
        ? { delayMs: params.delayMs }
        : { fireAt: new Date(params.fireAtMs).toISOString() })
    };
    void connection.scheduledSend.set(payload).then((outcome) => {
      if (!started) return;
      if (outcome.ok) {
        connection.sends.clearDraft(conversationId);
        armedSchedule = null;
        schedulePickerOpen = false;
        scheduleCustomError = "";
        runtime.showToast({ title: outcome.message ?? "已设置定时发送", icon: "success" });
      } else {
        runtime.showToast({ title: outcome.message, icon: "none" });
      }
      render();
      syncScheduleTickTimer();
    });
  }

  function triggerHighlight(messageId: string): void {
    clearHighlightTimer();
    highlightedMessageId = messageId;
    highlightTimer = scheduleTimer(() => {
      highlightTimer = null;
      if (!started) return;
      highlightedMessageId = "";
      render();
    }, 1_600);
  }

  function titleOf(): string | null {
    const match = connection.stores.conversations
      .getState()
      .items.find((item) => item.conversationId === conversationId);
    return match === undefined ? null : match.title;
  }

  function build(): ChatPageData {
    const thread = connection.stores.messages.thread(conversationId);
    const hostId = connection.getHostId();
    if (gallery && (gallery.hostId !== hostId || !thread.items.some(m => m.messageId === gallery?.messageId))) {
      gallery = null;
    }
    const isOnline = connection.stores.connection.getState().status === "online";
    if (hostId && isOnline) {
      const newestImageIds: RemoteId[] = [];
      const otherAttachmentIds: RemoteId[] = [];
      for (let i = thread.items.length - 1; i >= 0; i -= 1) {
        const message = thread.items[i];
        if (!message.attachments) continue;
        for (const att of message.attachments) {
          if (att.kind === "image") {
            newestImageIds.push(att.attachmentId);
          } else {
            otherAttachmentIds.push(att.attachmentId);
          }
        }
      }
      if (newestImageIds.length > 0) {
        if (typeof connection.attachments.ensureImagePreviews === "function") {
          connection.attachments.ensureImagePreviews(hostId, newestImageIds);
        } else {
          connection.attachments.ensureTickets(hostId, newestImageIds);
        }
      }
      if (otherAttachmentIds.length > 0) {
        connection.attachments.ensureTickets(hostId, otherAttachmentIds);
      }
    }

    const view = buildChatView(
      conversationId,
      titleOf(),
      thread,
      connection.stores.connection.getState(),
      {
        enabled: connection.canWrite(),
        draft: connection.sends.draft(conversationId),
        state: connection.sends.state(conversationId),
        draftAttachments: connection.sends.attachments(conversationId)
      },
      {
        run: connection.stores.runs.latestRunForConversation(conversationId),
        decisions: connection.stores.runs.decisionsForConversation(conversationId),
        stopState: (() => {
          const run = connection.stores.runs.latestRunForConversation(conversationId);
          return run === null ? null : connection.actions.stopState(run.runId);
        })(),
        decisionState: (decisionId) => connection.actions.decisionState(decisionId),
        agents: connection.stores.host.getState().agents,
        failedAgentIcons,
        expandedMessageIds,
        isWechatAdmin: options.isWechatAdmin?.() === true,
        isDemo: options.isDemo?.() === true,
        resolveMediaUrl: hostId ? (attachmentId) => connection.attachments.mediaUrl(hostId, attachmentId) : undefined,
        resolveImagePreview: hostId && typeof connection.attachments.imageSrc === "function"
          ? (attachmentId) => connection.attachments.imageSrc!(hostId, attachmentId)
          : undefined
      }
    );
    const status = view.banner.status;
    const reconnecting = status === "connecting" || status === "authenticating" || status === "backoff";
    const picker = connection.getHostId() === modelHostId ? modelPicker : EMPTY_MODEL_PICKER;
    const agentId = thread.conversationAgent?.agentId ??
      connection.stores.conversations.getState().conversationAgents?.[conversationId]?.agentId;
    const usagePill = buildUsagePillView(
      connection.usage.getState(),
      agentId,
      undefined,
      picker.current?.name,
      failedAgentIcons
    );
    const loadedMessageIds = new Set(view.messages.map((item) => item.id));
    const { digestRail, digestSheet } = buildDigestView({
      entry: connection.digest.getState(conversationId),
      sheetOpen: digestSheetOpen,
      activeTopicIndex,
      scrubTopicIndex,
      jumpingTopicId,
      loadedMessageIds
    });
    const butlerState = connection.butler.getState();
    const isButlerConversation =
      isButlerAgentId(agentId) || butlerState.defaultConversationId === conversationId;
    const butlerCompanion = buildChatButlerCompanionView({
      butler: butlerState,
      conversationId,
      isButlerConversation,
      hasHost: hostId !== null,
      isOnline,
      canWrite: connection.canWrite()
    });
    if (scheduleHostId !== hostId) {
      scheduleHostId = hostId;
      resetScheduleLocalUi();
    }
    const scheduledState = connection.scheduledSend?.getState();
    const scheduledEntry = scheduledState?.entries[conversationId] ?? null;
    if (scheduledEntry !== null) {
      schedulePickerOpen = false;
      armedSchedule = null;
    } else if (scheduleDetailOpen) {
      scheduleDetailOpen = false;
    }
    const scheduledNowMs = connection.scheduledSend?.nowHostMs() ?? Date.now();
    const draftInfo = readyScheduleDraft();
    const scheduledSend = scheduledState
      ? buildScheduledSendView({
          canSend: view.canSend,
          unsupported: scheduledState.unsupported,
          entry: scheduledEntry,
          busy: scheduledState.busyByConversation[conversationId] === true,
          armed: armedSchedule,
          pickerOpen: schedulePickerOpen,
          detailOpen: scheduleDetailOpen,
          customDate: scheduleCustomDate,
          customTime: scheduleCustomTime,
          customError: scheduleCustomError,
          hasDraft: draftInfo.hasDraft,
          nowMs: scheduledNowMs,
          usageState: connection.usage.getState(),
          agentId,
          modelName: picker.current?.name
        })
      : EMPTY_CHAT_SCHEDULED_SEND;
    return {
      ...view,
      showComposer: view.canSend || (reconnecting && hostId !== null && hostId === composerHostId),
      modelPicker: picker,
      canSubmit: view.canSubmit && !picker.saving && !(scheduledState?.busyByConversation[conversationId] === true),
      canPickModel: view.canSend && !view.activeRun?.isRunning &&
        view.sendPhase !== "sending" && view.sendPhase !== "unknown" && !picker.saving,
      attachmentPickerOpen: attachmentPickerOpen && view.canAttach,
      imageGallery: gallery?.view ?? null,
      usagePill,
      usageSheetOpen: usageSheetOpen && usagePill !== null,
      digestRail,
      digestSheet,
      butlerCompanion,
      scheduledSend,
      highlightedMessageId
    };
  }

  function setModelPicker(patch: Partial<ChatModelPicker>): void {
    modelPicker = { ...modelPicker, ...patch };
    render();
  }

  async function loadModels(operation: number): Promise<boolean> {
    retryModelsHost = null;
    const result = await connection.reads.listConversationModels(conversationId);
    if (operation !== modelOperation || modelHostId !== connection.getHostId()) return false;
    if (!result.ok) {
      if (isTransientReadError(result.error)) retryModelsHost = modelHostId;
      const error = result.error.code === "method_not_allowed" ? "当前桌面端或 Relay 版本还不支持模型切换"
        : (describeErrorCode(result.error.code) || "无法读取模型列表") + "，请重试";
      setModelPicker({ loading: false, models: [], error });
      return false;
    }
    setModelPicker({ loading: false, models: result.value.models, current: result.value.current ?? null, error: "" });
    return true;
  }

  function refreshModels(open = false): void {
    if (!connection.canWrite()) return;
    const hostId = connection.getHostId();
    if (modelHostId !== hostId) {
      modelHostId = hostId;
      modelPicker = EMPTY_MODEL_PICKER;
    }
    if (modelPicker.saving) return;
    if (modelPicker.loading) {
      if (open) setModelPicker({ open: true });
      return;
    }
    const operation = ++modelOperation;
    setModelPicker({ open: open || modelPicker.open, loading: true, error: "" });
    void loadModels(operation);
  }

  async function selectModel(model: ConversationModel): Promise<void> {
    const operation = ++modelOperation;
    setModelPicker({ saving: true, error: "" });
    const result = await connection.writes.setConversationModel({ conversationId, modelId: model.modelId });
    if (operation !== modelOperation || modelHostId !== connection.getHostId()) return;
    if (result.ok) {
      setModelPicker({ saving: false, open: false, current: result.ack.current });
      return;
    }
    if (result.error.unknownOutcome) {
      const refreshed = await loadModels(operation);
      if (operation !== modelOperation || modelHostId !== connection.getHostId()) return;
      if (refreshed && modelPicker.current?.modelId === model.modelId) {
        setModelPicker({ saving: false, open: false });
        return;
      }
      setModelPicker({ saving: false, error: "未能确认模型切换，请重新查看当前模型" });
      return;
    }
    setModelPicker({ saving: false, error: result.error.code === "conflict"
      ? "会话正在运行或该模型已不可用，请重试"
      : "模型切换失败，请重试" });
  }

  function render(): void {
    if (!started) {
      return;
    }
    const view = build();
    composerHostId = view.showComposer ? connection.getHostId() : null;
    const threadLoaded = connection.stores.messages.thread(conversationId).loaded;
    const liveRun = view.activeRun?.isRunning ? view.activeRun : null;
    const liveReply = liveRun ? view.messages.find(message => message.id === liveRun.replyMessageId)?.text ?? "" : "";
    const messageCount = view.messages.length;
    const decisionCount = view.decisions.length;

    const becameLoaded = !wasLoaded && threadLoaded && (messageCount > 0 || liveRun !== null || decisionCount > 0);
    const hasNewMessages = wasLoaded && messageCount > lastMessageCount;
    const hasLiveRunUpdate = liveRun !== null && (liveRun.runId !== lastLiveRunId || liveReply !== lastLiveReply);
    const hasNewDecisions = decisionCount > lastDecisionCount;
    const shouldScroll =
      pendingInitialMessageId === null &&
      olderLoadsInFlight === 0 &&
      (becameLoaded || hasNewMessages || hasLiveRunUpdate || hasNewDecisions);

    wasLoaded = threadLoaded;
    lastMessageCount = messageCount;
    lastLiveRunId = liveRun?.runId ?? null;
    lastLiveReply = liveReply;
    lastDecisionCount = decisionCount;

    options.setData(view);
    if (shouldScroll) {
      runtime.scrollToBottom?.({
        immediate: hasLiveRunUpdate || becameLoaded,
        force: becameLoaded || hasNewMessages || hasNewDecisions
      });
    }
  }

  async function load(refresh: boolean, retryDropped = true): Promise<void> {
    if (loadInFlight) {
      if (refresh) {
        pendingRefresh = true;
      }
      return;
    }
    if (connection.stores.connection.getState().status !== "online") {
      render();
      return;
    }
    const hostId = connection.getHostId();
    let dropped = false;
    if (refresh) retryMessagesHost = null;
    loadInFlight = true;
    try {
      const result = await connection.state.loadMessages(conversationId, refresh);
      if (!result.ok && refresh && started && hostId && hostId === connection.getHostId()) {
        if (result.retryOnHostOnline) retryMessagesHost = hostId;
        // A new baseline supersedes pending reads but contains no chat history.
        // Re-read once against it without ever chasing a switch to a different host.
        dropped = result.reason === "dropped" && retryDropped;
      }
    } finally {
      loadInFlight = false;
    }
    render();
    if (pendingRefresh && started) {
      pendingRefresh = false;
      void load(true);
    } else if (dropped && started) {
      await load(true, false);
    }
  }

  function handleConnectionChange(): void {
    const status = connection.stores.connection.getState().status;
    const previous = lastStatus;
    lastStatus = status;
    if (status === "online" && previous !== "online") {
      connection.markConversationRead(conversationId);
      void load(true).then(() => consumeInitialMessageJump());
      refreshModels();
      void connection.usage.refresh();
      void connection.digest.refresh(conversationId);
      void connection.butler.refreshOverview();
      void connection.scheduledSend?.refresh(conversationId);
    }
    render();
  }

  function sameRefList(a: readonly unknown[], b: readonly unknown[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function snapshotRelevantSlices(): void {
    lastThreadRef = connection.stores.messages.getState().threads[conversationId] ?? null;
    lastTitle = titleOf();
    lastAgentsRef = connection.stores.host.getState().agents;
    lastDraftSnapshot = connection.sends.draft(conversationId);
    lastSendStateRef = connection.sends.state(conversationId);
    lastDraftAttachmentsRef = connection.sends.attachments(conversationId);
    const run = connection.stores.runs.latestRunForConversation(conversationId);
    const decisions = connection.stores.runs.decisionsForConversation(conversationId);
    lastRunRef = run;
    lastDecisionRefs = decisions;
    lastStopStateRef = run === null ? null : connection.actions.stopState(run.runId);
    lastDecisionActionRefs = decisions.map((item) => connection.actions.decisionState(item.decisionId));
  }

  function handleMessagesChange(): void {
    const nextThread = connection.stores.messages.getState().threads[conversationId] ?? null;
    if (nextThread === lastThreadRef) return;
    lastThreadRef = nextThread;
    render();
  }

  function handleConversationsChange(): void {
    const nextTitle = titleOf();
    if (nextTitle === lastTitle) return;
    lastTitle = nextTitle;
    render();
  }

  function handleHostChange(freshOnline: boolean): void {
    const hostId = connection.getHostId();
    if (freshOnline && hostId && connection.stores.host.getState().host?.hostId === hostId) {
      if (retryMessagesHost === hostId) void load(true);
      if (retryModelsHost === hostId) refreshModels();
    }
    const nextAgents = connection.stores.host.getState().agents;
    if (nextAgents === lastAgentsRef) return;
    lastAgentsRef = nextAgents;
    render();
  }

  function handleSendsChange(): void {
    const nextDraft = connection.sends.draft(conversationId);
    const nextState = connection.sends.state(conversationId);
    const nextAttachments = connection.sends.attachments(conversationId);
    if (
      nextDraft === lastDraftSnapshot &&
      nextState === lastSendStateRef &&
      nextAttachments === lastDraftAttachmentsRef
    ) {
      return;
    }
    lastDraftSnapshot = nextDraft;
    lastSendStateRef = nextState;
    lastDraftAttachmentsRef = nextAttachments;
    render();
  }

  function handleActionsChange(): void {
    const run = connection.stores.runs.latestRunForConversation(conversationId);
    const decisions = connection.stores.runs.decisionsForConversation(conversationId);
    const nextStopState = run === null ? null : connection.actions.stopState(run.runId);
    const nextDecisionActions = decisions.map((item) => connection.actions.decisionState(item.decisionId));
    if (nextStopState === lastStopStateRef && sameRefList(nextDecisionActions, lastDecisionActionRefs)) {
      return;
    }
    lastStopStateRef = nextStopState;
    lastDecisionActionRefs = nextDecisionActions;
    render();
  }

  function handleRunsChange(): void {
    const run = connection.stores.runs.latestRunForConversation(conversationId);
    const decisions = connection.stores.runs.decisionsForConversation(conversationId);
    const runStatus = run?.status ?? null;
    const previous = lastRunStatus;
    lastRunStatus = runStatus;
    const runEnded = previous === "running" &&
      (runStatus === "finished" || runStatus === "failed" || runStatus === "stopped");
    if ((previous !== "running" && runStatus === "running") || runEnded) {
      void load(true);
    }
    if (runEnded) {
      void connection.usage.refresh({ force: true });
      void connection.digest.refresh(conversationId, { force: true });
      void connection.butler.refreshOverview({ force: true });
      void connection.scheduledSend?.refresh(conversationId);
      clearPostRunDigestTimer();
      postRunDigestTimer = scheduleTimer(() => {
        postRunDigestTimer = null;
        if (started && connection.stores.connection.getState().status === "online") {
          void connection.digest.refresh(conversationId, { force: true });
        }
      }, 4_500);
    }
    if (run === lastRunRef && sameRefList(decisions, lastDecisionRefs)) {
      return;
    }
    lastRunRef = run;
    lastDecisionRefs = decisions;
    render();
  }

  function respond(decisionId: unknown, kind: unknown, allow: boolean): void {
    const decisionKind = asDecisionKind(kind);
    // Only a decision the current view offers (pending, gate open, not locked) can be answered.
    const target = build().decisions.find((item) => item.decisionId === decisionId);
    if (!started || decisionKind === null || target === undefined || !target.canRespond || target.kind !== decisionKind) {
      return;
    }
    void connection.actions.respondDecision(target.decisionId, decisionKind, allow).then((outcome) => {
      if (!outcome.started && outcome.reason !== undefined) {
        runtime.showToast({ title: outcome.reason, icon: "none" });
      }
      render();
    });
  }

  function consumeInitialMessageJump(): void {
    if (!started || pendingInitialMessageId === null) {
      return;
    }
    if (!connection.stores.messages.thread(conversationId).loaded) {
      return;
    }
    const targetMessageId = pendingInitialMessageId;
    pendingInitialMessageId = null;
    void jumpToMessage(targetMessageId);
  }

  async function jumpToMessage(
    targetMessageId: RemoteId,
    jumpOptions: {
      readonly topicIndex?: number;
      readonly topicId?: string;
      readonly fromScrub?: boolean;
    } = {}
  ): Promise<void> {
    if (!started || !targetMessageId) return;

    const myToken = ++jumpToken;
    const findLoadedMatch = () => build().messages.find((item) => item.id === targetMessageId);

    const applyMatched = (matched: ChatPageData["messages"][number]) => {
      digestSheetOpen = false;
      jumpingTopicId = "";
      if (jumpOptions.topicIndex !== undefined) {
        activeTopicIndex = jumpOptions.topicIndex;
      }
      triggerHighlight(matched.id);
      render();
      options.onScrollToAnchor?.(matched.anchorId ?? matched.id.replace(/[^A-Za-z0-9_-]/g, "_"));
    };

    const initialMatch = findLoadedMatch();
    if (initialMatch) {
      applyMatched(initialMatch);
      return;
    }

    const hostId = connection.getHostId();
    let thread = connection.stores.messages.thread(conversationId);
    const visitedCursors = new Set<string>();
    olderLoadsInFlight += 1;
    try {
      // The host may return short pages to fit the frame budget. Stop at the
      // actual message window, or as soon as pagination stops making progress.
      while (
        thread.hasMore && !thread.truncated && thread.items.length < MAX_MESSAGES_PER_THREAD &&
        thread.cursor !== null && !visitedCursors.has(thread.cursor) &&
        connection.stores.connection.getState().status === "online"
      ) {
        if (jumpOptions.topicId && visitedCursors.size === 0) {
          jumpingTopicId = jumpOptions.topicId;
          render();
        }
        visitedCursors.add(thread.cursor);
        const result = await connection.state.loadMessages(conversationId, false);
        if (!started || myToken !== jumpToken) return;
        if (connection.getHostId() !== hostId || (!result.ok && result.reason === "dropped")) {
          jumpingTopicId = "";
          render();
          return;
        }

        const previousSize = thread.items.length;
        thread = connection.stores.messages.thread(conversationId);
        if (!result.ok) break;
        // Avoid rebuilding the whole chat view for pages without the target.
        if (thread.items.some((message) => message.messageId === targetMessageId)) {
          const matched = findLoadedMatch();
          if (matched) {
            applyMatched(matched);
            return;
          }
        }
        if (thread.items.length <= previousSize || thread.error !== null) break;
      }
    } finally {
      olderLoadsInFlight = Math.max(0, olderLoadsInFlight - 1);
    }

    if (!started || myToken !== jumpToken) return;
    jumpingTopicId = "";
    const beyondWindow = thread.truncated || (thread.hasMore && thread.items.length >= MAX_MESSAGES_PER_THREAD);
    runtime.showToast({
      title: beyondWindow
        ? `该记录较早，已超出最近 ${MAX_MESSAGES_PER_THREAD} 条记录`
        : thread.error ?? "当前消息窗口中未找到该条记录",
      icon: "none"
    });
    if (jumpOptions.fromScrub) {
      digestSheetOpen = true;
    }
    render();
  }

  async function jumpToTopic(topicIndex: number, fromScrub: boolean): Promise<void> {
    const topics = connection.digest.getState(conversationId).digest?.topics ?? [];
    const topic = topics[topicIndex];
    if (!started || !topic) return;
    await jumpToMessage(topic.startMessageId, {
      topicIndex,
      topicId: topic.topicId,
      fromScrub
    });
  }

  return {
    start() {
      if (started) {
        return;
      }
      started = true;
      lastStatus = connection.stores.connection.getState().status;
      lastRunStatus = connection.stores.runs.latestRunForConversation(conversationId)?.status ?? null;
      snapshotRelevantSlices();
      pendingRefresh = false;
      connection.stores.conversations.setViewingConversation(conversationId, true);
      connection.markConversationRead(conversationId);
      unsubscribeConnection = connection.stores.connection.subscribe(handleConnectionChange);
      unsubscribeMessages = connection.stores.messages.subscribe(handleMessagesChange);
      // The conversation title lives in another store and can be renamed on the host.
      unsubscribeConversations = connection.stores.conversations.subscribe(handleConversationsChange);
      unsubscribeHost = subscribeHostUpdates(connection.stores.host, handleHostChange);
      unsubscribeSends = connection.sends.subscribe(handleSendsChange);
      unsubscribeRuns = connection.stores.runs.subscribe(handleRunsChange);
      unsubscribeActions = connection.actions.subscribe(handleActionsChange);
      unsubscribeEvents = connection.onEvent((frame) => {
        if (!started) {
          return;
        }
        const name = frame.payload?.name;
        const data = frame.payload?.data as { conversationId?: unknown; role?: unknown } | undefined;
        if (data?.conversationId !== conversationId) {
          return;
        }
        if (
          (name === "message.created" && data.role === "assistant") ||
          name === "run.finished" ||
          name === "run.failed"
        ) {
          connection.markConversationRead(conversationId, { force: true });
        }
      });
      unsubscribeUsage = connection.usage.subscribe(render);
      unsubscribeDigest = connection.digest.subscribe(render);
      unsubscribeAttachments = connection.attachments.subscribe(onAttachmentChange);
      unsubscribeButler = connection.butler.subscribe(render);
      unsubscribeScheduledSend = connection.scheduledSend?.subscribe(() => {
        render();
        syncScheduleTickTimer();
      }) ?? null;
      render();
      syncScheduleTickTimer();
      void load(true).then(() => consumeInitialMessageJump());
      refreshModels();
      void connection.usage.refresh();
      void connection.digest.refresh(conversationId);
      void connection.butler.refreshOverview();
      void connection.scheduledSend?.refresh(conversationId);
    },

    stop() {
      started = false;
      retryMessagesHost = null;
      retryModelsHost = null;
      cancelImagePreview();
      gallery = null;
      jumpToken += 1;
      clearHighlightTimer();
      clearPostRunDigestTimer();
      clearScheduleTickTimer();
      connection.stores.conversations.setViewingConversation(conversationId, false);
      lastRunStatus = null;
      lastThreadRef = undefined;
      lastTitle = undefined;
      lastAgentsRef = undefined;
      lastDraftSnapshot = undefined;
      lastSendStateRef = undefined;
      lastDraftAttachmentsRef = undefined;
      lastRunRef = undefined;
      lastDecisionRefs = [];
      lastStopStateRef = undefined;
      lastDecisionActionRefs = [];
      olderLoadsInFlight = 0;
      pendingRefresh = false;
      digestSheetOpen = false;
      activeTopicIndex = null;
      scrubTopicIndex = null;
      jumpingTopicId = "";
      highlightedMessageId = "";
      if (!modelPicker.saving) {
        modelOperation += 1;
        modelPicker = { ...modelPicker, open: false, loading: false };
      }
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeMessages?.();
      unsubscribeMessages = null;
      unsubscribeConversations?.();
      unsubscribeConversations = null;
      unsubscribeHost?.();
      unsubscribeHost = null;
      unsubscribeSends?.();
      unsubscribeSends = null;
      unsubscribeRuns?.();
      unsubscribeRuns = null;
      unsubscribeActions?.();
      unsubscribeActions = null;
      unsubscribeEvents?.();
      unsubscribeEvents = null;
      unsubscribeUsage?.();
      unsubscribeUsage = null;
      unsubscribeDigest?.();
      unsubscribeDigest = null;
      unsubscribeAttachments?.();
      unsubscribeAttachments = null;
      unsubscribeButler?.();
      unsubscribeButler = null;
      unsubscribeScheduledSend?.();
      unsubscribeScheduledSend = null;
      usageSheetOpen = false;
      schedulePickerOpen = false;
      scheduleDetailOpen = false;
      scheduleCustomError = "";
      attachmentPickerOpen = false;
      attachmentActionInFlight = false;
    },

    render,

    retryMessages() {
      if (!started || loadInFlight) return;
      void load(true);
      if (modelPicker.error) refreshModels();
    },

    refresh() {
      if (modelPicker.error) refreshModels();
      void connection.usage.refresh({ force: true });
      void connection.digest.refresh(conversationId, { force: true });
      void connection.butler.refreshOverview({ force: true });
      void connection.scheduledSend?.refresh(conversationId);
      // Refresh is the operator's explicit confirmation step after an unknown outcome; it reads
      // the existing message list and keeps the idempotency key instead of resending.
      void connection.sends
        .confirm(conversationId)
        .then((outcome) => {
          if (!outcome.ok) {
            runtime.showToast({ title: outcome.message, icon: "none" });
          }
        })
        .then(() => {
          // Store-driven settlement for any stop/decision whose outcome was unknown.
          connection.actions.reconcileFromStores();
          runtime.stopPullDownRefresh();
        });
    },

    loadOlder() {
      if (!build().loadOlderEnabled) {
        return;
      }
      olderLoadsInFlight += 1;
      void load(false).finally(() => {
        olderLoadsInFlight = Math.max(0, olderLoadsInFlight - 1);
      });
    },

    onDraftInput(event) {
      const value = event?.detail?.value;
      connection.sends.setDraft(conversationId, typeof value === "string" ? value : "");
      render();
    },

    onSend(event) {
      if (!started) {
        return;
      }
      const confirmValue = event?.detail?.value;
      if (typeof confirmValue === "string" && confirmValue !== connection.sends.draft(conversationId)) {
        connection.sends.setDraft(conversationId, confirmValue);
      }
      if (!build().canSubmit) {
        return;
      }
      attachmentPickerOpen = false;
      if (armedSchedule !== null && connection.scheduledSend) {
        const currentEntry = connection.scheduledSend.entry(conversationId);
        if (currentEntry === null) {
          const nowMs = connection.scheduledSend.nowHostMs();
          const targetMs = armedSchedule.delayMs !== undefined
            ? nowMs + armedSchedule.delayMs
            : armedSchedule.fireAtMs;
          if (armedSchedule.delayMs === undefined && targetMs <= nowMs) {
            runtime.showToast({ title: "预设时间已过，请重新选择定时时间", icon: "none" });
            armedSchedule = null;
            render();
            syncScheduleTickTimer();
            return;
          }
          submitScheduledSend({
            triggerKind: armedSchedule.triggerKind,
            ...(armedSchedule.delayMs !== undefined ? { delayMs: armedSchedule.delayMs } : {}),
            fireAtMs: targetMs
          });
          return;
        }
        armedSchedule = null;
      }
      void connection.sends.send(conversationId).then((outcome) => {
        if (!outcome.started && outcome.reason !== undefined) {
          runtime.showToast({ title: outcome.reason, icon: "none" });
        }
        render();
        if (started && outcome.started) {
          runtime.scrollToBottom?.({ immediate: false, force: true });
        }
      });
    },

    onOpenAttachPicker() {
      if (!started || !build().canAttach) return;
      attachmentPickerOpen = true;
      render();
    },

    onCloseAttachPicker() {
      if (!attachmentPickerOpen) return;
      attachmentPickerOpen = false;
      render();
    },

    onPickImageAttachment() {
      attachmentPickerOpen = false;
      render();
      if (!started || !build().canAttach) return;
      const remaining = MAX_MESSAGE_ATTACHMENTS - connection.sends.attachments(conversationId).length;
      if (remaining <= 0) {
        runtime.showToast({ title: `最多只能添加 ${MAX_MESSAGE_ATTACHMENTS} 个附件`, icon: "none" });
        return;
      }
      if (typeof options.api?.chooseImageAttachments !== "function") {
        runtime.showToast({ title: "当前微信环境暂不支持选择图片", icon: "none" });
        return;
      }
      void options.api.chooseImageAttachments(remaining)
        .then((files) => {
          if (!started || files.length === 0) return;
          void connection.sends.addAttachments(conversationId, files);
        })
        .catch(() => {
          if (started) runtime.showToast({ title: "选择图片失败，请重试", icon: "none" });
        });
    },

    onPickFileAttachment() {
      attachmentPickerOpen = false;
      render();
      if (!started || !build().canAttach) return;
      const remaining = MAX_MESSAGE_ATTACHMENTS - connection.sends.attachments(conversationId).length;
      if (remaining <= 0) {
        runtime.showToast({ title: `最多只能添加 ${MAX_MESSAGE_ATTACHMENTS} 个附件`, icon: "none" });
        return;
      }
      if (typeof options.api?.chooseMessageFiles !== "function") {
        runtime.showToast({ title: "当前微信环境暂不支持选择文件", icon: "none" });
        return;
      }
      void options.api.chooseMessageFiles(remaining)
        .then((files) => {
          if (!started || files.length === 0) return;
          void connection.sends.addAttachments(conversationId, files);
        })
        .catch(() => {
          if (started) runtime.showToast({ title: "选择文件失败，请重试", icon: "none" });
        });
    },

    onRemoveDraftAttachment(localId) {
      if (!started || typeof localId !== "string") return;
      connection.sends.removeAttachment(conversationId, localId);
    },

    onRetryDraftAttachment(localId) {
      if (!started || typeof localId !== "string") return;
      void connection.sends.retryAttachment(conversationId, localId);
    },

    onPreviewMessageImage(attachmentId, messageId, original = false) {
      if (!started || typeof attachmentId !== "string" || typeof messageId !== "string") return;
      const hostId = connection.getHostId();
      if (!hostId) return;
      const rawAtt = findStoredAttachment(connection.stores.messages.thread(conversationId).items, messageId, attachmentId);
      if (rawAtt?.kind !== "image") return;
      cancelImagePreview();
      const request = { hostId, attachmentId, messageId, original };
      pendingImage = request;
      if (!original && connection.attachments.imageSrc) {
        showPendingImage();
        if (!pendingImage) return;
        // A tap on a placeholder promotes its existing thumbnail job instead of starting
        // a second transfer. Never pop up a delayed gallery after the user has moved on.
        previewTimer = scheduleTimer(cancelImagePreview, 12_000);
        connection.attachments.retryImagePreview?.(hostId, attachmentId);
        return;
      }
      void connection.attachments.downloadToTempFile(hostId, rawAtt).then(res => {
        if (pendingImage !== request || !started || connection.getHostId() !== hostId) return;
        if (res.ok) return showPendingImage(res.tempFilePath);
        cancelImagePreview();
        runtime.showToast({ title: res.message, icon: "none" });
      });
    },

    onGalleryChange(current) {
      if (!started || !gallery || !Number.isInteger(current) || !gallery.view.items[current] ||
          gallery.view.current === current) return;
      gallery.view = { ...gallery.view, current };
      render();
    },

    onDownloadGalleryOriginal(attachmentId) {
      const session = gallery;
      if (!started || !session || connection.getHostId() !== session.hostId) return;
      const item = session.view.items[session.view.current];
      if (item.attachmentId !== attachmentId || item.originalStatus !== "available") return;
      const attachment = findStoredAttachment(
        connection.stores.messages.thread(conversationId).items, session.messageId, item.attachmentId
      );
      if (attachment?.kind !== "image") return;
      // The shared attachment subscription upgrades the right slide in place, even if
      // the user swipes away or reopens this message before the transfer completes.
      void connection.attachments.downloadToTempFile(session.hostId, attachment).then(result => {
        if (!result.ok && started && gallery === session && connection.getHostId() === session.hostId &&
            session.view.items[session.view.current].attachmentId === attachmentId) {
          runtime.showToast({ title: result.message, icon: "none" });
        }
      });
    },

    onCloseImageGallery() {
      if (!gallery) return;
      gallery = null;
      render();
    },

    onGalleryImageError(attachmentId) {
      if (!started || !gallery || gallery.hostId !== connection.getHostId() ||
          gallery.view.items[gallery.view.current].attachmentId !== attachmentId) return;
      const { hostId } = gallery;
      gallery = null;
      connection.attachments.invalidateImagePreview?.(hostId, attachmentId);
      runtime.showToast({ title: "图片预览失败，请重试", icon: "none" });
      render();
    },

    onMessageImageError(attachmentId, _messageId) {
      if (!started || typeof attachmentId !== "string") return;
      const hostId = connection.getHostId();
      if (!hostId) return;
      connection.attachments.invalidateImagePreview?.(hostId, attachmentId);
    },

    onOpenMessageAttachment(attachmentId, messageId) {
      if (!started || typeof attachmentId !== "string" || typeof messageId !== "string") return;
      const hostId = connection.getHostId();
      if (!hostId || attachmentActionInFlight) return;
      const rawAtt = findStoredAttachment(connection.stores.messages.thread(conversationId).items, messageId, attachmentId);
      if (!rawAtt) return;
      attachmentActionInFlight = true;
      runtime.showToast({ title: "正在准备打开文件…", icon: "none" });
      void connection.attachments
        .openAttachment(hostId, rawAtt)
        .then((res) => {
          if (started && !res.ok && res.message) {
            runtime.showToast({ title: res.message, icon: "none" });
          }
        })
        .finally(() => {
          attachmentActionInFlight = false;
        });
    },

    onForwardMessageAttachment(attachmentId, messageId) {
      if (!started || typeof attachmentId !== "string" || typeof messageId !== "string") return;
      const hostId = connection.getHostId();
      if (!hostId || attachmentActionInFlight) return;
      const rawAtt = findStoredAttachment(connection.stores.messages.thread(conversationId).items, messageId, attachmentId);
      if (!rawAtt) return;
      attachmentActionInFlight = true;
      runtime.showToast({ title: "正在准备转发文件…", icon: "none" });
      void connection.attachments
        .forwardAttachment(hostId, rawAtt)
        .then((res) => {
          if (started && !res.ok && res.message) {
            runtime.showToast({ title: res.message, icon: "none" });
          }
        })
        .finally(() => {
          attachmentActionInFlight = false;
        });
    },

    onOpenModelPicker() {
      if (!started || !build().canPickModel) return;
      refreshModels(true);
    },

    onCloseModelPicker() {
      if (modelPicker.saving) return;
      setModelPicker({ open: false });
    },

    onSelectModel(modelId) {
      if (!started || modelHostId !== connection.getHostId() || !modelPicker.open || modelPicker.loading || !build().canPickModel) return;
      const model = modelPicker.models.find(option => option.modelId === modelId);
      if (!model) return;
      if (model.modelId === modelPicker.current?.modelId) {
        setModelPicker({ open: false });
        return;
      }
      void selectModel(model);
    },

    onStopRun() {
      const view = build();
      const run = view.activeRun;
      if (!started || run === null || !run.canStop) {
        return;
      }
      void connection.actions.stopRun(run.runId).then((outcome) => {
        if (!outcome.started && outcome.reason !== undefined) {
          runtime.showToast({ title: outcome.reason, icon: "none" });
        }
        render();
      });
    },

    onConfirmStop() {
      const run = build().activeRun;
      if (!started || run === null || !run.canConfirmStop) {
        return;
      }
      void connection.actions.confirmStop(run.runId).then((outcome) => {
        runtime.showToast({ title: outcome.message, icon: "none" });
        render();
      });
    },

    onApproveDecision(decisionId, kind) {
      respond(decisionId, kind, true);
    },

    onDenyDecision(decisionId, kind) {
      respond(decisionId, kind, false);
    },

    onConfirmDecision(decisionId) {
      const target = build().decisions.find((item) => item.decisionId === decisionId);
      if (!started || target === undefined || !target.canConfirm) {
        return;
      }
      void connection.actions.confirmDecision(target.decisionId).then((outcome) => {
        runtime.showToast({ title: outcome.message, icon: "none" });
        render();
      });
    },

    onAgentAvatarError(iconKey) {
      if (!started || !isAgentIconKey(iconKey) || failedAgentIcons.has(iconKey)) return;
      failedAgentIcons.add(iconKey);
      render();
    },

    onToggleMessageExpand(messageId) {
      if (!started || typeof messageId !== "string" || messageId.length === 0) return;
      const target = build().messages.find((item) => item.id === messageId && item.expandable === true);
      if (!target) return;
      if (expandedMessageIds.has(messageId)) {
        expandedMessageIds.delete(messageId);
      } else {
        expandedMessageIds.add(messageId);
      }
      render();
    },

    onOpenUsage() {
      if (!started || build().usagePill === null) return;
      usageSheetOpen = true;
      render();
      void connection.usage.refresh({ force: true });
    },

    onRefreshUsage() {
      if (!started) return;
      void connection.usage.refresh({ force: true });
    },

    onCloseUsage() {
      if (!usageSheetOpen) return;
      usageSheetOpen = false;
      render();
    },

    onOpenDigest() {
      const digestState = connection.digest.getState(conversationId);
      const count = digestState.digest?.topics.length ?? 0;
      if (!started || digestState.unsupported || count < 2) return;
      usageSheetOpen = false;
      scrubTopicIndex = null;
      digestSheetOpen = true;
      render();
      void connection.digest.refresh(conversationId);
    },

    onCloseDigest() {
      if (!digestSheetOpen && !jumpingTopicId) return;
      jumpToken += 1;
      jumpingTopicId = "";
      digestSheetOpen = false;
      render();
    },

    onSelectDigestTopic(topicId) {
      if (!started || typeof topicId !== "string" || topicId.length === 0) return;
      const topics = connection.digest.getState(conversationId).digest?.topics ?? [];
      const idx = topics.findIndex((item) => item.topicId === topicId);
      if (idx === -1) return;
      void jumpToTopic(idx, false);
    },

    onScrubDigest(topicIndex) {
      if (!started) return;
      const total = connection.digest.getState(conversationId).digest?.topics.length ?? 0;
      if (total < 2 || topicIndex === null || !Number.isFinite(topicIndex)) {
        if (scrubTopicIndex !== null) {
          scrubTopicIndex = null;
          render();
        }
        return;
      }
      const clamped = Math.max(0, Math.min(total - 1, Math.floor(topicIndex)));
      if (clamped !== scrubTopicIndex) {
        scrubTopicIndex = clamped;
        runtime.vibrateShort?.();
        render();
      }
    },

    onCommitScrubDigest(topicIndex) {
      if (!started) return;
      const total = connection.digest.getState(conversationId).digest?.topics.length ?? 0;
      scrubTopicIndex = null;
      if (total >= 2 && topicIndex !== null && Number.isFinite(topicIndex)) {
        const clamped = Math.max(0, Math.min(total - 1, Math.floor(topicIndex)));
        void jumpToTopic(clamped, true);
      } else {
        render();
      }
    },

    setActiveTopicIndex(topicIndex) {
      if (!started || !Number.isFinite(topicIndex)) return;
      const total = connection.digest.getState(conversationId).digest?.topics.length ?? 0;
      if (total < 2) return;
      const clamped = Math.max(0, Math.min(total - 1, Math.floor(topicIndex)));
      if (clamped === activeTopicIndex) return;
      activeTopicIndex = clamped;
      if (!digestSheetOpen && scrubTopicIndex === null) {
        render();
      }
    },

    onOpenButlerWorkbench() {
      const companion = build().butlerCompanion;
      if (!started || !companion.canOpenWorkbench) return;
      const targetTab =
        companion.isButlerConversation && companion.pendingCount > 0
          ? "inbox"
          : companion.linkedDispatches.length > 0
            ? "dispatches"
            : "chats";
      runtime.navigateTo(butlerRoute(targetTab));
    },

    onApproveButlerInbox(inboxId) {
      if (!started || !connection.canWrite() || typeof inboxId !== "string") return;
      const footer = Object.values(build().butlerCompanion.proactiveByMessageId).find(
        (entry) => entry.inboxId === inboxId
      );
      if (!footer || !footer.canApprove) return;
      void connection.butler
        .resolveInbox({ id: footer.inboxId, action: "approve", executeAction: true })
        .then((outcome) => {
          if (!started) return;
          runtime.showToast({ title: outcome.message, icon: outcome.ok ? "success" : "none" });
        });
    },

    onDismissButlerInbox(inboxId) {
      if (!started || !connection.canWrite() || typeof inboxId !== "string") return;
      const footer = Object.values(build().butlerCompanion.proactiveByMessageId).find(
        (entry) => entry.inboxId === inboxId
      );
      if (!footer || !footer.canDismiss) return;
      void connection.butler
        .resolveInbox({ id: footer.inboxId, action: "dismiss" })
        .then((outcome) => {
          if (!started) return;
          runtime.showToast({ title: outcome.message, icon: outcome.ok ? "success" : "none" });
        });
    },

    onOpenButlerTarget(targetConversationId) {
      if (!started || typeof targetConversationId !== "string" || targetConversationId.length === 0 || targetConversationId.length > 128) {
        return;
      }
      connection.markConversationRead(targetConversationId);
      runtime.navigateTo(chatRoute(targetConversationId));
    },

    onInspectButlerWorktree(dispatchId) {
      if (!started || typeof dispatchId !== "string" || dispatchId.length === 0) return;
      runtime.navigateTo(butlerRoute("dispatches", dispatchId));
    },

    onCancelButlerDispatch(dispatchId) {
      if (!started || !connection.canWrite() || typeof dispatchId !== "string") return;
      const task = build().butlerCompanion.linkedDispatches.find((item) => item.dispatchId === dispatchId);
      if (!task || !task.canCancel) return;
      void runtime
        .showConfirm({
          title: "取消后台任务",
          content: `确认停止「${task.title}」的继续运行？`,
          confirmText: "停止任务"
        })
        .then((confirmed) => {
          if (!confirmed || !started) return;
          void connection.butler.cancelDispatch(dispatchId).then((outcome) => {
            if (!started) return;
            runtime.showToast({ title: outcome.message, icon: outcome.ok ? "success" : "none" });
          });
        });
    },

    onApplyButlerWorktree(dispatchId) {
      if (!started || !connection.canWrite() || typeof dispatchId !== "string") return;
      const task = build().butlerCompanion.linkedDispatches.find((item) => item.dispatchId === dispatchId);
      if (!task || !task.canApplyWorktree) return;
      void runtime
        .showConfirm({
          title: "应用 Worktree 改动",
          content: `确认将「${task.title}」的隔离改动合并到主工作区并清理临时分支？`,
          confirmText: "确认应用"
        })
        .then((confirmed) => {
          if (!confirmed || !started) return;
          void connection.butler.applyWorktree(dispatchId, true).then((outcome) => {
            if (!started) return;
            runtime.showToast({ title: outcome.message, icon: outcome.ok ? "success" : "none" });
          });
        });
    },

    onTapSchedulePill() {
      if (!started || !connection.scheduledSend) return;
      const state = connection.scheduledSend.getState();
      if (state.unsupported) return;
      const entry = state.entries[conversationId] ?? null;
      usageSheetOpen = false;
      digestSheetOpen = false;
      attachmentPickerOpen = false;
      if (entry !== null) {
        schedulePickerOpen = false;
        scheduleDetailOpen = true;
        render();
        syncScheduleTickTimer();
        return;
      }
      if (!connection.canWrite()) return;
      initScheduleCustomInputs(connection.scheduledSend.nowHostMs());
      scheduleDetailOpen = false;
      schedulePickerOpen = true;
      render();
      syncScheduleTickTimer();
    },

    onClearArmedSchedule() {
      if (!started || armedSchedule === null) return;
      armedSchedule = null;
      render();
      syncScheduleTickTimer();
    },

    onCloseSchedulePicker() {
      if (!schedulePickerOpen) return;
      schedulePickerOpen = false;
      scheduleCustomError = "";
      render();
      syncScheduleTickTimer();
    },

    onSelectSchedulePreset(minutes) {
      if (!started || !connection.canWrite() || !connection.scheduledSend) return;
      const parsed = typeof minutes === "number" ? minutes : Number(minutes);
      if (!(SCHEDULED_SEND_PRESET_MINUTES as readonly number[]).includes(parsed)) return;
      const delayMs = parsed * 60_000;
      const fireAtMs = connection.scheduledSend.nowHostMs() + delayMs;
      submitScheduledSend({ triggerKind: "delay", delayMs, fireAtMs });
    },

    onSelectScheduleQuotaReset() {
      if (!started || !connection.canWrite() || !connection.scheduledSend) return;
      const thread = connection.stores.messages.thread(conversationId);
      const agentId = thread.conversationAgent?.agentId ??
        connection.stores.conversations.getState().conversationAgents?.[conversationId]?.agentId;
      const picker = connection.getHostId() === modelHostId ? modelPicker : EMPTY_MODEL_PICKER;
      const nowMs = connection.scheduledSend.nowHostMs();
      const targetMs = pickQuotaResetTargetMs(connection.usage.getState(), agentId, picker.current?.name, nowMs);
      if (targetMs === null || targetMs <= nowMs) {
        runtime.showToast({ title: "当前暂无可用的额度重置时间", icon: "none" });
        return;
      }
      submitScheduledSend({ triggerKind: "quota_reset", fireAtMs: targetMs });
    },

    onScheduleDateChange(event) {
      const value = event?.detail?.value;
      if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
        scheduleCustomDate = value;
        scheduleCustomError = "";
        render();
      }
    },

    onScheduleTimeChange(event) {
      const value = event?.detail?.value;
      if (typeof value === "string" && /^\d{2}:\d{2}$/.test(value)) {
        scheduleCustomTime = value;
        scheduleCustomError = "";
        render();
      }
    },

    onConfirmCustomSchedule() {
      if (!started || !connection.canWrite() || !connection.scheduledSend) return;
      const nowMs = connection.scheduledSend.nowHostMs();
      const targetMs = parseLocalDateTimeMs(scheduleCustomDate, scheduleCustomTime);
      if (targetMs === null || targetMs <= nowMs) {
        scheduleCustomError = "请选择晚于当前时间的日期和时刻";
        render();
        return;
      }
      submitScheduledSend({ triggerKind: "schedule", fireAtMs: targetMs });
    },

    onCloseScheduleDetail() {
      if (!scheduleDetailOpen) return;
      scheduleDetailOpen = false;
      render();
      syncScheduleTickTimer();
    },

    onSendScheduledNow() {
      if (!started || !connection.canWrite() || !connection.scheduledSend) return;
      const entry = connection.scheduledSend.entry(conversationId);
      if (!entry || entry.status === "sending") return;
      void connection.scheduledSend.sendNow(conversationId).then((outcome) => {
        if (!started) return;
        if (outcome.ok) {
          scheduleDetailOpen = false;
        }
        runtime.showToast({ title: outcome.message ?? "已触发发送", icon: outcome.ok ? "success" : "none" });
        render();
        syncScheduleTickTimer();
      });
    },

    onEditScheduledSend() {
      if (!started || !connection.canWrite() || !connection.scheduledSend) return;
      const entry = connection.scheduledSend.entry(conversationId);
      if (!entry || entry.status === "sending") return;
      const contentToRestore = entry.content;
      void connection.scheduledSend.cancel(conversationId).then((outcome) => {
        if (!started) return;
        if (outcome.ok) {
          scheduleDetailOpen = false;
          if (contentToRestore) {
            connection.sends.setDraft(conversationId, contentToRestore);
          }
          runtime.showToast({ title: "已取消原定时并回填草稿", icon: "none" });
        } else {
          runtime.showToast({ title: outcome.message, icon: "none" });
        }
        render();
        syncScheduleTickTimer();
      });
    },

    onCancelScheduledSend() {
      if (!started || !connection.canWrite() || !connection.scheduledSend) return;
      const entry = connection.scheduledSend.entry(conversationId);
      if (!entry || entry.status === "sending") return;
      void connection.scheduledSend.cancel(conversationId).then((outcome) => {
        if (!started) return;
        if (outcome.ok) {
          scheduleDetailOpen = false;
        }
        runtime.showToast({ title: outcome.message ?? "已取消定时发送", icon: outcome.ok ? "success" : "none" });
        render();
        syncScheduleTickTimer();
      });
    }
  };
}
