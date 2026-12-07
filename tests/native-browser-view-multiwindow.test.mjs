import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// Behavior-level tests for the per-window native browser view service. The
// service is transpiled and executed inside a vm sandbox with a fake electron
// module, so these run without launching Electron (unlike manual testing).

const VIEW_STATE_CHANNEL = "freebuddy://native-browser-state";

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
    this.url = url;
    this.loading = true;
    this.emit("did-start-loading");
    this.loading = false;
    this.emit("did-navigate", null, url);
    this.emit("did-stop-loading");
  }
  async executeJavaScript(code) {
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

function createHarness() {
  const recorded = { sentStates: [], partitionCalls: [], sessions: new Map() };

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
    setTimeout,
    clearTimeout,
    console
  });
  return { service, recorded };
}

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

test("each window owns an independent browser view sharing one persist partition", async () => {
  const { service, recorded } = createHarness();
  const winA = new FakeBrowserWindow(1);
  const winB = new FakeBrowserWindow(2);

  await service.showNativeBrowserView(winA, { url: "https://a.test/page-a", bounds: BOUNDS });
  await service.showNativeBrowserView(winB, { url: "https://b.test/page-b", bounds: BOUNDS });

  const [viewA, viewB] = [winA.contentView.views[0], winB.contentView.views[0]];
  assert.ok(viewA && viewB && viewA !== viewB, "each window got its own view");
  assert.equal(viewA.webContents.getURL(), "https://a.test/page-a");
  assert.equal(viewB.webContents.getURL(), "https://b.test/page-b");
  assert.equal(viewA.attachedTo, winA);
  assert.equal(viewB.attachedTo, winB);

  // All views share one session partition so login state stays common.
  assert.equal(recorded.partitionCalls.length, 2, "one fromPartition call per view");
  assert.ok(
    recorded.partitionCalls.every(
      ([name, options]) => name === "persist:freebuddy-browser" && options.cache === true
    )
  );
  assert.equal(viewA.webPreferences.session, viewB.webPreferences.session);
});

test("navigate, hide, back, forward and reload only touch the owning window", async () => {
  const { service, recorded } = createHarness();
  const winA = new FakeBrowserWindow(1);
  const winB = new FakeBrowserWindow(2);
  await service.showNativeBrowserView(winA, { url: "https://a.test/page-a", bounds: BOUNDS });
  await service.showNativeBrowserView(winB, { url: "https://b.test/page-b", bounds: BOUNDS });
  const viewA = winA.contentView.views[0];
  recorded.sentStates.length = 0;

  await service.navigateNativeBrowserView(winB, "https://b.test/page-b2");
  assert.equal(viewA.webContents.getURL(), "https://a.test/page-a", "navigate(B) must not touch A");

  service.hideNativeBrowserView(winB);
  assert.equal(service.getNativeBrowserViewState(winA).visible, true, "hide(B) keeps A visible");
  assert.equal(service.getNativeBrowserViewState(winB).visible, false);

  service.goBackNativeBrowserView(winA);
  service.goForwardNativeBrowserView(winA);
  service.reloadNativeBrowserView(winA);
  assert.equal(service.getNativeBrowserViewState(winA).url, "https://a.test/page-a");

  // State events are delivered per owner window only: A only ever hears about
  // its own view, never about B's pages.
  assert.ok(
    recorded.sentStates.every(
      (entry) =>
        entry.contentsId !== winA.webContents.id ||
        !String(entry.payload.url).includes("b.test")
    ),
    "A must not receive state events about B's view"
  );
  assert.ok(
    recorded.sentStates.some(
      (entry) =>
        entry.contentsId === winB.webContents.id &&
        entry.channel === VIEW_STATE_CHANNEL &&
        entry.payload.url === "https://b.test/page-b2"
    )
  );
});

test("closing a window cleans up only that window's view", async () => {
  const { service } = createHarness();
  const winA = new FakeBrowserWindow(1);
  const winB = new FakeBrowserWindow(2);
  await service.showNativeBrowserView(winA, { url: "https://a.test/page-a", bounds: BOUNDS });
  await service.showNativeBrowserView(winB, { url: "https://b.test/page-b", bounds: BOUNDS });
  const viewA = winA.contentView.views[0];

  const viewB = winB.contentView.views[0];
  winB.close();

  // "closed" fires after the window is gone, so only the contents can be
  // closed; removing the child view is skipped for a destroyed owner.
  assert.equal(viewB.webContents, undefined, "B's view contents were closed");
  assert.deepEqual(plain(service.getNativeBrowserViewState(winB)), EMPTY_STATE);
  assert.equal(service.getNativeBrowserViewState(winA).url, "https://a.test/page-a");
  assert.equal(service.getNativeBrowserViewState(winA).visible, true);
  assert.equal(winA.contentView.views.length, 1, "A's view must survive B's close");
  await assert.rejects(
    () => service.runNativeBrowserTool(winB, { action: "eval", params: { script: "1" } }),
    /not open/
  );
});

test("a window without a view fails explicitly and no-ops safely", async () => {
  const { service, recorded } = createHarness();
  const winC = new FakeBrowserWindow(3);
  recorded.sentStates.length = 0;

  await assert.rejects(
    () => service.navigateNativeBrowserView(winC, "https://c.test/page"),
    /The isolated browser view is not open\./
  );
  await assert.rejects(
    () => service.runNativeBrowserTool(winC, { action: "eval", params: { script: "1" } }),
    /The isolated browser view is not open\./
  );
  assert.deepEqual(plain(service.hideNativeBrowserView(winC)), EMPTY_STATE);
  assert.deepEqual(plain(service.goBackNativeBrowserView(winC)), EMPTY_STATE);
  assert.deepEqual(plain(service.goForwardNativeBrowserView(winC)), EMPTY_STATE);
  assert.deepEqual(plain(service.reloadNativeBrowserView(winC)), EMPTY_STATE);
  assert.deepEqual(plain(service.getNativeBrowserViewState(winC)), EMPTY_STATE);
  // No owner window: nothing may be broadcast as if it belonged to C.
  assert.equal(recorded.sentStates.length, 0);
});

test("a view whose web contents died is reported closed and rebuilt by show", async () => {
  const { service } = createHarness();
  const winA = new FakeBrowserWindow(1);
  await service.showNativeBrowserView(winA, { url: "https://a.test/page-a", bounds: BOUNDS });
  const deadView = winA.contentView.views[0];

  // Simulate the page calling window.close(): the contents is destroyed and
  // view.webContents starts reporting undefined. This must not throw anywhere.
  deadView.contents.close();

  assert.deepEqual(plain(service.getNativeBrowserViewState(winA)), EMPTY_STATE);
  await assert.rejects(
    () => service.navigateNativeBrowserView(winA, "https://a.test/page-a2"),
    /not open/
  );
  await assert.rejects(
    () => service.runNativeBrowserTool(winA, { action: "eval", params: { script: "1" } }),
    /not open/
  );
  service.hideNativeBrowserView(winA);
  service.goBackNativeBrowserView(winA);
  service.reloadNativeBrowserView(winA);

  await service.showNativeBrowserView(winA, { url: "https://a.test/fresh", bounds: BOUNDS });
  assert.equal(winA.contentView.views.length, 1, "dead view was replaced, not stacked");
  assert.notEqual(winA.contentView.views[0], deadView);
  assert.equal(service.getNativeBrowserViewState(winA).url, "https://a.test/fresh");
  assert.equal(service.getNativeBrowserViewState(winA).visible, true);
});

test("rebuilding a view does not stack closed handlers on the window", async () => {
  const { service } = createHarness();
  const winA = new FakeBrowserWindow(1);
  await service.showNativeBrowserView(winA, { url: "https://a.test/one", bounds: BOUNDS });
  assert.equal(winA.closedHandlers.length, 1);

  // Two page-initiated closes lead to two rebuilds on the same window.
  for (const url of ["https://a.test/two", "https://a.test/three"]) {
    winA.contentView.views[0].contents.close();
    await service.showNativeBrowserView(winA, { url, bounds: BOUNDS });
  }
  assert.equal(winA.closedHandlers.length, 1, "one closed handler per window, not one per view");

  // The single remaining handler must still tear the current view down.
  const liveView = winA.contentView.views[0];
  winA.close();
  assert.equal(liveView.webContents, undefined, "current view contents were closed");
  assert.deepEqual(plain(service.getNativeBrowserViewState(winA)), EMPTY_STATE);
});
