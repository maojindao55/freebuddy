import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/store/browserStore.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 }
}).outputText.replace('"zustand"', JSON.stringify(import.meta.resolve("zustand")));
let nextId = 0;
const load = () => import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}#${++nextId}`);

function setup(t) {
  const saved = new Map();
  const closed = [];
  const storage = {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key)
  };
  for (const [key, value] of Object.entries({
    localStorage: storage,
    window: { freebuddy: { cli: { closeNativeBrowser: async tab => closed.push(tab) } } }
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  return { saved, closed };
}

test("tab selection, per-tab history and latest redirected URLs survive a renderer restart", async t => {
  const { saved, closed } = setup(t);
  const { useBrowserStore: store, browserTab, nativePage } = await load();
  const state = store.getState();
  const session = () => store.getState().byConv.a;
  await state.ensureFor("a", "/project");
  await state.ensureFor("b", "");
  state.navigate("a", "index.html");
  state.navigate("a", "two.md");
  const first = session().activeTabId;
  const second = state.newTab("a", "https://site.test/");
  const third = state.newTab("a", "https://other.test/", false);
  assert.equal(session().activeTabId, second);
  assert.equal(saved.size, 1, "opening a conversation alone does not persist an empty tab");
  state.selectTab("a", first);
  state.goBack("a");
  const history = { urls: ["https://site.test/", "https://site.test/news"], index: 1 };
  const event = { conversationId: "a", tabId: second, navigationId: 1,
    url: history.urls[1], title: "News", history, scrollY: 300, isLoading: false };
  state.receiveNativeState(event);
  state.receiveNativeState({ ...event, discarded: true });
  assert.equal(browserTab(session()).manualEntry, "index.html");
  assert.equal(browserTab(session(), second).title, "News");
  assert.equal(browserTab(session(), second).loadState, "idle");
  state.goForward("a");
  state.selectTab("a", second);
  state.closeTab("a", third);
  assert.deepEqual(closed, [{ conversationId: "a", tabId: third }]);

  const { useBrowserStore: restored } = await load();
  await restored.getState().ensureFor("a", "/project");
  const snapshot = restored.getState().byConv.a;
  assert.deepEqual(snapshot.tabs.map(tab => tab.tabId), [first, second]);
  assert.equal(snapshot.activeTabId, second);
  assert.equal(snapshot.tabs[0].manualEntry, "two.md");
  assert.equal(snapshot.tabs[0].historyIndex, 1);
  assert.deepEqual(nativePage(browserTab(snapshot)), { url: history.urls[1], navigationId: 1, history, scrollY: 300 });
  assert.equal(snapshot.tabs[1].loadState, "idle");
  restored.getState().removeSession("a");
  assert.equal(saved.size, 0);
  assert.equal(restored.getState().byConv.a, undefined);
});

test("late events cannot navigate another tab, revive a closed tab or overwrite a replacement", async t => {
  const { saved } = setup(t);
  const { useBrowserStore: store, browserTab } = await load();
  const state = store.getState();
  const session = () => store.getState().byConv.a;
  await state.ensureFor("a", "");
  state.navigate("a", "https://one.test/");
  const tabId = session().activeTabId;
  const event = { conversationId: "a", tabId, navigationId: 1,
    url: "https://one.test/", openUrl: "https://popup.test/", title: "One" };
  state.receiveNativeState(event);
  const popup = session().activeTabId;
  assert.notEqual(popup, tabId);
  state.navigate("a", "https://replaced.test/", tabId);
  state.receiveNativeState(event);
  assert.equal(browserTab(session(), tabId).url, "https://replaced.test/");
  assert.equal(session().tabs.length, 2);
  state.closeTab("a", popup);
  assert.equal(session().activeTabId, tabId);
  state.closeTab("a", tabId);
  state.receiveNativeState({ ...event, navigationId: 2 });
  assert.equal(session().tabs.length, 1);
  assert.equal(browserTab(session()).url, "");
  assert.equal(saved.size, 0);
});
