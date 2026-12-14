import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// Behavior-level tests for the per-conversation native browser view service.
// The service is transpiled and executed inside a vm sandbox with a fake electron
// module and controllable timers, so these run without launching Electron.

const VIEW_STATE_CHANNEL = "freebuddy://native-browser-state";
const A = "conv-a";
const B = "conv-b";
const BOUNDS = { x: 0, y: 0, width: 320, height: 240 };
// States are produced inside the vm realm, so compare serialized values to
// avoid cross-realm prototype mismatches in deepStrictEqual.
const plain = (value) => JSON.parse(JSON.stringify(value));
const EMPTY_STATE = {
  url: "",
  title: "",
  canGoBack: false,
  canGoForward: false,
  isLoading: false,
  visible: false
};

class FakeWebContents {
  constructor(id) {
    this.id = id;
    this.destroyed = false;
    this.url = "";
    this.title = "page";
    this.loading = false;
    this.canGoBack = false;
    this.canGoForward = false;
    this.handlers = new Map();
    this.openHandler = null;
    this.evalResults = new Map();
    this.evalCalls = [];
    this.loadCount = 0;
  }
  on(name, fn) {
    if (!this.handlers.has(name)) this.handlers.set(name, []);
    this.handlers.get(name).push(fn);
  }
  emit(name, ...args) {
    for (const fn of this.handlers.get(name) ?? []) fn(...args);
  }
  setWindowOpenHandler(fn) {
    this.openHandler = fn;
  }
  isDestroyed() {
    return this.destroyed;
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return this.title;
  }
  isLoading() {
    return this.loading;
  }
  navigationHistory = {
    canGoBack: () => this.canGoBack,
    canGoForward: () => this.canGoForward,
    goBack: () => {},
    goForward: () => {}
  };
  async loadURL(url) {
    this.loadCount += 1;
    this.url = url;
    this.loading = true;
    this.emit("did-start-loading");
    this.loading = false;
    this.emit("did-navigate", null, url);
    this.emit("did-stop-loading");
  }
  async executeJavaScriptInIsolatedWorld() { return this.scrollY; }
  async executeJavaScript(code) {
    this.evalCalls.push(code);
    return this.evalResults.get(code) ?? null;
  }
  // Page-initiated window.close() destroys the contents; Electron then reports
  // `view.webContents` as undefined instead of a destroyed instance.
  close() {
    this.destroyed = true;
  }
  reload() {}
}

let nextViewContentsId = 1;
class FakeWebContentsView {
  constructor({ webPreferences }) {
    this.webPreferences = webPreferences;
    this.contents = new FakeWebContents(nextViewContentsId++);
    this.bounds = null;
    this.visible = false;
    this.attachedTo = null;
  }
  get webContents() {
    return this.contents.destroyed ? undefined : this.contents;
  }
  setBounds(bounds) {
    this.bounds = bounds;
  }
  setVisible(visible) {
    this.visible = visible;
  }
  setBackgroundColor() {}
}

class FakeBrowserWindow {
  constructor(id) {
    this.id = id;
    this.destroyed = false;
    this.webContents = new FakeWebContents(900 + id);
    this.contentView = {
      views: [],
      addChildView: (view) => {
        this.contentView.views.push(view);
        view.attachedTo = this;
      },
      removeChildView: (view) => {
        this.contentView.views = this.contentView.views.filter((v) => v !== view);
      }
    };
    this.closedHandlers = [];
  }
  once(name, fn) {
    if (name === "closed") this.closedHandlers.push(fn);
  }
  isDestroyed() {
    return this.destroyed;
  }
  close() {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const handler of this.closedHandlers) handler();
  }
}

// Deterministic timers so the idle-destroy policy can be exercised.
function createFakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id) {
      pending.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...pending]) {
        if (timer.at <= now) {
          pending.delete(id);
          timer.fn();
        }
      }
    },
    get pendingCount() {
      return pending.size;
    }
  };
}

function createHarness() {
  const recorded = { sentStates: [], partitionCalls: [], sessions: new Map() };
  const timers = createFakeTimers();

  class FakeSession {
    getUserAgent() {
      return "DefaultUA";
    }
    setUserAgent() {}
    setPermissionCheckHandler() {}
    setPermissionRequestHandler() {}
    on() {}
  }

  const electron = {
    app: {
      getName: () => "FreeBuddy",
      getLocale: () => "en-US",
      getPreferredSystemLanguages: () => ["en"]
    },
    session: {
      fromPartition: (name, options) => {
        recorded.partitionCalls.push([name, options]);
        if (!recorded.sessions.has(name)) recorded.sessions.set(name, new FakeSession());
        return recorded.sessions.get(name);
      }
    },
    WebContentsView: FakeWebContentsView,
    BrowserWindow: FakeBrowserWindow
  };

  const modules = {
    electron,
    "./cli/ipcSend.js": {
      safeSendToWebContents: (webContents, channel, payload) => {
        recorded.sentStates.push({
          contentsId: webContents?.id ?? null,
          channel,
          payload
        });
        return true;
      }
    },
    "./shared/browserUserAgent.js": {
      buildBrowserCompatibleUserAgent: () => "TestUA",
      buildBrowserAcceptLanguages: () => "en"
    }
  };

  const source = fs.readFileSync(
    new URL("../electron/nativeBrowserViewService.ts", import.meta.url),
    "utf8"
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  }).outputText;
  const service = {};
  vm.runInNewContext(compiled, {
    exports: service,
    require: (name) => {
      if (name in modules) return modules[name];
      throw new Error(`Unexpected import in nativeBrowserViewService: ${name}`);
    },
    URL,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    console
  });
  return { service, recorded, timers };
}

const show = (service, win, conversationId, url) =>
  service.showNativeBrowserView(win, conversationId, { url, bounds: BOUNDS });

test("each conversation owns an independent view and all views share one persist partition", async () => {
  const { service, recorded } = createHarness();
  const winA = new FakeBrowserWindow(1);
  const winB = new FakeBrowserWindow(2);

  await show(service, winA, A, "https://a.test/page-a");
  await show(service, winA, B, "https://b.test/page-b");
  await show(service, winB, A, "https://a.test/other-window");

  const [viewA, viewB] = winA.contentView.views;
  const [viewOtherWindow] = winB.contentView.views;
  assert.ok(viewA !== viewB && viewA !== viewOtherWindow, "every conversation got its own view");
  assert.equal(viewA.webContents.getURL(), "https://a.test/page-a");
  assert.equal(viewB.webContents.getURL(), "https://b.test/page-b");
  assert.equal(viewOtherWindow.webContents.getURL(), "https://a.test/other-window");
  assert.equal(viewA.attachedTo, winA);
  assert.equal(viewOtherWindow.attachedTo, winB);

  // All views share one session partition so login state stays common.
  assert.equal(recorded.partitionCalls.length, 3, "one fromPartition call per view");
  assert.ok(
    recorded.partitionCalls.every(
      ([name, options]) => name === "persist:freebuddy-browser" && options.cache === true
    )
  );
  assert.equal(viewA.webPreferences.session, viewB.webPreferences.session);
  assert.equal(viewA.webPreferences.session, viewOtherWindow.webPreferences.session);
});

test("showing one conversation hides the others without destroying them, and switching back does not reload", async () => {
  const { service } = createHarness();
  const win = new FakeBrowserWindow(1);
  await show(service, win, A, "https://a.test/page-a");
  await show(service, win, B, "https://b.test/page-b");
  const [viewA, viewB] = win.contentView.views;

  assert.equal(viewB.visible, true, "the conversation shown last is visible");
  assert.equal(viewA.visible, false, "the previously shown conversation is hidden");
  assert.ok(viewA.webContents, "hiding must keep the page alive");
  assert.equal(win.contentView.views.length, 2, "hiding must not detach the view");

  const aLoads = viewA.webContents.loadCount;
  await show(service, win, A, "https://a.test/page-a");
  assert.equal(viewA.visible, true);
  assert.equal(viewB.visible, false);
  assert.equal(
    viewA.webContents.loadCount,
    aLoads,
    "switching back to the same URL must re-show the page, not reload it"
  );
  assert.equal(service.getNativeBrowserViewState(win, A).url, "https://a.test/page-a");
  assert.equal(service.getNativeBrowserViewState(win, B).url, "https://b.test/page-b");
});

test("a background conversation's tool call operates on its own page, never the visible one", async () => {
  const { service } = createHarness();
  const win = new FakeBrowserWindow(1);
  await show(service, win, A, "https://a.test/page-a");
  await show(service, win, B, "https://b.test/page-b");
  const [viewA, viewB] = win.contentView.views;
  const script = "document.title";
  viewA.contents.evalResults.set(script, "a-page");

  // The user is looking at B, while A's agent keeps working in the background.
  const result = await service.runNativeBrowserTool(win, A, {
    action: "eval",
    params: { script }
  });
  assert.equal(result.result, "a-page");
  assert.deepEqual(viewA.contents.evalCalls, [script], "the eval ran on A's page");
  assert.deepEqual(viewB.contents.evalCalls, [], "B's page was untouched");
  assert.equal(viewB.visible, true, "the visible conversation stays visible");
  assert.equal(viewA.visible, false, "the background conversation stays hidden");

  await service.navigateNativeBrowserView(win, B, "https://b.test/next");
  assert.equal(viewA.webContents.getURL(), "https://a.test/page-a", "navigate(B) left A alone");
  service.hideNativeBrowserView(win, B);
  assert.equal(service.getNativeBrowserViewState(win, A).visible, false);
  assert.equal(service.getNativeBrowserViewState(win, B).visible, false);
});

test("state events are tagged with their conversation and only describe that view", async () => {
  const { service, recorded } = createHarness();
  const win = new FakeBrowserWindow(1);
  await show(service, win, A, "https://a.test/page-a");
  await show(service, win, B, "https://b.test/page-b");
  recorded.sentStates.length = 0;

  await service.navigateNativeBrowserView(win, B, "https://b.test/page-b2");
  service.goBackNativeBrowserView(win, A);
  service.reloadNativeBrowserView(win, A);

  assert.ok(recorded.sentStates.length > 0);
  for (const entry of recorded.sentStates) {
    assert.equal(entry.contentsId, win.webContents.id, "events go to the owning window");
    assert.equal(entry.channel, VIEW_STATE_CHANNEL);
    assert.ok([A, B].includes(entry.payload.conversationId), "every event names its conversation");
    if (entry.payload.conversationId === B) {
      assert.ok(String(entry.payload.url).includes("b.test"), "B's events describe B's page");
    } else {
      assert.ok(String(entry.payload.url).includes("a.test"), "A's events describe A's page");
    }
  }
  assert.ok(
    recorded.sentStates.some(
      (entry) => entry.payload.conversationId === B && entry.payload.url === "https://b.test/page-b2"
    )
  );
});

test("closing a window destroys every conversation view it owns and leaves other windows alone", async () => {
  const { service } = createHarness();
  const winA = new FakeBrowserWindow(1);
  const winB = new FakeBrowserWindow(2);
  await show(service, winA, A, "https://a.test/page-a");
  await show(service, winA, B, "https://a.test/page-b");
  await show(service, winB, A, "https://b.test/page");
  const [aViewA, aViewB] = winA.contentView.views;

  winA.close();

  // "closed" fires after the window is gone, so only the contents can be
  // closed; removing the child view is skipped for a destroyed owner.
  assert.equal(aViewA.webContents, undefined);
  assert.equal(aViewB.webContents, undefined);
  assert.deepEqual(plain(service.getNativeBrowserViewState(winA, A)), EMPTY_STATE);
  assert.deepEqual(plain(service.getNativeBrowserViewState(winA, B)), EMPTY_STATE);
  assert.equal(service.getNativeBrowserViewState(winB, A).url, "https://b.test/page");
  assert.equal(service.getNativeBrowserViewState(winB, A).visible, true);
  await assert.rejects(
    () => service.runNativeBrowserTool(winA, A, { action: "eval", params: { script: "1" } }),
    /not open/
  );
});

test("a conversation without a view fails explicitly and no-ops safely", async () => {
  const { service, recorded } = createHarness();
  const win = new FakeBrowserWindow(1);
  await show(service, win, A, "https://a.test/page-a");
  recorded.sentStates.length = 0;

  await assert.rejects(
    () => service.navigateNativeBrowserView(win, B, "https://c.test/page"),
    /The isolated browser view is not open\./
  );
  await assert.rejects(
    () => service.runNativeBrowserTool(win, B, { action: "eval", params: { script: "1" } }),
    /The isolated browser view is not open\./
  );
  assert.deepEqual(plain(service.hideNativeBrowserView(win, B)), EMPTY_STATE);
  assert.deepEqual(plain(service.goBackNativeBrowserView(win, B)), EMPTY_STATE);
  assert.deepEqual(plain(service.goForwardNativeBrowserView(win, B)), EMPTY_STATE);
  assert.deepEqual(plain(service.reloadNativeBrowserView(win, B)), EMPTY_STATE);
  assert.deepEqual(plain(service.getNativeBrowserViewState(win, B)), EMPTY_STATE);
  // Nothing may be broadcast as if it belonged to the view-less conversation.
  assert.equal(recorded.sentStates.length, 0);
  assert.equal(service.getNativeBrowserViewState(win, A).url, "https://a.test/page-a");
});

test("a view whose web contents died is reported closed and rebuilt by show", async () => {
  const { service } = createHarness();
  const win = new FakeBrowserWindow(1);
  await show(service, win, A, "https://a.test/page-a");
  const deadView = win.contentView.views[0];

  // Simulate the page calling window.close(): the contents is destroyed and
  // view.webContents starts reporting undefined. This must not throw anywhere.
  deadView.contents.close();

  assert.deepEqual(plain(service.getNativeBrowserViewState(win, A)), EMPTY_STATE);
  await assert.rejects(
    () => service.navigateNativeBrowserView(win, A, "https://a.test/page-a2"),
    /not open/
  );
  await assert.rejects(
    () => service.runNativeBrowserTool(win, A, { action: "eval", params: { script: "1" } }),
    /not open/
  );
  service.hideNativeBrowserView(win, A);
  service.goBackNativeBrowserView(win, A);
  service.reloadNativeBrowserView(win, A);

  await show(service, win, A, "https://a.test/fresh");
  assert.equal(win.contentView.views.length, 1, "dead view was replaced, not stacked");
  assert.notEqual(win.contentView.views[0], deadView);
  assert.equal(service.getNativeBrowserViewState(win, A).url, "https://a.test/fresh");
  assert.equal(service.getNativeBrowserViewState(win, A).visible, true);
});

test("rebuilding a view does not stack closed handlers on the window", async () => {
  const { service } = createHarness();
  const win = new FakeBrowserWindow(1);
  await show(service, win, A, "https://a.test/one");
  assert.equal(win.closedHandlers.length, 1);

  // Two page-initiated closes lead to two rebuilds, plus a new conversation.
  for (const url of ["https://a.test/two", "https://a.test/three"]) {
    win.contentView.views[0].contents.close();
    await show(service, win, A, url);
  }
  await show(service, win, B, "https://b.test/one");
  assert.equal(win.closedHandlers.length, 1, "one closed handler per window, not one per view");

  // The single remaining handler must still tear every current view down.
  const [liveA, liveB] = win.contentView.views;
  win.close();
  assert.equal(liveA.webContents, undefined, "A's view contents were closed");
  assert.equal(liveB.webContents, undefined, "B's view contents were closed");
  assert.deepEqual(plain(service.getNativeBrowserViewState(win, A)), EMPTY_STATE);
});

test("a hidden view is destroyed after the idle timeout, kept alive by access, and rebuilt by show", async () => {
  const { service, timers } = createHarness();
  const idleMs = service.NATIVE_BROWSER_VIEW_IDLE_MS;
  assert.ok(idleMs > 0);
  const win = new FakeBrowserWindow(1);
  await show(service, win, A, "https://a.test/page-a");
  await show(service, win, B, "https://b.test/page-b");
  const [viewA] = win.contentView.views;

  // Hidden, so its idle countdown has started; still alive just before the deadline.
  timers.advance(idleMs - 1);
  assert.ok(viewA.webContents, "hidden view survives until the idle timeout");

  // A background agent touching the page pushes the deadline back.
  service.getNativeBrowserViewState(win, A);
  timers.advance(idleMs - 1);
  assert.ok(viewA.webContents, "access must reset the idle deadline");
  assert.equal(timers.pendingCount, 1, "exactly one idle timer is armed");

  timers.advance(2);
  assert.equal(viewA.webContents, undefined, "hidden view is torn down once idle for long enough");
  assert.deepEqual(plain(service.getNativeBrowserViewState(win, A)), EMPTY_STATE);
  assert.equal(timers.pendingCount, 0);
  assert.equal(service.getNativeBrowserViewState(win, B).url, "https://b.test/page-b");

  // The next show rebuilds it from scratch, without stacking the old view.
  await show(service, win, A, "https://a.test/page-a");
  assert.equal(win.contentView.views.length, 2, "rebuilt view replaced the destroyed one");
  assert.notEqual(win.contentView.views[1], viewA);
  assert.equal(service.getNativeBrowserViewState(win, A).url, "https://a.test/page-a");
});

test("a visible view is never idle-destroyed", async () => {
  const { service, timers } = createHarness();
  const idleMs = service.NATIVE_BROWSER_VIEW_IDLE_MS;
  const win = new FakeBrowserWindow(1);
  await show(service, win, A, "https://a.test/page-a");
  assert.equal(timers.pendingCount, 0, "a visible view has no idle timer");
  timers.advance(idleMs * 3);
  assert.equal(service.getNativeBrowserViewState(win, A).visible, true);
  assert.equal(service.getNativeBrowserViewState(win, A).url, "https://a.test/page-a");
});

test("conversation ids are validated before they can become view keys", () => {
  const { service } = createHarness();
  assert.equal(service.requireConversationId("  conv-1  "), "conv-1");
  for (const bad of [undefined, null, "", "   ", 42, {}, "x".repeat(201)]) {
    assert.throws(() => service.requireConversationId(bad), /conversationId/);
  }
});

test("two tabs in one conversation stay independent across redirects, tools, popup requests and close", async () => {
  const { service, recorded } = createHarness();
  const win = new FakeBrowserWindow(1);
  const first = { conversationId: A, tabId: "first" };
  const second = { conversationId: A, tabId: "second" };
  const input = { url: "https://a.test/", bounds: BOUNDS, navigationId: 1 };
  await service.showNativeBrowserView(win, first, input);
  const [a] = win.contentView.views;
  await a.contents.loadURL("https://a.test/redirect");
  a.contents.scrollY = 450;
  await service.showNativeBrowserView(win, second, { ...input, url: "https://b.test/" });
  const b = win.contentView.views[1];
  assert.ok(recorded.sentStates.some(({ payload }) => payload.tabId === first.tabId && payload.scrollY === 450));
  a.contents.evalResults.set("document.title", "original");
  const result = await service.runNativeBrowserTool(win, first, {
    action: "eval", params: { script: "document.title" },
    page: { url: input.url, navigationId: 1 }
  });
  assert.equal(result.result, "original");
  assert.equal(result.resolvedUrl, "https://a.test/redirect");
  assert.equal(b.visible, true);
  assert.equal(a.visible, false);
  assert.deepEqual(b.contents.evalCalls, []);
  const inFlight = service.runNativeBrowserTool(win, first, {
    action: "eval", params: { script: "document.title" }
  });
  a.contents.openHandler({ url: "https://new.test/from-tool" });
  assert.equal(recorded.sentStates.at(-1).payload.openUrl, "https://new.test/from-tool");
  assert.equal(recorded.sentStates.at(-1).payload.tabId, first.tabId);
  await inFlight;

  await service.showNativeBrowserView(win, first, input);
  assert.equal(a.contents.loadCount, 2, "selecting the tab preserves the redirect");
  assert.equal(b.visible, false);
  recorded.sentStates.length = 0;
  assert.equal(a.contents.openHandler({ url: "file:///no" }).action, "deny");
  assert.equal(b.contents.openHandler({ url: "https://background.test/" }).action, "deny");
  assert.equal(recorded.sentStates.length, 0);
  assert.equal(a.contents.openHandler({ url: "https://new.test/" }).action, "deny");
  assert.equal(recorded.sentStates[0].payload.tabId, "first");
  assert.equal(recorded.sentStates[0].payload.openUrl, "https://new.test/");
  assert.equal(a.contents.getURL(), "https://a.test/redirect");

  service.closeNativeBrowserView(win, second);
  service.setNativeBrowserViewBounds(win, second, BOUNDS);
  assert.equal(win.contentView.views.length, 1, "late resizes cannot reopen a closed tab");
  assert.ok(b.contents.destroyed);
  assert.equal(a.visible, true);
  service.closeConversationBrowserViews(A);
  assert.ok(a.contents.destroyed);
  assert.equal(win.contentView.views.length, 0);
  assert.throws(() => service.requireBrowserTab({ conversationId: A, tabId: "" }), /tabId/);
});

test("the global view budget evicts the oldest idle tab and protects active tool calls", async () => {
  const { service, recorded, timers } = createHarness();
  const win = new FakeBrowserWindow(1);
  const tab = i => ({ conversationId: A, tabId: 'tab-' + i });
  const n = service.MAX_LIVE_BROWSER_VIEWS;
  const open = i => show(service, win, tab(i), 'https://a.test/' + i);
  for (let i = 0; i < n; i++) await open(i);
  const [first, second] = win.contentView.views;
  let finish;
  first.contents.evalResults.set("slow", new Promise(resolve => { finish = resolve; }));
  const busy = service.runNativeBrowserTool(win, tab(0), { action: "eval", params: { script: "slow" } });
  for (let i = 1; i < n; i++) service.getNativeBrowserViewState(win, tab(i));
  await open(n);
  assert.equal(win.contentView.views.length, n);
  assert.ok(second.contents.destroyed);
  assert.equal(recorded.sentStates.find(e => e.payload.discarded).payload.tabId, "tab-1");
  timers.advance(service.NATIVE_BROWSER_VIEW_IDLE_MS + 1);
  assert.equal(first.contents.destroyed, false);
  finish("done");
  assert.equal((await busy).result, "done");
  timers.advance(service.NATIVE_BROWSER_VIEW_IDLE_MS + 1);
  assert.ok(first.contents.destroyed);

  const restored = await service.runNativeBrowserTool(win, tab(0), {
    action: "eval", params: { script: "1" }, page: { url: "https://a.test/0", navigationId: 1 }
  });
  assert.equal(restored.resolvedUrl, "https://a.test/0");
  assert.equal(service.getNativeBrowserViewState(win, tab(n)).visible, true);
  assert.equal(service.getNativeBrowserViewState(win, tab(0)).visible, false);
});
