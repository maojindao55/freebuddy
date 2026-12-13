import "./fixtures/electron-stub.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import { PI_BYOK_EXTENSION_SOURCE, ensurePiByokExtension } from "../dist-electron/cli/piRuntime.js";
import { tokenLimit } from "../dist-electron/shared/modelTokenLimits.js";

// Exercise the editor's actual JSX, change handlers, and save builder without
// loading its unrelated stores or requiring a browser/native app session.
const source = ts.createSourceFile(
  "CLIAdaptersTab.tsx",
  fs.readFileSync(new URL("../src/components/Settings/CLIAdaptersTab.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const helperNames = new Set(["parseByokContextWindow", "extractModelArg", "withModelArg"]);
const helpers = source.statements
  .filter(node => ts.isFunctionDeclaration(node) && helperNames.has(node.name?.text))
  .map(node => node.getText(source));
let saveBuilder;
let modelList;
function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "buildOverride") {
    saveBuilder = node.initializer.getText(source);
  }
  if (ts.isJsxElement(node) && node.openingElement.attributes.properties.some(
    attr => ts.isJsxAttribute(attr) && attr.name.getText(source) === "className" &&
      attr.initializer?.getText(source) === '"byok-model-list"'
  )) modelList = node.getText(source);
  ts.forEachChild(node, visit);
}
visit(source);
assert.ok(saveBuilder && modelList, "Pi editor save builder and model list must exist");
const editorScript = new vm.Script(ts.transpileModule(`
  const BYOK_CONTEXT_WINDOW_MIN = 100000;
  const BYOK_CONTEXT_WINDOW_MAX = 1000000;
  ${helpers.join("\n")}
  const save = ${saveBuilder};
  const render = () => (${modelList});
  ({ save, render });
`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText);

function editor(models, overrides = {}) {
  const state = {
    React, Plus: () => null, Trash2: () => null, t: key => key, tokenLimit,
    isPi: true, isCodex: false, isDeepSeek: false, isClaude: false,
    isClone: false, ex: { id: "user-pi", baseAdapter: "pi-acp", enabled: true },
    label: "Pi", binary: "", extraArgs: "", model: "", envText: "", icon: "", skillIds: [],
    codexByokEnabled: true, codexBaseUrl: "https://relay.example.test/v1",
    codexEnvKey: "OPENAI_API_KEY", codexApiKey: "", byokContextWindow: "",
    savedPiByok: {}, selectedProvider: undefined, selectedProviderId: undefined,
    byokModels: models.map(model => ({ ...model })),
    ...overrides
  };
  state.setByokModels = update => { state.byokModels = update(state.byokModels); };
  const { render, save } = editorScript.runInNewContext(state);
  return { state, render, save: () => JSON.parse(JSON.stringify(save())) };
}

function findElements(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => findElements(child, predicate));
  if (!React.isValidElement(node)) return [];
  return [...(predicate(node) ? [node] : []), ...findElements(node.props.children, predicate)];
}
const imageControls = view => findElements(view.render(), node => node.type === "input" && node.props.type === "checkbox");

const extension = new vm.Script(ts.transpileModule(PI_BYOK_EXTENSION_SOURCE, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText + "\nexports.default(pi);");

function registerModels(config, catalog = {}) {
  let provider;
  extension.runInNewContext({
    exports: {},
    require(name) {
      assert.equal(name, "@earendil-works/pi-ai/providers/all");
      return {
        getBuiltinProviders: () => Object.keys(catalog),
        getBuiltinModels: provider => catalog[provider]
      };
    },
    process: { env: { FREEBUDDY_PI_BYOK: JSON.stringify(config) } },
    pi: { registerProvider: (_id, value) => { provider = value; } }
  });
  return JSON.parse(JSON.stringify(provider.models));
}

test("Pi prefers explicit model and provider windows over exact catalog matches and defaults", () => {
  const catalog = {
    a: [{ id: "known", contextWindow: 200000 }],
    b: [{ id: "known", contextWindow: 1000000 }]
  };
  const models = [
    { id: "known", maxTokens: 32768 },
    { id: "custom/known", contextWindow: -1, maxTokens: 0 },
    { id: "other", contextWindow: 1.5, maxTokens: Number.MAX_SAFE_INTEGER + 1 }
  ];
  const limits = (config) => registerModels({ enabled: true, models, ...config }, catalog)
    .map(m => [m.contextWindow, m.maxTokens]);
  assert.deepEqual(limits({ contextWindow: 0 }), [[200000, 32768], [128000, 16384], [128000, 16384]]);
  models[1].contextWindow = 65536;
  assert.deepEqual(limits({ contextWindow: 256000 }), [[256000, 32768], [65536, 16384], [256000, 16384]]);
});

test("direct Pi editor accepts per-model limits and clears overrides independently", () => {
  const view = editor([{ id: "custom" }]);
  const inputs = () => findElements(view.render(), node => node.type === "input" && node.props.type === "number");
  assert.equal(inputs().length, 2);
  inputs()[0].props.onChange({ target: { value: "1048576" } });
  inputs()[1].props.onChange({ target: { value: "32768" } });
  assert.deepEqual(view.save().piByok.models, [
    { id: "custom", contextWindow: 1048576, maxTokens: 32768, supportsVision: false }
  ]);
  inputs()[0].props.onChange({ target: { value: "" } });
  assert.equal(view.save().piByok.models[0].contextWindow, undefined);
  assert.equal(view.save().piByok.models[0].maxTokens, 32768);
  inputs()[1].props.onChange({ target: { value: "-1" } });
  assert.equal(inputs()[1].props["aria-invalid"], true);
});

test("bundled Pi loads the generated extension and reports the resolved limits over RPC", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-pi-limits-"));
  try {
    ensurePiByokExtension(dir);
    const models = [
      { id: "custom", contextWindow: 1048576, maxTokens: 32768 },
      { id: "deepseek-v4-pro" }
    ];
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url)),
      "--mode", "rpc", "--provider", "freebuddy-relay", "--model", "custom",
      "--no-session", "--no-tools", "--no-skills", "--no-themes"
    ], {
      cwd: dir, encoding: "utf8", timeout: 15000,
      input: JSON.stringify({ id: "limits", type: "get_available_models" }) + "\n",
      env: {
        PATH: process.env.PATH, HOME: dir, ELECTRON_RUN_AS_NODE: "1",
        PI_CODING_AGENT_DIR: path.join(dir, "pi-agent"), PI_SKIP_VERSION_CHECK: "1",
        FREEBUDDY_PI_RELAY_KEY: "fixture-only",
        FREEBUDDY_PI_BYOK: JSON.stringify({ enabled: true, models, baseUrl: "https://relay.invalid/v1" })
      }
    });
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    const response = result.stdout.trim().split("\n").map(line => JSON.parse(line)).find(msg => msg.id === "limits");
    assert.equal(response?.success, true, response?.error || result.stderr);
    const relay = response.data.models.filter(m => m.provider === "freebuddy-relay");
    assert.deepEqual(relay.map(m => [m.id, m.contextWindow, m.maxTokens]), [
      ["custom", 1048576, 32768], ["deepseek-v4-pro", 1000000, 16384]
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("direct Pi BYOK exposes per-model image controls and saves enabled and disabled capabilities", () => {
  const view = editor([
    { id: "cline-free/mimo-v2.6-flash" },
    { id: "deepseek/deepseek-v4-flash" }
  ]);
  const controls = imageControls(view);
  assert.equal(controls.length, 2);
  assert.ok(controls.every(control => !control.props.disabled && !control.props.checked));
  controls[0].props.onChange({ target: { checked: true } });
  assert.deepEqual(imageControls(view).map(control => control.props.checked), [true, false]);

  const saved = view.save().piByok;
  assert.equal(saved.providerId, "custom");
  assert.deepEqual(saved.models.map(model => model.supportsVision), [true, false]);
  assert.deepEqual(registerModels(saved).map(model => model.input), [["text", "image"], ["text"]]);

  const reopened = editor(saved.models);
  assert.deepEqual(imageControls(reopened).map(control => control.props.checked), [true, false]);
  imageControls(reopened)[0].props.onChange({ target: { checked: false } });
  assert.deepEqual(registerModels(reopened.save().piByok).map(model => model.input), [["text"], ["text"]]);
});

test("legacy and newly added Pi models remain text-only until images are explicitly enabled", () => {
  const view = editor([{ id: "legacy-model" }]);
  const add = findElements(view.render(), node => node.props.className === "byok-model-add")[0];
  add.props.onClick();
  assert.deepEqual(imageControls(view).map(control => control.props.checked), [false, false]);
  assert.equal(view.save().piByok.models[0].supportsVision, false);
  assert.deepEqual(registerModels({ enabled: true, models: [{ id: "legacy-model" }] })[0].input, ["text"]);
});

test("provider-backed Pi models retain their vision flags and token limits in the saved snapshot", () => {
  const models = [{ id: "vision-model", supportsVision: true, contextWindow: 65536, maxTokens: 8192 }, { id: "text-model", supportsVision: false }];
  const view = editor(models, { selectedProviderId: "provider-test", selectedProvider: { models } });
  assert.ok(imageControls(view).every(control => control.props.disabled));
  assert.deepEqual(imageControls(view).map(control => control.props.checked), [true, false]);
  assert.deepEqual(view.save().piByok.models, models);
});

async function setupPiDb(t) {
  let db;
  try {
    const { default: Database } = await import("better-sqlite3");
    db = new Database(":memory:");
  } catch {
    t.skip("better-sqlite3 native binding unavailable under this Node; run with scripts/run-electron-node-test.mjs");
    return;
  }
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const store = await import("../dist-electron/cli/store.js");
  setDbForTest(db);
  t.after(() => { setDbForTest(null); db.close(); });
  migrate(db);
  return { db, store };
}

test("direct Pi BYOK limits and vision flags survive database save, reload, and registration", async t => {
  const fixture = await setupPiDb(t);
  if (!fixture) return;
  const { db, store } = fixture;
  const view = editor([
    { id: "vision-model", supportsVision: true, contextWindow: 65536, maxTokens: 8192 },
    { id: "text-model", supportsVision: false, contextWindow: 1048576, maxTokens: 32768 },
    { id: "inherit" }
  ], { byokContextWindow: "2097152" });
  store.upsertOverride(view.save());
  const saved = store.listOverrides().find(item => item.id === "user-pi").piByok;
  assert.deepEqual(saved.models, view.save().piByok.models);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM providers").get().count, 0);
  const env = store.resolvePiByokEnv("cli-user-pi", "pi-acp");
  const config = JSON.parse(env.FREEBUDDY_PI_BYOK);
  const registered = registerModels(config);
  assert.deepEqual(registered.map(model => model.input), [["text", "image"], ["text"], ["text"]]);
  assert.deepEqual(registered.map(m => [m.contextWindow, m.maxTokens]), [
    [65536, 8192], [1048576, 32768], [2097152, 16384]
  ]);
});

test("Pi uses current provider limits over stale snapshots and detects changes to either limit", async t => {
  const fixture = await setupPiDb(t);
  if (!fixture) return;
  const { store } = fixture;
  const { upsertProvider } = await import("../dist-electron/cli/providers.js");
  const provider = upsertProvider({
    name: "Relay", protocol: "openai-chat", baseUrl: "https://relay.invalid/v1",
    contextWindow: 256000,
    models: [
      { id: "doubao-2.1-pro", maxTokens: 32768 },
      { id: "wide", contextWindow: 1048576, maxTokens: 65536 },
      { id: "invalid", contextWindow: -1, maxTokens: 0 },
      { id: "off", enabled: false }
    ]
  });
  store.upsertOverride({
    id: "pi-acp", piByok: { enabled: true, providerId: provider.id, models: [{ id: "stale" }] }
  });
  const signature = () => store.cliByokModelSignature("cli-pi-acp", "pi-acp");
  const registered = () => registerModels(JSON.parse(store.resolvePiByokEnv("cli-pi-acp", "pi-acp").FREEBUDDY_PI_BYOK));
  assert.deepEqual(registered().map(m => [m.id, m.contextWindow, m.maxTokens]), [
    ["doubao-2.1-pro", 256000, 32768], ["wide", 1048576, 65536], ["invalid", 256000, 16384]
  ]);
  const before = signature();
  const updated = upsertProvider({ ...provider, contextWindow: 65536 });
  assert.notEqual(signature(), before);
  const afterWindow = signature();
  updated.models[0].maxTokens = 4096;
  upsertProvider(updated);
  assert.notEqual(signature(), afterWindow);
  const first = registered()[0];
  assert.deepEqual([first.contextWindow, first.maxTokens], [65536, 4096]);
});

test("provider-backed Pi BYOK preserves selected protocol and switches endpoint cleanly", () => {
  const models = [{ id: "claude-sonnet-4-5", supportsVision: true }];
  const dualProvider = {
    id: "provider-dual",
    protocol: "openai-chat",
    protocols: ["openai-chat", "openai-responses", "anthropic"],
    baseUrl: "https://relay.example.test/v1",
    anthropicBaseUrl: "https://relay.example.test/claude",
    envKey: "OPENAI_API_KEY",
    models
  };
  const viewAnthropic = editor(models, {
    selectedProviderId: dualProvider.id,
    selectedProvider: dualProvider,
    piProtocol: "anthropic"
  });
  const savedAnthropic = viewAnthropic.save().piByok;
  assert.equal(savedAnthropic.protocol, "anthropic");
  assert.equal(savedAnthropic.envKey, "ANTHROPIC_API_KEY");

  const viewResponses = editor(models, {
    selectedProviderId: dualProvider.id,
    selectedProvider: dualProvider,
    piProtocol: "openai-responses"
  });
  const savedResponses = viewResponses.save().piByok;
  assert.equal(savedResponses.protocol, "openai-responses");
  assert.equal(savedResponses.envKey, "OPENAI_API_KEY");
});

test("resolvePiByokEnv keeps custom relay keys out of OPENAI_API_KEY and ANTHROPIC_API_KEY while forwarding official API keys", async (t) => {
  const fixture = await setupPiDb(t);
  if (!fixture) return;
  const { store } = fixture;
  const providers = await import("../dist-electron/cli/providers.js");

  const customOpenAi = providers.upsertProvider({
    name: "Custom OpenAI Relay",
    protocol: "openai-chat",
    protocols: ["openai-chat"],
    baseUrl: "https://relay.example.test/v1",
    envKey: "OPENAI_API_KEY",
    apiKey: "sk-custom-openai",
    models: [{ id: "gpt-4.1" }]
  });
  store.upsertOverride({
    id: "pi-custom-openai",
    baseAdapter: "pi-acp",
    label: "Pi Custom OpenAI",
    piByok: { enabled: true, providerId: customOpenAi.id, protocol: "openai-chat" }
  });
  const customOpenAiEnv = store.resolvePiByokEnv("cli-pi-custom-openai", "pi-acp");
  assert.equal(customOpenAiEnv?.FREEBUDDY_PI_RELAY_KEY, "sk-custom-openai");
  assert.equal(customOpenAiEnv?.OPENAI_API_KEY, undefined);

  const customAnthropic = providers.upsertProvider({
    name: "Custom Anthropic Relay",
    protocol: "anthropic",
    protocols: ["anthropic"],
    anthropicBaseUrl: "https://relay.example.test/claude/v1",
    envKey: "ANTHROPIC_API_KEY",
    apiKey: "sk-custom-anthropic",
    models: [{ id: "claude-sonnet-4-5" }]
  });
  store.upsertOverride({
    id: "pi-custom-anthropic",
    baseAdapter: "pi-acp",
    label: "Pi Custom Anthropic",
    piByok: { enabled: true, providerId: customAnthropic.id, protocol: "anthropic" }
  });
  const customAnthropicEnv = store.resolvePiByokEnv("cli-pi-custom-anthropic", "pi-acp");
  assert.equal(customAnthropicEnv?.FREEBUDDY_PI_RELAY_KEY, "sk-custom-anthropic");
  assert.equal(customAnthropicEnv?.ANTHROPIC_API_KEY, undefined);
  assert.equal(JSON.parse(customAnthropicEnv?.FREEBUDDY_PI_BYOK ?? "{}").baseUrl, "https://relay.example.test/claude");

  const officialOpenAi = providers.upsertProvider({
    name: "Official OpenAI",
    protocol: "openai-chat",
    protocols: ["openai-chat"],
    baseUrl: "https://api.openai.com/v1",
    envKey: "OPENAI_API_KEY",
    apiKey: "sk-official-openai",
    models: [{ id: "gpt-4.1" }]
  });
  store.upsertOverride({
    id: "pi-official-openai",
    baseAdapter: "pi-acp",
    label: "Pi Official OpenAI",
    piByok: { enabled: true, providerId: officialOpenAi.id, protocol: "openai-chat" }
  });
  const officialOpenAiEnv = store.resolvePiByokEnv("cli-pi-official-openai", "pi-acp");
  assert.equal(officialOpenAiEnv?.FREEBUDDY_PI_RELAY_KEY, "sk-official-openai");
  assert.equal(officialOpenAiEnv?.OPENAI_API_KEY, "sk-official-openai");
});
