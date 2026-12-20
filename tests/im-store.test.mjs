import assert from "node:assert/strict";
import test from "node:test";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/store/imStore.ts"], bundle: true, write: false, format: "esm",
  platform: "browser", define: { "process.env.NODE_ENV": '"production"' }
});
const { useIM, syncIM, saveIMDraft, imCall, publishActivity, endActivity } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const uid = "123456789ABC";
const peer = "ABC123456789";
const initial = useIM.getInitialState();
const snapshot = { joined: true, people: {}, messages: [], rooms: [], directory: [], blocked: [], more: false };
const post = id => ({ id, text: String(id), sender: peer });
function start(im) {
  useIM.setState({ ...initial, active: true, uid });
  globalThis.window = { freebuddy: { account: { im } } };
}

test("delayed lobby responses never overwrite a DM or a different account", async () => {
  let resolve;
  start(async (_action, payload) => payload.room === "lobby" ? new Promise(done => { resolve = done; })
    : { ...snapshot, messages: [post(3)] });
  const pending = syncIM();
  useIM.setState({room:peer});
  await syncIM();
  resolve({ ...snapshot, messages: [post(1)] });
  await pending;
  assert.deepEqual(useIM.getState().messages, [post(3)]);
  const action = imCall(uid, "sync", {room:"lobby"});
  useIM.setState({ ...initial, uid: peer });
  resolve(snapshot);
  await assert.rejects(action, /unauthorized/);
  saveIMDraft(uid, peer, "previous account");
  assert.deepEqual(useIM.getState().drafts, {});
});

test("history, incremental fetch, avatar reuse and offline recovery", async () => {
  const requests = [];
  let response = { ...snapshot, messages: [post(2)], more:true, people:{[peer]:{uid:peer, version:"1",avatar:"photo"}} };
  start(async (action, data) => { requests.push({ action, ...data }); return response; });
  await syncIM();
  response = { ...snapshot, messages: [post(3)], people:{[peer]:{uid:peer,version:"1"}} };
  await syncIM();
  assert.equal(requests.at(-1).after, 2);
  assert.deepEqual(requests.at(-1).avatars, { [peer]: "1" });
  assert.equal(useIM.getState().people[peer].avatar, "photo");
  assert.equal(useIM.getState().more, true);
  response = { ...snapshot, messages: [post(1)], people:{[peer]:{uid:peer,version:"2"}} };
  await syncIM("older");
  assert.equal(requests.at(-1).before, 2);
  assert.equal(useIM.getState().people[peer].avatar, undefined);
  response = {error:"unavailable"};
  await syncIM();
  assert.equal(useIM.getState().error, "im.unavailable");
  assert.deepEqual(useIM.getState().messages.map(m => m.id), [1,2,3]);
  response = { ...snapshot, messages: [post(4)] };
  await syncIM();
  assert.equal(requests.at(-1).after, 3);
  assert.equal(useIM.getState().error, "");
  assert.deepEqual(useIM.getState().messages.map(m => m.id), [1,2,3,4]);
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
  next = snapshot;
  await syncIM();
  assert.equal(pulse, undefined);
  assert.equal(useIM.getState().activityEnabled, false);
  assert.deepEqual(useIM.getState().activities, []);
});

test("the board requests live stats only while open and associates watched rows with their response", async () => {
  const requests = [];
  const lobby = { ...snapshot, activities: [], serverTime: 1000, activityTotal: 128 };
  const stats = [{agent: "Codex", count: 128}];
  start(async (_action, data) => {
    requests.push(data);
    return data.activityStats ? { ...lobby, activityAgents: stats } : lobby;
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
