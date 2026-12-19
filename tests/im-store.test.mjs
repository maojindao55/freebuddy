import assert from "node:assert/strict";
import test from "node:test";
import { buildSync } from "esbuild";

const bundle = buildSync({
  entryPoints: ["src/store/imStore.ts"], bundle: true, write: false, format: "esm",
  platform: "browser", define: { "process.env.NODE_ENV": '"production"' }
});
const { useIM, syncIM, saveIMDraft, imCall } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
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
