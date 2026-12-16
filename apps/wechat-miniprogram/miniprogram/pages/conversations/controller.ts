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
import { subscribeConnectionStatus, subscribeRunSummaries } from "../../services/pageSubscriptions";
import type { PairingOutcome } from "../../services/pairingClient";
import {
  ROUTES,
  buildConversationListView,
  type ConversationListView
} from "../../services/pageViews";
import { pickAgent, pickProject } from "../../stores/entityFields";
import type { PageRuntime } from "../../platform/pageRuntime";
import type { OwnedHost, OwnedHostsResponse } from "../../protocol/index";
import type { RemoteId } from "../../protocol/remote.generated";
import { previewText } from "../../utils/view";
import { isAgentIconKey } from "../../utils/agentAvatar";

type Choice = { id: RemoteId; name: string };
type ChoiceList = { items: Choice[]; cursor: string | null; loading: boolean; error: boolean };
type ChoiceKind = "projects" | "agents";

interface CreateForm {
  hostId: RemoteId;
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
  readonly canOpenCreate: boolean;
  readonly createForm: (Omit<CreateForm, "hostId" | "presetProjectId"> & { projectNames: string[]; agentNames: string[] }) | null;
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
  openCreate(presetProjectId?: RemoteId): void;
  closeCreate(): void;
  dismissCreateError(): void;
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

const emptyChoices = (): ChoiceList => ({ items: [], cursor: null, loading: false, error: false });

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
  let form: CreateForm | null = null;

  const expandedProjectIds = new Set<string>();
  const collapsedProjectIds = new Set<string>();
  const expandedFullProjectIds = new Set<string>();
  let showAllProjects = false;
  let showAllRecent = false;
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
    projectCursors = {};
    loadingProjectIds.clear();
    failedAgentIcons.clear();
  }

  function build(): ConversationsPageData {
    syncHostScope();
    const hostState = connection.stores.host.getState();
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
    const createForm = form && form.hostId === hostId ? {
      projects: form.projects,
      agents: form.agents,
      projectNames: ["选择项目", ...form.projects.items.map(item => item.name)],
      agentNames: ["选择 Agent", ...form.agents.items.map(item => item.name)],
      projectIndex: form.projectIndex,
      agentIndex: form.agentIndex,
      title: form.title
    } : null;
    return {
      ...view,
      hostName: hostName ?? (hostId === null ? "" : "当前电脑"),
      hostOnline: host?.online === true,
      canOpenCreate: editable && createForm === null,
      createForm,
      canSubmitCreate: editable && !!createForm && createForm.projectIndex >= 0 && createForm.agentIndex >= 0,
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

  function handleHostChange(): void {
    syncHostScope();
    const hostId = connection.getHostId();
    const hostState = connection.stores.host.getState();
    const hasOnlineSnapshot =
      hostId !== null &&
      hostState.baseSeq !== null &&
      hostState.host !== null &&
      hostState.host.hostId === hostId &&
      hostState.host.online === true;
    if (hasOnlineSnapshot) {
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
      void load(true);
      void loadProjects();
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

  async function loadChoices(kind: ChoiceKind, deferRender = false): Promise<void> {
    const current = form;
    if (!current || current.hostId !== connection.getHostId() || !connection.canWrite()) return;
    const list = current[kind];
    if (list.loading) return;
    list.loading = true;
    list.error = false;
    if (!deferRender) {
      render();
    }
    const page = { limit: 100, ...(list.cursor ? { cursor: list.cursor } : {}) };
    try {
      const result = kind === "projects"
        ? await connection.reads.listProjects(page)
        : await connection.reads.listAgents(page);
      if (form !== current || current.hostId !== connection.getHostId()) return;
      if (!result.ok) {
        list.error = true;
        return;
      }
      const known = new Set(list.items.map(item => item.id));
      const rawItems = Array.isArray(result.value?.items) ? result.value.items : [];
      for (const rawItem of rawItems) {
        if (kind === "projects") {
          const picked = pickProject(rawItem);
          if (!picked || known.has(picked.projectId)) continue;
          list.items.push({ id: picked.projectId, name: previewText(picked.name, 80) || picked.projectId });
          known.add(picked.projectId);
        } else {
          const picked = pickAgent(rawItem);
          if (!picked || !picked.available || known.has(picked.agentId)) continue;
          list.items.push({ id: picked.agentId, name: previewText(picked.name, 80) || picked.agentId });
          known.add(picked.agentId);
        }
      }
      list.cursor = result.value.nextCursor === list.cursor ? null : result.value.nextCursor;
      if (kind === "projects" && current.projectIndex === -1) {
        if (current.presetProjectId) {
          const presetIndex = list.items.findIndex(item => item.id === current.presetProjectId);
          if (presetIndex >= 0) {
            current.projectIndex = presetIndex;
          }
        } else if (list.items.length === 1 && !list.cursor) {
          current.projectIndex = 0;
        }
      } else if (kind === "agents" && current.agentIndex === -1 && list.items.length === 1 && !list.cursor) {
        current.agentIndex = 0;
      }
    } catch {
      list.error = true;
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
      unsubscribeHost = connection.stores.host.subscribe(handleHostChange);
      unsubscribeCreate = connection.creations.subscribe(handleCreationChange);
      handleCreationChange();
      void load(true);
      void loadProjects();
      void loadComputers();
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
    },

    render,

    refresh() {
      projectCursors = {};
      void loadComputers();
      void Promise.all([load(true), loadProjects()]).then(() => runtime.stopPullDownRefresh());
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

    openCreate(presetProjectId) {
      syncHostScope();
      const hostId = connection.getHostId();
      if (!started || !hostId || !build().canOpenCreate) return;
      const preset = typeof presetProjectId === "string" && presetProjectId.trim().length > 0
        ? presetProjectId.trim()
        : null;
      form = {
        hostId,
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
      void loadChoices("projects", true);
      void loadChoices("agents", true);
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
