import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { ConfigProvider, message as toast, theme as antdTheme } from "antd";
import { ArrowLeft, Compass, LayoutGrid, ListTodo, Menu, Monitor, Moon, PanelLeft, PanelRight, Pin, Search, Share2, Stethoscope, Sun } from "lucide-react";

import sidebarLogoUrl from "../assets/sidebar-logo.png";
import { SpeechSettingsDialog } from "./components/Settings/SpeechTab";
import { useSpeechStore } from "./store/speechStore";
import { SpeechPlaybackBar } from "@/components/CLI/SpeechPlaybackBar";
import { ActivityAction, useActivityTracking } from "./components/IM/Activity";
import { IMPage } from "./components/IM/IMPage";
import { MomentEditor } from "./components/IM/MomentEditor";
import { useAccountStore } from "./store/accountStore";
import { useIM, useIMSync } from "./store/imStore";
import { ChatView } from "./components/CLI/ChatView";
import { ChatFontSizeMenu } from "./components/CLI/ChatFontSize";
import { ConversationList } from "./components/CLI/ConversationList";
import { ConversationTaskPanel } from "./components/CLI/ConversationTaskPanel";
import { TodoConversationsPanel } from "./components/CLI/TodoConversationsPanel";
import { useConversationOverviewUpdates } from "./components/CLI/useConversationOverviewUpdates";
import { ConversationCommandPalette } from "./components/CLI/ConversationCommandPalette";
import {
  conversationVisibleTitle,
  EditableConversationTitle
} from "./components/CLI/conversationTitle";
import { ConversationContextDialog } from "./components/CLI/ConversationContextDialog";
import { ImportCodexSessionDialog } from "./components/CLI/ImportCodexSessionDialog";
import {
  SidebarNavigation,
  type WorkspaceView
} from "./components/CLI/SidebarNavigation";
import {
  isPinnableSidebarNavId,
  type PinnableSidebarNavId
} from "./config/sidebarNavigation";
import { ImageLightboxProvider } from "./components/CLI/ImageLightbox";
import { PermissionDialog } from "./components/CLI/PermissionDialog";
import { AuthenticationDialog } from "./components/CLI/AuthenticationDialog";
import { TaskReceiptDialog } from "./components/ButlerBuddy/TaskReceiptDialog";
import { OnboardingWelcomeOverlay } from "./components/Onboarding/OnboardingWelcomeOverlay";
import { ExportDebugLogsDialog } from "./components/Settings/ExportDebugLogsDialog";
import { DetailColumn } from "./components/CLI/DetailColumn";
import { AgentBridgeListener } from "./components/AgentBridge/AgentBridgeListener";
import { AgentBridgeToasts } from "./components/AgentBridge/AgentBridgeToasts";
import {
  SettingsNav,
  SettingsPage,
  type SettingsTab
} from "./components/Settings/SettingsModal";
import { SidebarUserMenu } from "./components/SidebarUserMenu";
import { CliInstallPanelHost } from "./components/Settings/CliInstallPanelHost";
import { ScheduledTasksTab } from "./components/Settings/ScheduledTasksTab";
import { WorkflowTeamsTab } from "./components/Settings/WorkflowTeamsTab";
import { FreebiePage } from "./components/Freebie/FreebiePage";
import { DailyBriefPage } from "./components/DailyBrief/DailyBriefPage";
import type { BriefReadingPosition, DailyBriefRequest } from "./components/DailyBrief/briefHelpers";
import { useCliAccountsStore } from "./store/cliAccountsStore";
import { useCliExecutorStore } from "./store/cliExecutorStore";
import { useAuthenticationStore } from "./store/authenticationStore";
import { usePermissionStore } from "./store/permissionStore";
import { useProviderStore } from "./store/providerStore";
import { useConversationStore } from "./store/conversationStore";
import { useConversationPanelUiStore } from "./store/conversationPanelUiStore";
import { isConversationReadingVisible, setConversationReadingVisible } from "./store/conversationReading";
import { useFileDiffStore } from "./store/fileDiffStore";
import { cliClient } from "./services/cli/client";
import { useDebugLogsDialogStore } from "./store/debugLogsDialogStore";
import { useOnboardingStore } from "./store/onboardingStore";
import { useSettingsStore } from "./store/settingsStore";
import { useSkillStore } from "./store/skillStore";
import { useMcpServerStore } from "./store/mcpServerStore";
import { useUpdaterStore } from "./store/updaterStore";
import { useDetailLayoutStore, selectDetailWidth } from "./store/detailLayoutStore";
import { useBrowserSidebarLayout, resolveDetailWidth, getResponsiveDetailCollapse } from "./hooks/useBrowserSidebarLayout";
import { useNewTaskUiStore } from "./store/newTaskUiStore";
import { useProjectStore } from "./store/projectStore";
import { useWorkflowStore } from "./store/workflowStore";
import { useTaskReceiptStore } from "./store/taskReceiptStore";
import { useAgentBridgeStore } from "./store/agentBridgeStore";
import {
  executeGuideInstall,
  useGuideInstallStore
} from "./store/guideInstallStore";
import { createChatAttachment } from "./utils/chatAttachments";
import {
  notifyTaskFinished,
  playTaskFailure,
  playTaskSuccess
} from "./utils/soundEffects";
import { isAppInBackground } from "./utils/appFocus";
import { shouldFollowConversationSelection } from "./utils/conversationPanelNavigation";
import { startScheduledSendRunner } from "./services/scheduledSend/runner";
import { startMessageQueueRunner } from "./services/messageQueue/runner";
import i18next from "i18next";
import { useTranslation } from "react-i18next";

function nextThemePreference(theme: "system" | "light" | "dark") {
  if (theme === "system") return "light";
  if (theme === "light") return "dark";
  return "system";
}

// Whether a conversation is currently docked into the main window's embedded
// doc viewer. All open-conversation routes consult this so a docked
// conversation activates in place instead of popping a standalone DocStudio
// window. Missing/unavailable API means "not docked" (legacy behavior).
async function isConversationEmbeddedInMainWindow(id: string): Promise<boolean> {
  try {
    return (await window.freebuddy?.docStudio?.isConversationEmbedded?.(id)) ?? false;
  } catch {
    return false;
  }
}

function BrandMark() {
  return (
    <span className="sidebar-logo" aria-hidden="true">
      <img src={sidebarLogoUrl} alt="" className="sidebar-logo-img" />
    </span>
  );
}

function SidebarToggleIcon({ collapsed }: { collapsed: boolean }) {
  const Icon = collapsed ? Menu : PanelLeft;
  return <Icon className="footer-icon" strokeWidth={1.7} aria-hidden="true" />;
}

function App() {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [imBriefDraftDate, setIMBriefDraftDate] = useState<string>();
  const [imSessionDraft, setIMSessionDraft] = useState<string>();
  const [inlineMomentSessionId, setInlineMomentSessionId] = useState<string>();
  const imJoined = useIM((s) => s.joined);
  const [speechDialog, setSpeechDialog] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("cli");
  const [chromeVisible, setChromeVisible] = useState(true);
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>(() =>
    useConversationPanelUiStore.getState().preferredView === "panel" ? "conversationBoard" : "chat"
  );
  const isOwner = useConversationStore((s) => s.currentUser?.isOwner !== false);
  const canMessage = isOwner && Boolean(window.freebuddy?.account?.im);
  useIMSync(canMessage, !settingsOpen && workspaceView === "im");
  useActivityTracking();
  const openMessages = () => {
    setIMBriefDraftDate(undefined);
    setIMSessionDraft(undefined);
    setInlineMomentSessionId(undefined);
    setSettingsOpen(false);
    setWorkspaceView("im");
  };
  const shareConversationToMoments = (conversationId: string) => {
    setContextSourceId(undefined);
    const im = useIM.getState();
    const accountUid = useAccountStore.getState().session?.uid;
    if (im.joined && accountUid && im.uid === accountUid) {
      setInlineMomentSessionId(conversationId);
      return;
    }
    setIMBriefDraftDate(undefined);
    setIMSessionDraft(conversationId);
    setSettingsOpen(false);
    setWorkspaceView("im");
  };
  useEffect(() => window.freebuddy?.speech?.onConfigChanged?.(() => {
    void useSpeechStore.getState().refresh();
  }), []);
  useEffect(() => window.freebuddy?.speech?.onToggleDictation?.(() => {
    if (settingsOpen || document.querySelector('dialog[open], .modal-backdrop, [aria-modal="true"]') ||
        useConversationStore.getState().currentUser?.isOwner === false) return;
    setWorkspaceView("chat");
    useSpeechStore.setState({ dictationRequest: Date.now() });
  }), [settingsOpen]);
  const [panelFullscreen, setPanelFullscreen] = useState(false);
  const [messageFocus, setMessageFocus] = useState<{ conversationId: string; messageId: string } | null>(null);
  const fullscreenSnapshot = useRef<{ native: boolean | null; browser: boolean } | null>(null);
  const fullscreenTransition = useRef(false);
  const fullscreenRevision = useRef(0);
  const preferredConversationView = useConversationPanelUiStore((s) => s.preferredView);
  useConversationOverviewUpdates(
    (!settingsOpen && (workspaceView === "chat" || workspaceView === "conversationBoard" || workspaceView === "todos")) ||
    (settingsOpen && settingsInitialTab === "todos")
  );
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [contextSourceId, setContextSourceId] = useState<string>();
  const [codexImportOpen, setCodexImportOpen] = useState(false);
  const [teamPageRequest, setTeamPageRequest] = useState<{
    key: number;
    teamId?: string;
    create?: boolean;
  }>({ key: 0 });
  const [dailyBriefRequest, setDailyBriefRequest] = useState<DailyBriefRequest>({ key: 0 });
  const [briefReturn, setBriefReturn] = useState<{
    conversationId: string;
    position: BriefReadingPosition;
  } | null>(null);
  const [generalSectionRequest, setGeneralSectionRequest] = useState<
    { key: number; id: string } | undefined
  >(undefined);

  const isElectron =
    Boolean(window.freebuddy?.cli) || navigator.userAgent.includes("Electron");
  const platform = window.freebuddy?.platform ?? "";

  const loadExecutors = useCliExecutorStore((s) => s.load);
  const loadProviders = useProviderStore((s) => s.load);
  const loadConversations = useConversationStore((s) => s.load);
  const refreshConversationList = useConversationStore((s) => s.refreshList);
  const refreshProjects = useProjectStore((s) => s.refresh);
  useEffect(() => {
    void (async () => {
      await Promise.all([loadExecutors(), loadProviders()]);
      await Promise.all([loadConversations(), refreshProjects()]);
      // First-run decision needs executor overrides + provider list to be
      // loaded, so it runs after the stores above.
      await useOnboardingStore.getState().evaluate();
    })();
  }, [loadExecutors, loadProviders, loadConversations, refreshProjects]);

  useEffect(() => startScheduledSendRunner(), []);
  useEffect(() => startMessageQueueRunner(), []);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    document.title = "FreeBuddy [DEV]";
    const preview = new URLSearchParams(window.location.search).get(
      "taskReceiptPreview"
    );
    if (preview !== "1") return;
    const state = useTaskReceiptStore.getState();
    const titles = [
      i18next.t("taskReceipt.previewTasks.quarterlyReport"),
      i18next.t("taskReceipt.previewTasks.releaseConfig"),
      i18next.t("taskReceipt.previewTasks.userFeedback")
    ];
    titles.forEach((title, index) => {
      state.recordCompletion({
        id: `task-receipt-preview-${index}`,
        title,
        result: "success",
        completedAt: new Date(Date.now() - index * 60_000).toISOString()
      });
    });
    state.openReport();
  }, []);

  useEffect(() => {
    const lastStatusMap = new Map<string, string | undefined>();
    const off = window.freebuddy?.scheduledTasks?.onChanged?.((task) => {
      if (task?.targetKind === "conversation_message") {
        return;
      }
      if (!task || task.lastStatus === "completed" || task.lastStatus === "failed") {
        void refreshConversationList();
      }
      if (task?.id) {
        const prev = lastStatusMap.get(task.id);
        const next = task.lastStatus;
        lastStatusMap.set(task.id, next);
        if (prev !== next) {
          if (next === "completed") {
            if (task.lastConversationId) {
              useConversationStore
                .getState()
                .markConversationCompletedUnread(task.lastConversationId, "success");
            }
            playTaskSuccess(true);
            notifyTaskFinished(
              "success",
              i18next.t("notifications.taskSucceededTitle"),
              i18next.t("notifications.taskSucceededBody", {
                title: task?.title ?? i18next.t("conversations.untitled")
              }),
              task.lastConversationId,
              {
                eventId: `scheduled:${task.id}:${task.lastRunAt ?? task.updatedAt}`,
                taskTitle: task.title,
                completedAt: task.lastRunAt
              }
            );
          } else if (next === "failed") {
            if (task.lastConversationId) {
              useConversationStore
                .getState()
                .markConversationCompletedUnread(task.lastConversationId, "failure");
            }
            playTaskFailure(true);
            notifyTaskFinished(
              "failure",
              i18next.t("notifications.taskFailedTitle"),
              i18next.t("notifications.taskFailedBody", {
                title: task?.title ?? i18next.t("conversations.untitled")
              }),
              task.lastConversationId,
              {
                eventId: `scheduled:${task.id}:${task.lastRunAt ?? task.updatedAt}`,
                taskTitle: task.title,
                completedAt: task.lastRunAt
              }
            );
          }
        }
      }
    });
    return () => off?.();
  }, [refreshConversationList]);

  useEffect(() => window.freebuddy?.butlerBuddy?.onInboxChanged?.((scope) => {
    if (scope === "settings") void useConversationStore.getState().reloadMemberRuntimeOverrides();
  }), []);

  useEffect(() => {
    const off = window.freebuddy?.cli?.onConversationsChanged?.(() => {
      void Promise.all([refreshConversationList(), refreshProjects()]);
    });
    return () => off?.();
  }, [refreshConversationList, refreshProjects]);

  useEffect(() => {
    const off = window.freebuddy?.skills?.onChanged?.(() => {
      void useSkillStore.getState().load();
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.cli?.onMessagesChanged?.((conversationId, options) => {
      const state = useConversationStore.getState();
      if (conversationId !== state.activeId || !isConversationReadingVisible() || isAppInBackground()) {
        if (!options?.silent) {
          state.markConversationUnread(conversationId);
        }
        void state.refreshList();
        if (conversationId !== state.activeId || !isConversationReadingVisible()) return;
      }
      // Skip conversations this client is already live-streaming (e.g. the
      // current user's own active run) — live streaming owns those updates.
      // Other clients, including the conversation owner while an admin is
      // contributing, must reload the shared message snapshot.
      const live = state.live[conversationId];
      const isStreaming = !!live && (live.status === "starting" || live.status === "running");
      if (isStreaming) return;
      void state.loadMessages(conversationId);
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.cli?.onConversationRead?.((conversationId) => {
      useConversationStore.getState().markConversationRead(conversationId);
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.cli?.onIdlePermission?.((event) => {
      if (!event?.conversationId) return;
      const store = usePermissionStore.getState();
      if (event.action === "enqueue" && event.request) {
        store.enqueue(event.conversationId, event.request);
      } else if (event.action === "remove" && event.requestId) {
        store.remove(event.requestId);
      }
    });
    return () => off?.();
  }, []);

  useEffect(() => {
    if (!cliClient.supportsCliAccounts()) return;
    void useCliAccountsStore.getState().load("agy-acp");
    const off = cliClient.onAccountAuthTerminalEvent((event) => {
      const auth = useAuthenticationStore.getState();
      if (event.type === "authentication-terminal-started") {
        auth.startTerminal("__cli-accounts__", event.request);
      } else if (event.type === "authentication-terminal-update") {
        auth.updateTerminal(event.requestId, {
          output: event.output,
          running: event.running,
          exitCode: event.exitCode
        });
      } else if (event.type === "authentication-terminal-resolved") {
        auth.removeTerminal(event.requestId);
      }
    });
    return () => off();
  }, []);

  useEffect(() => {
    const handleFocus = () => {
      const state = useConversationStore.getState();
      if (isConversationReadingVisible() && state.activeId && state.unreadConversations[state.activeId]) {
        state.markConversationRead(state.activeId);
      }
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.window?.onChromeVisible?.((visible) => {
      setChromeVisible(visible);
      if (visible && fullscreenSnapshot.current?.native === false && !fullscreenTransition.current) {
        fullscreenSnapshot.current = null;
        setPanelFullscreen(false);
      }
    });
    return () => {
      off?.();
    };
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.window?.onOpenConversation?.((conversationId, embed, messageId) => {
      void (async () => {
        const state = useConversationStore.getState();
        // Conversations created in other renderer processes (e.g. DocStudio)
        // may not be in this window's list yet — refresh before activating.
        if (!state.conversations.some((c) => c.id === conversationId)) {
          await state.refreshList();
        }
        // "Dock into main window" from the standalone studio asks for the
        // embedded viewer explicitly; everything else keeps popping the
        // standalone DocStudio window open for document chats — unless that
        // conversation is currently docked into this window's embedded viewer.
        if (!embed && useConversationStore.getState().conversations.some((item) => item.id === conversationId && item.kind === "doc-studio") &&
          !(await isConversationEmbeddedInMainWindow(conversationId))) {
          try {
            if (await window.freebuddy?.docStudio?.openConversation(conversationId)) {
              useConversationStore.getState().markConversationRead(conversationId);
              return;
            }
          } catch {
            // Fall back to the main conversation view.
          }
        }
        setSettingsOpen(false);
        setWorkspaceView("chat");
        await useConversationStore.getState().setActive(conversationId);
        if (messageId) {
          const loaded = await useConversationStore
            .getState()
            .ensureMessageLoaded(conversationId, messageId);
          if (loaded && useConversationStore.getState().activeId === conversationId) {
            setMessageFocus({ conversationId, messageId });
          }
        }
      })();
    });
    return () => {
      off?.();
    };
  }, []);

  // Settings → CLI Agents: hand missing built-in installs to GuideBuddy.
  // Consumed here because closing Settings and switching to the chat
  // workspace is App-level state; the hand-off itself lives in the store.
  const guideInstallRequest = useGuideInstallStore((s) => s.pending);
  useEffect(() => {
    if (!guideInstallRequest) return;
    useGuideInstallStore.getState().clearRequest();
    void (async () => {
      const outcome = await executeGuideInstall(guideInstallRequest.agentIds);
      if (!outcome.ok) {
        useAgentBridgeStore
          .getState()
          .notify(
            i18next.t(`settings.cli.guideInstall.error.${outcome.reason}`)
          );
        return;
      }
      setSettingsOpen(false);
      setWorkspaceView("chat");
      useAgentBridgeStore
        .getState()
        .notify(i18next.t("settings.cli.guideInstall.requested"));
    })();
  }, [guideInstallRequest]);

  useEffect(() => {
    const off = window.freebuddy?.window?.onNewConversation?.(() => {
      startNewTask();
    });
    return () => {
      off?.();
    };
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.window?.onExternalShare?.((payload) => {
      setSettingsOpen(false);
      setWorkspaceView("chat");

      const attachments = (payload.files || [])
        .map((f) =>
          createChatAttachment({
            name: f.name,
            path: f.path,
            size: f.size,
            managed: f.managed ?? true
          })
        )
        .filter((att): att is NonNullable<typeof att> => Boolean(att));

      let draft = "";
      if (payload.instruction?.trim()) {
        draft = payload.instruction.trim();
        if (payload.text?.trim()) {
          draft += `\n\n${payload.text.trim()}`;
        }
      } else if (payload.text?.trim()) {
        draft = payload.text.trim();
      }

      void (async () => {
        await useConversationStore.getState().setActive(undefined);
        useNewTaskUiStore.getState().setRequestedTeamId(undefined);
        useNewTaskUiStore.getState().setTaskMode("normal");
        useNewTaskUiStore.getState().requestNewTask({
          draft,
          attachments
        });
        const summary =
          attachments.length > 0
            ? i18next.t("externalShare.importedWithFiles", { count: attachments.length })
            : i18next.t("externalShare.imported");
        useAgentBridgeStore.getState().notify(summary);
      })();
    });
    return () => {
      off?.();
    };
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.window?.onShellOpen?.((payload) => {
      setSettingsOpen(false);
      setWorkspaceView("chat");

      const attachments = (payload.files || [])
        .map((f) =>
          createChatAttachment({
            name: f.name,
            path: f.path,
            size: f.size,
            mimeType: f.mimeType,
            managed: f.managed ?? false
          })
        )
        .filter((att): att is NonNullable<typeof att> => Boolean(att));

      void (async () => {
        await useConversationStore.getState().setActive(undefined);
        useNewTaskUiStore.getState().setRequestedTeamId(undefined);
        useNewTaskUiStore.getState().setTaskMode("normal");
        useNewTaskUiStore.getState().requestNewTask({
          cwd: payload.cwd,
          attachments
        });
        const folderName = payload.cwd
          ? payload.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || payload.cwd
          : "";
        const summary =
          attachments.length > 0 && folderName
            ? i18next.t("shellOpen.openedFolderWithFiles", {
                name: folderName,
                count: attachments.length
              })
            : attachments.length > 0
              ? i18next.t("shellOpen.openedFiles", { count: attachments.length })
              : i18next.t("shellOpen.openedFolder", { name: folderName });
        useAgentBridgeStore.getState().notify(summary);
      })();
    });
    return () => {
      off?.();
    };
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.window?.onOpenTaskReceipt?.(() => {
      setSettingsOpen(false);
      useTaskReceiptStore.getState().openReport();
    });
    return () => {
      off?.();
    };
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.window?.onOpenSettings?.((tab) => {
      setSettingsInitialTab(tab as SettingsTab);
      setSettingsOpen(true);
    });
    return () => {
      off?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const handleMcpImport = (
      payload: import("../electron/shared/mcpSchemeLink").McpSchemeImportEvent
    ) => {
      if (cancelled) return;
      useMcpServerStore.getState().setPendingImport(payload);
      setSettingsInitialTab("mcp");
      setSettingsOpen(true);
    };
    const off = window.freebuddy?.window?.onMcpImport?.(handleMcpImport);
    void window.freebuddy?.window
      ?.consumePendingMcpImport?.()
      .then((pending) => {
        if (pending) handleMcpImport(pending);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      off?.();
    };
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.window?.onAppearanceChanged?.((theme) => {
      if (theme === "system" || theme === "light" || theme === "dark") {
        void useSettingsStore.getState().setTheme(theme, { syncPeers: false });
      }
    });
    return () => {
      off?.();
    };
  }, []);

  useEffect(() => {
    const off = window.freebuddy?.butlerBuddy?.onPreferencesChanged?.((prefs) => {
      useSettingsStore.getState().applyButlerBuddyPreferences(prefs);
    });
    return () => {
      off?.();
    };
  }, []);

  useEffect(() => {
    const handleTeamRunFinished = (
      event: {
        runId: string;
        conversationId?: string;
        status: string;
        name: string;
      },
      source: "workflow" | "delegation"
    ) => {
      const success = event.status === "completed" || event.status === "partial";
      if (success) playTaskSuccess(true);
      else playTaskFailure(true);
      if (event.conversationId) {
        if (event.status !== "killed") {
          useConversationStore
            .getState()
            .markConversationCompletedUnread(
              event.conversationId,
              success ? "success" : "failure"
            );
        }
        notifyTaskFinished(
          success ? "success" : "failure",
          success
            ? i18next.t("notifications.taskSucceededTitle")
            : i18next.t("notifications.taskFailedTitle"),
          success
            ? i18next.t("notifications.taskSucceededBody", { title: event.name })
            : i18next.t("notifications.taskFailedBody", { title: event.name }),
          event.conversationId,
          {
            eventId: `${source}:${event.runId}`,
            taskTitle: event.name
          }
        );
      }
    };

    const offWorkflow = window.freebuddy?.workflow?.onRunFinished?.((event) => {
      handleTeamRunFinished(event, "workflow");
    });
    const offDelegation = window.freebuddy?.delegation?.onRunFinished?.((event) => {
      handleTeamRunFinished(event, "delegation");
    });
    return () => {
      offWorkflow?.();
      offDelegation?.();
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      setCommandPaletteOpen((open) => !open);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const { t } = useTranslation();
  // Locale-specific secondary brand name; empty in locales that only use "FreeBuddy".
  const brandSub = t("app.brandSub", { defaultValue: "" }).trim();
  const loadSettings = useSettingsStore((s) => s.load);
  const themePreference = useSettingsStore((s) => s.theme);
  const theme = useSettingsStore((s) => s.resolvedTheme);
  const setTheme = useSettingsStore((s) => s.setTheme);
  const refreshSystemTheme = useSettingsStore((s) => s.refreshSystemTheme);
  const sidebarPinnedItems = useSettingsStore((s) => s.sidebarPinnedItems);
  const setSidebarNavPinned = useSettingsStore((s) => s.setSidebarNavPinned);
  const toggleSidebarNavPinned = useSettingsStore((s) => s.toggleSidebarNavPinned);
  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => refreshSystemTheme();
    media.addEventListener?.("change", handleChange);
    return () => {
      media.removeEventListener?.("change", handleChange);
    };
  }, [refreshSystemTheme]);

  const loadUpdater = useUpdaterStore((s) => s.load);
  useEffect(() => {
    void loadUpdater();
  }, [loadUpdater]);
  const loadDetailLayout = useDetailLayoutStore((s) => s.load);
  const activeDetailTab = useDetailLayoutStore((s) => s.activeTab);
  const detailWidth = useDetailLayoutStore(selectDetailWidth);
  const detailCollapsed = useDetailLayoutStore((s) => s.detailCollapsed);
  const setDetailCollapsed = useDetailLayoutStore((s) => s.setDetailCollapsed);
  const toggleDetailCollapsed = useDetailLayoutStore((s) => s.toggleDetailCollapsed);
  useEffect(() => {
    void loadDetailLayout();
  }, [loadDetailLayout]);

  const [winWidth, setWinWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280
  );
  useEffect(() => {
    const onResize = () => setWinWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const updateStatus = useUpdaterStore((s) => s.status);
  const appVersion = useUpdaterStore((s) => s.appVersion);
  const latestVersion = useUpdaterStore((s) => s.latestVersion);
  const downloadPercent = useUpdaterStore((s) => s.downloadPercent);

  const openSettings = (tab: SettingsTab = "cli") => {
    setSettingsInitialTab(tab);
    setSettingsOpen(true);
  };
  const openDigestSettings = () => {
    setGeneralSectionRequest((current) => ({
      key: (current?.key ?? 0) + 1,
      id: "conversation-digest-settings"
    }));
    openSettings("general");
  };

  const showUpdateCapsule =
    updateStatus === "available" ||
    updateStatus === "downloading" ||
    updateStatus === "downloaded";
  const updateCapsuleText =
    updateStatus === "downloaded"
      ? t("updater.footerInstall")
      : updateStatus === "downloading"
        ? t("updater.footerDownloading", { percent: Math.round(downloadPercent) })
        : t("updater.footerUpdate");

  useEffect(() => {
    document.documentElement.lang = i18next.language ?? "en";
    const handler = (lng: string) => {
      document.documentElement.lang = lng;
    };
    i18next.on("languageChanged", handler);
    return () => i18next.off("languageChanged", handler);
  }, []);

  const conversations = useConversationStore((s) => s.conversations);
  const unreadCount = useConversationStore((s) =>
    s.conversations.reduce(
      (n, c) => n + (s.unreadConversations[c.id] ? 1 : 0),
      0
    )
  );
  // Completion metadata can change without changing the total unread count,
  // so keep a separate primitive subscription for the pet's task queue.
  const completedUnreadTasksJson = useConversationStore((s) =>
    JSON.stringify(
      s.conversations.reduce<
        Array<{
          id: string;
          title: string;
          result: "success" | "failure";
          completedAt: string;
        }>
      >((tasks, conversation) => {
        const unread = s.unreadConversations[conversation.id];
        if (unread?.kind === "success" || unread?.kind === "failure") {
          tasks.push({
            id: conversation.id,
            title: conversationVisibleTitle(
              conversation,
              t("workflow.delegation.sessionTitleFallback")
            ),
            result: unread.kind,
            completedAt: unread.at
          });
        }
        return tasks;
      }, [])
    )
  );
  const unreadConversationsJson = useConversationStore((s) =>
    JSON.stringify(
      Object.fromEntries(
        s.conversations.flatMap((conversation) => {
          const unread = s.unreadConversations[conversation.id];
          return unread ? [[conversation.id, { kind: unread.kind, at: unread.at }] as const] : [];
        })
      )
    )
  );
  const members = useConversationStore((s) => s.members);
  const activeId = useConversationStore((s) => s.activeId);
  const setActive = useConversationStore((s) => s.setActive);
  const setConversationTodo = useConversationStore((s) => s.setConversationTodo);
  const todoCount = conversations.reduce((count, c) => count + (!c.archived && c.todo ? 1 : 0), 0);
  const activeConversation = conversations.find((c) => c.id === activeId);
  const viewingBrief = settingsOpen ? settingsInitialTab === "dailyBrief" : workspaceView === "dailyBrief";
  useEffect(() => {
    if (briefReturn && (activeId !== briefReturn.conversationId || workspaceView !== "chat" || viewingBrief)) {
      setBriefReturn(null);
    }
    if (!viewingBrief && dailyBriefRequest.restore) {
      setDailyBriefRequest({ key: dailyBriefRequest.key });
    }
  }, [activeId, workspaceView, viewingBrief, briefReturn, dailyBriefRequest]);
  const previewOpen = activeDetailTab === "preview" && !detailCollapsed;
  const detailViewVisible = !settingsOpen && workspaceView === "chat" && Boolean(activeConversation);
  const previewVisible = detailViewVisible && previewOpen;
  const { sidebarCollapsed, toggleSidebar } = useBrowserSidebarLayout({
    viewportWidth: winWidth, previewWidth: detailWidth, previewOpen, previewVisible, conversationId: activeId
  });
  const previousNarrow = useRef<boolean | null>(null);
  const previousDetailTab = useRef(activeDetailTab);
  useEffect(() => {
    const isNarrow = winWidth < 1080;
    const changedTab = previousDetailTab.current !== activeDetailTab;
    if (detailViewVisible) {
      // An open browser saves space through the sidebar policy instead.
      const collapsed = getResponsiveDetailCollapse(winWidth, previousNarrow.current, activeDetailTab === "preview", changedTab);
      if (collapsed !== undefined) setDetailCollapsed(collapsed);
      previousNarrow.current = isNarrow;
      previousDetailTab.current = activeDetailTab;
    }
  }, [winWidth, activeDetailTab, detailViewVisible, setDetailCollapsed]);
  const effectiveDetailWidth = resolveDetailWidth(winWidth, detailWidth, sidebarCollapsed, !detailCollapsed);

  useLayoutEffect(() => {
    const reading = workspaceView === "chat" && !settingsOpen;
    setConversationReadingVisible(reading);
    if (reading && activeId && !isAppInBackground()) {
      useConversationStore.getState().markConversationRead(activeId);
    }
    return () => setConversationReadingVisible(false);
  }, [workspaceView, settingsOpen, activeId]);
  const contextSource = conversations.find((c) => c.id === contextSourceId);
  const activeConversationRunning = useConversationStore((s) => {
    if (!activeId) return false;
    const status = s.live[activeId]?.status;
    if (status === "running" || status === "starting") return true;
    // Delegation turns stream via workflow://message (DB message status), not
    // conversationStore.live — still count them as in-progress for the pet.
    return (
      s.messages[activeId]?.some(
        (message) =>
          message.role === "assistant" &&
          (message.status === "running" || message.status === "starting")
      ) ?? false
    );
  });
  // Keep the selector primitive so root rendering does not follow every stream
  // chunk. The value changes only when the set of running conversations does.
  const runningConversationIds = useConversationStore((s) =>
    s.conversations
      .filter((conversation) => {
        const status = s.live[conversation.id]?.status;
        if (status === "running" || status === "starting") return true;
        return (
          s.messages[conversation.id]?.some(
            (message) =>
              message.role === "assistant" &&
              (message.status === "running" || message.status === "starting")
          ) ?? false
        );
      })
      .map((conversation) => conversation.id)
      .join("\u001f")
  );
  const runningCount = runningConversationIds
    ? runningConversationIds.split("\u001f").length
    : 0;

  useLayoutEffect(() => {
    const member = members.find((m) => m.id === activeConversation?.agentId);
    const runningIds = new Set(
      runningConversationIds ? runningConversationIds.split("\u001f") : []
    );
    const snapshot = {
      workspaceView,
      settingsOpen,
      settingsTab: settingsOpen ? settingsInitialTab : null,
      activeConversation: activeConversation
        ? {
            id: activeConversation.id,
            title: conversationVisibleTitle(
              activeConversation,
              t("workflow.delegation.sessionTitleFallback")
            ),
            agentId: activeConversation.agentId,
            agentName:
              member?.name ??
              activeConversation.agentName ??
              activeConversation.agentId
          }
        : null,
      streaming: activeConversationRunning,
      runningTasks: conversations
        .filter((conversation) => runningIds.has(conversation.id))
        .map((conversation) => ({
          id: conversation.id,
          title: conversationVisibleTitle(
            conversation,
            t("workflow.delegation.sessionTitleFallback")
          )
        })),
      completedUnreadTasks: JSON.parse(completedUnreadTasksJson) as Array<{
        id: string;
        title: string;
        result: "success" | "failure";
        completedAt: string;
      }>,
      unreadConversations: JSON.parse(unreadConversationsJson) as Record<
        string,
        {
          kind: "message" | "success" | "failure";
          at: string;
        }
      >,
      unreadCount,
      updatedAt: new Date().toISOString()
    };
    // View changes also control native Escape handling, so publish before paint.
    window.freebuddy?.window?.setUiPresence?.(snapshot);
  }, [
    workspaceView,
    settingsOpen,
    settingsInitialTab,
    activeConversation?.id,
    activeConversation?.title,
    activeConversation?.kind,
    activeConversation?.agentId,
    activeConversation?.agentName,
    activeConversationRunning,
    runningConversationIds,
    completedUnreadTasksJson,
    unreadConversationsJson,
    unreadCount,
    members,
    conversations,
    t
  ]);

  // Note: the main window deliberately does NOT report its active doc
  // conversation to docStudio:setActiveConversation. Docking is a
  // per-conversation record in the main process (openConversationInMain with
  // embed), kept across conversation switches and cleared only on pop-out,
  // deletion and main-window teardown — reporting the "current" document as
  // the single docked state here would drop the record whenever the user
  // clicks a non-document conversation, and re-clicking the docked one would
  // then pop a standalone window.

  const activeWorkflowRunning = useWorkflowStore((s) =>
    Boolean(activeId && s.activeRuns.some((run) => run.conversationId === activeId))
  );
  const activeConversationHasContent = useConversationStore((s) =>
    Boolean(
      activeId &&
      s.messages[activeId]?.some(
        (message) =>
          message.role === "user" ||
          (message.role === "assistant" && message.status !== "running")
      )
    )
  );
  const transferDisabled = activeConversationRunning || activeWorkflowRunning;
  const isNewTask = !activeConversation;
  const setNewTaskMode = useNewTaskUiStore((s) => s.setTaskMode);
  const setRequestedTeamId = useNewTaskUiStore((s) => s.setRequestedTeamId);
  const requestNewTask = useNewTaskUiStore((s) => s.requestNewTask);
  const startNewTask = async (options?: { draft?: string; cwd?: string; projectId?: string; agentId?: string }) => {
    setRequestedTeamId(undefined);
    setNewTaskMode("normal");
    setSettingsOpen(false);
    setWorkspaceView("chat");
    if (options?.agentId) {
      const convStore = useConversationStore.getState();
      const member = convStore.members.find((m) => m.id === options.agentId);
      if (member) {
        await convStore.newConversation({
          member,
          title: member.name
        });
        useNewTaskUiStore.getState().setPreferredAgentId(member.id);
        return;
      }
    }
    requestNewTask({
      draft: options?.draft,
      cwd: options?.cwd,
      projectId: options?.projectId,
      agentId: options?.agentId
    });
    void setActive(undefined);
  };
  const openScheduledTasks = () => {
    setSettingsOpen(false);
    setWorkspaceView("scheduledTasks");
    void setActive(undefined);
  };
  const openWorkflowTeams = (request?: { teamId?: string; create?: boolean }) => {
    setSettingsOpen(false);
    setWorkspaceView("workflowTeams");
    setTeamPageRequest((current) => ({
      key: current.key + 1,
      teamId: request?.teamId,
      create: request?.create
    }));
    void setActive(undefined);
  };
  const openUsage = () => {
    openSettings("usage");
  };
  const openFreebie = () => {
    setSettingsOpen(false);
    setWorkspaceView("freebie");
    void setActive(undefined);
  };
  const openDailyBrief = () => {
    setSettingsOpen(false);
    setWorkspaceView("dailyBrief");
    void setActive(undefined);
  };
  const openWorkspaceTool = (
    tool: PinnableSidebarNavId,
    teamRequest?: { teamId?: string; create?: boolean }
  ) => {
    const pinned = useSettingsStore.getState().sidebarPinnedItems.includes(tool);
    if (pinned) {
      if (tool === "todos") {
        openTodos();
      } else if (tool === "dailyBrief") {
        openDailyBrief();
      } else if (tool === "scheduledTasks") {
        openScheduledTasks();
      } else if (tool === "workflowTeams") {
        openWorkflowTeams(teamRequest);
      } else {
        openFreebie();
      }
      return;
    }
    if (tool === "workflowTeams" && teamRequest) {
      setTeamPageRequest((current) => ({
        key: current.key + 1,
        teamId: teamRequest.teamId,
        create: teamRequest.create
      }));
    }
    openSettings(tool);
  };

  useEffect(() => {
    if (
      !settingsOpen &&
      isPinnableSidebarNavId(workspaceView) &&
      !sidebarPinnedItems.includes(workspaceView)
    ) {
      setWorkspaceView("chat");
    }
  }, [settingsOpen, workspaceView, sidebarPinnedItems]);

  useEffect(() => {
    const off = window.freebuddy?.window?.onOpenView?.((payload) => {
      if (payload.view === "todos") {
        openWorkspaceTool("todos");
        return;
      }
      if (payload.view === "scheduledTasks") {
        openWorkspaceTool("scheduledTasks");
        return;
      }
      if (payload.view === "workflowTeams") {
        openWorkspaceTool("workflowTeams", {
          teamId: payload.teamId,
          create: payload.create === true
        });
        return;
      }
      if (payload.view === "freebie") {
        openWorkspaceTool("freebie");
        return;
      }
      if (payload.view === "dailyBrief") {
        setDailyBriefRequest((current) => ({
          key: current.key + 1,
          date: payload.date
        }));
        openWorkspaceTool("dailyBrief");
        return;
      }
      if (payload.view === "usage") {
        openUsage();
        return;
      }
      setSettingsOpen(false);
      setWorkspaceView("chat");
    });
    return () => {
      off?.();
    };
  }, []);

  const previousActiveId = useRef(activeId);
  useEffect(() => {
    const previous = previousActiveId.current;
    previousActiveId.current = activeId;
    // Restoring the previous selection at startup must not replace a saved
    // panel preference. Explicit conversation navigation still opens chat.
    if (shouldFollowConversationSelection(previous, activeId, conversations.map((entry) => entry.id),
      useConversationPanelUiStore.getState().preferredView)) {
      setWorkspaceView("chat");
    }
  }, [activeId, conversations]);

  const exitPanelFullscreen = useCallback(async () => {
    fullscreenRevision.current++;
    const snapshot = fullscreenSnapshot.current;
    fullscreenSnapshot.current = null;
    setPanelFullscreen(false);
    if (!snapshot) return;
    try {
      if (window.freebuddy?.window?.setFullscreen && snapshot.native === false) {
        await window.freebuddy.window.setFullscreen(false);
      } else if (!snapshot.browser && document.fullscreenElement) {
        await document.exitFullscreen();
      }
    } catch {
      // The presentation can always return to its previous layout even when
      // a browser or native window refuses the full-screen transition.
    }
  }, []);

  const togglePanelFullscreen = useCallback(async () => {
    if (fullscreenTransition.current) return;
    fullscreenTransition.current = true;
    const revision = ++fullscreenRevision.current;
    try {
      if (fullscreenSnapshot.current) {
        await exitPanelFullscreen();
        return;
      }
      const bridge = window.freebuddy?.window;
      const native = bridge?.getFullscreenState ? await bridge.getFullscreenState() : false;
      if (revision !== fullscreenRevision.current) return;
      const snapshot = { native, browser: Boolean(document.fullscreenElement) };
      fullscreenSnapshot.current = snapshot;
      setPanelFullscreen(true);
      if (bridge?.setFullscreen) {
        await bridge.setFullscreen(true);
      } else if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
      // List/navigation can cancel while the OS or browser is still entering.
      // Restore after that transition finishes as well as at cancellation time.
      if (revision !== fullscreenRevision.current) {
        if (bridge?.setFullscreen && snapshot.native === false) await bridge.setFullscreen(false);
        else if (!snapshot.browser && document.fullscreenElement) await document.exitFullscreen();
      }
    } catch {
      // Keep the board expanded inside the application if OS full-screen is
      // unavailable (for example an embedded preview browser).
      if (revision === fullscreenRevision.current) {
        if (!fullscreenSnapshot.current) fullscreenSnapshot.current = { native: null, browser: Boolean(document.fullscreenElement) };
        setPanelFullscreen(true);
      }
    } finally {
      fullscreenTransition.current = false;
    }
  }, [exitPanelFullscreen]);

  useEffect(() => {
    if ((workspaceView !== "conversationBoard" && workspaceView !== "todos") || settingsOpen) {
      void exitPanelFullscreen();
    }
  }, [workspaceView, settingsOpen, exitPanelFullscreen]);

  useEffect(() => {
    const onFullscreenChange = () => {
      if (!document.fullscreenElement && fullscreenSnapshot.current && !window.freebuddy?.window?.setFullscreen) {
        fullscreenSnapshot.current = null;
        setPanelFullscreen(false);
      }
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || (workspaceView !== "conversationBoard" && workspaceView !== "todos")) return;
      const hasOverlay = [...document.querySelectorAll('[role="dialog"], [role="menu"], .ant-select-dropdown')]
        .some((element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden");
      if (hasOverlay) return;
      if (fullscreenSnapshot.current) {
        event.preventDefault();
        void exitPanelFullscreen();
      } else if (!chromeVisible) {
        void window.freebuddy?.window?.setFullscreen?.(false);
      }
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      window.removeEventListener("keydown", onEscape);
    };
  }, [workspaceView, chromeVisible, exitPanelFullscreen]);

  const openConversationPanel = () => {
    useConversationPanelUiStore.getState().setPreferredView("panel");
    setSettingsOpen(false);
    setWorkspaceView("conversationBoard");
  };
  const openConversationList = () => {
    useConversationPanelUiStore.getState().setPreferredView("list");
    void exitPanelFullscreen();
    setWorkspaceView("chat");
  };
  const openTodos = () => {
    setSettingsOpen(false);
    void exitPanelFullscreen();
    setWorkspaceView("todos");
  };
  const openPanelConversation = async (id: string, position?: BriefReadingPosition) => {
    if (!useConversationStore.getState().conversations.some((item) => item.id === id)) {
      await loadConversations();
    }
    const conversation = useConversationStore.getState().conversations.find((item) => item.id === id);
    if (conversation?.kind === "doc-studio" && !(await isConversationEmbeddedInMainWindow(id))) {
      try {
        if (await window.freebuddy?.docStudio?.openConversation(id)) {
          useConversationStore.getState().markConversationRead(id);
          return;
        }
      } catch {
        // Show the conversation in the main window if DocStudio cannot open.
      }
    }
    setSettingsOpen(false);
    void exitPanelFullscreen();
    setMessageFocus(null);
    setWorkspaceView("chat");
    setBriefReturn(position ? { conversationId: id, position } : null);
    await setActive(id);
  };
  const openConversationAtMessage = async (
    conversationId: string,
    messageId?: string,
    position?: BriefReadingPosition
  ) => {
    await openPanelConversation(conversationId, position);
    if (!messageId) return;
    const loaded = await useConversationStore
      .getState()
      .ensureMessageLoaded(conversationId, messageId);
    if (loaded && useConversationStore.getState().activeId === conversationId) {
      setMessageFocus({ conversationId, messageId });
    }
  };
  const openPanelFile = async (conversationId: string, messageId: string, path: string) => {
    if (useConversationStore.getState().conversations.some((item) => item.id === conversationId && item.kind === "doc-studio")) {
      await openPanelConversation(conversationId);
      return;
    }
    await openPanelConversation(conversationId);
    try {
      let cursor: number | undefined;
      for (let count = 0; count < 20; count++) {
        const page = await cliClient.listMessageFileEdits(messageId, cursor, true);
        const index = page.edits.findIndex((edit) => edit.path === path);
        if (useConversationStore.getState().activeId !== conversationId) return;
        if (index >= 0) {
          useFileDiffStore.getState().open({ conversationId, messageId, edits: page.edits, index });
          return;
        }
        if (!page.hasMore || page.nextCursor === cursor) break;
        cursor = page.nextCursor;
      }
    } catch {
      // Opening the original conversation remains a useful fallback when
      // an older file-edit payload is unavailable.
    }
    if (useConversationStore.getState().activeId === conversationId) setMessageFocus({ conversationId, messageId });
  };

  const workspaceTitle = settingsOpen
    ? t("common.settings")
    : workspaceView === "im"
      ? t("im.social.title")
    : workspaceView === "conversationBoard"
      ? t("conversationPanel.title")
    : workspaceView === "todos"
      ? t("todoPanel.title")
    : workspaceView === "scheduledTasks"
      ? t("scheduledTasks.title")
      : workspaceView === "workflowTeams"
        ? t("workflow.teamList")
        : workspaceView === "freebie"
          ? t("freebie.title")
        : workspaceView === "dailyBrief"
          ? t("dailyBrief.title")
        : activeConversation
          ? conversationVisibleTitle(
              activeConversation,
              t("workflow.delegation.sessionTitleFallback")
            )
        : t("app.chat");
  const titlebarHidden = !settingsOpen && workspaceView === "chat" && isNewTask;
  const showSidebarRestore = sidebarCollapsed && !settingsOpen && !panelFullscreen;
  const imMomentUnread = useIM((s) => (s.joined ? s.momentUnread ?? 0 : 0));
  const imHasNewMoments = useIM((s) => s.joined && (s.momentLatest ?? 0) > s.momentSeen);
  const messagesLabel = imMomentUnread > 0
    ? t("im.social.unreadBadge", { count: imMomentUnread })
    : imHasNewMoments
      ? t("im.social.newMomentsBadge")
      : t("im.social.title");
  const messagesButton = canMessage && !settingsOpen && workspaceView !== "im" && (
    <button
      type="button"
      className="titlebar-icon-button messages-button"
      title={messagesLabel}
      aria-label={messagesLabel}
      onClick={() => openMessages()}
    >
      <Compass size={16} strokeWidth={1.8} aria-hidden="true" />
      {imMomentUnread > 0 ? (
        <span className="messages-button-badge" aria-hidden="true">
          {imMomentUnread > 99 ? "99+" : imMomentUnread}
        </span>
      ) : imHasNewMoments ? (
        <span className="messages-button-dot" aria-hidden="true" />
      ) : null}
    </button>
  );
  const renderToggleButton = (extraClass = "") => (
    <button
      type="button"
      className={`sidebar-toggle${extraClass ? ` ${extraClass}` : ""}`}
      title={t(sidebarCollapsed ? "sidebar.expand" : "sidebar.collapse")}
      aria-label={t(sidebarCollapsed ? "sidebar.expand" : "sidebar.collapse")}
      aria-expanded={!sidebarCollapsed}
      onClick={toggleSidebar}
    >
      <SidebarToggleIcon collapsed={sidebarCollapsed} />
    </button>
  );

  return (
    <ConfigProvider
      theme={{
        token: {
          colorPrimary: "#10b981",
          colorSuccess: "#10b981",
          colorError: "#ef4444",
          colorText: theme === "dark" ? "#f8fafc" : "#0f172a",
          colorTextDescription: theme === "dark" ? "#64748b" : "#6b7280",
          colorBgContainer: theme === "dark" ? "#111b2d" : "#ffffff",
          fontFamily: "var(--fb-font)",
          borderRadius: 8,
          wireframe: false
        },
        algorithm:
          theme === "dark"
            ? antdTheme.darkAlgorithm
            : antdTheme.defaultAlgorithm
      }}
    >
    <ImageLightboxProvider>
    <div
      className={`app-shell${isElectron ? " electron-shell" : ""}${!settingsOpen && workspaceView === "chat" && isNewTask ? " new-task-mode" : ""}${!settingsOpen && workspaceView !== "chat" ? " tool-page-mode" : ""}${!settingsOpen && (workspaceView === "conversationBoard" || workspaceView === "todos") ? " conversation-panel-mode" : ""}${!settingsOpen && (workspaceView === "conversationBoard" || workspaceView === "todos") && panelFullscreen ? " conversation-panel-fullscreen" : ""}${settingsOpen ? " settings-mode" : ""}${!settingsOpen && sidebarCollapsed ? " sidebar-collapsed" : ""}${!settingsOpen && workspaceView === "chat" && activeConversation && detailCollapsed ? " detail-collapsed" : ""}${previewVisible ? " browser-preview-visible" : ""}${!chromeVisible ? " chrome-hidden" : ""}${platform ? ` platform-${platform}` : ""}`}
      data-theme={theme}
      style={{ "--fb-detail-width": `${effectiveDetailWidth}px`, "--fb-sidebar-width": sidebarCollapsed ? "0px" : "272px" } as CSSProperties}
    >
      {speechDialog && <SpeechSettingsDialog onClose={() => setSpeechDialog(false)} />}
      <aside className={`sidebar${settingsOpen ? " settings-sidebar" : ""}`}>
        {settingsOpen ? (
          <>
            <div className="settings-sidebar-header">
              <button
                type="button"
                className="settings-back-button"
                onClick={() => setSettingsOpen(false)}
              >
                <span aria-hidden="true">←</span>
                {t("settings.backToApp")}
              </button>
            </div>
            <SettingsNav
              activeTab={settingsInitialTab}
              onTabChange={setSettingsInitialTab}
              className="settings-nav-sidebar"
              pinnedItems={sidebarPinnedItems}
              onTogglePin={(id) => void toggleSidebarNavPinned(id)}
              todoCount={todoCount}
            />
          </>
        ) : (
          <>
            <div className="sidebar-header">
              <div className="sidebar-brand">
                <BrandMark />
                <div className="sidebar-brand-text">
                  <div className="sidebar-brand-row">
                    <h1>{t("app.brand")}</h1>
                    {import.meta.env.DEV && (
                      <span className="sidebar-dev-badge">DEV</span>
                    )}
                  </div>
                  {brandSub && (
                    <span className="sidebar-brand-sub">{brandSub}</span>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="sidebar-search-button"
                title={t("commandPalette.openShortcut")}
                aria-label={t("commandPalette.open")}
                onClick={() => setCommandPaletteOpen(true)}
              >
                <Search aria-hidden="true" size={16} strokeWidth={1.8} />
              </button>
              {renderToggleButton()}
            </div>

            <SidebarNavigation
              workspaceView={workspaceView}
              isNewTask={isNewTask}
              todoCount={todoCount}
              pinnedItems={sidebarPinnedItems}
              onNewTask={startNewTask}
              onOpenTodos={openTodos}
              onOpenScheduledTasks={openScheduledTasks}
              onOpenTeams={() => openWorkflowTeams()}
              onOpenFreebie={openFreebie}
              onOpenDailyBrief={openDailyBrief}
              onUnpinItem={(id) => void setSidebarNavPinned(id, false)}
              onCustomizeSidebar={() => openSettings("general")}
            />
            <ConversationList
              panelActive={workspaceView === "conversationBoard"}
              onOpenPanel={openConversationPanel}
              onOpenList={openConversationList}
              onOpenConversation={(id) => void openPanelConversation(id)}
              onNewTaskInProject={({ cwd, projectId }) =>
                startNewTask({ cwd, projectId })
              }
            />

            <div className="sidebar-footer">
              <SidebarUserMenu
                onOpenPhone={() => openSettings("remote")}
                onOpenSettings={() => openSettings("cli")}
              />
              {appVersion && (
                <span className="footer-version-wrap">
                  <span className="footer-version">v{appVersion}</span>
                  {showUpdateCapsule && (
                    <button
                      type="button"
                      className={`footer-update-pill ${updateStatus}`}
                      title={t("updater.footerOpen", { version: latestVersion ?? "" })}
                      aria-label={t("updater.footerOpen", { version: latestVersion ?? "" })}
                      onClick={() => openSettings("about")}
                    >
                      {updateCapsuleText}
                    </button>
                  )}
                </span>
              )}
              <button
                className="footer-toggle"
                title={t("sidebar.toggleTheme")}
                aria-label={t("sidebar.toggleTheme")}
                data-theme-preference={themePreference}
                onClick={() => void setTheme(nextThemePreference(themePreference))}
              >
                {themePreference === "system" ? (
                  <Monitor className="footer-icon" strokeWidth={1.7} />
                ) : themePreference === "dark" ? (
                  <Sun className="footer-icon" strokeWidth={1.7} />
                ) : (
                  <Moon className="footer-icon" strokeWidth={1.7} />
                )}
              </button>
            </div>
          </>
        )}
      </aside>

      <main className={`workspace${settingsOpen ? " settings-workspace" : ""}`}>
        {showSidebarRestore && titlebarHidden && renderToggleButton("floating")}
        {titlebarHidden && messagesButton}
        <header
          className={`titlebar${
            workspaceView === "chat" && activeConversation && !settingsOpen
              ? " titlebar--chat"
              : ""
          }`}
        >
          {/* Keep the restore control inside the Electron drag region;
              an earlier sibling overlay can have its click area overwritten. */}
          {showSidebarRestore && !titlebarHidden && renderToggleButton("floating")}
          {!settingsOpen && workspaceView === "chat" && activeConversation ? (
            <EditableConversationTitle
              conversation={activeConversation}
              variant="titlebar"
            />
          ) : (
            <div
              className="breadcrumb"
              title={workspaceTitle}
            >
              <strong>{workspaceTitle}</strong>
            </div>
          )}
          {settingsOpen ? (
            <div className="titlebar-actions titlebar-actions-plain">
              {isPinnableSidebarNavId(settingsInitialTab) && (() => {
                const pinned = sidebarPinnedItems.includes(settingsInitialTab);
                return (
                  <button
                    type="button"
                    className={`settings-pin-toggle${pinned ? " is-pinned" : ""}`}
                    aria-pressed={pinned}
                    onClick={() => void toggleSidebarNavPinned(settingsInitialTab)}
                  >
                    <Pin size={13} strokeWidth={1.9} aria-hidden="true" />
                    <span>
                      {t(
                        pinned
                          ? "settings.pinnedToSidebar"
                          : "settings.pinToSidebar"
                      )}
                    </span>
                  </button>
                );
              })()}
              <button
                type="button"
                className="text-button"
                onClick={() => setSettingsOpen(false)}
              >
                {t("common.close")}
              </button>
            </div>
          ) : workspaceView === "chat" && activeConversation ? (
            <div className="titlebar-actions titlebar-actions-plain">
              {briefReturn?.conversationId === activeConversation.id && (
                <button
                  type="button"
                  className="daily-brief-back"
                  title={t("dailyBrief.back")}
                  aria-label={t("dailyBrief.back")}
                  onClick={() => {
                    const { position } = briefReturn;
                    setDailyBriefRequest(({ key }) => ({ key: key + 1, date: position.date, restore: position }));
                    openWorkspaceTool("dailyBrief");
                  }}
                >
                  <ArrowLeft size={14} aria-hidden="true" />
                  <span>{t("dailyBrief.back")}</span>
                </button>
              )}
              {preferredConversationView === "panel" && (
                <button type="button" className="titlebar-icon-button" onClick={openConversationPanel}
                  title={t("conversationPanel.backToPanel")} aria-label={t("conversationPanel.backToPanel")}>
                  <LayoutGrid size={16} aria-hidden="true" />
                </button>
              )}
              <ChatFontSizeMenu />
              <button
                type="button"
                className={`titlebar-icon-button${activeConversation.todo ? " is-todo-active" : ""}`}
                title={activeConversation.todo ? t("conversations.unmarkTodo") : t("conversations.markTodo")}
                aria-label={activeConversation.todo ? t("conversations.unmarkTodo") : t("conversations.markTodo")}
                aria-pressed={Boolean(activeConversation.todo)}
                onClick={() => {
                  void setConversationTodo(activeConversation.id, !activeConversation.todo).catch((error) => {
                    if (import.meta.env?.DEV) {
                      console.warn("[FreeBuddy] Failed to toggle todo:", error);
                    }
                  });
                }}
              >
                <ListTodo size={14} aria-hidden="true" />
              </button>
              {canMessage && activeConversationRunning && (
                <ActivityAction key={activeConversation.id} conversationId={activeConversation.id} />
              )}
              {activeConversationHasContent && (
                <button
                  type="button"
                  className="titlebar-icon-button"
                  disabled={transferDisabled}
                  title={t(
                    transferDisabled
                      ? "conversationContext.stopBeforeAction"
                      : "conversationContext.action"
                  )}
                  aria-label={t(
                    transferDisabled
                      ? "conversationContext.stopBeforeAction"
                      : "conversationContext.action"
                  )}
                  onClick={() => setContextSourceId(activeConversation.id)}
                >
                  <Share2 size={14} aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                className="titlebar-icon-button"
                title={t("debugLogs.title")}
                aria-label={t("debugLogs.title")}
                onClick={() =>
                  useDebugLogsDialogStore
                    .getState()
                    .setOpen(true, activeConversation?.id)
                }
              >
                <Stethoscope size={14} aria-hidden="true" />
              </button>
              {detailCollapsed && messagesButton}
              {detailCollapsed && (
                <button
                  type="button"
                  className="titlebar-detail-toggle collapsed"
                  title={t("detail.expand")}
                  aria-label={t("detail.expand")}
                  aria-expanded={false}
                  onClick={toggleDetailCollapsed}
                >
                  <PanelRight size={16} aria-hidden="true" />
                </button>
              )}
            </div>
          ) : !titlebarHidden && messagesButton}
        </header>

        <section
          className={`chat-section${settingsOpen ? " settings-section-host" : ""}`}
          aria-label={workspaceTitle}
        >
          {settingsOpen ? (
            <SettingsPage
              activeTab={settingsInitialTab}
              onTabChange={setSettingsInitialTab}
              onClose={() => setSettingsOpen(false)}
              onOpenConversation={openConversationAtMessage}
              onOpenFile={(conversationId, messageId, path) =>
                void openPanelFile(conversationId, messageId, path)
              }
              onOpenAllConversations={openConversationPanel}
              onNewConversation={(options) => void startNewTask(options)}
              teamPageRequest={teamPageRequest}
              dailyBriefRequest={dailyBriefRequest}
              generalSectionRequest={generalSectionRequest}
            />
          ) : workspaceView === "conversationBoard" ? (
            <ConversationTaskPanel
              fullscreen={panelFullscreen}
              onToggleFullscreen={() => void togglePanelFullscreen()}
              onList={openConversationList}
              onOpenConversation={(id) => void openPanelConversation(id)}
              onOpenFile={(conversationId, messageId, path) => void openPanelFile(conversationId, messageId, path)}
              onNewConversation={() => startNewTask()}
            />
          ) : workspaceView === "todos" ? (
            <TodoConversationsPanel
              fullscreen={panelFullscreen}
              onToggleFullscreen={() => void togglePanelFullscreen()}
              onOpenAllConversations={openConversationPanel}
              onOpenConversation={(id) => void openPanelConversation(id)}
              onOpenFile={(conversationId, messageId, path) => void openPanelFile(conversationId, messageId, path)}
              onNewConversation={() => startNewTask()}
            />
          ) : workspaceView === "scheduledTasks" ? (
            <section className="workspace-tool-page">
              <div className="workspace-tool-page-inner">
                <ScheduledTasksTab
                  onOpenConversation={(conversationId) => {
                    void loadConversations().then(() => setActive(conversationId));
                    setWorkspaceView("chat");
                  }}
                />
              </div>
            </section>
          ) : workspaceView === "workflowTeams" ? (
            <section className="workspace-tool-page">
              <div className="workspace-tool-page-inner">
                <WorkflowTeamsTab
                  key={teamPageRequest.key}
                  initialTeamId={teamPageRequest.teamId}
                  startCreating={teamPageRequest.create}
                />
              </div>
            </section>
          ) : canMessage && workspaceView === "im" ? (
            <IMPage
              briefDraftDate={imBriefDraftDate}
              onClearBriefDraft={() => setIMBriefDraftDate(undefined)}
              sessionDraftId={imSessionDraft}
              onClearSessionDraft={() => setIMSessionDraft(undefined)}
            />
          ) : workspaceView === "freebie" ? (
            <section className="workspace-tool-page freebie-workspace-page">
              <FreebiePage
                onStartChat={(agentId) => startNewTask({ agentId })}
                onOpenAgentSettings={() => openSettings("cli")}
              />
            </section>
          ) : workspaceView === "dailyBrief" ? (
            <section className="workspace-tool-page daily-brief-workspace-page">
              <div className="workspace-tool-page-inner">
                <DailyBriefPage
                  request={dailyBriefRequest}
                  onOpenConversation={openConversationAtMessage}
                  onOpenDigestSettings={openDigestSettings}
                  onShareBrief={canMessage ? (date) => {
                    setIMSessionDraft(undefined);
                    setIMBriefDraftDate(date);
                    setSettingsOpen(false);
                    setWorkspaceView("im");
                  } : undefined}
                />
              </div>
            </section>
          ) : (
            <ChatView
              onOpenAgentSettings={() => openSettings("cli")}
              onOpenMcpSettings={() => openSettings("mcp")}
              onOpenSpeechSettings={() => setSpeechDialog(true)}
              messageFocus={messageFocus}
              onMessageFocused={() => setMessageFocus(null)}
            />
          )}
        </section>
      </main>

      {activeConversation && !settingsOpen && workspaceView === "chat" && !detailCollapsed && (
        <DetailColumn
          runningCount={runningCount}
          headerAction={messagesButton}
          onJumpToMessage={(conversationId, messageId) => {
            void openConversationAtMessage(conversationId, messageId);
          }}
        />
      )}

      <CliInstallPanelHost />
      <PermissionDialog />
      <ExportDebugLogsDialog />
      <AuthenticationDialog />
      <SpeechPlaybackBar />
      <TaskReceiptDialog />
      <OnboardingWelcomeOverlay onOpenSettings={openSettings} />
      <ConversationCommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        onNewTask={startNewTask}
        onOpenTodos={() => openWorkspaceTool("todos")}
        onOpenDailyBrief={() => openWorkspaceTool("dailyBrief")}
        onOpenScheduledTasks={() => openWorkspaceTool("scheduledTasks")}
        onOpenTeams={() => openWorkspaceTool("workflowTeams")}
        onOpenFreebie={() => openWorkspaceTool("freebie")}
        onOpenSettings={() => openSettings("cli")}
        onImportCodexSession={() => {
          setCommandPaletteOpen(false);
          setCodexImportOpen(true);
        }}
        onSelectConversation={(id) => { void openPanelConversation(id); }}
        onSelectTopic={(conversationId, messageId) => {
          void openConversationAtMessage(conversationId, messageId);
        }}
      />
      {contextSource && (
        <ConversationContextDialog
          source={contextSource}
          members={members}
          onClose={() => setContextSourceId(undefined)}
          onShareToMoments={canMessage ? () => shareConversationToMoments(contextSource.id) : undefined}
        />
      )}
      {canMessage && imJoined && inlineMomentSessionId && (
        <MomentEditor
          key={"inline-session-" + inlineMomentSessionId}
          sessionConversationId={inlineMomentSessionId}
          initialMode="session"
          close={() => setInlineMomentSessionId(undefined)}
          posted={() => {
            setInlineMomentSessionId(undefined);
            void toast.success(t("im.social.posted"));
          }}
        />
      )}
      {codexImportOpen && (
        <ImportCodexSessionDialog
          onClose={() => setCodexImportOpen(false)}
          onImported={(id) => { void openPanelConversation(id); }}
        />
      )}
      <AgentBridgeListener />
      <AgentBridgeToasts />
    </div>
    </ImageLightboxProvider>
    </ConfigProvider>
  );
}

export default App;
