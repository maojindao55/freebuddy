/**
 * Dedicated ButlerBuddy Workbench page (`pages/butler/butler`).
 */

import {
  getPageRuntime,
  type DatasetEventLike,
  type InputEventLike
} from "../../platform/pageRuntime";
import { getAppSession } from "../../services/appSession";
import { setChangedPageData } from "../../services/pagePatch";
import { EMPTY_BUTLER_WORKBENCH } from "../../services/butlerView";
import { readButlerDispatchId, readButlerTab } from "../../services/pageViews";
import { attachPageTheme, type ThemePageData } from "../../services/theme";
import {
  createButlerController,
  EMPTY_MEMORY_DRAFT,
  type ButlerController,
  type ButlerPageData
} from "./controller";

type PageData = ButlerPageData & ThemePageData;

Page({
  data: {
    theme: "light",
    themePreference: "system",
    themeLabel: "跟随系统",
    banner: {
      status: "signedOut",
      tone: "neutral",
      label: "",
      detail: "",
      canReconnect: false,
      needsCredential: true,
      terminal: true,
      floating: false
    },
    ...EMPTY_BUTLER_WORKBENCH,
    memoryDraft: EMPTY_MEMORY_DRAFT
  } as PageData,

  controller: null as ButlerController | null,
  unsubscribeTheme: null as (() => void) | null,

  onLoad(query: Record<string, unknown>) {
    const session = getAppSession();
    this.controller = createButlerController({
      connection: session.connection,
      runtime: getPageRuntime(),
      initialTab: readButlerTab(query),
      initialDispatchId: readButlerDispatchId(query),
      setData: (data) => setChangedPageData(this, data)
    });
  },

  onShow() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = attachPageTheme((patch) => setChangedPageData(this, patch));
    this.controller?.start();
  },

  onHide() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
  },

  onUnload() {
    this.unsubscribeTheme?.();
    this.unsubscribeTheme = null;
    this.controller?.stop();
  },

  onPullDownRefresh() {
    void this.controller?.refresh();
  },

  onReconnect() {
    this.controller?.reconnect();
  },

  onSelectTab(event: DatasetEventLike) {
    this.controller?.selectTab(event?.currentTarget?.dataset?.tab);
  },

  onSelectInboxFilter(event: DatasetEventLike) {
    this.controller?.setInboxFilter(event?.currentTarget?.dataset?.filter);
  },

  onSelectMemoryCategory(event: DatasetEventLike) {
    this.controller?.setMemoryCategory(event?.currentTarget?.dataset?.category);
  },

  onOpenSession() {
    void this.controller?.openSession();
  },

  onOpenConversation(event: DatasetEventLike) {
    this.controller?.openConversation(event?.currentTarget?.dataset?.id);
  },

  onMarkAllRead() {
    void this.controller?.markAllRead();
  },

  onApproveInbox(event: DatasetEventLike) {
    void this.controller?.approveInbox(event?.currentTarget?.dataset?.id);
  },

  onDismissInbox(event: DatasetEventLike) {
    void this.controller?.dismissInbox(event?.currentTarget?.dataset?.id);
  },

  onMarkInboxRead(event: DatasetEventLike) {
    void this.controller?.markInboxRead(event?.currentTarget?.dataset?.id);
  },

  onCancelDispatch(event: DatasetEventLike) {
    void this.controller?.cancelDispatch(event?.currentTarget?.dataset?.id);
  },

  onInspectWorktree(event: DatasetEventLike) {
    void this.controller?.openWorktreeInspector(event?.currentTarget?.dataset?.id);
  },

  onCloseWorktreeInspector() {
    this.controller?.closeWorktreeInspector();
  },

  onReloadWorktreeInspector() {
    void this.controller?.reloadWorktreeInspector();
  },

  onApplyWorktree(event: DatasetEventLike) {
    void this.controller?.applyWorktree(event?.currentTarget?.dataset?.id);
  },

  onCleanupWorktree(event: DatasetEventLike) {
    void this.controller?.cleanupWorktree(event?.currentTarget?.dataset?.id);
  },

  onSheetTap() {},

  onOpenNewMemory() {
    this.controller?.openNewMemory();
  },

  onOpenEditMemory(event: DatasetEventLike) {
    this.controller?.openEditMemory(event?.currentTarget?.dataset?.id);
  },

  onCloseMemoryEditor() {
    this.controller?.closeMemoryEditor();
  },

  onDraftCategorySelect(event: DatasetEventLike) {
    this.controller?.setMemoryDraftCategory(event?.currentTarget?.dataset?.category);
  },

  onDraftTitleInput(event: InputEventLike) {
    this.controller?.setMemoryDraftTitle(event?.detail?.value);
  },

  onDraftContentInput(event: InputEventLike) {
    this.controller?.setMemoryDraftContent(event?.detail?.value);
  },

  onToggleDraftPinned() {
    this.controller?.toggleMemoryDraftPinned();
  },

  onToggleDraftEnabled() {
    this.controller?.toggleMemoryDraftEnabled();
  },

  onSaveMemory() {
    void this.controller?.saveMemory();
  },

  onToggleMemoryPinned(event: DatasetEventLike) {
    void this.controller?.toggleMemoryPinned(event?.currentTarget?.dataset?.id);
  },

  onToggleMemoryEnabled(event: DatasetEventLike) {
    void this.controller?.toggleMemoryEnabled(event?.currentTarget?.dataset?.id);
  },

  onDeleteMemory(event: DatasetEventLike) {
    void this.controller?.deleteMemory(event?.currentTarget?.dataset?.id);
  },

  onSelectRuntime(event: InputEventLike) {
    void this.controller?.selectRuntime(event?.detail?.value);
  },

  onSelectReplyMode(event: DatasetEventLike) {
    void this.controller?.setProactiveReplyMode(event?.currentTarget?.dataset?.mode);
  },

  onToggleQuietHours(event: { detail?: { value?: unknown } }) {
    void this.controller?.setQuietHoursEnabled(event?.detail?.value === true);
  },

  onQuietStartChange(event: InputEventLike) {
    void this.controller?.setQuietHoursStart(event?.detail?.value);
  },

  onQuietEndChange(event: InputEventLike) {
    void this.controller?.setQuietHoursEnd(event?.detail?.value);
  },

  onAgentAvatarError(event: DatasetEventLike) {
    this.controller?.onAgentAvatarError(event?.currentTarget?.dataset?.key);
  }
});
