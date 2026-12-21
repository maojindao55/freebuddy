import { create } from "zustand";

import type {
  BrowserLoadState, NativeBrowserHistory, NativeBrowserPage, NativeBrowserStateEvent
} from "@/services/cli/types";

export interface BrowserEntry {
  tabId: string;
  title: string;
  manualEntry?: string;
  history: string[];
  historyIndex: number;
  reloadNonce: number;
  url: string;
  nativeUrl?: string;
  nativeHistory?: NativeBrowserHistory;
  scrollY?: number;
  loadState: BrowserLoadState;
  error?: string;
  updatedAt: string;
}

export type DraftPreviewEntry = BrowserEntry;

interface BrowserSession {
  cwd: string;
  activeTabId: string;
  tabs: BrowserEntry[];
}

interface BrowserState {
  byConv: Record<string, BrowserSession>;
  ensureFor(convId: string, cwd: string | undefined): Promise<void>;
  newTab(convId: string, target?: string, activate?: boolean): string;
  openFile(convId: string, target: string): void;
  selectTab(convId: string, tabId: string): void;
  closeTab(convId: string, tabId: string): void;
  removeSession(convId: string): void;
  navigate(convId: string, target: string, tabId?: string): void;
  goBack(convId: string): void;
  goForward(convId: string): void;
  reload(convId: string, tabId?: string): void;
  scheduleReload(convId: string, delay?: number): void;
  setLoadState(convId: string, loadState: BrowserLoadState, error?: string, tabId?: string): void;
  receiveNativeState(event: NativeBrowserStateEvent): void;
}

/** Absolute local files previewed via freebuddy-file (images, PDF). */
const LOCAL_FILE_PREVIEW_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "svg",
  "avif",
  "bmp",
  "pdf"
]);

/** Absolute HTML/Markdown previewed via freebuddy-browser with the file's directory as root. */
const LOCAL_BROWSER_DOCUMENT_EXTENSIONS = new Set(["html", "htm", "md"]);

function withBrowserNonce(target: string, nonce: number): string {
  const url = new URL(target);
  url.searchParams.set("freebuddyDraft", String(nonce));
  url.searchParams.set("freebuddyBrowser", String(nonce));
  return url.toString();
}

function shouldKeepRemoteUrlExact(target: string): boolean {
  try {
    const { hostname } = new URL(target);
    return (
      hostname === "mp.weixin.qq.com" ||
      hostname.endsWith(".weibo.com") ||
      hostname === "weibo.com" ||
      hostname.endsWith(".weibo.cn") ||
      hostname === "weibo.cn" ||
      hostname === "v2ex.com" ||
      hostname.endsWith(".v2ex.com")
    );
  } catch {
    return false;
  }
}

function stripLocalPathAnchor(target: string): string {
  return target
    .split("?")[0]
    .split("#")[0]
    .replace(/:(\d+)(?::\d+)?$/, "")
    .trim();
}

function localFileExtension(target: string): string {
  const cleaned = stripLocalPathAnchor(target).replace(/\\/g, "/");
  const base = cleaned.split("/").pop() ?? "";
  const dotIndex = base.lastIndexOf(".");
  if (dotIndex < 0) return "";
  return base.slice(dotIndex + 1).toLowerCase();
}

export function isAbsoluteLocalPath(target: string): boolean {
  return /^([A-Za-z]:[\\/]|\/)/.test(target);
}

export function remoteBrowserOrigin(value: string | undefined): string | null {
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "127.0.0.1" ||
      hostname === "::1"
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function normalizeBrowserCwd(raw?: string | null): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed === ".") return "";
  return trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
}

export function isSameBrowserCwd(cwdA?: string | null, cwdB?: string | null): boolean {
  const a = normalizeBrowserCwd(cwdA);
  const b = normalizeBrowserCwd(cwdB);
  if (a === b) return true;
  if (isAbsoluteLocalPath(a) && isAbsoluteLocalPath(b)) {
    return a.toLowerCase() === b.toLowerCase();
  }
  return false;
}

function shouldPreserveManualEntry(
  existingCwd: string | undefined,
  newCwd: string | undefined,
  manualEntry: string | undefined
): boolean {
  if (!manualEntry) return false;
  if (
    isAbsoluteLocalPath(manualEntry) ||
    /^https?:\/\//i.test(manualEntry) ||
    /^freebuddy-[a-z0-9-]+:\/\//i.test(manualEntry) ||
    /^file:\/\//i.test(manualEntry)
  ) {
    return true;
  }
  const prev = normalizeBrowserCwd(existingCwd);
  const next = normalizeBrowserCwd(newCwd);
  if (!prev || !next) return true;
  return isSameBrowserCwd(prev, next);
}

function joinWorkspacePath(cwd: string, rel: string): string {
  const root = normalizeBrowserCwd(cwd);
  const cleaned = rel.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!root || !cleaned) return "";
  if (isAbsoluteLocalPath(cleaned)) return cleaned;
  if (cleaned.startsWith("../") || cleaned.includes("/../")) return "";
  return `${root}/${cleaned}`;
}

function localFilePath(target: string, cwd = ""): string {
  const trimmed = target.trim();
  if (/^file:\/\//i.test(trimmed)) return pathFromFileUrl(trimmed) ?? "";
  if (/^freebuddy-file:\/\//i.test(trimmed)) return pathFromFreebuddyFileUrl(trimmed) ?? "";
  if (/^[a-z][\w+.-]*:\/\//i.test(trimmed)) return "";
  const normalized = stripLocalPathAnchor(trimmed).replace(/\\/g, "/");
  return isAbsoluteLocalPath(normalized) ? normalized : joinWorkspacePath(cwd, normalized);
}

function fileTabKey(path: string): string {
  return /^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path;
}

/** Split an absolute file path into parent directory + basename for browser reads. */
export function splitAbsoluteLocalFile(target: string): { root: string; rel: string } | null {
  const normalized = localFilePath(target);
  if (!isAbsoluteLocalPath(normalized)) return null;
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash < 0) return null;
  const rawRoot = normalized.slice(0, lastSlash);
  const root = /^[A-Za-z]:$/.test(rawRoot) ? `${rawRoot}/` : rawRoot || "/";
  const rel = normalized.slice(lastSlash + 1);
  if (!rel) return null;
  return { root, rel };
}

function filePreviewUrl(target: string, nonce: number): string {
  const normalized = target.trim().replace(/\\/g, "/");
  const url = new URL("freebuddy-file://open");
  url.searchParams.set("path", normalized);
  url.searchParams.set("freebuddyBrowser", String(nonce));
  return url.toString();
}

function browserRenderUrl(root: string, rel: string, nonce: number): string {
  const encodedRoot = encodeURIComponent(root);
  const encodedRel = rel.split("/").map(encodeURIComponent).join("/");
  return `freebuddy-browser://render/${encodedRoot}/${encodedRel}?v=${nonce}`;
}

/** Serve an absolute HTML/Markdown file under freebuddy-browser using its parent directory as root. */
function absoluteLocalBrowserUrl(target: string, nonce: number): string {
  const parts = splitAbsoluteLocalFile(target);
  if (!parts) return "";
  return browserRenderUrl(parts.root, parts.rel, nonce);
}

const COMMON_WEB_TLDS = new Set([
  "com", "cn", "org", "net", "io", "dev", "app", "ai", "co", "cc", "me",
  "xyz", "info", "biz", "tv", "top", "vip", "site", "online", "cloud",
  "edu", "gov", "mil", "hk", "tw", "jp", "kr", "uk", "de", "fr", "ru",
  "us", "ca", "au", "in", "eu", "tech", "space", "store", "fun", "club"
]);

/** Convert a `file://` URL to a POSIX-ish absolute path the preview stack understands. */
export function pathFromFileUrl(target: string): string | null {
  try {
    const parsed = new URL(target);
    if (parsed.protocol !== "file:") return null;
    let pathname = decodeURIComponent(parsed.pathname);
    // Windows: file:///C:/Users/... → C:/Users/...
    if (/^\/[A-Za-z]:/.test(pathname)) pathname = pathname.slice(1);
    return stripLocalPathAnchor(pathname).replace(/\\/g, "/");
  } catch {
    return null;
  }
}

export function normalizeBrowserTarget(input: string | null | undefined): string {
  const trimmed = input?.trim() ?? "";
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^freebuddy-[a-z0-9-]+:\/\//i.test(trimmed)) return trimmed;
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  if (isAbsoluteLocalPath(trimmed)) return trimmed;

  // Localhost / 127.0.0.1 with optional port and path
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/.*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }

  // Starts with www.
  if (/^www\./i.test(trimmed)) {
    return `https://${trimmed}`;
  }

  // Domain pattern: e.g. baidu.com, api.github.com/repos, google.com
  const hostPart = trimmed.split("/")[0]?.split("?")[0]?.split(":")[0] ?? "";
  const dotIndex = hostPart.lastIndexOf(".");
  if (dotIndex > 0) {
    const tld = hostPart.slice(dotIndex + 1).toLowerCase();
    if (COMMON_WEB_TLDS.has(tld)) {
      return `https://${trimmed}`;
    }
  }

  return trimmed;
}

export function pathFromFreebuddyFileUrl(target: string): string | null {
  try {
    const parsed = new URL(target);
    if (parsed.protocol !== "freebuddy-file:") return null;
    const raw = parsed.searchParams.get("path");
    if (!raw) return null;
    let cleaned = stripLocalPathAnchor(decodeURIComponent(raw)).replace(/\\/g, "/");
    if (/^\/[A-Za-z]:/.test(cleaned)) cleaned = cleaned.slice(1);
    return cleaned;
  } catch {
    return null;
  }
}

export function composeBrowserUrl(
  cwd: string,
  target: string | null | undefined,
  nonce: number
): string {
  if (!target) return "";
  const normalized = normalizeBrowserTarget(target);
  if (/^https?:\/\//i.test(normalized)) {
    if (remoteBrowserOrigin(normalized) || shouldKeepRemoteUrlExact(normalized)) return normalized;
    return withBrowserNonce(normalized, nonce);
  }
  if (/^freebuddy-file:\/\//i.test(normalized)) {
    const filePath = pathFromFreebuddyFileUrl(normalized);
    if (filePath) {
      const ext = localFileExtension(filePath);
      if (!LOCAL_FILE_PREVIEW_EXTENSIONS.has(ext)) {
        return composeBrowserUrl(cwd, filePath, nonce);
      }
    }
    return withBrowserNonce(normalized, nonce);
  }
  if (/^freebuddy-(browser|draft):\/\//i.test(normalized)) {
    return normalized;
  }
  if (/^file:\/\//i.test(normalized)) {
    const filePath = pathFromFileUrl(normalized);
    return filePath ? composeBrowserUrl(cwd, filePath, nonce) : "";
  }
  if (isAbsoluteLocalPath(normalized)) {
    const cleanPath = stripLocalPathAnchor(normalized);
    const ext = localFileExtension(cleanPath);
    if (LOCAL_FILE_PREVIEW_EXTENSIONS.has(ext)) {
      return filePreviewUrl(cleanPath, nonce);
    }
    return absoluteLocalBrowserUrl(cleanPath, nonce);
  }
  if (!cwd) return "";
  const cleanRel = stripLocalPathAnchor(normalized);
  const ext = localFileExtension(cleanRel);
  if (LOCAL_FILE_PREVIEW_EXTENSIONS.has(ext)) {
    const abs = joinWorkspacePath(cwd, cleanRel);
    return abs ? filePreviewUrl(abs, nonce) : "";
  }
  if (LOCAL_BROWSER_DOCUMENT_EXTENSIONS.has(ext)) {
    return browserRenderUrl(cwd, cleanRel, nonce);
  }
  return browserRenderUrl(cwd, cleanRel, nonce);
}

export const composeDraftPreviewUrl = composeBrowserUrl;

export function browserTab(session?: BrowserSession, tabId = session?.activeTabId) {
  return session?.tabs.find(tab => tab.tabId === tabId);
}

export function nativePage(tab: BrowserEntry): NativeBrowserPage {
  return {
    url: tab.nativeUrl || tab.url,
    navigationId: tab.reloadNonce,
    scrollY: tab.scrollY,
    history: tab.nativeHistory
  };
}

function emptyTab(): BrowserEntry {
  return {
    tabId: crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join("-"),
    title: "", history: [], historyIndex: -1,
    reloadNonce: 0, url: "", loadState: "idle", updatedAt: new Date().toISOString()
  };
}

function blankSession(cwd: string): BrowserSession {
  const tab = emptyTab();
  return { cwd, activeTabId: tab.tabId, tabs: [tab] };
}

function withTarget(tab: BrowserEntry, cwd: string, history: string[], historyIndex: number): BrowserEntry {
  const manualEntry = history[historyIndex];
  const reloadNonce = tab.reloadNonce + 1;
  return {
    tabId: tab.tabId, title: "", manualEntry, history, historyIndex, reloadNonce,
    url: composeBrowserUrl(cwd, manualEntry, reloadNonce),
    loadState: manualEntry ? "loading" : "idle", updatedAt: new Date().toISOString()
  };
}

const storageKey = (convId: string) => `freebuddy.browser.tabs.v1.${convId}`;

function safeTarget(value: string) {
  if (!/^https?:/i.test(value)) return true;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

function saveSession(convId: string, session?: BrowserSession) {
  try {
    if (typeof window === "undefined" || window.freebuddy?.platform === "web") return;
    if (!session || (session.tabs.length === 1 && !session.tabs[0].manualEntry)) {
      localStorage.removeItem(storageKey(convId));
      return;
    }
    const tabs = session.tabs.map(({ tabId, title, history, historyIndex, nativeUrl, nativeHistory, scrollY }) => ({
      tabId, title: title.slice(0, 512), historyIndex,
      history: history.map(target => safeTarget(target) ? target : ""),
      nativeUrl: nativeUrl && safeTarget(nativeUrl) ? nativeUrl : undefined,
      nativeHistory, scrollY
    }));
    localStorage.setItem(storageKey(convId), JSON.stringify({
      cwd: session.cwd, activeTabId: session.activeTabId, tabs
    }));
  } catch {
    // Storage can be unavailable or full. Live tabs are still usable.
  }
}

function restoreSession(convId: string, cwd: string): BrowserSession {
  try {
    if (typeof window === "undefined" || window.freebuddy?.platform === "web") return blankSession(cwd);
    const saved = JSON.parse(localStorage.getItem(storageKey(convId)) || "null") as BrowserSession | null;
    if (!saved?.tabs?.length) return blankSession(cwd);
    const ids = new Set<string>();
    const tabs: BrowserEntry[] = [];
    for (const item of saved.tabs) {
      if (typeof item?.tabId !== "string" || !/^[\w-]{1,100}$/.test(item.tabId) || ids.has(item.tabId) ||
          !Array.isArray(item.history) || !item.history.every(value => typeof value === "string") ||
          !Number.isInteger(item.historyIndex) || item.historyIndex < -1 || item.historyIndex >= item.history.length) continue;
      ids.add(item.tabId);
      const tab = withTarget({ ...emptyTab(), tabId: item.tabId }, cwd, item.history, item.historyIndex);
      if (!shouldPreserveManualEntry(saved.cwd, cwd, tab.manualEntry) && tab.manualEntry) continue;
      tab.loadState = "idle";
      if (typeof item.title === "string") tab.title = item.title;
      if (remoteBrowserOrigin(tab.manualEntry) && remoteBrowserOrigin(item.nativeUrl)) {
        tab.nativeUrl = item.nativeUrl;
        if (Number.isFinite(item.scrollY)) tab.scrollY = item.scrollY;
        const history = item.nativeHistory;
        if (history && Array.isArray(history.urls) && history.urls[history.index] === item.nativeUrl &&
            history.urls.every(url => typeof url === "string" && remoteBrowserOrigin(url))) {
          tab.nativeHistory = history;
        }
      }
      tabs.push(tab);
    }
    if (tabs.length) return {
      cwd, tabs, activeTabId: tabs.find(tab => tab.tabId === saved.activeTabId)?.tabId ?? tabs[0].tabId
    };
  } catch {
    // Ignore invalid snapshots.
  }
  return blankSession(cwd);
}

function closeView(conversationId: string, tabId: string) {
  if (typeof window === "undefined") return;
  void window.freebuddy?.cli?.closeNativeBrowser?.({ conversationId, tabId }).catch(() => {});
}

const reloadTimers = new Map<string, ReturnType<typeof setTimeout>>();
function cancelReload(tab: BrowserEntry) {
  clearTimeout(reloadTimers.get(tab.tabId));
  reloadTimers.delete(tab.tabId);
}

export const useBrowserStore = create<BrowserState>((set, get) => {
  function commit(convId: string, session: BrowserSession, persist = true) {
    if (persist) saveSession(convId, session);
    set(state => ({ byConv: { ...state.byConv, [convId]: session } }));
  }

  function navigationSession(convId: string) {
    if (!get().byConv[convId]) commit(convId, restoreSession(convId, ""), false);
    return get().byConv[convId];
  }

  function update(convId: string, tab: BrowserEntry, persist = true) {
    const session = get().byConv[convId];
    if (!session) return;
    const tabs = session.tabs.map(item => item.tabId === tab.tabId ? tab : item);
    commit(convId, { ...session, tabs }, persist);
  }

  function move(convId: string, delta: number) {
    const session = get().byConv[convId];
    const tab = browserTab(session);
    if (!tab || !tab.history[tab.historyIndex + delta]) return;
    update(convId, withTarget(tab, session.cwd, tab.history, tab.historyIndex + delta));
  }

  return {
    byConv: {},

    async ensureFor(convId, cwd) {
      const normalized = normalizeBrowserCwd(cwd);
      const session = get().byConv[convId];
      if (!session) {
        commit(convId, restoreSession(convId, normalized), false);
      } else if (normalized && !isSameBrowserCwd(session.cwd, normalized)) {
        const tabs = session.tabs.map(tab => {
          if (!tab.manualEntry) return tab;
          if (!shouldPreserveManualEntry(session.cwd, normalized, tab.manualEntry)) return emptyTab();
          return { ...tab, url: composeBrowserUrl(normalized, tab.manualEntry, tab.reloadNonce) };
        });
        const activeIndex = session.tabs.findIndex(tab => tab.tabId === session.activeTabId);
        commit(convId, { cwd: normalized, activeTabId: tabs[activeIndex].tabId, tabs });
      }
    },

    newTab(convId, target, activate = true) {
      const session = get().byConv[convId] ?? restoreSession(convId, "");
      const normalized = normalizeBrowserTarget(target);
      const tab = normalized ? withTarget(emptyTab(), session.cwd, [normalized], 0) : emptyTab();
      commit(convId, {
        ...session, tabs: [...session.tabs, tab],
        activeTabId: activate ? tab.tabId : session.activeTabId
      });
      return tab.tabId;
    },

    openFile(convId, target) {
      const session = navigationSession(convId);
      const path = localFilePath(target, session.cwd);
      if (!path) return;
      const active = browserTab(session);
      const key = fileTabKey(path);
      const matches = (tab: BrowserEntry) => fileTabKey(localFilePath(tab.manualEntry ?? "", session.cwd)) === key;
      if (active && matches(active)) return;
      const existing = session.tabs.find(matches);
      if (existing) get().selectTab(convId, existing.tabId);
      else if (active && !active.manualEntry) get().navigate(convId, path, active.tabId);
      else get().newTab(convId, path);
    },

    selectTab(convId, tabId) {
      const session = get().byConv[convId];
      if (!browserTab(session, tabId) || session.activeTabId === tabId) return;
      commit(convId, { ...session, activeTabId: tabId });
    },

    closeTab(convId, tabId) {
      const session = get().byConv[convId];
      const tab = browserTab(session, tabId);
      if (!tab) return;
      cancelReload(tab);
      const tabs = session.tabs.filter(item => item !== tab);
      const next = tabs[session.tabs.indexOf(tab)] ?? tabs[tabs.length - 1];
      commit(convId, next ? {
        ...session, tabs, activeTabId: tabId === session.activeTabId ? next.tabId : session.activeTabId
      } : blankSession(session.cwd));
      closeView(convId, tabId);
    },

    removeSession(convId) {
      const byConv = { ...get().byConv };
      byConv[convId]?.tabs.forEach(cancelReload);
      delete byConv[convId];
      saveSession(convId);
      set({ byConv });
    },

    navigate(convId, target, tabId) {
      const normalized = normalizeBrowserTarget(target);
      if (!normalized) return;
      const session = navigationSession(convId);
      const tab = browserTab(session, tabId);
      if (!tab) return;
      cancelReload(tab);
      if (remoteBrowserOrigin(tab.manualEntry) && !remoteBrowserOrigin(normalized)) closeView(convId, tab.tabId);
      const history = [...tab.history.slice(0, tab.historyIndex + 1), normalized].slice(-50);
      update(convId, withTarget(tab, session.cwd, history, history.length - 1));
    },

    goBack: convId => move(convId, -1),
    goForward: convId => move(convId, 1),

    reload(convId, tabId) {
      const session = get().byConv[convId];
      const tab = browserTab(session, tabId);
      if (!tab?.url) return;
      update(convId, withTarget(tab, session.cwd, tab.history, tab.historyIndex), false);
    },

    scheduleReload(convId, delay = 300) {
      const tab = browserTab(get().byConv[convId]);
      if (!tab?.url || remoteBrowserOrigin(tab.manualEntry)) return;
      cancelReload(tab);
      reloadTimers.set(tab.tabId, setTimeout(() => {
        reloadTimers.delete(tab.tabId);
        get().reload(convId, tab.tabId);
      }, delay));
    },

    setLoadState(convId, loadState, error, tabId) {
      const tab = browserTab(get().byConv[convId], tabId);
      if (!tab || (tab.loadState === loadState && tab.error === error)) return;
      update(convId, { ...tab, loadState, error, updatedAt: new Date().toISOString() }, false);
    },

    receiveNativeState(event) {
      const { conversationId, tabId, navigationId, url, title } = event;
      const session = get().byConv[conversationId];
      const tab = browserTab(session, tabId);
      if (!tab || tab.reloadNonce !== navigationId || !remoteBrowserOrigin(tab.manualEntry)) return;
      if (event.openUrl) {
        get().newTab(conversationId, event.openUrl, tabId === session.activeTabId);
        return;
      }
      const nativeUrl = remoteBrowserOrigin(url) ? url : tab.nativeUrl;
      const loadState = event.discarded ? "idle" : event.isLoading ? "loading" : "ready";
      const nativeHistory = event.history ?? tab.nativeHistory;
      const scrollY = event.scrollY ?? (nativeUrl === tab.nativeUrl ? tab.scrollY : undefined);
      const changed = scrollY !== tab.scrollY || tab.nativeUrl !== nativeUrl || tab.title !== title || nativeHistory !== tab.nativeHistory;
      if (!changed && tab.loadState === loadState) return;
      update(conversationId, {
        ...tab, title, nativeUrl, nativeHistory, scrollY, loadState,
        error: undefined, updatedAt: new Date().toISOString()
      }, changed);
    }
  };
});

export function discardBrowserSession(conversationId: string) {
  useBrowserStore.getState().removeSession(conversationId);
}
