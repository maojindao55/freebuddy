import { create } from "zustand";

import type {
  ButlerDispatchedTask,
  ButlerInboxItem,
  ButlerInboxStatus,
  ButlerInboxSummary,
  ButlerMemoryItem,
  ButlerMemoryUpsertInput,
  ButlerProactiveSettings,
  ButlerSkillDraft,
  ButlerWorktreeApplyResult,
  ButlerWorktreeCleanupResult,
  ButlerWorktreeInspectResult
} from "@/services/cli/types";
import type { SkillRecord } from "@/services/skills/types";
import { useConversationStore } from "@/store/conversationStore";
import { useSkillStore } from "@/store/skillStore";

interface ButlerDotState {
  memories: ButlerMemoryItem[];
  inboxItems: ButlerInboxItem[];
  inboxSummary: ButlerInboxSummary;
  dispatches: ButlerDispatchedTask[];
  proactiveSettings: ButlerProactiveSettings;
  learnedSkillIds: string[];
  loading: boolean;
  subscribed: boolean;
  ensureSubscribed(): void;
  refreshAll(): Promise<void>;
  refreshMemories(): Promise<void>;
  upsertMemory(input: ButlerMemoryUpsertInput): Promise<ButlerMemoryItem | undefined>;
  deleteMemory(id: string): Promise<boolean>;
  refreshInbox(status?: ButlerInboxStatus | "all"): Promise<void>;
  refreshDispatches(): Promise<void>;
  refreshProactiveSettings(): Promise<void>;
  updateProactiveSettings(
    patch: Partial<ButlerProactiveSettings>
  ): Promise<ButlerProactiveSettings | undefined>;
  markInboxRead(id?: string): Promise<void>;
  approveInboxItem(item: ButlerInboxItem, note?: string): Promise<ButlerInboxItem | undefined>;
  resolveInboxItem(
    id: string,
    status: "approved" | "dismissed" | "resolved",
    note?: string
  ): Promise<ButlerInboxItem | undefined>;
  dismissInboxItem(id: string, note?: string): Promise<ButlerInboxItem | undefined>;
  deleteInboxItem(id: string): Promise<boolean>;
  cancelDispatch(dispatchId: string): Promise<ButlerDispatchedTask | undefined>;
  inspectWorktree(
    dispatchId: string
  ): Promise<ButlerWorktreeInspectResult | undefined>;
  applyWorktree(input: {
    dispatchId: string;
    allowDirtyTarget?: boolean;
    cleanupAfterApply?: boolean;
  }): Promise<ButlerWorktreeApplyResult | undefined>;
  cleanupWorktree(
    dispatchId: string
  ): Promise<ButlerWorktreeCleanupResult | undefined>;
  draftSkill(input: { conversationId: string; hint?: string }): Promise<ButlerSkillDraft | undefined>;
  saveSkill(input: {
    markdown: string;
    attachToButler?: boolean;
    conversationId?: string;
  }): Promise<SkillRecord | undefined>;
  removeLearnedSkill(skillId: string): Promise<void>;
}

const EMPTY_SUMMARY: ButlerInboxSummary = {
  pendingCount: 0,
  unreadCount: 0
};

const DEFAULT_PROACTIVE_SETTINGS: ButlerProactiveSettings = {
  replyMode: "all",
  quietHoursEnabled: false,
  quietHoursStart: "23:00",
  quietHoursEnd: "08:00"
};

export const useButlerDotStore = create<ButlerDotState>((set, get) => ({
  memories: [],
  inboxItems: [],
  inboxSummary: EMPTY_SUMMARY,
  dispatches: [],
  proactiveSettings: DEFAULT_PROACTIVE_SETTINGS,
  learnedSkillIds: [],
  loading: false,
  subscribed: false,

  ensureSubscribed() {
    if (get().subscribed) return;
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge) return;
    bridge.onMemoriesChanged?.(() => {
      void get().refreshMemories();
    });
    bridge.onInboxChanged?.(() => {
      void Promise.all([
        get().refreshInbox(),
        get().refreshDispatches(),
        get().refreshProactiveSettings()
      ]);
    });
    set({ subscribed: true });
  },

  async refreshAll() {
    set({ loading: true });
    try {
      await Promise.all([
        get().refreshMemories(),
        get().refreshInbox(),
        get().refreshDispatches(),
        get().refreshProactiveSettings()
      ]);
    } finally {
      set({ loading: false });
    }
  },

  async refreshMemories() {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.listMemories) return;
    const [memories, learnedSkillIds] = await Promise.all([
      bridge.listMemories({ includeDisabled: true }),
      bridge.listLearnedSkills ? bridge.listLearnedSkills() : Promise.resolve([])
    ]);
    set({ memories, learnedSkillIds });
  },

  async upsertMemory(input) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.upsertMemory) return undefined;
    const saved = await bridge.upsertMemory(input);
    await get().refreshMemories();
    return saved;
  },

  async deleteMemory(id) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.deleteMemory) return false;
    const ok = await bridge.deleteMemory(id);
    if (ok) await get().refreshMemories();
    return ok;
  },

  async refreshInbox(status = "all") {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.listInbox || !bridge?.getInboxSummary) return;
    const [inboxItems, inboxSummary] = await Promise.all([
      bridge.listInbox({ status, limit: 100 }),
      bridge.getInboxSummary()
    ]);
    set({ inboxItems, inboxSummary });
  },

  async refreshDispatches() {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.listDispatches) return;
    const dispatches = await bridge.listDispatches({ status: "all", limit: 100 });
    set({ dispatches });
  },

  async refreshProactiveSettings() {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.getProactiveSettings) return;
    const proactiveSettings = await bridge.getProactiveSettings();
    set({ proactiveSettings });
  },

  async updateProactiveSettings(patch) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.setProactiveSettings) return undefined;
    const proactiveSettings = await bridge.setProactiveSettings(patch);
    set({ proactiveSettings });
    return proactiveSettings;
  },

  async markInboxRead(id) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.markInboxRead) return;
    await bridge.markInboxRead(id);
    await get().refreshInbox();
  },

  async resolveInboxItem(id, status, note) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.resolveInboxItem) return undefined;
    const resolved = await bridge.resolveInboxItem({
      id,
      status,
      resolutionNote: note
    });
    await get().refreshInbox();
    return resolved;
  },

  async approveInboxItem(item, note) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge) return undefined;

    if (bridge.approveInboxItem) {
      const result = await bridge.approveInboxItem({
        id: item.id,
        resolutionNote: note
      });
      if (result.executed) {
        await Promise.all([get().refreshInbox(), get().refreshDispatches()]);
        return result.item;
      }
      const action = item.proposedAction;
      if (action?.type !== "run_prompt") {
        await get().refreshInbox();
        return result.item;
      }
      // Fall through to renderer-side conversation creation only when no existing
      // target conversation could be executed headlessly in the background.
      let convState = useConversationStore.getState();
      if (convState.members.length === 0) {
        await convState.load();
        convState = useConversationStore.getState();
      }
      let targetConversationId: string | undefined;
      if (action.agentId || action.cwd) {
        const member =
          convState.members.find(
            (m) => m.id === (action.agentId || "cli-butlerbuddy")
          ) || convState.members[0];
        if (member) {
          const created = await convState.newConversation({
            member,
            title: item.title,
            ...(action.cwd ? { cwd: action.cwd } : {})
          });
          targetConversationId = created.id;
        }
      }
      targetConversationId ||=
        useConversationStore.getState().activeId ?? undefined;
      if (targetConversationId) {
        await useConversationStore.getState().loadMessages(targetConversationId);
        await useConversationStore.getState().setActive(targetConversationId);
        await useConversationStore.getState().sendMessage({
          conversationId: targetConversationId,
          prompt: action.prompt
        });
      }
      await get().refreshInbox();
      return result.item;
    }

    if (!bridge.resolveInboxItem) return undefined;
    const resolved = await bridge.resolveInboxItem({
      id: item.id,
      status: "approved",
      resolutionNote: note
    });
    await get().refreshInbox();
    return resolved;
  },

  async dismissInboxItem(id, note) {
    return get().resolveInboxItem(id, "dismissed", note);
  },

  async deleteInboxItem(id) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.deleteInboxItem) return false;
    const ok = await bridge.deleteInboxItem(id);
    if (ok) await get().refreshInbox();
    return ok;
  },

  async cancelDispatch(dispatchId) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.cancelDispatch) return undefined;
    const task = await bridge.cancelDispatch(dispatchId);
    await Promise.all([get().refreshDispatches(), get().refreshInbox()]);
    return task;
  },

  async inspectWorktree(dispatchId) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.inspectWorktree) return undefined;
    return bridge.inspectWorktree(dispatchId);
  },

  async applyWorktree(input) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.applyWorktree) return undefined;
    const result = await bridge.applyWorktree(input);
    await Promise.all([get().refreshDispatches(), get().refreshInbox()]);
    return result;
  },

  async cleanupWorktree(dispatchId) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.cleanupWorktree) return undefined;
    const result = await bridge.cleanupWorktree(dispatchId);
    await Promise.all([get().refreshDispatches(), get().refreshInbox()]);
    return result;
  },

  async draftSkill(input) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.draftSkillFromConversation) return undefined;
    return bridge.draftSkillFromConversation(input);
  },

  async saveSkill(input) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.saveDistilledSkill) return undefined;
    const skill = await bridge.saveDistilledSkill(input);
    await Promise.all([
      get().refreshMemories(),
      useSkillStore.getState().load().catch(() => undefined),
      useConversationStore.getState().load().catch(() => undefined)
    ]);
    return skill;
  },

  async removeLearnedSkill(skillId) {
    const bridge = window.freebuddy?.butlerBuddy;
    if (!bridge?.removeLearnedSkill) return;
    const learnedSkillIds = await bridge.removeLearnedSkill(skillId);
    set({ learnedSkillIds });
    await useConversationStore.getState().load().catch(() => undefined);
  }
}));
