/**
 * Conversations page controller (route `pages/conversations/conversations`).
 *
 * Bounded pagination on top of the W3 read layer: `refresh` re-reads the newest window,
 * `loadMore` follows the store's cursor, and the store itself refuses a page that a newer fetch
 * superseded — so a double tap cannot interleave two pages. The controller only decides *when* to
 * ask; it never builds a request or names a method.
 *
 * `stop()` is the page's unsubscribe point. A read that was already in flight when the operator
 * navigated away resolves into the store (the App owns it) but must never call `setData` on a
 * page that no longer exists, which is why every render is gated on `started`.
 */

import type { AdminConnection } from "../../services/adminConnection";
import { createChatNavigation } from "../../services/chatNavigation";
import { subscribeConnectionStatus, subscribeHostUpdates, subscribeRunSummaries } from "../../services/pageSubscriptions";
import { describeErrorCode, isTransientReadError } from "../../stores/connectionStore";
import type { PairingOutcome } from "../../services/pairingClient";
import {
  ROUTES,
  buildConversationListView,
  butlerRoute,
  chatRoute,
  type ConversationListView
} from "../../services/pageViews";
import { pickAgent, pickProject } from "../../stores/entityFields";
import type { PageRuntime } from "../../platform/pageRuntime";
import type { OwnedHost, OwnedHostsResponse } from "../../protocol/index";
import type { RemoteId } from "../../protocol/remote.generated";
import { previewText } from "../../utils/view";
import { isAgentIconKey } from "../../utils/agentAvatar";

type Choice = { id: RemoteId; name: string };
type ChoiceList = {
  items: Choice[];
  cursor: string | null;
  loading: boolean;
  error: string;
  offline: boolean;
  retryOnHostOnline: boolean;
};
type ChoiceKind = "projects" | "agents";

type CreateMode = "project" | "butler";

interface CreateForm {
  hostId: RemoteId;
  mode: CreateMode;
  presetProjectId: RemoteId | null;
  projects: ChoiceList;
  agents: ChoiceList;
  projectIndex: number;
  agentIndex: number;
  title: string;
}

export interface ConversationsPageData extends ConversationListView {
  readonly hostName: string;
  readonly hostOnline: boolean;
  readonly showButlerGroup: boolean;
  readonly canCreateButler: boolean;
  readonly creatingButlerChat: boolean;
  readonly canOpenCreate: boolean;
  readonly createForm: (Omit<CreateForm, "hostId" | "presetProjectId"> & {
    projectNames: string[];
    agentNames: string[];
    canChooseButlerMode: boolean;
  }) | null;
  readonly canSubmitCreate: boolean;
  readonly canConfirmCreate: boolean;
  readonly createPending: boolean;
  readonly createUnknown: boolean;
  readonly createError: string | null;
}

export interface ConversationsControllerOptions {
  readonly connection: AdminConnection;
  readonly runtime: PageRuntime;
  readonly listComputers?: () => Promise<PairingOutcome<OwnedHostsResponse>>;
  readonly setData: (data: ConversationsPageData) => void;
  readonly setOpeningConversation?: (id: string) => void;
}

export interface ConversationsController {
  start(): void;
  stop(): void;
  render(): void;
  refresh(): void;
  loadMore(): void;
  openConversation(conversationId: RemoteId): void;
  openHome(): void;
  openButlerWorkbench(): void;
  createButlerChat(): Promise<void>;
  toggleButlerGroup(): void;
  toggleShowAllButler(): void;
  openCreate(presetProjectId?: RemoteId): void;
  closeCreate(): void;
  dismissCreateError(): void;
  selectCreateMode(mode: unknown): void;
  loadChoices(kind: ChoiceKind): void;
  selectChoice(kind: ChoiceKind, value: string): void;
  setCreateTitle(value: string): void;
  submitCreate(): void;
  confirmCreate(): void;
  toggleProject(projectId: RemoteId): void;
  showAllInProject(projectId: RemoteId): void;
  loadMoreInProject(projectId: RemoteId): void;
  toggleShowAllProjects(): void;
  toggleShowAllRecent(): void;
  onAgentAvatarError(iconKey: unknown): void;
  reconnect(): void;
}

const emptyChoices = (): ChoiceList => ({
  items: [], cursor: null, loading: false, error: "", offline: false, retryOnHostOnline: false
});

function applyChoices(current: CreateForm, kind: ChoiceKind, rows: readonly unknown[], cursor: string | null): void {
  const list = current[kind];
  const indexKey = kind === "projects" ? "projectIndex" : "agentIndex";
  const selectedId = list.items[current[indexKey]]?.id;
  // A live first page replaces the snapshot. Preserve selections by ID, never by position.
  const items = list.cursor ? list.items : [];
  const known = new Set(items.map(item => item.id));
  for (const row of rows) {
    const project = kind === "projects" ? pickProject(row) : null;
    const agent = kind === "agents" ? pickAgent(row) : null;
    const id = project?.projectId ?? (agent?.available ? agent.agentId : undefined);
    if (!id || known.has(id)) continue;
    items.push({ id, name: previewText(project?.name ?? agent?.name ?? "", 80) || id });
    known.add(id);
  }
  list.items = items;
  list.cursor = cursor;
  const target = selectedId ?? (kind === "projects" ? current.presetProjectId : null);
  current[indexKey] = target ? items.findIndex(item => item.id === target) : items.length === 1 && !cursor ? 0 : -1;
}

export function createConversationsController(
  options: ConversationsControllerOptions
): ConversationsController {
  const { connection, runtime } = options;
  const chatNavigation = createChatNavigation(runtime);
  let started = false;
  let lastStatus: string | null = null;
  let lastHostId: string | null = connection.getHostId();
  let computers: readonly OwnedHost[] = [];
  let computerListEpoch = 0;
  let loadInFlight = false;
  let projectsLoadInFlight = false;
  let conversationsFailedHostId: string | null = null;
  let projectsFailedHostId: string | null = null;
  let resyncConversationsAfterInFlight = false;
  let resyncProjectsAfterInFlight = false;
  let unsubscribeConnection: (() => void) | null = null;
  let unsubscribeList: (() => void) | null = null;
  let unsubscribeRuns: (() => void) | null = null;
  let unsubscribeMessages: (() => void) | null = null;
  let unsubscribeHost: (() => void) | null = null;
  let unsubscribeCreate: (() => void) | null = null;
  let unsubscribeButler: (() => void) | null = null;
  let form: CreateForm | null = null;

  const expandedProjectIds = new Set<string>();
  const collapsedProjectIds = new Set<string>();
  const expandedFullProjectIds = new Set<string>();
  let showAllProjects = false;
  let showAllRecent = false;
  let butlerExpandedOverride: boolean | null = null;
  let showAllButler = false;
  let butlerCreateInFlight = false;
  let projectCursors: Record<string, string | null> = {};
  const loadingProjectIds = new Set<string>();
  const failedAgentIcons = new Set<string>();

  function syncHostScope(): void {
    const currentHostId = connection.getHostId();
    if (currentHostId === lastHostId) {
      return;
    }
    lastHostId = currentHostId;
    conversationsFailedHostId = null;
    projectsFailedHostId = null;
    resyncConversationsAfterInFlight = false;
    resyncProjectsAfterInFlight = false;
    form = null;
    expandedProjectIds.clear();
    collapsedProjectIds.clear();
    expandedFullProjectIds.clear();
    showAllProjects = false;
    showAllRecent = false;
    butlerExpandedOverride = null;
    showAllButler = false;
    butlerCreateInFlight = false;
    projectCursors = {};
    loadingProjectIds.clear();
    failedAgentIcons.clear();
  }

  function build(): ConversationsPageData {
    syncHostScope();
    const hostState = connection.stores.host.getState();
    const butlerState = connection.butler.getState();
    const butlerSupported = !butlerState.unsupported &&
      (butlerState.available || butlerState.updatedAt !== null || butlerState.cachedAtMs !== null);
    const view = buildConversationListView(
      connection.stores.conversations.getState(),
      connection.stores.connection.getState(),
      connection.stores.runs.getState(),
      {
        projects: hostState.projects,
        agents: hostState.agents,
        messages: connection.stores.messages.getState(),
        failedAgentIcons,
        expandedProjectIds,
        collapsedProjectIds,
        expandedFullProjectIds,
        showAllProjects,
        showAllRecent,
        butlerSupported,
        butlerDefaultConversationId: butlerState.defaultConversationId,
        ...(butlerExpandedOverride !== null ? { butlerExpanded: butlerExpandedOverride } : {}),
        showAllButler,
        projectCursors,
        loadingProjectIds
      }
    );
    const creation = connection.creations.getState();
    const hostId = connection.getHostId();
    const host = hostState.host?.hostId === hostId ? hostState.host : null;
    const computer = computers.find((item) => item.hostId === hostId);
    const hostName = [host?.displayName, computer?.displayName]
      .map((name) => previewText(name ?? ""))
      .find((name) => name !== "" && name !== hostId);
    const editable = connection.canWrite() && creation.phase === "idle";
    const creatingButlerChat = butlerCreateInFlight || butlerState.actions["session:ensure"]?.phase === "in_flight";
    const canCreateButler = editable && (butlerSupported || view.butlerItems.length > 0) && !creatingButlerChat;
    const showButlerGroup =
      !butlerState.unsupported &&
      (view.butlerItems.length > 0 || (butlerSupported && host?.online === true));
    const createForm = form && form.hostId === hostId ? {
      mode: form.mode,
      // Pagination mutates these lists in place. Keep the rendered snapshot independent.
      projects: { ...form.projects, items: [...form.projects.items] },
      agents: { ...form.agents, items: [...form.agents.items] },
      projectNames: ["选择项目", ...form.projects.items.map(item => item.name)],
      agentNames: ["选择 Agent", ...form.agents.items.map(item => item.name)],
      projectIndex: form.projectIndex,
      agentIndex: form.agentIndex,
      title: form.title,
      canChooseButlerMode: form.presetProjectId === null && canCreateButler
    } : null;
    const offline = createForm?.projects.offline || createForm?.agents.offline || host?.online === false;
    // A cached green dot is misleading when neither live picker read got through.
    const bothReadsFailed = createForm?.projects.retryOnHostOnline && createForm.agents.retryOnHostOnline;
    const canSubmitCreate = createForm !== null && !offline && (
      createForm.mode === "butler"
        ? canCreateButler
        : editable && createForm.projectIndex >= 0 && createForm.agentIndex >= 0
    );
    return {
      ...view,
      hostName: hostName ?? (hostId === null ? "" : "当前电脑"),
      hostOnline: host?.online === true && !offline && !bothReadsFailed &&
        connection.stores.connection.getState().status === "online",
      showButlerGroup,
      canCreateButler,
      creatingButlerChat,
      canOpenCreate: editable && createForm === null,
      createForm,
      canSubmitCreate,
      canConfirmCreate: connection.canWrite() && creation.phase === "unknown",
      createPending: creation.phase === "creating",
      createUnknown: creation.phase === "unknown",
      createError: creation.phase === "idle" ? creation.error ?? null : null
    };
  }

  function render(): void {
    if (!started) {
      return;
    }
    options.setData(build());
    runtime.setTabBarBadge?.(0, connection.stores.host.getState().pendingDecisions.length);
  }

  async function loadComputers(): Promise<void> {
    if (!options.listComputers) return;
    const epoch = ++computerListEpoch;
    const result = await options.listComputers();
    if (!started || epoch !== computerListEpoch || !result.ok) return;
    computers = result.value.hosts;
    render();
  }

  async function load(refresh: boolean): Promise<void> {
    if (loadInFlight) {
      return;
    }
    const hostId = connection.getHostId();
    if (hostId === null || connection.stores.connection.getState().status !== "online") {
      // Asking while offline would only produce a local failure; the reconnect path re-reads.
      render();
      return;
    }
    loadInFlight = true;
    try {
      const outcome = await connection.state.loadConversations(refresh);
      if (outcome.ok) {
        if (conversationsFailedHostId === hostId) {
          conversationsFailedHostId = null;
        }
      } else if (outcome.reason === "rpc_error" && connection.getHostId() === hostId) {
        conversationsFailedHostId = hostId;
      }
    } finally {
      loadInFlight = false;
    }
    render();
    if (resyncConversationsAfterInFlight) {
      resyncConversationsAfterInFlight = false;
      if (started) {
        void load(true);
      }
    }
  }

  async function loadProjects(): Promise<void> {
    if (projectsLoadInFlight) {
      return;
    }
    const hostId = connection.getHostId();
    if (hostId === null || connection.stores.connection.getState().status !== "online") {
      return;
    }
    projectsLoadInFlight = true;
    try {
      const outcome = await connection.state.loadProjects();
      if (outcome.ok) {
        if (projectsFailedHostId === hostId) {
          projectsFailedHostId = null;
        }
      } else if (outcome.reason === "rpc_error" && connection.getHostId() === hostId) {
        projectsFailedHostId = hostId;
      }
    } finally {
      projectsLoadInFlight = false;
    }
    render();
    if (resyncProjectsAfterInFlight) {
      resyncProjectsAfterInFlight = false;
      if (started) {
        void loadProjects();
      }
    }
  }

  function handleHostChange(freshOnline: boolean): void {
    syncHostScope();
    const hostId = connection.getHostId();
    const hostState = connection.stores.host.getState();
    const recovered = freshOnline && hostId !== null && hostState.host?.hostId === hostId;
    if (recovered) retryChoices();
    if (recovered && hostState.baseSeq !== null) {
      const retryConversations = conversationsFailedHostId === hostId;
      const retryProjects = projectsFailedHostId === hostId;
      if (retryConversations) {
        conversationsFailedHostId = null;
        if (loadInFlight) {
          resyncConversationsAfterInFlight = true;
        } else {
          void load(true);
        }
      }
      if (retryProjects) {
        projectsFailedHostId = null;
        if (projectsLoadInFlight) {
          resyncProjectsAfterInFlight = true;
        } else {
          void loadProjects();
        }
      }
      if (retryConversations || retryProjects) {
        void loadComputers();
      }
    }
    render();
  }

  function handleConnectionChange(): void {
    syncHostScope();
    const status = connection.stores.connection.getState().status;
    const previous = lastStatus;
    lastStatus = status;
    if (status === "online" && previous !== "online") {
      retryChoices();
      void load(true);
      void loadProjects();
      void connection.butler.refreshOverview();
    }
    render();
  }

  function openConversation(conversationId: RemoteId): void {
    if (!started || typeof conversationId !== "string" || !conversationId) return;
    // Chat marks the conversation read on show. Avoid refreshing this list before the push.
    chatNavigation.open(conversationId, {
      beforeOpen: () => options.setOpeningConversation?.(conversationId),
      onFail: () => options.setOpeningConversation?.("")
    });
  }

  function handleCreationChange(): void {
    if (!started) return;
    const creation = connection.creations.getState();
    if (creation.phase === "created") {
      if (creation.ack.projectId) {
        expandedProjectIds.add(creation.ack.projectId);
        collapsedProjectIds.delete(creation.ack.projectId);
      }
      form = null;
      connection.creations.reset();
      openConversation(creation.ack.conversationId);
      return;
    }
    render();
  }

  function retryChoices(manual = false): void {
    if (!form || !started) return;
    for (const kind of ["projects", "agents"] as const) {
      if (form[kind].retryOnHostOnline || (manual && form[kind].error)) void loadChoices(kind);
    }
  }

  async function loadChoices(kind: ChoiceKind, deferRender = false): Promise<void> {
    const current = form;
    if (!current || current.hostId !== connection.getHostId() || !connection.canWrite()) return;
    const list = current[kind];
    if (list.loading) return;
    list.loading = true;
    list.error = "";
    list.retryOnHostOnline = false;
    if (!deferRender) {
      render();
    }
    const page = { limit: 100, ...(list.cursor ? { cursor: list.cursor } : {}) };
    try {
      const result = kind === "projects"
        ? await connection.reads.listProjects(page)
        : await connection.reads.listAgents(page);
      if (form !== current || current.hostId !== connection.getHostId()) return;
      list.offline = !result.ok && result.error.code === "host_offline";
      if (!result.ok) {
        list.retryOnHostOnline = isTransientReadError(result.error);
        if (!list.retryOnHostOnline && !list.cursor) applyChoices(current, kind, [], null);
        const reason = describeErrorCode(result.error.code) || "加载失败";
        list.error = list.offline ? "电脑已离线，恢复连接后会重试" :
          reason + (list.items.length && !list.cursor ? "，暂时显示上次同步的选项" : "，请重试");
        return;
      }
      const { items, nextCursor } = result.value;
      applyChoices(current, kind, Array.isArray(items) ? items : [], nextCursor === list.cursor ? null : nextCursor);
    } catch {
      list.error = "加载失败，请重试";
    } finally {
      list.loading = false;
      render();
    }
  }

  async function loadMoreProjectConversations(projectId: RemoteId): Promise<void> {
    if (!started || typeof projectId !== "string" || projectId.length === 0) {
      return;
    }
    syncHostScope();
    if (connection.stores.connection.getState().status !== "online") {
      render();
      return;
    }
    if (loadingProjectIds.has(projectId)) {
      return;
    }
    const existingCursor = projectCursors[projectId];
    if (existingCursor === null) {
      return;
    }
    const hostAtStart = connection.getHostId();
    loadingProjectIds.add(projectId);
    render();
    try {
      const outcome = await connection.state.loadProjectConversations(
        projectId,
        typeof existingCursor === "string" ? existingCursor : null
      );
      if (connection.getHostId() !== hostAtStart) {
        return;
      }
      if (outcome.ok) {
        projectCursors[projectId] = outcome.nextCursor;
        if (outcome.count > 0) {
          expandedFullProjectIds.add(projectId);
        }
      }
    } finally {
      loadingProjectIds.delete(projectId);
      render();
    }
  }

  return {
    start() {
      if (started) {
        return;
      }
      started = true;
      syncHostScope();
      lastStatus = connection.stores.connection.getState().status;
      unsubscribeConnection = subscribeConnectionStatus(connection.stores.connection, handleConnectionChange);
      unsubscribeList = connection.stores.conversations.subscribe(render);
      unsubscribeRuns = subscribeRunSummaries(connection.stores.runs, render);
      unsubscribeMessages = connection.stores.messages.subscribe(render);
      unsubscribeHost = subscribeHostUpdates(connection.stores.host, handleHostChange);
      unsubscribeCreate = connection.creations.subscribe(handleCreationChange);
      unsubscribeButler = connection.butler.subscribe(render);
      handleCreationChange();
      retryChoices();
      void load(true);
      void loadProjects();
      void loadComputers();
      void connection.butler.refreshOverview();
    },

    stop() {
      started = false;
      chatNavigation.reset();
      computerListEpoch += 1;
      unsubscribeConnection?.();
      unsubscribeConnection = null;
      unsubscribeList?.();
      unsubscribeList = null;
      unsubscribeRuns?.();
      unsubscribeRuns = null;
      unsubscribeMessages?.();
      unsubscribeMessages = null;
      unsubscribeHost?.();
      unsubscribeHost = null;
      unsubscribeCreate?.();
      unsubscribeCreate = null;
      unsubscribeButler?.();
      unsubscribeButler = null;
    },

    render,

    refresh() {
      projectCursors = {};
      retryChoices(true);
      void loadComputers();
      void Promise.all([load(true), loadProjects(), connection.butler.refreshOverview({ force: true })]).then(() =>
        runtime.stopPullDownRefresh()
      );
    },

    loadMore() {
      const view = build();
      if (!view.loadMoreEnabled) {
        return;
      }
      void load(false);
    },

    openConversation,

    openHome() {
      runtime.switchTab(ROUTES.home);
    },

    openButlerWorkbench() {
      if (!started) return;
      const pending = connection.butler.getState().inboxSummary.pendingCount;
      runtime.navigateTo(butlerRoute(pending > 0 ? "inbox" : "chats"));
    },

    async createButlerChat() {
      if (!started || !build().canCreateButler || butlerCreateInFlight) return;
      butlerCreateInFlight = true;
      render();
      try {
        const outcome = await connection.butler.ensureSession({ createNew: true });
        if (!started) return;
        if (!outcome.ok) {
          runtime.showToast({ title: outcome.message, icon: "none" });
          return;
        }
        if (form?.mode === "butler") {
          form = null;
        }
        butlerExpandedOverride = true;
        void connection.state.loadConversations(true);
        connection.markConversationRead(outcome.conversationId);
        runtime.navigateTo(chatRoute(outcome.conversationId));
      } finally {
        butlerCreateInFlight = false;
        render();
      }
    },

    toggleButlerGroup() {
      const current = build();
      butlerExpandedOverride = !current.butlerExpanded;
      render();
    },

    toggleShowAllButler() {
      showAllButler = !showAllButler;
      render();
    },

    openCreate(presetProjectId) {
      syncHostScope();
      const hostId = connection.getHostId();
      if (!started || !hostId || !build().canOpenCreate) return;
      const preset = typeof presetProjectId === "string" && presetProjectId.trim().length > 0
        ? presetProjectId.trim()
        : null;
      form = {
        hostId,
        mode: "project",
        presetProjectId: preset,
        projects: emptyChoices(),
        agents: emptyChoices(),
        projectIndex: -1,
        agentIndex: -1,
        title: ""
      };
      const createState = connection.creations.getState();
      if (createState.phase === "idle" && createState.error) {
        connection.creations.reset();
      }
      const snapshot = connection.stores.host.getState();
      if (snapshot.host?.hostId === hostId && snapshot.baseSeq !== null) {
        applyChoices(form, "projects", snapshot.projects, null);
        applyChoices(form, "agents", snapshot.agents, null);
      }
      void loadChoices("projects", true);
      void loadChoices("agents", true);
      render();
    },

    selectCreateMode(mode) {
      if (!form || !started) return;
      if (mode !== "project" && mode !== "butler") return;
      if (mode === "butler" && (form.presetProjectId !== null || !build().canCreateButler)) return;
      if (form.mode === mode) return;
      form.mode = mode;
      render();
    },

    closeCreate() {
      if (connection.creations.getState().phase !== "idle") return;
      form = null;
      connection.creations.reset();
      render();
    },

    dismissCreateError() {
      if (connection.creations.getState().phase !== "idle") return;
      connection.creations.reset();
      render();
    },

    loadChoices(kind) {
      void loadChoices(kind);
    },

    selectChoice(kind, value) {
      if (!form || connection.creations.getState().phase !== "idle") return;
      const createState = connection.creations.getState();
      if (createState.phase === "idle" && createState.error) {
        connection.creations.reset();
      }
      const index = Number(value) - 1;
      if (!Number.isInteger(index) || (index !== -1 && !form[kind].items[index])) return;
      if (kind === "projects") form.projectIndex = index;
      else form.agentIndex = index;
      render();
    },

    setCreateTitle(value) {
      if (!form || connection.creations.getState().phase !== "idle") return;
      const createState = connection.creations.getState();
      if (createState.phase === "idle" && createState.error) {
        connection.creations.reset();
      }
      form.title = value;
      render();
    },

    submitCreate() {
      if (!started || !form || !build().canSubmitCreate) return;
      if (form.mode === "butler") {
        void this.createButlerChat();
        return;
      }
      connection.creations.create({
        projectId: form.projects.items[form.projectIndex].id,
        agentId: form.agents.items[form.agentIndex].id,
        title: form.title
      });
    },

    confirmCreate() {
      if (started && connection.canWrite()) connection.creations.confirm();
    },

    toggleProject(projectId) {
      if (typeof projectId !== "string" || projectId.length === 0) {
        return;
      }
      const current = build().projectGroups.find(group => group.projectId === projectId);
      if (!current) {
        return;
      }
      if (current.expanded) {
        expandedProjectIds.delete(projectId);
        collapsedProjectIds.add(projectId);
      } else {
        collapsedProjectIds.delete(projectId);
        expandedProjectIds.add(projectId);
      }
      render();
    },

    showAllInProject(projectId) {
      if (typeof projectId !== "string" || projectId.length === 0) {
        return;
      }
      expandedFullProjectIds.add(projectId);
      expandedProjectIds.add(projectId);
      collapsedProjectIds.delete(projectId);
      render();
    },

    loadMoreInProject(projectId) {
      void loadMoreProjectConversations(projectId);
    },

    toggleShowAllProjects() {
      showAllProjects = !showAllProjects;
      render();
    },

    toggleShowAllRecent() {
      showAllRecent = !showAllRecent;
      render();
    },

    onAgentAvatarError(iconKey) {
      if (isAgentIconKey(iconKey) && !failedAgentIcons.has(iconKey)) {
        failedAgentIcons.add(iconKey);
        render();
      }
    },

    reconnect() {
      connection.connect("操作员手动重连");
      render();
    }
  };
}
