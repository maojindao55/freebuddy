import "./fixtures/electron-stub.mjs";
import test from "node:test";
import assert from "node:assert/strict";

let Database;
let bindingAvailable = true;
try {
  Database = (await import("better-sqlite3")).default;
  new Database(":memory:").close();
} catch {
  bindingAvailable = false;
}

test("speech_providers DB storage, secret masking, linked_provider resolution, and preferences", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }

  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const providers = await import("../dist-electron/cli/providers.js");
  const speechStorage = await import("../dist-electron/speech/storage.js");

  const db = new Database(":memory:");
  setDbForTest(db);
  migrate(db);

  try {
    // 1. Default snapshot has all 3 providers masked & disabled
    const initial = speechStorage.getSpeechConfig();
    assert.equal(initial.preferences.activeAsrProvider, null);
    assert.equal(initial.preferences.activeTtsProvider, null);
    assert.equal(initial.preferences.asrInputDeviceId, "");
    assert.equal(initial.preferences.asrMode, "live");
    for (const key of ["asrCleanup", "voiceShortcut", "announceTasks"]) {
      assert.equal(initial.preferences[key], false);
    }
    assert.equal(initial.providers.deepseek.hasApiKey, false);
    assert.equal(initial.providers.dashscope.dashscopeEndpointPreset, "payg-cn");
    assert.equal(initial.providers.volcengine.volcAuthMode, "app_token");

    // 2. Save custom DeepSeek key — readback must stay redacted
    const dsSaved = speechStorage.saveSpeechProvider({
      kind: "deepseek",
      enabled: true,
      credentialMode: "custom",
      apiKey: "sk-deepseek-secret-9876",
      ttsVoice: "tide",
    });
    assert.equal(dsSaved.enabled, true);
    assert.equal(dsSaved.hasApiKey, true);
    assert.match(dsSaved.apiKeyPreview ?? "", /9876/);
    assert.equal("apiKey" in dsSaved, false);

    // 3. Partial update without apiKey preserves secret; clearApiKey wipes it
    const dsRenamed = speechStorage.saveSpeechProvider({
      kind: "deepseek",
      ttsVoice: "stella",
    });
    assert.equal(dsRenamed.hasApiKey, true);
    assert.equal(
      speechStorage.resolveSpeechRuntimeConfig("deepseek").apiKey,
      "sk-deepseek-secret-9876"
    );

    const dsCleared = speechStorage.saveSpeechProvider({
      kind: "deepseek",
      clearApiKey: true,
    });
    assert.equal(dsCleared.hasApiKey, false);
    assert.throws(
      () => speechStorage.resolveSpeechRuntimeConfig("deepseek"),
      /API Key/
    );

    // 4. DashScope linked_provider resolves LLM provider key + Token Plan URL and rotates automatically
    const bailianLlm = providers.upsertProvider({
      name: "阿里云百炼 Token Plan",
      protocol: "openai-chat",
      baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
      apiKey: "sk-sp-initial-1111",
    });
    const linkedSpeech = speechStorage.saveSpeechProvider({
      kind: "dashscope",
      enabled: true,
      credentialMode: "linked_provider",
      linkedProviderId: bailianLlm.id,
      dashscopeEndpointPreset: "token-plan-cn",
    });
    const resolved1 = speechStorage.resolveSpeechRuntimeConfig(linkedSpeech.id);
    assert.equal(resolved1.apiKey, "sk-sp-initial-1111");
    assert.equal(
      resolved1.linkedProviderBaseUrl,
      "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
    );

    providers.upsertProvider({
      id: bailianLlm.id,
      name: bailianLlm.name,
      protocol: bailianLlm.protocol,
      baseUrl: bailianLlm.baseUrl,
      apiKey: "sk-sp-rotated-2222",
    });
    const resolved2 = speechStorage.resolveSpeechRuntimeConfig(linkedSpeech.id);
    assert.equal(resolved2.apiKey, "sk-sp-rotated-2222");

    // 5. Volcengine forces credentialMode = custom even if linked_provider is passed, and encrypts access token
    const volcSaved = speechStorage.saveSpeechProvider({
      kind: "volcengine",
      enabled: true,
      credentialMode: "linked_provider",
      linkedProviderId: bailianLlm.id,
      volcAuthMode: "app_token",
      volcAppId: "volc-app-1",
      volcAccessToken: "volc-tok-abcd",
    });
    assert.equal(volcSaved.credentialMode, "custom");
    assert.equal(volcSaved.linkedProviderId, undefined);
    assert.equal(volcSaved.hasVolcAccessToken, true);
    assert.match(volcSaved.volcAccessTokenPreview ?? "", /abcd/);
    const volcRuntime = speechStorage.resolveSpeechRuntimeConfig("volcengine");
    assert.equal(volcRuntime.volcAppId, "volc-app-1");
    assert.equal(volcRuntime.volcAccessToken, "volc-tok-abcd");

    // 6. Preferences round-trip + clamping
    const prefs = speechStorage.saveSpeechPreferences({
      activeAsrProvider: linkedSpeech.id,
      activeTtsProvider: "volcengine",
      asrAfterTranscribe: "send",
      asrMode: "final",
      asrCleanup: true,
      voiceShortcut: true,
      announceTasks: true,
      asrInputDeviceId: "  mic-usb-1  ",
      ttsPlaybackRate: 9.9,
      ttsMaxChunkChars: 50,
    });
    assert.equal(prefs.activeAsrProvider, linkedSpeech.id);
    assert.equal(prefs.activeTtsProvider, "volcengine");
    assert.equal(prefs.asrAfterTranscribe, "send");
    assert.equal(prefs.asrInputDeviceId, "mic-usb-1");
    const roundTrip = speechStorage.getSpeechPreferences();
    assert.equal(roundTrip.asrMode, "final");
    for (const key of ["asrCleanup", "voiceShortcut", "announceTasks"]) {
      assert.equal(roundTrip[key], true);
    }
    assert.deepEqual(speechStorage.saveSpeechPreferences({
      asrMode: "invalid", asrCleanup: "false", voiceShortcut: 0, announceTasks: null,
    }), roundTrip);
    assert.equal(prefs.ttsPlaybackRate, 2.0);
    assert.equal(prefs.ttsMaxChunkChars, 150);
    assert.equal(speechStorage.getSpeechConfig().preferences.asrInputDeviceId, "mic-usb-1");
  } finally {
    setDbForTest(null);
  }
});

test("voice preferences route two connections of the same provider independently", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }

  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const { getSpeechConfig, saveSpeechProvider } = await import(
    "../dist-electron/speech/storage.js"
  );
  const { createSpeechService } = await import("../dist-electron/speech/service.js");
  const { buildSilentWav } = await import("../dist-electron/shared/speechText.js");
  const { upsertProvider } = await import("../dist-electron/cli/providers.js");

  const db = new Database(":memory:");
  setDbForTest(db);
  migrate(db);

  try {
    const beijing = upsertProvider({
      name: "百炼北京", protocol: "openai-chat", apiKey: "sk-sp-test-beijing",
      baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    });
    const singapore = upsertProvider({
      name: "百炼新加坡", protocol: "openai-chat", apiKey: "sk-sp-test-singapore",
      baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    });
    const inputConfig = {
      kind: "dashscope", enabled: false, credentialMode: "linked_provider", linkedProviderId: beijing.id,
    };
    const outputConfig = {
      kind: "dashscope", enabled: false, credentialMode: "linked_provider", linkedProviderId: singapore.id,
    };
    const input = saveSpeechProvider(inputConfig);
    const output = saveSpeechProvider(outputConfig);
    assert.notEqual(input.id, output.id);
    assert.equal(getSpeechConfig().preferences.activeAsrProvider, null);
    assert.equal(getSpeechConfig().preferences.activeTtsProvider, null);

    assert.equal(saveSpeechProvider({ ...outputConfig, defaultFor: "tts" }).enabled, true);
    assert.equal(getSpeechConfig().preferences.activeAsrProvider, null);
    assert.equal(saveSpeechProvider({ ...inputConfig, defaultFor: "asr" }).enabled, true);
    const { preferences, providers } = getSpeechConfig();
    assert.equal(preferences.activeAsrProvider, input.id);
    assert.equal(preferences.activeTtsProvider, output.id);
    assert.equal(providers[input.id].hasApiKey, false);
    assert.equal(providers[output.id].hasApiKey, false);

    saveSpeechProvider({ kind: "deepseek", enabled: false, apiKey: "sk-test-deepseek", ttsVoice: "stella" });
    assert.throws(() => saveSpeechProvider({ kind: "deepseek", defaultFor: "asr", clearApiKey: true, ttsVoice: "tide" }), /API Key/);
    const afterFailedSave = getSpeechConfig();
    assert.equal(afterFailedSave.providers.deepseek.enabled, false);
    assert.equal(afterFailedSave.providers.deepseek.hasApiKey, true);
    assert.equal(afterFailedSave.providers.deepseek.ttsVoice, "stella");
    assert.deepEqual(afterFailedSave.preferences, preferences);

    const submittedAsrAudio = [];
    let transcript = "你好";
    const svc = createSpeechService({
      fetchImpl: async (url, init) => {
        const { model, input } = JSON.parse(init.body);
        if (model === "qwen-audio-3.0-asr-flash") {
          assert.equal(new URL(url).hostname, "token-plan.cn-beijing.maas.aliyuncs.com");
          assert.equal(init.headers.Authorization, "Bearer sk-sp-test-beijing");
          submittedAsrAudio.push(input.messages[0].content[0].input_audio.data);
          return Response.json({ output: { text: transcript } });
        }
        assert.equal(model, "qwen-audio-3.0-tts-plus");
        assert.equal(new URL(url).hostname, "token-plan.ap-southeast-1.maas.aliyuncs.com");
        assert.equal(init.headers.Authorization, "Bearer sk-sp-test-singapore");
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "Content-Type": "audio/mpeg" } });
      },
    });
    const asr = await svc.transcribeSpeech({ audio: buildSilentWav(600, 16000) });
    const tts = await svc.synthesizeSpeech({ text: "你好" });
    assert.equal(asr.provider, "dashscope");
    assert.equal(asr.text, "你好");
    assert.equal(tts.provider, "dashscope");
    assert.equal(tts.mimeType, "audio/mpeg");

    const testRequest = { kind: "dashscope", providerId: input.id, target: "asr" };
    const silentProbe = await svc.testSpeechProvider({ ...testRequest, sampleAudio: buildSilentWav(600, 16000) });
    assert.equal(silentProbe.ok, false);
    assert.equal(submittedAsrAudio.length, 1, "The silent probe should never reach the provider");

    const sampleAudio = buildSilentWav(4000, 16000);
    new DataView(sampleAudio.buffer, sampleAudio.byteOffset).setInt16(44, 4096, true);
    const tested = await svc.testSpeechProvider({ ...testRequest, sampleAudio });
    assert.equal(tested.ok, true);
    assert.equal(tested.details.asr.text, "你好");
    assert.equal(submittedAsrAudio[1], `data:audio/wav;base64,${Buffer.from(sampleAudio).toString("base64")}`);

    transcript = "";
    const emptyResult = await svc.testSpeechProvider({ ...testRequest, sampleAudio });
    assert.equal(emptyResult.ok, false);
    assert.match(emptyResult.error, /未识别到文字/);

    upsertProvider({ ...beijing, baseUrl: "https://relay.example.com/v1" });
    await assert.rejects(() => svc.transcribeSpeech({ audio: buildSilentWav(600, 16000) }),
      (err) => err.code === "INVALID_INPUT");
  } finally {
    setDbForTest(null);
    db.close();
  }
});

test("linked OpenAI-compatible speech configures and tests ASR and TTS independently", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }
  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const { getSpeechConfig, saveSpeechProvider } = await import("../dist-electron/speech/storage.js");
  const { isSpeechProviderReady } = await import("../dist-electron/shared/speechCatalog.js");
  const { createSpeechService } = await import("../dist-electron/speech/service.js");
  const { buildSilentWav } = await import("../dist-electron/shared/speechText.js");
  const { upsertProvider } = await import("../dist-electron/cli/providers.js");
  const db = new Database(":memory:");
  setDbForTest(db);
  migrate(db);

  try {
    const proxy = upsertProvider({
      name: "Speech proxy", protocol: "openai-chat", apiKey: "sk-proxy-fake",
      baseUrl: "https://voice.example.com/gateway/v1/",
    });
    const connection = { kind: "openai", linkedProviderId: proxy.id };
    const inputConfig = { ...connection, asrMode: "openai", asrModel: "custom-asr" };
    const saved = saveSpeechProvider({ ...inputConfig, defaultFor: "asr" });
    assert.equal(saved.hasApiKey, false);
    assert.equal(isSpeechProviderReady(saved, [proxy], "asr"), true);
    assert.equal(isSpeechProviderReady(saved, [proxy], "tts"), false);
    assert.throws(() => saveSpeechProvider({
      ...connection, defaultFor: "tts", ttsMode: "openai", ttsModel: "custom-tts",
    }), /音色/);
    assert.equal(getSpeechConfig().preferences.activeTtsProvider, null);
    assert.equal(getSpeechConfig().providers[saved.id].ttsModel, undefined);

    const calls = [];
    let validAudio = false;
    const service = createSpeechService({
      fetchImpl: async (url, init) => {
        calls.push(String(url));
        assert.equal(init.headers.Authorization, "Bearer sk-proxy-fake");
        if (String(url).endsWith("/transcriptions")) {
          assert.equal(init.body.get("model"), "custom-asr");
          assert.equal(init.body.get("file").type, "audio/wav");
          return Response.json({ text: "语音识别成功" });
        }
        assert.deepEqual(JSON.parse(init.body), {
          model: "custom-tts", input: "测试", voice: "custom-voice", response_format: "mp3",
        });
        return validAudio
          ? new Response(Uint8Array.of(0x49, 0x44, 0x33), { headers: { "Content-Type": "audio/mpeg" } })
          : Response.json({ message: "not audio" });
      },
    });
    const sampleAudio = buildSilentWav(600, 16000);
    new DataView(sampleAudio.buffer, sampleAudio.byteOffset).setInt16(44, 4096, true);
    assert.equal((await service.transcribeSpeech({ audio: sampleAudio })).text, "语音识别成功");
    await assert.rejects(() => service.synthesizeSpeech({ provider: saved.id, text: "测试" }), /配置语音朗读/);
    assert.equal(calls.length, 1);
    const outputConfig = { ...connection, ttsMode: "openai", ttsModel: "custom-tts", ttsVoice: "custom-voice" };
    const preview = {
      kind: "openai", providerId: saved.id, target: "tts", draft: outputConfig, sampleText: "测试",
    };
    const failedTest = await service.testSpeechProvider(preview);
    assert.equal(failedTest.details.tts.ok, false);
    assert.match(failedTest.error, /未返回可播放/);
    validAudio = true;
    assert.equal((await service.testSpeechProvider(preview)).details.tts.ok, true);
    assert.equal(getSpeechConfig().preferences.activeTtsProvider, null);
    const output = saveSpeechProvider({ ...outputConfig, defaultFor: "tts" });
    const snapshot = getSpeechConfig();
    assert.equal(snapshot.preferences.activeAsrProvider, saved.id);
    assert.equal(snapshot.preferences.activeTtsProvider, saved.id);
    assert.equal(snapshot.providers[saved.id].asrMode, "openai");
    assert.equal(snapshot.providers[saved.id].ttsMode, "openai");
    assert.equal(isSpeechProviderReady(output, [proxy], "tts"), true);
    assert.equal((await service.synthesizeSpeech({ text: "测试" })).mimeType, "audio/mpeg");
    assert.deepEqual(calls, [
      "https://voice.example.com/gateway/v1/audio/transcriptions",
      ...Array(3).fill("https://voice.example.com/gateway/v1/audio/speech"),
    ]);
  } finally {
    setDbForTest(null);
    db.close();
  }
});

test("speech service caches TTS audio and cancels in-flight requests cleanly", async (t) => {
  if (!bindingAvailable) {
    t.skip("better-sqlite3 native binding unavailable under this Node");
    return;
  }

  const { migrate, setDbForTest } = await import("../dist-electron/cli/db.js");
  const speechStorage = await import("../dist-electron/speech/storage.js");
  const { createSpeechService } = await import("../dist-electron/speech/service.js");
  const { SpeechError } = await import("../dist-electron/shared/speechTypes.js");

  const db = new Database(":memory:");
  setDbForTest(db);
  migrate(db);

  try {
    speechStorage.saveSpeechProvider({
      kind: "deepseek",
      enabled: true,
      credentialMode: "custom",
      apiKey: "sk-ds-svc",
    });
    speechStorage.saveSpeechPreferences({
      activeAsrProvider: "deepseek",
      activeTtsProvider: "deepseek",
    });

    let fetchCount = 0;
    const svc = createSpeechService({
      fetchImpl: async (_url, init) => {
        fetchCount += 1;
        // Support cancellation test when signal aborts before resolving
        if (init?.signal && String(init.body || "").includes("slow-cancel")) {
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "audio/wav" },
        });
      },
    });

    const first = await svc.synthesizeSpeech({ text: "缓存测试文本" });
    assert.equal(first.cached, false);
    assert.equal(fetchCount, 1);

    const second = await svc.synthesizeSpeech({ text: "缓存测试文本" });
    assert.equal(second.cached, true);
    assert.equal(fetchCount, 1);

    // Cancel in-flight request
    const pending = svc.synthesizeSpeech({
      requestId: "req-cancel-1",
      text: "slow-cancel",
      skipCache: true,
    });
    assert.equal(svc.cancelSpeechRequest("req-cancel-1"), true);
    await assert.rejects(
      () => pending,
      (err) => err instanceof SpeechError && err.code === "CANCELLED"
    );
  } finally {
    setDbForTest(null);
  }
});
