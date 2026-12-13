import {
  app,
  BrowserWindow,
  WebContentsView,
  session,
  type Rectangle,
  type Session,
  type WebContents
} from "electron";

import { safeSendToWebContents } from "./cli/ipcSend.js";
import {
  buildBrowserAcceptLanguages,
  buildBrowserCompatibleUserAgent
} from "./shared/browserUserAgent.js";
import type {
  NativeBrowserTab,
  NativeBrowserState as NativeBrowserViewState,
  NativeBrowserStateEvent,
  NativeBrowserHistory,
  NativeBrowserPage,
  BrowserConsoleEntry,
  BrowserToolAction,
  BrowserToolResult
} from "./shared/browserToolProtocol.js";

const BROWSER_PARTITION = "persist:freebuddy-browser";
const STATE_CHANNEL = "freebuddy://native-browser-state";
const MAX_DOM_CHARS = 200_000;
const MAX_TEXT_CHARS = 80_000;
const MAX_EVAL_CHARS = 10_000;

export type { NativeBrowserState as NativeBrowserViewState, NativeBrowserStateEvent as NativeBrowserViewStateEvent } from "./shared/browserToolProtocol.js";

export interface NativeBrowserViewBounds extends Rectangle {}

interface BrowserViewEntry extends NativeBrowserTab {
  view: WebContentsView;
  ownerWindow: BrowserWindow;
  navigationId: number;
  loading?: Promise<void>;
  busy: number;
  visible: boolean;
  pendingNavigationUrl: string | null;
  consoleEntries: BrowserConsoleEntry[];
  idleTimer: ReturnType<typeof setTimeout> | null;
}

// How long a hidden view is kept alive (so switching back to its conversation
// restores the page as it was) before it is torn down to free its renderer.
export const NATIVE_BROWSER_VIEW_IDLE_MS = 10 * 60_000;
const MAX_CONVERSATION_ID_CHARS = 200;

// The map is ordered least recently accessed first. The budget is soft while
// every candidate is visible or running a tool.
export const MAX_LIVE_BROWSER_VIEWS = 8;
const HISTORY_LIMIT = 50;
const SCROLL_WORLD = 1001;
const views = new Map<string, BrowserViewEntry>();
// Windows that already have a "closed" handler registered, so (re)building a
// window's views does not stack more handlers on the same window.
const closedHandlerWindows = new Set<number>();
let sessionConfigured = false;

const EMPTY_VIEW_STATE: NativeBrowserViewState = {
  url: "",
  title: "",
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
  visible: false
};

// A view whose web contents was closed (the page called window.close(), or an
// explicit close) reports `webContents` as undefined, so guard before use.
function isEntryAlive(entry: BrowserViewEntry): boolean {
  const contents = entry.view.webContents;
  return Boolean(contents && !contents.isDestroyed()) && !entry.ownerWindow.isDestroyed();
}

// Legacy callers that only supplied a conversation address its default view.
type ViewTarget = NativeBrowserTab | string;

export function requireBrowserTab(value: unknown): NativeBrowserTab {
  if (typeof value === "string") return { conversationId: requireConversationId(value), tabId: "default" };
  const tab = value as Partial<NativeBrowserTab> | null;
  if (typeof tab?.tabId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(tab.tabId)) {
    throw new Error("Invalid browser tabId.");
  }
  return { conversationId: requireConversationId(tab.conversationId), tabId: tab.tabId };
}

function viewKey(win: BrowserWindow, target: ViewTarget): string {
  const { conversationId, tabId } = requireBrowserTab(target);
  return JSON.stringify([win.id, conversationId, tabId]);
}

export function requireConversationId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Missing conversationId.");
  }
  const conversationId = value.trim();
  if (conversationId.length > MAX_CONVERSATION_ID_CHARS) {
    throw new Error("conversationId is too long.");
  }
  return conversationId;
}

function cancelIdleDestroy(entry: BrowserViewEntry): void {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
}

// Hidden views are torn down after the idle timeout. Any later access pushes
// the deadline back, so a background agent working on a hidden page keeps it.
function scheduleIdleDestroy(win: BrowserWindow, entry: BrowserViewEntry): void {
  cancelIdleDestroy(entry);
  if (entry.visible || entry.busy) return;
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    if (views.get(viewKey(win, entry)) === entry) {
      destroyView(entry, true);
    }
  }, NATIVE_BROWSER_VIEW_IDLE_MS);
}

function entryFor(win: BrowserWindow, target: ViewTarget): BrowserViewEntry | null {
  const key = viewKey(win, target);
  const entry = views.get(key);
  if (!entry) return null;
  if (!isEntryAlive(entry)) {
    destroyView(entry);
    return null;
  }
  views.delete(key);
  views.set(key, entry);
  scheduleIdleDestroy(win, entry);
  return entry;
}

function parseAllowedUrl(rawUrl: string): URL {
  const url = new URL(rawUrl.trim());
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("The isolated browser only supports HTTP and HTTPS pages.");
  }
  if (url.username || url.password) {
    throw new Error("Browser URLs cannot contain credentials.");
  }
  return url;
}

function normalizeBounds(bounds: NativeBrowserViewBounds): Rectangle {
  const x = Math.max(0, Math.floor(Number(bounds.x) || 0));
  const y = Math.max(0, Math.floor(Number(bounds.y) || 0));
  const width = Math.max(1, Math.min(8192, Math.floor(Number(bounds.width) || 1)));
  const height = Math.max(1, Math.min(8192, Math.floor(Number(bounds.height) || 1)));
  return { x, y, width, height };
}

function currentState(entry: BrowserViewEntry | null): NativeBrowserViewState {
  if (!entry) return { ...EMPTY_VIEW_STATE };
  const contents = entry.view.webContents;
  if (!contents || contents.isDestroyed()) return { ...EMPTY_VIEW_STATE };
  const currentUrl = contents.getURL();
  const isLoading = contents.isLoading();
  const effectiveUrl = isLoading && entry.pendingNavigationUrl ? entry.pendingNavigationUrl : currentUrl;
  return {
    url: effectiveUrl,
    title: contents.getTitle(),
    canGoBack: contents.navigationHistory.canGoBack(),
    canGoForward: contents.navigationHistory.canGoForward(),
    isLoading,
    visible: entry.visible
  };
}

// Keep only URLs. Chromium's serialized pageState can include form data.
function navigationHistory(contents: WebContents): NativeBrowserHistory | undefined {
  const history = contents.navigationHistory;
  if (!history.getAllEntries) return;
  const index = history.getActiveIndex();
  const start = Math.max(0, index - HISTORY_LIMIT + 1);
  try {
    const urls = history.getAllEntries().slice(start, start + HISTORY_LIMIT)
      .map(({ url }) => parseAllowedUrl(url).href);
    if (urls[index - start]) return { urls, index: index - start };
  } catch {
    // Internal error pages and about:blank are never restored.
  }
}

function emitState(
  entry: BrowserViewEntry | null,
  extra: Pick<NativeBrowserStateEvent, "history" | "scrollY" | "openUrl" | "discarded"> = {}
): NativeBrowserViewState {
  const state = currentState(entry);
  const owner = entry?.ownerWindow;
  if (owner && entry && !owner.isDestroyed() && views.get(viewKey(owner, entry)) === entry) {
    const event: NativeBrowserStateEvent = {
      conversationId: entry.conversationId, tabId: entry.tabId, navigationId: entry.navigationId,
      ...state, ...extra
    };
    safeSendToWebContents(owner.webContents, STATE_CHANNEL, event);
  }
  return state;
}

function activeBrowserContents(entry: BrowserViewEntry | null) {
  const contents = entry?.view.webContents;
  if (!contents || contents.isDestroyed() || !contents.getURL()) {
    throw new Error("The isolated browser view is not open.");
  }
  return contents;
}

function requiredStringParam(
  params: Record<string, unknown>,
  key: string,
  maxLength: number
): string {
  const value = params[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Missing ${key}.`);
  }
  if (value.length > maxLength) {
    throw new Error(`${key} is too long.`);
  }
  return value.trim();
}

async function waitForSelector(contents: WebContents, selector: string, timeoutMs = 12_000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const found = await contents.executeJavaScript(
      `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
      true
    );
    if (found) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for selector: ${selector}`);
}

function configureSession(ses: Session): void {
  if (sessionConfigured) return;
  sessionConfigured = true;
  const userAgent = buildBrowserCompatibleUserAgent(
    ses.getUserAgent(),
    app.getName()
  );
  const acceptLanguages = buildBrowserAcceptLanguages(
    app.getLocale(),
    app.getPreferredSystemLanguages()
  );
  ses.setUserAgent(userAgent, acceptLanguages);
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.on("will-download", (event) => event.preventDefault());
}

function destroyView(entry: BrowserViewEntry, discarded = false): void {
  const key = viewKey(entry.ownerWindow, entry);
  if (views.get(key) !== entry) return;
  if (discarded) emitState(entry, { discarded: true });
  views.delete(key);
  cancelIdleDestroy(entry);
  const contents = entry.view.webContents;
  if (!entry.ownerWindow.isDestroyed()) entry.ownerWindow.contentView.removeChildView(entry.view);
  if (contents && !contents.isDestroyed()) contents.close();
}

export function closeNativeBrowserView(win: BrowserWindow, target: NativeBrowserTab): void {
  const entry = views.get(viewKey(win, target));
  if (entry) destroyView(entry);
}

export function closeConversationBrowserViews(conversationId: string): void {
  for (const entry of views.values()) {
    if (entry.conversationId === conversationId) destroyView(entry);
  }
}

function trimIdleViews(): void {
  for (const entry of views.values()) {
    if (views.size <= MAX_LIVE_BROWSER_VIEWS) break;
    if (!entry.visible && !entry.busy) destroyView(entry, true);
  }
}

function hideEntry(entry: BrowserViewEntry): void {
  const { view, ownerWindow } = entry;
  const contents = view.webContents;
  const url = contents?.getURL();
  if (entry.visible && url && !contents.isLoading()) {
    // Only retain the numeric scroll offset, never the page's form state.
    void contents.executeJavaScriptInIsolatedWorld(SCROLL_WORLD, [{ code: "window.scrollY" }])
      .then((scrollY: unknown) => {
        if (typeof scrollY === "number" && Number.isFinite(scrollY) && !entry.visible &&
            isEntryAlive(entry) && contents.getURL() === url) {
          emitState(entry, { scrollY });
        }
      }).catch(() => {});
  }
  view.setVisible(false);
  entry.visible = false;
  scheduleIdleDestroy(ownerWindow, entry);
}

// Only one tab may be visible in a given window.
function hideOtherViewsInWindow(win: BrowserWindow, visibleEntry: BrowserViewEntry): void {
  for (const entry of views.values()) {
    if (entry === visibleEntry || entry.ownerWindow !== win || !entry.visible) continue;
    hideEntry(entry);
  }
}

function ensureBrowserView(win: BrowserWindow, target: ViewTarget): BrowserViewEntry {
  const existing = entryFor(win, target);
  if (existing) return existing;

  const browserSession = session.fromPartition(BROWSER_PARTITION, { cache: true });
  configureSession(browserSession);

  const view = new WebContentsView({
    webPreferences: {
      session: browserSession,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  });
  const entry: BrowserViewEntry = {
    view,
    ownerWindow: win,
    ...requireBrowserTab(target),
    navigationId: -1,
    busy: 0,
    visible: false,
    pendingNavigationUrl: null,
    consoleEntries: [],
    idleTimer: null
  };
  views.set(viewKey(win, entry), entry);
  view.setVisible(false);
  view.setBackgroundColor("#ffffff");
  win.contentView.addChildView(view);

  const contents = view.webContents;
  const updateState = () => emitState(entry);
  const updateHistory = () => {
    entry.pendingNavigationUrl = null;
    emitState(entry, { history: navigationHistory(contents) });
  };
  contents.on("console-message", (details) => {
    entry.consoleEntries.push({
      level: details.level,
      message: details.message,
      source: details.sourceId || undefined,
      line: details.lineNumber || undefined,
      timestamp: new Date().toISOString()
    });
    if (entry.consoleEntries.length > 100) {
      entry.consoleEntries.splice(0, entry.consoleEntries.length - 100);
    }
  });
  contents.on("did-start-loading", updateState);
  contents.on("did-stop-loading", updateHistory);
  contents.on("did-navigate", updateHistory);
  contents.on("did-navigate-in-page", updateHistory);
  contents.on("page-title-updated", updateState);
  contents.on("render-process-gone", () => {
    entry.pendingNavigationUrl = null;
    updateState();
  });
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const target = parseAllowedUrl(url);
      // A tool may click a link while the tab is still being brought to the front.
      if (entry.visible || entry.busy) emitState(entry, { openUrl: target.href });
    } catch {
      // Block non-HTTP/HTTPS popups and unsupported schemes.
    }
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    try {
      parseAllowedUrl(url);
    } catch {
      event.preventDefault();
    }
  });
  contents.on("will-redirect", (event, url) => {
    try {
      parseAllowedUrl(url);
    } catch {
      event.preventDefault();
    }
  });

  if (!closedHandlerWindows.has(win.id)) {
    closedHandlerWindows.add(win.id);
    win.once("closed", () => {
      closedHandlerWindows.delete(win.id);
      for (const view of views.values()) {
        if (view.ownerWindow === win) destroyView(view);
      }
    });
  }
  return entry;
}

async function loadPage(
  entry: BrowserViewEntry, url: string, history?: NativeBrowserHistory, scrollY?: number
) {
  const contents = entry.view.webContents;
  if (!contents.getURL() && history && Array.isArray(history.urls) &&
      history.urls.length <= HISTORY_LIMIT && Number.isInteger(history.index) &&
      history.urls[history.index] === url && history.urls.length > 1) {
    const entries = history.urls.map(raw => ({ url: parseAllowedUrl(raw).href, title: "" }));
    await contents.navigationHistory.restore({ entries, index: history.index });
  } else {
    await contents.loadURL(url);
  }
  if (typeof scrollY === "number" && Number.isFinite(scrollY) && scrollY > 0 &&
      isEntryAlive(entry) && contents.getURL() === url) {
    await contents.executeJavaScriptInIsolatedWorld(SCROLL_WORLD, [
      { code: `if (window.scrollY === 0) window.scrollTo(0, ${Math.floor(scrollY)})` }
    ]).catch(() => {});
  }
}

// Omitting bounds prepares a background page for an agent without moving focus.
export async function showNativeBrowserView(
  win: BrowserWindow,
  target: ViewTarget,
  input: Omit<NativeBrowserPage, "navigationId"> & { bounds?: NativeBrowserViewBounds; navigationId?: number }
): Promise<NativeBrowserViewState> {
  const url = parseAllowedUrl(input.url).href;
  const entry = ensureBrowserView(win, target);
  if (input.bounds) {
    hideOtherViewsInWindow(win, entry);
    cancelIdleDestroy(entry);
    entry.view.setBounds(normalizeBounds(input.bounds));
    entry.view.setVisible(true);
    entry.visible = true;
  } else if (!entry.visible && entry.navigationId === -1) {
    entry.view.setBounds({ x: 0, y: 0, width: 1024, height: 768 });
  }

  // A repeated show of the same navigation must not undo in-page navigation
  // or redirects, even when the renderer hasn't received the latest URL yet.
  const current = entry.view.webContents.getURL();
  const shouldLoad = input.navigationId === undefined
    ? current !== url
    : entry.navigationId !== input.navigationId || (!current && !entry.loading);
  entry.navigationId = input.navigationId ?? 0;
  if (shouldLoad && current !== url) {
    entry.consoleEntries = [];
    entry.pendingNavigationUrl = url;
    entry.loading = loadPage(entry, url, input.history, input.scrollY);
  }
  const loading = entry.loading;
  try {
    scheduleIdleDestroy(win, entry);
    trimIdleViews();
    await loading;
  } finally {
    if (entry.loading === loading) {
      entry.pendingNavigationUrl = null;
      entry.loading = undefined;
    }
  }
  return emitState(entry);
}

export function setNativeBrowserViewBounds(
  win: BrowserWindow,
  target: ViewTarget,
  bounds: NativeBrowserViewBounds
): NativeBrowserViewState {
  const entry = entryFor(win, target);
  if (!entry) return EMPTY_VIEW_STATE;
  entry.view.setBounds(normalizeBounds(bounds));
  return emitState(entry);
}

export function hideNativeBrowserView(
  win: BrowserWindow,
  target: ViewTarget
): NativeBrowserViewState {
  const entry = entryFor(win, target);
  if (!entry) return emitState(null);
  hideEntry(entry);
  trimIdleViews();
  return emitState(entry);
}

export async function navigateNativeBrowserView(
  win: BrowserWindow,
  tab: ViewTarget,
  url: string
): Promise<NativeBrowserViewState> {
  const target = parseAllowedUrl(url);
  const entry = entryFor(win, tab);
  if (!entry) {
    throw new Error("The isolated browser view is not open.");
  }
  entry.consoleEntries = [];
  entry.pendingNavigationUrl = target.toString();
  emitState(entry);
  try {
    await entry.view.webContents.loadURL(target.toString());
  } finally {
    entry.pendingNavigationUrl = null;
  }
  return emitState(entry);
}

export function goBackNativeBrowserView(
  win: BrowserWindow,
  target: ViewTarget
): NativeBrowserViewState {
  const entry = entryFor(win, target);
  const contents = entry?.view.webContents;
  if (contents && !contents.isDestroyed() && contents.navigationHistory.canGoBack()) {
    contents.navigationHistory.goBack();
  }
  return emitState(entry ?? null);
}

export function goForwardNativeBrowserView(
  win: BrowserWindow,
  target: ViewTarget
): NativeBrowserViewState {
  const entry = entryFor(win, target);
  const contents = entry?.view.webContents;
  if (contents && !contents.isDestroyed() && contents.navigationHistory.canGoForward()) {
    contents.navigationHistory.goForward();
  }
  return emitState(entry ?? null);
}

export function reloadNativeBrowserView(
  win: BrowserWindow,
  target: ViewTarget
): NativeBrowserViewState {
  const entry = entryFor(win, target);
  const contents = entry?.view.webContents;
  if (contents && !contents.isDestroyed()) contents.reload();
  return emitState(entry ?? null);
}

interface NativeToolInput {
  action: BrowserToolAction;
  params?: Record<string, unknown>;
  page?: NativeBrowserPage;
}

export async function runNativeBrowserTool(
  win: BrowserWindow,
  target: ViewTarget,
  input: NativeToolInput
): Promise<Partial<BrowserToolResult>> {
  const entry = input.page ? ensureBrowserView(win, target) : entryFor(win, target);
  if (!entry) throw new Error("The isolated browser view is not open.");
  entry.busy++;
  cancelIdleDestroy(entry);
  try {
    if (input.page) await showNativeBrowserView(win, target, input.page);
    return await executeNativeTool(entry, input);
  } finally {
    entry.busy--;
    if (views.get(viewKey(win, target)) === entry) scheduleIdleDestroy(win, entry);
    trimIdleViews();
  }
}

async function executeNativeTool(entry: BrowserViewEntry, input: NativeToolInput): Promise<Partial<BrowserToolResult>> {
  const contents = activeBrowserContents(entry);
  const params = input.params ?? {};
  const currentUrl = contents.getURL();
  let toolResult: Partial<BrowserToolResult>;

  if (input.action === "screenshot") {
    const image = await contents.capturePage();
    const size = image.getSize();
    toolResult = {
      screenshot: {
        mimeType: "image/png",
        data: image.toPNG().toString("base64"),
        width: size.width,
        height: size.height
      },
      diagnostics: { console: entry?.consoleEntries.slice(-20) ?? [] }
    };
  } else if (input.action === "inspect") {
    const inspected = (await contents.executeJavaScript(
      `(() => {
        const compact = (value) => String(value || "").replace(/\\s+/g, " ").trim();
        const selectorFor = (element) => {
          if (element.id) return "#" + CSS.escape(element.id);
          const name = element.getAttribute("name");
          if (name) return element.tagName.toLowerCase() + "[name=" + JSON.stringify(name) + "]";
          const parent = element.parentElement;
          if (!parent) return element.tagName.toLowerCase();
          const siblings = Array.from(parent.children).filter((item) => item.tagName === element.tagName);
          return element.tagName.toLowerCase() + ":nth-of-type(" + (siblings.indexOf(element) + 1) + ")";
        };
        const interactive = Array.from(document.querySelectorAll("a,button,input,select,textarea,[contenteditable='true'],[role='button'],[role='link']"))
          .slice(0, 200)
          .map((element) => ({
            tag: element.tagName.toLowerCase(),
            selector: selectorFor(element),
            role: element.getAttribute("role") || undefined,
            name: element.getAttribute("name") || undefined,
            ariaLabel: element.getAttribute("aria-label") || undefined,
            text: compact(element.textContent).slice(0, 320)
          }));
        return {
          url: location.href,
          title: document.title,
          text: compact(document.body?.innerText).slice(0, ${MAX_TEXT_CHARS}),
          html: ${params.includeHtml === true ? `document.documentElement?.outerHTML.slice(0, ${MAX_DOM_CHARS})` : "undefined"},
          interactive
        };
      })()`,
      true
    )) as Record<string, unknown>;
    const result: Partial<BrowserToolResult> = {
      result: inspected,
      diagnostics: { console: entry?.consoleEntries.slice(-20) ?? [] }
    };
    if (typeof inspected.html === "string") result.dom = inspected.html;
    if (params.screenshot === true) {
      const image = await contents.capturePage();
      const size = image.getSize();
      result.screenshot = {
        mimeType: "image/png",
        data: image.toPNG().toString("base64"),
        width: size.width,
        height: size.height
      };
    }
    toolResult = result;
  } else if (input.action === "get_dom") {
    const mode = typeof params.mode === "string" ? params.mode : "markdown";
    const dom = (await contents.executeJavaScript(
      `(() => {
        const mode = ${JSON.stringify(mode)};
        if (mode === "html") return String(document.documentElement?.outerHTML || "").slice(0, ${MAX_DOM_CHARS});
        if (mode === "accessibility_tree") {
          const nodes = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6,a,button,input,select,textarea,[role],[aria-label]"))
            .slice(0, 500)
            .map((element) => ({
              tag: element.tagName.toLowerCase(),
              role: element.getAttribute("role") || undefined,
              ariaLabel: element.getAttribute("aria-label") || undefined,
              text: String(element.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 500)
            }));
          return JSON.stringify(nodes, null, 2).slice(0, ${MAX_DOM_CHARS});
        }
        return String(document.body?.innerText || "").slice(0, ${MAX_TEXT_CHARS});
      })()`,
      true
    )) as string;
    toolResult = { dom, result: dom };
  } else if (input.action === "click") {
    const selector = requiredStringParam(params, "selector", 500);
    const clicked = await contents.executeJavaScript(
      `(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) return false;
        element.scrollIntoView({ block: "center", inline: "center" });
        if (typeof element.click === "function") element.click();
        else element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
        return true;
      })()`,
      true
    );
    if (!clicked) throw new Error(`Element not found: ${selector}`);
    toolResult = { result: { clicked: true, selector } };
  } else if (input.action === "fill" || input.action === "type") {
    const selector = requiredStringParam(params, "selector", 500);
    const rawValue = typeof params.value === "string" ? params.value : params.text;
    if (typeof rawValue !== "string" || rawValue.length > 4000) {
      throw new Error("Missing or invalid text value.");
    }
    const filled = await contents.executeJavaScript(
      `(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!(element instanceof HTMLElement)) return false;
        element.focus();
        const value = ${JSON.stringify(rawValue)};
        if (element.isContentEditable) {
          element.textContent = value;
        } else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
          const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
          if (setter) setter.call(element, value);
          else element.value = value;
        } else {
          return false;
        }
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`,
      true
    );
    if (!filled) throw new Error(`Input not found: ${selector}`);
    toolResult = { result: { filled: true, selector } };
  } else if (input.action === "scroll") {
    const y = Math.max(-5000, Math.min(5000, Math.round(Number(params.y) || 700)));
    const result = await contents.executeJavaScript(
      `(() => {
        window.scrollBy({ top: ${y}, behavior: "instant" });
        return { x: window.scrollX, y: window.scrollY };
      })()`,
      true
    );
    toolResult = { result };
  } else if (input.action === "eval") {
    const script = requiredStringParam(params, "script", MAX_EVAL_CHARS);
    toolResult = { result: await contents.executeJavaScript(script, true) };
  } else if (input.action === "extract") {
    const waitSelector = typeof params.waitForSelector === "string"
      ? params.waitForSelector.trim()
      : "";
    if (waitSelector) await waitForSelector(contents, waitSelector);
    const rowSelector = requiredStringParam(params, "rowSelector", 500);
    const rawFields = params.fields;
    if (!rawFields || typeof rawFields !== "object" || Array.isArray(rawFields)) {
      throw new Error("Extraction fields must be an object of CSS selectors.");
    }
    const fields = Object.fromEntries(
      Object.entries(rawFields)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string")
        .map(([key, value]) => [key.trim(), value.trim()])
        .filter(([key, value]) => key && value)
    );
    if (!Object.keys(fields).length) {
      throw new Error("At least one extraction field is required.");
    }
    const maxItems = Math.max(1, Math.min(Math.round(Number(params.maxItems) || 8), 20));
    const rows = (await contents.executeJavaScript(
      `(() => {
        const rowSelector = ${JSON.stringify(rowSelector)};
        const fields = ${JSON.stringify(fields)};
        const text = (element) => String(element?.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 500);
        return Array.from(document.querySelectorAll(rowSelector))
          .slice(0, ${maxItems})
          .map((row) => Object.fromEntries(
            Object.entries(fields).map(([name, selector]) => [name, text(row.querySelector(selector))])
          ));
      })()`,
      true
    )) as unknown[];
    toolResult = { rows, result: rows };
  } else {
    throw new Error(`Unsupported native browser action: ${input.action}`);
  }

  const resolvedUrl = contents.getURL() || currentUrl;

  return {
    resolvedUrl,
    target: resolvedUrl,
    ...toolResult
  };
}

export function getNativeBrowserViewState(
  win: BrowserWindow,
  target: ViewTarget
): NativeBrowserViewState {
  return currentState(entryFor(win, target));
}
