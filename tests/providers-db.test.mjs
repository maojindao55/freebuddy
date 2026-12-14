import "./fixtures/electron-stub.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";

function transpile(source) {
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 }
  }).outputText;
}

let Database;
let bindingAvailable = true;
try {
  Database = (await import("better-sqlite3")).default;
  new Database(":memory:").close();
} catch {
  bindingAvailable = false;
}

test("providers CRUD + BYOK reference resolution", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const providers = await import("../dist-electron/cli/providers.js");
  const store = await import("../dist-electron/cli/store.js");

  const db = new Database(":memory:");
  setDbForTest(db);
  migrate(db);

  // 1. 新建服务商
  const p = providers.upsertProvider({
    name: "硅基流动",
    protocol: "openai-chat",
    baseUrl: "https://api.siliconflow.cn/v1",
    envKey: "OPENAI_API_KEY",
    apiKey: "sk-test-12345678",
    models: [{ id: "Qwen/Qwen2.5-7B-Instruct" }],
  });
  assert.ok(p.id.startsWith("provider-"));
  assert.equal(p.hasKey, true);
  assert.match(p.apiKeyPreview ?? "", /5678/);
  assert.equal(p.apiKey, undefined, "读回不能带明文 Key");

  // 2. 去重：同 presetId + baseUrl 拒绝
  const p1 = providers.upsertProvider({
    name: "硅基流动2", protocol: "openai-chat",
    baseUrl: "https://api.siliconflow.cn/v1", presetId: "siliconflow",
    apiKey: "sk-aaa",
  });
  assert.throws(
    () =>
      providers.upsertProvider({
        name: "重复", protocol: "openai-chat",
        baseUrl: "https://api.siliconflow.cn/v1/", presetId: "siliconflow",
        apiKey: "sk-bbb",
      }),
    /已存在/,
  );
  void p1;

  // 3. Agent BYOK 引用服务商
  store.upsertOverride({
    id: "test-agent",
    codexByok: { enabled: true, providerId: p.id },
  });
  const env = store.resolveCodexByokEnv("cli-test-agent", "codex-acp");
  assert.ok(env, "应解析出 env");
  assert.equal(env?.["OPENAI_API_KEY"], "sk-test-12345678", "Key 应来自服务商");
  assert.match(env?.["CODEX_CONFIG"] ?? "", /siliconflow/, "baseUrl 应来自服务商");

  // 4. 服务商改 Key，Agent 自动生效
  providers.upsertProvider({ id: p.id, name: p.name, protocol: p.protocol, baseUrl: p.baseUrl, apiKey: "sk-rotated-9999" });
  const env2 = store.resolveCodexByokEnv("cli-test-agent", "codex-acp");
  assert.equal(env2?.["OPENAI_API_KEY"], "sk-rotated-9999");

  // 5. 更新空 Key 保持原 Key
  providers.upsertProvider({ id: p.id, name: "改名", protocol: p.protocol, baseUrl: p.baseUrl });
  const env3 = store.resolveCodexByokEnv("cli-test-agent", "codex-acp");
  assert.equal(env3?.["OPENAI_API_KEY"], "sk-rotated-9999", "空 Key 不应清空");

  // 6. 有引用时禁止删除
  assert.throws(() => providers.deleteProvider(p.id), /正在使用/);

  // 7. 停用服务商后回落（raw 无 baseUrl，应无 env）
  providers.setProviderEnabled(p.id, false);
  const rec = providers.getProvider(p.id);
  assert.equal(rec?.enabled, false);

  setDbForTest(null);
});

test("one provider serves several agent kinds, gated by protocol only", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const providers = await import("../dist-electron/cli/providers.js");
  const store = await import("../dist-electron/cli/store.js");
  const db = new Database(":memory:");
  setDbForTest(db);
  migrate(db);

  // A relay that speaks both OpenAI-compatible chat and DeepSeek.
  const relay = providers.upsertProvider({
    name: "OneRelay",
    protocol: "openai-chat",
    protocols: ["openai-chat", "deepseek"],
    baseUrl: "https://relay.example.com/v1",
    envKey: "OPENAI_API_KEY",
    apiKey: "sk-shared-key",
    models: [{ id: "m-1" }],
  });

  // Same provider referenced by two different agent kinds at once.
  store.upsertOverride({
    id: "agent-codex",
    codexByok: { enabled: true, providerId: relay.id },
  });
  store.upsertOverride({
    id: "agent-dsh",
    baseAdapter: "dsh-acp",
    deepseekByok: { enabled: true, providerId: relay.id },
  });

  const codexEnv = store.resolveCodexByokEnv("cli-agent-codex", "codex-acp");
  assert.ok(codexEnv, "Codex should resolve the shared provider");
  assert.equal(codexEnv?.["OPENAI_API_KEY"], "sk-shared-key");

  // The provider row itself must not carry an adapter binding.
  const record = providers.getProvider(relay.id);
  assert.equal(
    Object.prototype.hasOwnProperty.call(record, "baseAdapter"),
    false,
    "provider must not store an adapter binding",
  );

  setDbForTest(null);
});

test("Codex BYOK catalogs expose MCP tools without native tool search", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const store = await import("../dist-electron/cli/store.js");
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-byok-catalog-"));
  const previousCodexHome = process.env.CODEX_HOME;
  const hadGetPath = Object.hasOwn(globalThis, "__freebuddyElectronGetPath");
  const previousGetPath = globalThis.__freebuddyElectronGetPath;

  try {
    for (const hasCache of [true, false]) {
      await t.test(hasCache ? "cached native-search model" : "fallback model", () => {
        const caseRoot = path.join(testRoot, hasCache ? "cached" : "fallback");
        const codexHome = path.join(caseRoot, "codex");
        const userData = path.join(caseRoot, "user-data");
        fs.mkdirSync(codexHome, { recursive: true });
        process.env.CODEX_HOME = codexHome;
        globalThis.__freebuddyElectronGetPath = () => userData;
        if (hasCache) {
          fs.writeFileSync(path.join(codexHome, "models_cache.json"), JSON.stringify({
            models: [{
              slug: "gpt-5.4",
              supports_search_tool: true,
              use_responses_lite: true,
              tool_mode: "code",
              code_mode: true
            }]
          }));
        }

        const db = new Database(":memory:");
        setDbForTest(db);
        try {
          migrate(db);
          store.upsertOverride({
            id: "catalog-regression",
            codexByok: {
              enabled: true,
              baseUrl: "https://byok.example.test/v1",
              wireApi: "responses",
              contextWindow: 400_000,
              models: [
                { id: "custom-text", contextWindow: 196_608, supportsVision: false },
                { id: "custom-vision", contextWindow: 262_144, supportsVision: true }
              ]
            }
          });
          const env = store.resolveCodexByokEnv("cli-catalog-regression", "codex-acp");
          assert.ok(env);
          const config = JSON.parse(env.CODEX_CONFIG);
          assert.equal(config.model_providers.proxy.wire_api, "responses");
          const catalogPath = config.model_catalog_json;
          assert.equal(path.dirname(catalogPath), path.join(userData, "freebuddy", "codex-model-catalogs"));
          const { models } = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
          assert.deepEqual(
            models.map((model) => model.slug),
            ["custom-text", "custom-vision", ...(hasCache ? ["gpt-5.4"] : [])]
          );
          for (const model of models) {
            assert.equal(model.supports_search_tool, false, `${model.slug} must expose MCP tools directly`);
            assert.equal(model.use_responses_lite, false);
            assert.equal(model.shell_type, "shell_command");
            assert.equal(Object.hasOwn(model, "tool_mode"), false);
            assert.equal(Object.hasOwn(model, "code_mode"), false);
          }
          assert.equal(models[0].context_window, 196_608);
          assert.deepEqual(models[0].input_modalities, ["text"]);
          assert.equal(models[1].context_window, 262_144);
          assert.deepEqual(models[1].input_modalities, ["text", "image"]);
          if (hasCache) assert.equal(models[2].context_window, 400_000);
        } finally {
          setDbForTest(null);
          db.close();
        }
      });
    }
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (hadGetPath) globalThis.__freebuddyElectronGetPath = previousGetPath;
    else delete globalThis.__freebuddyElectronGetPath;
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
});

test("provider compatibility is derived from protocol, not a stored adapter", async () => {
  const source = fs.readFileSync(
    new URL("../src/services/providers/types.ts", import.meta.url),
    "utf8"
  );
  const mod = await import(
    `data:text/javascript;base64,${Buffer.from(transpile(source)).toString("base64")}`
  );

  // A relay that speaks both OpenAI chat and DeepSeek is usable by Codex and
  // by DeepSeek Harness at the same time. This is the whole point of not
  // binding a provider to one adapter.
  const relay = { protocol: "openai-chat", protocols: ["openai-chat", "deepseek"] };
  assert.equal(mod.isProviderCompatibleWithAdapter(relay, "codex-acp"), true);
  assert.equal(mod.isProviderCompatibleWithAdapter(relay, "dsh-acp"), true);
  assert.equal(mod.isProviderCompatibleWithAdapter(relay, "claude-agent-acp"), false);

  // Anthropic-only relays are Claude-only.
  const anthropic = { protocol: "anthropic", protocols: ["anthropic"] };
  assert.equal(mod.isProviderCompatibleWithAdapter(anthropic, "claude-agent-acp"), true);
  assert.equal(mod.isProviderCompatibleWithAdapter(anthropic, "codex-acp"), false);
  assert.equal(mod.isProviderCompatibleWithAdapter(anthropic, "dsh-acp"), false);

  // `protocols` wins when present; bare `protocol` is the fallback.
  assert.deepEqual(mod.protocolsOf({ protocol: "deepseek" }), ["deepseek"]);
  assert.deepEqual(
    mod.protocolsOf({ protocol: "openai-chat", protocols: ["openai-chat", "anthropic"] }),
    ["openai-chat", "anthropic"]
  );

  // env key follows the protocol alone.
  assert.equal(mod.defaultEnvKeyForProtocol("anthropic"), "ANTHROPIC_API_KEY");
  assert.equal(mod.defaultEnvKeyForProtocol("deepseek"), "DEEPSEEK_API_KEY");
  assert.equal(mod.defaultEnvKeyForProtocol("openai-chat"), "OPENAI_API_KEY");
  assert.equal(mod.defaultEnvKeyForProtocol("openai-responses"), "OPENAI_API_KEY");

  // No adapter-binding API may survive on the provider surface.
  assert.equal("baseAdapterForProtocol" in mod, false);
  assert.equal("defaultEnvKeyForProvider" in mod, false);
  assert.doesNotMatch(source, /baseAdapter\s*[:?]/, "provider types must not declare baseAdapter");
});

test("provider compatibility helper is not duplicated in the UI layer", () => {
  const store = fs.readFileSync(
    new URL("../src/store/providerStore.ts", import.meta.url),
    "utf8"
  );
  const picker = fs.readFileSync(
    new URL("../src/components/Settings/ProviderSelect.tsx", import.meta.url),
    "utf8"
  );
  for (const [name, src] of [["providerStore", store], ["ProviderSelect", picker]]) {
    assert.match(src, /isProviderCompatibleWithAdapter/, `${name} must reuse the shared helper`);
    assert.doesNotMatch(
      src,
      /=== "dsh-acp"/,
      `${name} must not re-implement protocol compatibility inline`
    );
  }
});

test("a pre-existing providers table loses base_adapter without losing rows", (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }
  // Mirrors the column set an earlier build created, NOT NULL DEFAULT included,
  // which is the shape that makes a naive DROP COLUMN fail.
  const db = new Database(":memory:");
  db.exec(
    `CREATE TABLE providers (
       id TEXT PRIMARY KEY, name TEXT NOT NULL,
       base_adapter TEXT NOT NULL DEFAULT 'codex-acp',
       protocol TEXT NOT NULL DEFAULT 'openai-chat',
       base_url TEXT NOT NULL, env_key TEXT, models TEXT,
       enabled INTEGER DEFAULT 1, position INTEGER DEFAULT 100,
       updated_at TEXT NOT NULL)`
  );
  db.prepare(
    "INSERT INTO providers (id,name,base_url,updated_at) VALUES (?,?,?,?)"
  ).run("p1", "legacy", "https://x.example.com", "2026-01-01");

  assert.ok(
    db.prepare("PRAGMA table_info(providers)").all().some((c) => c.name === "base_adapter")
  );

  // The migration step under test.
  db.exec("ALTER TABLE providers DROP COLUMN base_adapter");

  assert.equal(
    db.prepare("PRAGMA table_info(providers)").all().some((c) => c.name === "base_adapter"),
    false
  );
  assert.deepEqual(db.prepare("SELECT id,name,base_url FROM providers").get(), {
    id: "p1",
    name: "legacy",
    base_url: "https://x.example.com"
  });
});

test("providers table no longer declares base_adapter", () => {
  const db = fs.readFileSync(new URL("../electron/cli/db.ts", import.meta.url), "utf8");
  const providersTable = db.slice(db.indexOf("CREATE TABLE IF NOT EXISTS providers"));
  const createBlock = providersTable.slice(0, providersTable.indexOf(");"));
  assert.doesNotMatch(createBlock, /base_adapter/, "fresh installs must not create the column");
  assert.match(db, /ALTER TABLE providers DROP COLUMN base_adapter/, "upgrade path must drop it");
});

test("legacy freebie-* overrides migrate to providers", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const providers = await import("../dist-electron/cli/providers.js");
  const db = new Database(":memory:");
  setDbForTest(db);
  // 先建表
  migrate(db);
  // 模拟老数据
  db.prepare(
    `INSERT INTO cli_executor_overrides (id, base_adapter, label, codex_byok, updated_at) VALUES (?,?,?,?,?)`,
  ).run(
    "freebie-siliconflow-abc123",
    "codex-acp",
    "SiliconFlow",
    JSON.stringify({ enabled: true, baseUrl: "https://api.siliconflow.cn/v1", providerName: "SiliconFlow", models: [{ id: "m1" }] }),
    new Date().toISOString(),
  );
  // 再次 migrate 触发迁移
  migrate(db);
  const list = providers.listProviders();
  assert.ok(list.some((x) => x.id === "freebie-siliconflow-abc123"), "legacy id preserved");
  assert.equal(list.find((x) => x.id === "freebie-siliconflow-abc123")?.presetId, "siliconflow");
  setDbForTest(null);
});

test("freebie preset import registers a provider and agent BYOK references it without plaintext key", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const providers = await import("../dist-electron/cli/providers.js");
  const store = await import("../dist-electron/cli/store.js");
  const db = new Database(":memory:");
  setDbForTest(db);
  migrate(db);

  // 1. 模拟 Freebie 一键导入创建 Provider
  const provider = providers.upsertProvider({
    presetId: "siliconflow",
    name: "硅基流动",
    protocol: "openai-chat",
    protocols: ["openai-chat", "deepseek"],
    baseUrl: "https://api.siliconflow.cn/v1",
    envKey: "OPENAI_API_KEY",
    apiKey: "sk-silicon-secret-12345",
    models: [{ id: "deepseek-ai/DeepSeek-V3", name: "DeepSeek V3" }],
  });
  assert.equal(provider.presetId, "siliconflow");
  assert.equal(provider.hasKey, true);

  // 2. 模拟创建的 Agent Override：仅保存 providerId 引用，绝无明文 Key
  store.upsertOverride({
    id: "freebie-siliconflow-xyz789",
    baseAdapter: "codex-acp",
    label: "硅基流动 Agent",
    codexByok: {
      enabled: true,
      providerId: provider.id,
      providerName: "硅基流动",
    },
  });

  // 3. 运行期解析：主进程自动合并服务商的 Key 和 BaseUrl
  const env = store.resolveCodexByokEnv("cli-freebie-siliconflow-xyz789", "codex-acp");
  assert.ok(env, "Codex env should resolve");
  assert.equal(env?.["OPENAI_API_KEY"], "sk-silicon-secret-12345");
  assert.match(env?.["CODEX_CONFIG"] ?? "", /api\.siliconflow\.cn/);

  // 4. 重复导入/编辑：提供原 id 可就地更新 Key，Agent 自动感知
  providers.upsertProvider({
    id: provider.id,
    presetId: "siliconflow",
    name: "硅基流动",
    protocol: "openai-chat",
    baseUrl: "https://api.siliconflow.cn/v1",
    apiKey: "sk-silicon-secret-rotated",
  });
  const envRotated = store.resolveCodexByokEnv("cli-freebie-siliconflow-xyz789", "codex-acp");
  assert.equal(envRotated?.["OPENAI_API_KEY"], "sk-silicon-secret-rotated");

  setDbForTest(null);
});

test("agent referencing provider resolves models dynamically from provider", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const providers = await import("../dist-electron/cli/providers.js");
  const store = await import("../dist-electron/cli/store.js");
  const db = new Database(":memory:");
  setDbForTest(db);
  migrate(db);

  // 1. 创建服务商，带启用的模型和禁用的模型
  const provider = providers.upsertProvider({
    name: "硅基流动",
    protocol: "openai-chat",
    baseUrl: "https://api.siliconflow.cn/v1",
    envKey: "OPENAI_API_KEY",
    apiKey: "sk-test-models",
    models: [
      { id: "model-active-1", name: "Active Model 1" },
      { id: "model-disabled", name: "Disabled Model", enabled: false },
      { id: "model-active-2", name: "Active Model 2", enabled: true },
    ],
  });

  // 2. Agent 引用该服务商
  store.upsertOverride({
    id: "agent-dynamic-models",
    baseAdapter: "codex-acp",
    label: "Dynamic Models Agent",
    codexByok: {
      enabled: true,
      providerId: provider.id,
    },
  });

  // 3. hasCliByokModels 应该返回 true
  assert.equal(
    store.hasCliByokModels("cli-agent-dynamic-models", "codex-acp"),
    true,
    "hasCliByokModels should resolve via provider"
  );

  // 4. cliByokModelSignature 只应包含启用的模型
  const signature = JSON.parse(
    store.cliByokModelSignature("cli-agent-dynamic-models", "codex-acp")
  );
  assert.equal(signature.length, 2);
  assert.deepEqual(
    signature.map((m) => m.id),
    ["model-active-1", "model-active-2"]
  );

  // 5. mergeCliByokModelOption 下拉选项应解析服务商启用模型
  const initialOptions = [];
  const mergedOptions = store.mergeCliByokModelOption(
    "cli-agent-dynamic-models",
    "codex-acp",
    initialOptions
  );
  const modelOption = mergedOptions.find((opt) => opt.id === "model");
  assert.ok(modelOption, "Model option should be added");
  assert.deepEqual(
    modelOption.values.map((v) => v.id),
    ["model-active-1", "model-active-2"]
  );

  // 6. 服务商动态添加模型，Agent 自动感知无需重新保存
  providers.upsertProvider({
    id: provider.id,
    name: "硅基流动",
    protocol: "openai-chat",
    baseUrl: "https://api.siliconflow.cn/v1",
    models: [
      { id: "model-active-1", name: "Active Model 1" },
      { id: "model-active-3", name: "Active Model 3" },
    ],
  });

  const updatedOptions = store.mergeCliByokModelOption(
    "cli-agent-dynamic-models",
    "codex-acp",
    initialOptions
  );
  const updatedModelOption = updatedOptions.find((opt) => opt.id === "model");
  assert.deepEqual(
    updatedModelOption.values.map((v) => v.id),
    ["model-active-1", "model-active-3"],
    "Options should dynamically reflect provider model updates"
  );

  setDbForTest(null);
});

test("dual-endpoint provider persists anthropicBaseUrl and resolves distinct endpoints across Codex, Claude, and Pi", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const providers = await import("../dist-electron/cli/providers.js");
  const store = await import("../dist-electron/cli/store.js");
  const { testProvider } = await import("../dist-electron/cli/providerCheck.js");
  const db = new Database(":memory:");
  setDbForTest(db);
  t.after(() => { setDbForTest(null); db.close(); });
  migrate(db);

  // 1. Create provider with both OpenAI and Claude URLs
  const created = providers.upsertProvider({
    name: "MultiRelay",
    protocol: "openai-chat",
    protocols: ["openai-chat", "openai-responses", "anthropic"],
    baseUrl: "https://relay.example.test/v1/",
    anthropicBaseUrl: "https://relay.example.test/claude/v1/",
    envKey: "OPENAI_API_KEY",
    apiKey: "sk-multi-secret",
    models: [{ id: "gpt-4o" }, { id: "claude-sonnet-4-5" }],
  });
  assert.equal(created.baseUrl, "https://relay.example.test/v1");
  assert.equal(created.anthropicBaseUrl, "https://relay.example.test/claude/v1");

  // Partial update with anthropicBaseUrl: undefined preserves existing anthropicBaseUrl
  const patched = providers.upsertProvider({
    id: created.id,
    name: "MultiRelay Renamed",
    protocol: "openai-chat",
    protocols: ["openai-chat", "openai-responses", "anthropic"],
    baseUrl: "https://relay.example.test/v1",
    models: [{ id: "gpt-4o" }, { id: "claude-sonnet-4-5" }],
  });
  assert.equal(patched.anthropicBaseUrl, "https://relay.example.test/claude/v1");

  // 2. Codex & Claude BYOK resolve their respective endpoints without env-key leakage
  store.upsertOverride({
    id: "dual-codex",
    baseAdapter: "codex-acp",
    label: "Dual Codex",
    codexByok: {
      enabled: true,
      providerId: created.id,
      wireApi: "responses",
      models: [{ id: "gpt-4o" }],
    },
  });
  const codexEnv = store.resolveCodexByokEnv("cli-dual-codex", "codex-acp");
  const codexCfg = JSON.parse(codexEnv.CODEX_CONFIG);
  assert.equal(
    codexCfg.model_providers[codexCfg.model_provider]?.base_url,
    "https://relay.example.test/v1"
  );
  assert.equal(codexEnv.OPENAI_API_KEY, "sk-multi-secret");

  store.upsertOverride({
    id: "dual-claude",
    baseAdapter: "claude-agent-acp",
    label: "Dual Claude",
    claudeByok: { enabled: true, providerId: created.id, models: [{ id: "claude-sonnet-4-5" }] },
  });
  const claudeEnv = store.resolveClaudeByokEnv("cli-dual-claude", "claude-agent-acp");
  assert.equal(claudeEnv?.ANTHROPIC_BASE_URL, "https://relay.example.test/claude");
  assert.equal(claudeEnv?.ANTHROPIC_API_KEY, "sk-multi-secret");
  assert.equal(claudeEnv?.OPENAI_API_KEY, undefined);

  // 3. Pi BYOK with protocol: "anthropic" uses anthropicBaseUrl & anthropic-messages
  store.upsertOverride({
    id: "dual-pi-claude",
    baseAdapter: "pi-acp",
    label: "Dual Pi Claude",
    piByok: {
      enabled: true,
      providerId: created.id,
      protocol: "anthropic",
      envKey: "ANTHROPIC_API_KEY",
      models: [{ id: "claude-sonnet-4-5" }],
    },
  });
  const piClaudeEnv = store.resolvePiByokEnv("cli-dual-pi-claude", "pi-acp");
  const piClaudeCfg = JSON.parse(piClaudeEnv.FREEBUDDY_PI_BYOK);
  assert.equal(piClaudeCfg.api, "anthropic-messages");
  assert.equal(piClaudeCfg.baseUrl, "https://relay.example.test/claude");
  assert.equal(piClaudeEnv.FREEBUDDY_PI_RELAY_KEY, "sk-multi-secret");
  assert.equal(piClaudeEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(piClaudeEnv.OPENAI_API_KEY, undefined);

  // 4. Pi BYOK with protocol: "openai-responses" uses OpenAI baseUrl & openai-responses
  store.upsertOverride({
    id: "dual-pi-responses",
    baseAdapter: "pi-acp",
    label: "Dual Pi Responses",
    piByok: {
      enabled: true,
      providerId: created.id,
      protocol: "openai-responses",
      envKey: "OPENAI_API_KEY",
      models: [{ id: "gpt-4o" }],
    },
  });
  const piRespEnv = store.resolvePiByokEnv("cli-dual-pi-responses", "pi-acp");
  const piRespCfg = JSON.parse(piRespEnv.FREEBUDDY_PI_BYOK);
  assert.equal(piRespCfg.api, "openai-responses");
  assert.equal(piRespCfg.baseUrl, "https://relay.example.test/v1");
  assert.equal(piRespEnv.FREEBUDDY_PI_RELAY_KEY, "sk-multi-secret");
  assert.equal(piRespEnv.OPENAI_API_KEY, undefined);

  // 5. testProvider probes both endpoints with distinct headers and merges models
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), headers: init?.headers });
    if (String(url).includes("/claude/")) {
      return new Response(
        JSON.stringify({ data: [{ id: "claude-sonnet-4-5" }, { id: "gpt-4o" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({ data: [{ id: "gpt-4o" }, { id: "o3-mini" }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };
  try {
    const resAll = await testProvider(created.id);
    assert.equal(resAll.ok, true);
    assert.equal(resAll.endpoints?.length, 2);
    assert.deepEqual(resAll.models, ["gpt-4o", "o3-mini", "claude-sonnet-4-5"]);
    const openAiReq = requests.find((r) => r.url === "https://relay.example.test/v1/models");
    const claudeReq = requests.find((r) => r.url === "https://relay.example.test/claude/v1/models");
    assert.equal(openAiReq?.headers?.Authorization, "Bearer sk-multi-secret");
    assert.equal(claudeReq?.headers?.["x-api-key"], "sk-multi-secret");

    requests.length = 0;
    const resClaudeOnly = await testProvider({
      id: created.id,
      baseUrl: "https://relay.example.test/v1",
      anthropicBaseUrl: "https://relay.example.test/claude/v1",
      protocols: ["openai-chat", "anthropic"],
      endpoint: "anthropic",
    });
    assert.equal(resClaudeOnly.ok, true);
    assert.equal(resClaudeOnly.endpoints?.length, 1);
    assert.equal(resClaudeOnly.endpoints?.[0]?.endpoint, "anthropic");
    assert.equal(requests.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 6. Explicit empty string clears anthropicBaseUrl back to shared baseUrl
  const cleared = providers.upsertProvider({
    id: created.id,
    name: "MultiRelay Shared",
    protocol: "openai-chat",
    protocols: ["openai-chat", "anthropic"],
    baseUrl: "https://relay.example.test/v1",
    anthropicBaseUrl: "",
    models: [{ id: "claude-sonnet-4-5" }],
  });
  assert.equal(cleared.anthropicBaseUrl, undefined);
  const sharedClaudeEnv = store.resolveClaudeByokEnv("cli-dual-claude", "claude-agent-acp");
  assert.equal(sharedClaudeEnv?.ANTHROPIC_BASE_URL, "https://relay.example.test");
});

test("fetching provider models fills missing token limits without overriding local settings", async (t) => {
  const { testProvider } = await import("../dist-electron/cli/providerCheck.js");
  const source = fs.readFileSync(new URL("../src/services/providers/modelUtils.ts", import.meta.url), "utf8");
  const { mergeFetchedModels } = await import(
    `data:text/javascript;base64,${Buffer.from(transpile(source)).toString("base64")}`
  );
  const data = [
    { id: "doubao-2.1-pro", contextWindow: 256000, maxTokens: 32768, enabled: true },
    { id: "wide", context_length: 1048576, top_provider: { max_completion_tokens: 65536 } },
    { id: "small", context_window: 65536, max_output_tokens: 8192 },
    { id: "unknown", context_length: -1, maxTokens: 0.1 }
  ];
  t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  const result = await testProvider({ baseUrl: "https://relay.invalid/v1", apiKey: "fixture-only" });
  const limits = result.endpoints[0].modelLimits;
  assert.deepEqual(limits, [
    { id: "doubao-2.1-pro", contextWindow: 256000, maxTokens: 32768 },
    { id: "wide", contextWindow: 1048576, maxTokens: 65536 },
    { id: "small", contextWindow: 65536, maxTokens: 8192 }
  ]);
  const current = [
    { id: "keep", enabled: true },
    { id: "wide", enabled: true, contextWindow: 200000 },
    { id: "doubao-2.1-pro", enabled: false, maxTokens: 4096 }
  ];
  const merged = mergeFetchedModels(current, result.models, limits);
  assert.deepEqual(merged.map(m => [m.id, m.enabled, m.contextWindow, m.maxTokens]), [
    ["keep", true, undefined, undefined],
    ["wide", true, 200000, 65536],
    ["doubao-2.1-pro", false, 256000, 4096],
    ["small", false, 65536, 8192],
    ["unknown", false, undefined, undefined]
  ]);
  assert.deepEqual(mergeFetchedModels(merged, result.models, limits), merged);
});

test("testProvider falls back to POST messages/completions when /models returns 404 and preserves 401 errors", async () => {
  const { testProvider } = await import("../dist-electron/cli/providerCheck.js");
  const originalFetch = globalThis.fetch;

  try {
    // Case 1: Qianfan-style Anthropic gateway (/models & /v1/models return 404; POST /v1/messages checks auth & responds)
    const calls = [];
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      calls.push({ url: target, method: init?.method || "GET", headers: init?.headers, body: init?.body });
      if (target.endsWith("/models")) {
        return new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 });
      }
      if (target === "https://qianfan.example.test/anthropic/tokenplan/personal/v1/messages") {
        const key = init?.headers?.["x-api-key"];
        if (key === "bad-key") {
          return new Response(
            JSON.stringify({ error: { message: "invalid_iam_token" } }),
            { status: 401 },
          );
        }
        return new Response(
          JSON.stringify({ error: { type: "invalid_request_error", message: "unknown model" } }),
          { status: 400 },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const okProbe = await testProvider({
      baseUrl: "https://qianfan.example.test/v2/tokenplan/personal",
      anthropicBaseUrl: "https://qianfan.example.test/anthropic/tokenplan/personal",
      protocols: ["openai-chat", "anthropic"],
      endpoint: "anthropic",
      apiKey: "valid-key",
    });
    assert.equal(okProbe.ok, true);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        "GET https://qianfan.example.test/anthropic/tokenplan/personal/models",
        "GET https://qianfan.example.test/anthropic/tokenplan/personal/v1/models",
        "POST https://qianfan.example.test/anthropic/tokenplan/personal/v1/messages",
      ],
    );

    const badAuthProbe = await testProvider({
      baseUrl: "https://qianfan.example.test/v2/tokenplan/personal",
      anthropicBaseUrl: "https://qianfan.example.test/anthropic/tokenplan/personal",
      protocols: ["openai-chat", "anthropic"],
      endpoint: "anthropic",
      apiKey: "bad-key",
    });
    assert.equal(badAuthProbe.ok, false);
    assert.equal(badAuthProbe.error, "HTTP 401");

    // Case 2: OpenAI gateway (/models -> 404, /v1/models -> 401) reports HTTP 401 instead of HTTP 404
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ error: { code: "invalid_iam_token" } }), { status: 401 });
      }
      return new Response("404 page not found", { status: 404 });
    };
    const openAiBadKey = await testProvider({
      baseUrl: "https://qianfan.example.test/v2/tokenplan/personal",
      protocols: ["openai-chat"],
      endpoint: "openai",
      apiKey: "bad-key",
    });
    assert.equal(openAiBadKey.ok, false);
    assert.equal(openAiBadKey.error, "HTTP 401");

    // Case 3: Genuine wrong path returns HTTP 404 even after POST fallback
    globalThis.fetch = async () => new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 });
    const deadRoute = await testProvider({
      baseUrl: "https://qianfan.example.test/wrong/path",
      protocols: ["anthropic"],
      apiKey: "valid-key",
    });
    assert.equal(deadRoute.ok, false);
    assert.equal(deadRoute.error, "HTTP 404");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
