import { useEffect } from "react";

import type {
  BrowserToolEvent,
  BrowserToolResult
} from "@/services/cli/types";
import { cliClient } from "@/services/cli/client";
import { useAgentBridgeStore } from "@/store/agentBridgeStore";
import { useConversationStore } from "@/store/conversationStore";
import { useDetailLayoutStore } from "@/store/detailLayoutStore";
import { browserTab, nativePage, remoteBrowserOrigin, useBrowserStore } from "@/store/browserStore";

const NATIVE_BROWSER_TOOL_ACTIONS = new Set<BrowserToolEvent["action"]>([
  "inspect",
  "screenshot",
  "click",
  "fill",
  "type",
  "scroll",
  "eval",
  "get_dom",
  "extract"
]);

/**
 * Listens for agent -> FreeBuddy bridge events (local HTTP / OS scheme) and
 * dispatches them to the right store. Mounted once at the app root.
 */
export function AgentBridgeListener() {
  const notify = useAgentBridgeStore((s) => s.notify);

  useEffect(() => {
    // Stay subscribed even if the detail panel is unmounted. Hidden tabs can
    // navigate, finish loading or be discarded independently of the visible tab.
    const offNativeState = window.freebuddy?.cli?.onNativeBrowserState?.(event =>
      useBrowserStore.getState().receiveNativeState(event)
    );

    const captureRect = (tabId: string) => {
      const panel = document.querySelector<HTMLElement>(".browser-tab-panel:not([hidden])");
      const element = panel?.querySelector<HTMLElement>(".browser-frame-wrap, .draft-frame-wrap");
      if (!element || panel?.dataset.tabId !== tabId) return undefined;
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return undefined;
      return {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height
      };
    };

    const browserResult = (
      conversationId: string,
      cwd: string,
      tabId: string | undefined,
      overrides: Partial<BrowserToolResult> = {}
    ): BrowserToolResult => {
      const browserState = useBrowserStore.getState();
      const session = browserState.byConv[conversationId];
      const entry = browserTab(session, tabId);
      const activeId = useConversationStore.getState().activeId;
      const visible =
        Boolean(entry) && session?.activeTabId === entry?.tabId &&
        activeId === conversationId && !useDetailLayoutStore.getState().detailCollapsed &&
        useDetailLayoutStore.getState().activeTab === "preview";
      return {
        ok: Boolean(entry) && entry?.loadState !== "error",
        tabId: entry?.tabId,
        conversationId,
        cwd,
        target: entry?.manualEntry,
        resolvedUrl: entry?.nativeUrl || entry?.url,
        loadState: entry?.loadState ?? "idle",
        visible,
        error: entry?.error,
        updatedAt: entry?.updatedAt,
        ...overrides
      };
    };

    const waitForBrowser = async (
      conversationId: string,
      tabId: string,
      timeoutMs = 8_000
    ): Promise<void> => {
      const current = browserTab(useBrowserStore.getState().byConv[conversationId], tabId);
      if (current?.loadState === "ready" || current?.loadState === "error") return;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          unsubscribe();
          resolve();
        };
        const unsubscribe = useBrowserStore.subscribe((state) => {
          const entry = browserTab(state.byConv[conversationId], tabId);
          if (!entry || entry.loadState === "ready" || entry?.loadState === "error") {
            finish();
          }
        });
        const timeout = window.setTimeout(finish, timeoutMs);
      });
    };

    const handleBrowserTool = async (event: BrowserToolEvent) => {
      const { requestId, conversationId, cwd, action, params } = event;
      let tabId: string | undefined;
      const resultForTab = (overrides: Partial<BrowserToolResult> = {}) =>
        browserResult(conversationId, cwd, tabId, overrides);
      let result: BrowserToolResult;
      try {
        await useBrowserStore.getState().ensureFor(conversationId, cwd);
        const store = useBrowserStore.getState();
        const session = store.byConv[conversationId];
        const active = useConversationStore.getState().activeId === conversationId;
        const navigation = action === "navigate" || action === "show" || action === "open";
        const target = typeof params.url === "string" ? params.url.trim()
          : typeof params.target === "string" ? params.target.trim() : "";
        const focus = active && params.open !== false && params.visible !== false;
        if (params.tabId !== undefined && typeof params.tabId !== "string") throw new Error("Invalid tabId.");
        if (navigation && params.newTab === true) {
          if (!target || params.tabId !== undefined) throw new Error("Provide a URL and omit tabId to create a new tab.");
          tabId = store.newTab(conversationId, target, focus);
        } else {
          tabId = params.tabId ?? session.activeTabId;
          if (!browserTab(session, tabId)) throw new Error("Browser tab closed or unknown. Use browser_tabs to select another tab.");
          if (navigation && target) store.navigate(conversationId, target, tabId);
        }
        const entry = browserTab(useBrowserStore.getState().byConv[conversationId], tabId);
        if (!entry) throw new Error("Browser tab is no longer open.");
        const tab = { conversationId, tabId: entry.tabId };
        const native = cliClient.supportsNativeBrowser() && remoteBrowserOrigin(entry.manualEntry);
        if (action === "tabs") {
          result = resultForTab({
            ok: true,
            tabs: session.tabs.map(item => ({
              tabId: item.tabId, title: item.title, url: item.nativeUrl || item.manualEntry || "",
              active: item.tabId === session.activeTabId
            }))
          });
        } else if (action === "close") {
          store.closeTab(conversationId, entry.tabId);
          result = { ok: true, conversationId, cwd, tabId, visible: false };
        } else if (navigation) {
          if (focus) {
            store.selectTab(conversationId, entry.tabId);
            const layout = useDetailLayoutStore.getState();
            layout.setActiveTab("preview");
            if (layout.detailCollapsed) layout.setDetailCollapsed(false);
          }
          if (!entry.url) throw new Error("Provide a URL, localhost dev server, or workspace file path.");
          if (native && !focus) {
            const loading = cliClient.showNativeBrowser(tab, nativePage(entry));
            if (params.waitForReady !== false) await loading;
            else void loading.catch(() => {});
          } else if (focus && params.waitForReady !== false) {
            await waitForBrowser(conversationId, entry.tabId);
          }
          result = resultForTab();
        } else if (native && NATIVE_BROWSER_TOOL_ACTIONS.has(action)) {
          const nativeResult = await cliClient.runNativeBrowserTool(tab, action, params, nativePage(entry));
          result = resultForTab({ ...nativeResult, ok: true });
        } else if (action === "inspect" || action === "screenshot") {
          const visible = resultForTab().visible;
          result = resultForTab({
            captureRect: visible && (params.screenshot === true || action === "screenshot") ? captureRect(entry.tabId) : undefined
          });
        } else if (action === "report") {
          const message = typeof params.message === "string" ? params.message.trim() : "";
          if (message) notify(message);
          result = resultForTab({
            ok: Boolean(message), message: message || undefined,
            error: message ? undefined : "Browser report requires a message."
          });
        } else {
          throw new Error("This action requires an HTTP(S) tab in the desktop browser.");
        }
      } catch (error) {
        result = { ok: false, conversationId, cwd, tabId, error: (error as Error)?.message || String(error) };
      }
      await window.freebuddy?.window?.resolveBrowserTool?.({ requestId, result });
    };

    const setTarget = (to: string | undefined, action: "open-file" | "navigate" | "entry") => {
      const convId = useConversationStore.getState().activeId;
      if (to && convId) {
        const activeConv = useConversationStore
          .getState()
          .conversations.find((c) => c.id === convId);
        void useBrowserStore
          .getState()
          .ensureFor(convId, activeConv?.cwd)
          .then(() => {
            const browser = useBrowserStore.getState();
            if (action === "open-file") browser.openFile(convId, to);
            else browser.navigate(convId, to);
            if (action !== "entry") {
              const layout = useDetailLayoutStore.getState();
              layout.setActiveTab("preview");
              layout.setDetailCollapsed(false);
            }
          });
      }
    };

    const offBridge = window.freebuddy?.window?.onBridge?.((event) => {
      const { action, params } = event;
      if (action === "preview") {
        useDetailLayoutStore.getState().setActiveTab("preview");
        return;
      }
      if (action === "open-file" || action === "navigate" || action === "entry") {
        setTarget(params?.to, action);
        return;
      }
      if (action === "status") {
        const text = params?.text;
        if (text) notify(text);
        return;
      }
      if (action === "error") {
        const text = params?.text;
        if (text) notify(text);
        return;
      }
      if (action === "notify") {
        const text = params?.text;
        if (text) notify(text);
        return;
      }
    });

    const offBrowserTool = window.freebuddy?.window?.onBrowserTool?.((event) => {
      void handleBrowserTool(event);
    });

    return () => {
      offNativeState?.();
      offBridge?.();
      offBrowserTool?.();
    };
  }, [notify]);

  return null;
}
