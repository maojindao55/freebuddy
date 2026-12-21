import assert from "node:assert/strict";
import test from "node:test";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/store/imStore.ts"], bundle: true, write: false, format: "esm",
  platform: "browser", define: { "process.env.NODE_ENV": '"production"' }
});
const { startAutoStatus, updateAutoStatus, setSharingMode, selectSocialView, markMomentsSeen, useIM, syncIM, imCall, publishActivity, endActivity } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const uid = "123456789ABC";
const peer = "ABC123456789";
const initial = useIM.getInitialState();
const snapshot = { joined: true, admin: false, mutedUntil: 0, serverTime: 1, people: {}, blocked: [], activities: [] };
function start(im) {
  useIM.setState({ ...initial, active: true, uid });
  globalThis.window = { freebuddy: { account: { im } } };
}

test("active sync sends active: true while background sync omits it", async () => {
  const calls = [];
  start(async (action, data) => {
    calls.push({ action, ...data });
    return { ...snapshot, momentUnread: 3, activityTotal: 5 };
  });
  await syncIM();
  assert.equal(calls.at(-1).active, true);
  assert.equal(useIM.getState().momentUnread, 3);
  assert.equal(useIM.getState().activityTotal, 5);
  useIM.setState({ active: false });
  await syncIM();
  assert.equal(calls.at(-1).active, undefined);
});

test("stale sync responses never overwrite a newer sync or a switched account", async () => {
  let resolveFirst;
  let count = 0;
  start(async () => {
    count += 1;
    if (count === 1) return new Promise(done => { resolveFirst = done; });
    return { ...snapshot, momentUnread: 7 };
  });
  const first = syncIM();
  await syncIM();
  resolveFirst({ ...snapshot, momentUnread: 1 });
  await first;
  assert.equal(useIM.getState().momentUnread, 7);

  const action = imCall(uid, "sync", { active: true });
  useIM.setState({ ...initial, uid: peer });
  await assert.rejects(action, /unauthorized/);
});

test("avatar reuse, version invalidation and offline recovery", async () => {
  const requests = [];
  let response = { ...snapshot, people: { [peer]: { uid: peer, version: "1", avatar: "photo" } } };
  start(async (action, data) => { requests.push({ action, ...data }); return response; });
  await syncIM();
  assert.equal(useIM.getState().people[peer].avatar, "photo");

  response = { ...snapshot, people: { [peer]: { uid: peer, version: "1" } } };
  await syncIM();
  assert.deepEqual(requests.at(-1).avatars, { [peer]: "1" });
  assert.equal(useIM.getState().people[peer].avatar, "photo");

  response = { ...snapshot, people: { [peer]: { uid: peer, version: "2" } } };
  await syncIM();
  assert.equal(useIM.getState().people[peer].avatar, undefined);

  response = { error: "unavailable" };
  await syncIM();
  assert.equal(useIM.getState().error, "im.unavailable");

  response = { ...snapshot, people: { [peer]: { uid: peer, version: "2", avatar: "new-photo" } } };
  await syncIM();
  assert.equal(useIM.getState().error, "");
  assert.equal(useIM.getState().people[peer].avatar, "new-photo");
});

test("tracking shares only preview fields and never sends local task identifiers", async () => {
  const calls = [];
  let current;
  start(async (action, data) => {
    calls.push({ action, ...data });
    if (action === "activity") {
      current = data.enable ? { ...data, linked: true, updated: 1000, expires: 61000 } : undefined;
      return {};
    }
    return { ...snapshot, activities: current ? [current] : [], serverTime: 1000 };
  });
  const local = { conversationId: "private-conversation", messageId: "private-message", title: "private-project" };
  await publishActivity(uid, "  Building a site  ", "Codex", 60, local);
  const nonce = calls[0].nonce;
  assert.deepEqual(calls[0], { uid, action: "activity", enable: true, agent: "Codex", text: "Building a site", minutes: 0, nonce });
  assert.equal(calls[1].activityPulse, nonce);
  assert.ok(useIM.getState().activities[0].expires > Date.now() + 59000);
  assert.equal(useIM.getState().tracked.messageId, local.messageId);
  useIM.setState({ active: false });
  await syncIM();
  assert.equal(calls.at(-1).activityPulse, nonce);
  await endActivity(uid, nonce);
  assert.deepEqual(calls.at(-2), { uid, action: "activity", enable: false, nonce });
  assert.equal(calls.at(-1).activityPulse, undefined);
  assert.equal(useIM.getState().tracked, undefined);
  assert.equal(useIM.getState().activities.length, 0);
  assert.doesNotMatch(JSON.stringify(calls), /private-/);
});

test("a replacement from another desktop cancels renewal and legacy servers hide activity controls", async () => {
  let pulse;
  let next = { ...snapshot, serverTime: 1, activities: [
    { uid, nonce: "replacement", updated: 1, expires: 60001, linked: true, text: "new", agent: "Codex" }
  ] };
  start(async (action, data) => { pulse = data.activityPulse; return next; });
  useIM.setState({ tracked: { nonce: "previous", conversationId: "private", messageId: "old" } });
  await syncIM();
  assert.equal(useIM.getState().tracked, undefined);
  assert.equal(useIM.getState().activityEnabled, true);
  next = { ...snapshot, activities: undefined };
  await syncIM();
  assert.equal(pulse, undefined);
  assert.equal(useIM.getState().activityEnabled, false);
  assert.deepEqual(useIM.getState().activities, []);
});

test("the board requests live stats only while open and associates watched rows with their response", async () => {
  const requests = [];
  const base = { ...snapshot, activities: [], serverTime: 1000, activityTotal: 128 };
  const stats = [{ agent: "Codex", count: 128 }];
  start(async (_action, data) => {
    requests.push(data);
    return data.activityStats ? { ...base, activityAgents: stats } : base;
  });
  await syncIM();
  assert.equal(requests.at(-1).activityStats, undefined);
  assert.equal(useIM.getState().activityTotal, 128);
  useIM.setState({ activityBoardOpen: true, activityWatch: [peer] });
  const pending = syncIM();
  useIM.setState({ activityWatch: [uid] });
  await pending;
  assert.equal(requests.at(-1).activityStats, true);
  assert.deepEqual(requests.at(-1).activityWatch, [peer]);
  assert.deepEqual(useIM.getState().activityChecked, [peer]);
  assert.deepEqual(useIM.getState().activityWatch, [uid]);
  assert.deepEqual(useIM.getState().activityAgents, stats);
  useIM.setState({ activityBoardOpen: false, activityWatch: [] });
  await syncIM();
  assert.equal(requests.at(-1).activityStats, undefined);
  assert.equal(requests.at(-1).activityWatch, undefined);
  assert.equal(useIM.getState().activityAgents, undefined);
});

test("automatic status is opt-in, per user, and only serializes the allowed fields", async () => {
  const calls = [];
  let current;
  start(async (action, data) => {
    calls.push({ action, ...data });
    if (action === "activity") {
      current = data.enable ? { ...data, linked: true, updated: 1, expires: 60001 } : undefined;
      return {};
    }
    return { ...snapshot, momentUnread: 2, activities: current ? [current] : [], serverTime: 1 };
  });
  const run = { conversationId: "local-id", messageId: "local-msg", title: "local-title", cwd: "/local-path" };
  const publish = () => startAutoStatus(uid, run, "Codex", () => true);
  assert.equal(initial.sharing, "off");
  useIM.setState({ joined: true, momentUnread: 2 });
  setSharingMode(peer, "agent");
  await publish();
  assert.equal(calls.length, 0);
  setSharingMode(uid, "status");
  await publish();
  const nonce = current.nonce;
  assert.deepEqual(calls[0], { uid, action: "activity", automatic: true, agent: "", enable: true, minutes: 0, nonce });
  assert.equal(calls[1].activityPulse, nonce);
  await publish();
  assert.equal(calls.length, 2);
  setSharingMode(uid, "off");
  assert.equal(useIM.getState().tracked, undefined);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls[2], { action: "activity", uid, nonce, enable: false });
  assert.equal(calls[3].activityPulse, undefined);
  setSharingMode(uid, "agent");
  await publish();
  assert.equal(current.agent, "Codex");
  assert.doesNotMatch(JSON.stringify(calls), /local-/);
});

test("opting out before the server acknowledges a run withdraws it without renewing it", async () => {
  let complete;
  const calls = [];
  start(async (action, data) => {
    calls.push({ action, ...data });
    if (data.enable) return new Promise(resolve => { complete = resolve; });
    return { ...snapshot, momentUnread: 0, serverTime: 1, activities: [] };
  });
  useIM.setState({ joined: true, sharing: "status", momentUnread: 0 });
  const pending = startAutoStatus(uid, { conversationId: "x", messageId: "y" }, "Codex", () => true);
  setSharingMode(uid, "off");
  complete({});
  await pending;
  assert.equal(useIM.getState().tracked, undefined);
  assert.equal(calls[1].nonce, calls[0].nonce);
  assert.equal(calls[1].enable, false);
  assert.equal(calls[2].activityPulse, undefined);
});

test("social views start on feed and switch cleanly across feed, live, mine and alerts", () => {
  assert.equal(initial.socialView, "feed");
  useIM.setState({ ...initial, active: true, uid });
  selectSocialView("live");
  assert.equal(useIM.getState().socialView, "live");
  selectSocialView("mine");
  assert.equal(useIM.getState().socialView, "mine");
  selectSocialView("alerts");
  assert.equal(useIM.getState().socialView, "alerts");
  selectSocialView("feed");
  assert.equal(useIM.getState().socialView, "feed");
});

test("automatic title sharing stays gated to title mode, updates in-place, and falls back on legacy servers", async () => {
  const calls = [];
  let current;
  let rejectTitled = false;
  const storage = new Map();
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value)
  };
  start(async (action, data) => {
    calls.push({ action, ...data });
    if (action === "activity") {
      if (rejectTitled && data.enable && data.text) return { error: "invalid" };
      if (!data.enable) {
        current = undefined;
      } else if (data.update) {
        if (current && current.nonce === data.nonce) current = { ...current, text: data.text };
      } else {
        current = { uid, nonce: data.nonce, agent: data.agent ?? "", text: data.text ?? "", linked: true, updated: 1, expires: 60001 };
      }
      return {};
    }
    return { ...snapshot, momentUnread: 1, activities: current ? [current] : [], serverTime: 1 };
  });
  const run = { conversationId: "conv-1", messageId: "msg-1" };
  useIM.setState({ joined: true, momentUnread: 1 });

  // status and agent modes never serialize text even if a title is passed.
  setSharingMode(uid, "status");
  await startAutoStatus(uid, run, "Codex", () => true, "Should not leak");
  assert.equal(calls[0].text, undefined);
  assert.equal(calls[0].agent, "");
  setSharingMode(uid, "off");
  await new Promise(resolve => setTimeout(resolve, 0));

  calls.length = 0;
  setSharingMode(uid, "agent");
  await startAutoStatus(uid, run, "Codex", () => true, "Should not leak");
  assert.equal(calls[0].text, undefined);
  assert.equal(calls[0].agent, "Codex");
  setSharingMode(uid, "off");
  await new Promise(resolve => setTimeout(resolve, 0));

  // title mode persists and sends both agent and title, then updates in-place.
  calls.length = 0;
  setSharingMode(uid, "title");
  assert.equal(storage.get("im.statusSharing." + uid), "title");
  await startAutoStatus(uid, run, "Codex", () => true, "Initial prompt title");
  const nonce = calls[0].nonce;
  assert.deepEqual(calls[0], {
    uid, action: "activity", enable: true, automatic: true, nonce, minutes: 0, agent: "Codex", text: "Initial prompt title"
  });
  assert.equal(useIM.getState().tracked.text, "Initial prompt title");

  await updateAutoStatus(uid, run, "Refined agent title", () => true);
  assert.deepEqual(calls[2], {
    uid, action: "activity", enable: true, automatic: true, update: true, nonce, minutes: 0, text: "Refined agent title"
  });
  assert.equal(useIM.getState().tracked.text, "Refined agent title");
  assert.equal(useIM.getState().activities[0].text, "Refined agent title");

  // No-op when text is unchanged or status is manual or mode switches off.
  const countAfterUpdate = calls.length;
  await updateAutoStatus(uid, run, "Refined agent title", () => true);
  assert.equal(calls.length, countAfterUpdate);

  useIM.setState({ tracked: { ...useIM.getState().tracked, automatic: false } });
  await updateAutoStatus(uid, run, "Should ignore manual", () => true);
  assert.equal(calls.length, countAfterUpdate);

  useIM.setState({ sharing: "agent", tracked: { ...useIM.getState().tracked, automatic: true } });
  await updateAutoStatus(uid, run, "Should ignore non-title mode", () => true);
  assert.equal(calls.length, countAfterUpdate);

  // Legacy relay returning invalid on titled auto-publish falls back once without text.
  calls.length = 0;
  current = undefined;
  rejectTitled = true;
  useIM.setState({ joined: true, momentUnread: 1, sharing: "title", tracked: undefined, activities: [] });
  await startAutoStatus(uid, run, "Codex", () => true, "Title rejected by legacy");
  assert.equal(calls[0].text, "Title rejected by legacy");
  assert.equal(calls[1].text, undefined);
  assert.equal(calls[1].nonce, calls[0].nonce);
  assert.equal(calls[1].agent, "Codex");
  assert.equal(useIM.getState().tracked.titleUnsupported, true);
  assert.equal(useIM.getState().tracked.text, "");
  const countAfterFallback = calls.length;
  await updateAutoStatus(uid, run, "No follow-up update", () => true);
  assert.equal(calls.length, countAfterFallback);
  delete globalThis.localStorage;
});

test("momentLatest resets when omitted and markMomentsSeen is monotonic and scoped per UID", async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value)
  };
  try {
    let response = { ...snapshot, momentUnread: 0, momentLatest: 42 };
    start(async () => response);
    await syncIM();
    assert.equal(useIM.getState().momentLatest, 42);
    assert.equal(useIM.getState().momentSeen, 0);

    markMomentsSeen(uid, 42);
    assert.equal(useIM.getState().momentSeen, 42);
    assert.equal(storage.get("im.momentSeen." + uid), "42");
    markMomentsSeen(uid, 12);
    assert.equal(useIM.getState().momentSeen, 42);

    markMomentsSeen(peer, 7);
    assert.equal(storage.get("im.momentSeen." + peer), "7");
    assert.equal(useIM.getState().momentSeen, 42);

    // Go omitempty omits momentLatest when 0; client must reset to 0.
    response = { ...snapshot, momentUnread: 0 };
    await syncIM();
    assert.equal(useIM.getState().momentLatest, 0);
  } finally {
    delete globalThis.localStorage;
  }
});
