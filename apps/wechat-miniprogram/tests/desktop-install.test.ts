import assert from "node:assert/strict";
import { afterEach, before, test } from "node:test";
import { resetPageRuntime, setPageRuntime } from "../miniprogram/platform/pageRuntime";
import { createRecordingPageRuntime } from "./helpers/fakePageRuntime";

interface GuideDefinition {
  data: { visible: boolean; copyState: string; websiteHost: string; downloadUrl: string };
  methods: {
    open(): void;
    close(): void;
    copyLink(): Promise<void>;
    connect(): void;
  };
}

let definition: GuideDefinition;

before(async () => {
  const host = globalThis as unknown as { Component?: (options: GuideDefinition) => void };
  const previous = host.Component;
  host.Component = (options) => { definition = options; };
  try {
    await import("../miniprogram/components/desktop-install/desktop-install");
  } finally {
    if (previous) host.Component = previous;
    else delete host.Component;
  }
});

afterEach(resetPageRuntime);

function createGuide() {
  const events: string[] = [];
  const data = { ...definition.data, disabled: false };
  return {
    data,
    events,
    ...definition.methods,
    setData(patch: Partial<typeof data>) { Object.assign(data, patch); },
    triggerEvent(name: string) { events.push(name); }
  };
}

test("the guide shows the official domain and only copies its download section link on request", async () => {
  const runtime = createRecordingPageRuntime();
  setPageRuntime(runtime);
  const guide = createGuide();
  guide.open();
  assert.equal(guide.data.websiteHost, "freebuddy.si");
  assert.deepEqual(runtime.copiedTexts, []);
  await guide.copyLink();
  assert.deepEqual(runtime.copiedTexts, ["https://freebuddy.si/#download"]);
  assert.equal(guide.data.copyState, "copied");
  assert.equal(guide.data.visible, true);
  guide.close();
  assert.deepEqual(guide.events, []);
  guide.open();
  assert.equal(guide.data.copyState, "idle");
  guide.data.disabled = true;
  guide.connect();
  assert.equal(guide.data.visible, true);
  assert.deepEqual(guide.events, []);
  guide.data.disabled = false;
  guide.connect();
  assert.equal(guide.data.visible, false);
  assert.deepEqual(guide.events, ["connect"]);
});

test("clipboard failure offers a manual copy and can be retried", async () => {
  const guide = createGuide();
  guide.open();
  setPageRuntime({ ...createRecordingPageRuntime(), copyText: async () => false });
  await guide.copyLink();
  assert.equal(guide.data.copyState, "failed");
  setPageRuntime(createRecordingPageRuntime());
  await guide.copyLink();
  assert.equal(guide.data.copyState, "copied");
});

test("the guide ignores repeat taps and late clipboard results after reopening", async () => {
  let finish!: (copied: boolean) => void;
  const pending = new Promise<boolean>((resolve) => { finish = resolve; });
  let calls = 0;
  setPageRuntime({ ...createRecordingPageRuntime(), copyText: () => { calls++; return pending; } });
  const guide = createGuide();
  guide.open();
  const first = guide.copyLink();
  const second = guide.copyLink();
  assert.equal(calls, 1);
  guide.close();
  guide.open();
  finish(true);
  await Promise.all([first, second]);
  assert.equal(guide.data.copyState, "idle");
});
