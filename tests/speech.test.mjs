import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function readRepoFile(relPath) {
  return fs.readFileSync(new URL(relPath, import.meta.url), "utf8");
}

function transpiledTsUrl(source) {
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  return `data:text/javascript;base64,${Buffer.from(transpiled).toString("base64")}`;
}

function importTranspiledTs(relPath) {
  return import(transpiledTsUrl(readRepoFile(relPath)));
}

test("microphone level test releases late streams and cancels a pending AudioContext resume", async () => {
  const source = ts.transpileModule(readRepoFile("../src/services/speech/microphoneLevel.ts"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let stops = 0;
  let closes = 0;
  const stream = { getTracks: () => [{ stop: () => stops++ }] };
  const capture = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  const resuming = Promise.withResolvers();
  class AudioContext {
    state = "suspended";
    resume() { resuming.resolve(); return resumed.promise; }
    async close() { closes++; this.state = "closed"; }
  }
  const moduleExports = {};
  runInNewContext(source, {
    exports: moduleExports,
    navigator: { mediaDevices: { getUserMedia: () => capture.promise } },
    window: { AudioContext, clearInterval },
  });
  const first = new AbortController();
  const pending = moduleExports.monitorMicrophoneLevel("", first.signal, assert.fail);
  first.abort();
  capture.resolve(stream);
  await pending;
  assert.equal(stops, 1);
  assert.equal(closes, 0);

  const second = new AbortController();
  const monitoring = moduleExports.monitorMicrophoneLevel("", second.signal, assert.fail);
  await resuming.promise;
  second.abort();
  assert.equal(stops, 2);
  assert.equal(closes, 1);
  resumed.resolve();
  await monitoring;
});

test("media permission callbacks accept only explicit audio checks and audio-only requests", () => {
  const main = readRepoFile("../dist-electron/main.js");
  const start = main.indexOf("function configureDefaultSessionPermissions()");
  const end = main.indexOf("async function bootstrap()", start);
  assert.ok(start >= 0 && end > start);
  let check, request;
  runInNewContext(main.slice(start, end) + "\nconfigureDefaultSessionPermissions();", {
    session: { defaultSession: {
      setPermissionCheckHandler(handler) { check = handler; },
      setPermissionRequestHandler(handler) { request = handler; },
    } },
    isTrustedFreebuddyAppOrigin: () => true,
    process: { platform: "win32" },
  });
  for (const mediaType of ["audio", "video", "unknown", undefined]) {
    assert.equal(check(null, "media", "file://", { mediaType }), mediaType === "audio");
  }
  for (const mediaTypes of [["audio"], ["video"], ["audio", "video"], [], undefined]) {
    let allowed;
    request(null, "media", result => { allowed = result; }, { mediaTypes });
    assert.equal(allowed, mediaTypes?.length === 1 && mediaTypes[0] === "audio");
  }
});

test("independent players use unique IDs, report preview errors and handle prefetch failures during playback", async () => {
  const source = ts.transpileModule(readRepoFile("../src/services/speech/player.ts"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const audio = { audio: new Uint8Array([1]), mimeType: "audio/mpeg" };
  const requestIds = [];
  const playbackStarted = Promise.withResolvers();
  let finishPlayback;
  function createPlayer(chunks, synthesize, play) {
    const moduleExports = {};
    runInNewContext(source, {
      exports: moduleExports, crypto, Blob, URL, Error,
      Audio: class {
        play() { return play(this); }
        pause() {} removeAttribute() {} load() {}
      },
      require(id) {
        if (id === "./client") return { speechClient: { synthesize, isAvailable: () => true } };
        if (id.endsWith("/speechText")) return { cleanTextForSpeech: text => text, chunkTextForSpeech: () => chunks };
        if (id === "i18next") return {};
        throw new Error(id);
      },
    });
    return moduleExports.speechPlayer;
  }
  async function synthesize({ requestId, text }) {
    requestIds.push(requestId);
    if (text === "second") throw new Error("prefetch failed");
    return audio;
  }
  const reader = createPlayer(["first", "second"], synthesize, async element => {
    finishPlayback = () => element.onended();
    playbackStarted.resolve();
  });
  const other = createPlayer(["first"], synthesize, async element => {
    queueMicrotask(() => element.onended());
  });
  const reading = reader.speakMessage("one", "text", {});
  await playbackStarted.promise;
  await other.speakMessage("two", "text", {});
  assert.equal(new Set(requestIds).size, 3);
  await new Promise(resolve => setImmediate(resolve));
  finishPlayback();
  await reading;
  assert.equal(reader.getSnapshot().error, "prefetch failed");
  const preview = createPlayer([], synthesize, async () => { throw new Error("decode failed"); });
  await assert.rejects(preview.playPreview("preview", audio.audio, audio.mimeType), /decode failed/);
});

test("wavEncoder encodes valid 16-bit mono PCM WAV, downsamples, and computes RMS", async () => {
  const wavMod = await importTranspiledTs("../src/services/speech/wavEncoder.ts");

  assert.equal(wavMod.computeRmsLevel(new Float32Array([0, 0, 0, 0])), 0);
  const rmsOne = wavMod.computeRmsLevel(new Float32Array([1, -1, 1, -1]));
  assert.ok(Math.abs(rmsOne - 1) < 1e-6);

  // 48kHz -> 16kHz downsampling (3:1)
  const source = new Float32Array(480);
  for (let i = 0; i < source.length; i += 1) {
    source[i] = i % 3 === 0 ? 0.6 : 0.3;
  }
  const downsampled = wavMod.downsampleFloat32(source, 48000, 16000);
  assert.equal(downsampled.length, 160);
  assert.ok(Math.abs(downsampled[0] - 0.4) < 1e-5);

  const wav = wavMod.encodePcm16Wav(downsampled, 16000);
  assert.equal(wav.byteLength, 44 + 160 * 2);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(Buffer.from(wav.slice(0, 4)).toString("ascii"), "RIFF");
  assert.equal(Buffer.from(wav.slice(8, 12)).toString("ascii"), "WAVE");
  assert.equal(view.getUint16(20, true), 1); // PCM
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(34, true), 16); // 16-bit
  assert.equal(view.getUint32(40, true), 160 * 2);

  assert.equal(wavMod.computePeakLevel(new Float32Array([0, -0.25, 0.75, 0.1])), 0.75);
  assert.equal(wavMod.computePeakLevel(new Float32Array(0)), 0);

  assert.equal(wavMod.normalizeWaveformLevel(0), 0);
  assert.equal(wavMod.normalizeWaveformLevel(0.005), 0);
  assert.equal(wavMod.normalizeWaveformLevel(Number.NaN), 0);
  assert.equal(wavMod.normalizeWaveformLevel(-0.1), 0);
  const midLevel = wavMod.normalizeWaveformLevel(0.05);
  assert.ok(midLevel > 0 && midLevel < 1, `expected 0 < ${midLevel} < 1`);
  assert.equal(wavMod.normalizeWaveformLevel(0.5), 1);
  assert.equal(wavMod.normalizeWaveformLevel(1), 1);

  // Stereo input where left channel is completely dead/silent and right channel has audio
  const mixedSilentLeft = wavMod.mixChannelsToMono([
    new Float32Array([0, 0, 0, 0]),
    new Float32Array([0.5, -0.25, 0.75, -0.5]),
  ]);
  assert.deepEqual(Array.from(mixedSilentLeft), [0.5, -0.25, 0.75, -0.5]);

  // Stereo input where both channels are active averages both
  const mixedBothActive = wavMod.mixChannelsToMono([
    new Float32Array([0.4, -0.4]),
    new Float32Array([0.2, -0.2]),
  ]);
  assert.ok(Math.abs(mixedBothActive[0] - 0.3) < 1e-6);
  assert.ok(Math.abs(mixedBothActive[1] + 0.3) < 1e-6);
});

test("voice PCM worklet publishes frames during capture in order", () => {
  const frames = [];
  let Processor;
  runInNewContext(readRepoFile("../src/services/speech/pcmCapture.worklet.js"), {
    Float32Array,
    AudioWorkletProcessor: class {
      port = { postMessage: (samples) => frames.push(samples) };
    },
    registerProcessor: (name, processor) => {
      assert.equal(name, "freebuddy-speech-pcm");
      Processor = processor;
    },
  });

  const capture = new Processor();
  capture.process([[new Float32Array(2000).fill(0.5)]]);
  assert.equal(frames.length, 0);
  capture.process([[new Float32Array(100).fill(-0.5)]]);
  assert.deepEqual([...frames[0].slice(1998, 2002)], [0.5, 0.5, -0.5, -0.5]);
  capture.process([[new Float32Array(1996)]]);
  assert.equal(frames.length, 2);
  assert.equal(frames[1][51], -0.5);
  assert.equal(frames[1][52], 0);
});

test("voice recorder previews only new audio, then flushes while releasing the microphone", async (t) => {
  const wavUrl = transpiledTsUrl(readRepoFile("../src/services/speech/wavEncoder.ts"));
  const recorderSource = readRepoFile("../src/services/speech/recorder.ts")
    .replace('"./wavEncoder"', JSON.stringify(wavUrl));
  const { SpeechRecorder } = await import(transpiledTsUrl(recorderSource));

  let mediaRecorder;
  class FakeMediaRecorder {
    static isTypeSupported() { return true; }
    state = "inactive";
    emit(samples) {
      this.ondataavailable?.({ data: new Blob([new Uint8Array(samples)]) });
    }
    start() {
      mediaRecorder = this;
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      queueMicrotask(() => {
        this.emit(1600);
        this.onstop?.();
      });
    }
  }

  class FakeAudioContext {
    sampleRate = 16000;
    state = "running";
    async decodeAudioData(buffer) {
      return {
        sampleRate: this.sampleRate,
        numberOfChannels: 1,
        getChannelData: () => new Float32Array(buffer.byteLength).fill(0.5),
      };
    }
    async close() {
      this.state = "closed";
    }
  }

  const track = { stopped: false, stop() { this.stopped = true; } };
  const stream = { getTracks: () => [track] };
  const mediaDevices = { getUserMedia: async () => stream };
  const globals = {
    navigator: { mediaDevices },
    MediaRecorder: FakeMediaRecorder,
    window: { AudioContext: FakeAudioContext, setInterval, clearInterval, setTimeout, clearTimeout },
  };
  const recorder = new SpeechRecorder();
  t.after(() => recorder.cancel());
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }

  await recorder.start();
  mediaRecorder.emit(16000);
  const first = await recorder.snapshot(0);
  assert.equal(first.durationMs, 1000);
  assert.equal(first.endSample, 16000);
  assert.equal(track.stopped, false);
  mediaRecorder.emit(8000);
  const second = await recorder.snapshot(first.endSample);
  assert.equal(second.durationMs, 500);
  assert.equal(second.endSample, 24000);

  const final = recorder.stop();
  assert.equal(track.stopped, true);
  assert.equal((await final).durationMs, 1600);

  track.stopped = false;
  const abort = new AbortController();
  const pending = new SpeechRecorder().start({ signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(track.stopped, true);
});

test("voice recorder streams live RMS levels from AnalyserNode and cleans up on stop/cancel", async (t) => {
  const wavUrl = transpiledTsUrl(readRepoFile("../src/services/speech/wavEncoder.ts"));
  const recorderSource = readRepoFile("../src/services/speech/recorder.ts")
    .replace('"./wavEncoder"', JSON.stringify(wavUrl));
  const { SpeechRecorder } = await import(transpiledTsUrl(recorderSource));

  let nextTimerId = 1;
  const intervals = new Map();
  const clearedIntervals = [];
  let sourceConnectCount = 0;
  let analyserDisconnectCount = 0;
  let fillAmplitude = 0.25;

  class FakeAudioContext {
    sampleRate = 16000;
    state = "running";
    createMediaStreamSource() {
      return {
        channelCount: 1,
        connect() { sourceConnectCount += 1; },
        disconnect() {},
      };
    }
    createAnalyser() {
      return {
        fftSize: 1024,
        getFloatTimeDomainData(buf) {
          buf.fill(fillAmplitude);
        },
        disconnect() { analyserDisconnectCount += 1; },
      };
    }
    createScriptProcessor() {
      return {
        onaudioprocess: null,
        connect() {},
        disconnect() {},
      };
    }
    createGain() {
      return {
        gain: { value: 0 },
        connect() {},
        disconnect() {},
      };
    }
    async close() {
      this.state = "closed";
    }
  }

  const stream = { getTracks: () => [{ stop() {} }] };
  const globals = {
    navigator: { mediaDevices: { getUserMedia: async () => stream } },
    window: {
      AudioContext: FakeAudioContext,
      setInterval(fn, ms) {
        const id = nextTimerId++;
        intervals.set(id, { fn, ms });
        return id;
      },
      clearInterval(id) {
        clearedIntervals.push(id);
        intervals.delete(id);
      },
      setTimeout,
      clearTimeout,
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }

  const levels = [];
  const recorder = new SpeechRecorder();
  t.after(() => recorder.cancel());
  await recorder.start({ onLevel: (rms) => levels.push(rms) });
  assert.ok(sourceConnectCount >= 2);
  assert.equal(intervals.size, 2);

  for (const { fn } of intervals.values()) fn();
  assert.equal(levels.length, 1);
  assert.ok(Math.abs(levels[0] - 0.25) < 1e-6);

  fillAmplitude = 0.05;
  for (const { fn } of intervals.values()) fn();
  assert.equal(levels.length, 2);
  assert.ok(Math.abs(levels[1] - 0.05) < 1e-6);

  await recorder.stop();
  assert.equal(intervals.size, 0);
  assert.equal(clearedIntervals.length, 2);
  assert.equal(analyserDisconnectCount, 1);

  const recorderTwo = new SpeechRecorder();
  t.after(() => recorderTwo.cancel());
  await recorderTwo.start({ onLevel: () => {} });
  assert.equal(intervals.size, 2);
  recorderTwo.cancel();
  assert.equal(intervals.size, 0);
  assert.equal(analyserDisconnectCount, 2);
});

test("speechText strips code blocks & markdown, chunks long text, and builds silent WAV", async () => {
  const textMod = await import("../dist-electron/shared/speechText.js");
  assert.equal(textMod.cleanTextForSpeech("See [guide](docs/a(b(c))) and ![plot](fig(1).png)."), "See guide and plot.");
  assert.equal(textMod.cleanTextForSpeech("Unfinished [guide](draft and [ok](doc)"), "Unfinished [guide](draft and ok");

  const input = [
    "# 标题 Summary",
    "",
    "请看 [官方文档](https://example.com/docs) 和 `inlineCode`。",
    "",
    "```ts",
    "const secret = 123;",
    "console.log(secret);",
    "```",
    "",
    "- **重点**：访问 https://example.com/abc 查看详情！",
  ].join("\n");

  const cleaned = textMod.cleanTextForSpeech(input, {
    stripCodeBlocks: true,
    stripMarkdown: true,
  });
  assert.doesNotMatch(cleaned, /console\.log/);
  assert.doesNotMatch(cleaned, /https?:\/\//);
  assert.doesNotMatch(cleaned, /\*\*/);
  assert.match(cleaned, /标题 Summary/);
  assert.match(cleaned, /官方文档/);
  assert.match(cleaned, /inlineCode/);
  assert.match(cleaned, /重点：访问 查看详情！/);

  const chunks = textMod.chunkTextForSpeech(
    [
      "第一句话比较简短，适合合并到同一个分段里。",
      "第二句话稍微长一点，用于验证多句累加时的长度边界！",
      "第三句故意写得非常非常长，里面包含若干逗号分隔的子句，比如第一个子句用于测试逗号切分位置，第二个子句继续拉长整体文本确保超过单段六十个字符的限制，然后再追加一段足够长的尾部文本。",
    ].join(""),
    60
  );
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 60, `chunk exceeded limit: ${chunk}`);
  }

  const silent = textMod.buildSilentWav(500, 16000);
  assert.equal(silent.byteLength, 44 + 8000 * 2);
  assert.equal(Buffer.from(silent.slice(0, 4)).toString("ascii"), "RIFF");

  const wavMod = await importTranspiledTs("../src/services/speech/wavEncoder.ts");
  const silentInfo = textMod.inspectPcm16Wav(silent);
  assert.equal(silentInfo.valid, true);
  assert.equal(silentInfo.sampleRate, 16000);
  assert.equal(silentInfo.channels, 1);
  assert.equal(silentInfo.durationMs, 500);
  assert.equal(silentInfo.peak, 0);
  assert.equal(silentInfo.rms, 0);

  const toneWav = wavMod.encodePcm16Wav(
    new Float32Array(1600).fill(0.5),
    16000
  );
  const toneInfo = textMod.inspectPcm16Wav(toneWav);
  assert.equal(toneInfo.valid, true);
  assert.equal(toneInfo.durationMs, 100);
  assert.ok(Math.abs(toneInfo.peak - 0.5) < 0.001);
  assert.ok(Math.abs(toneInfo.rms - 0.5) < 0.001);

  assert.equal(textMod.inspectPcm16Wav(new Uint8Array(10)).valid, false);
});

test("speech UI requires an enabled provider with credentials for its selected auth mode", async () => {
  const { defaultSpeechProviderConfig, isSpeechProviderReady } = await import(
    "../dist-electron/shared/speechCatalog.js"
  );

  const deepseek = { ...defaultSpeechProviderConfig("deepseek"), enabled: true };
  assert.equal(isSpeechProviderReady(undefined, [], "asr"), false);
  assert.equal(isSpeechProviderReady(deepseek, [], "asr"), false);
  assert.equal(
    isSpeechProviderReady({ ...deepseek, enabled: false, hasApiKey: true }, [], "asr"),
    false
  );
  assert.equal(isSpeechProviderReady({ ...deepseek, hasApiKey: true }, [], "tts"), true);

  const linked = {
    ...defaultSpeechProviderConfig("dashscope"),
    enabled: true,
    hasApiKey: true,
    credentialMode: "linked_provider",
    linkedProviderId: "bailian",
  };
  const bailian = { id: "bailian", enabled: true, hasKey: true, baseUrl: "https://dashscope.aliyuncs.com" };
  assert.equal(isSpeechProviderReady(linked, [], "asr"), false);
  assert.equal(isSpeechProviderReady(linked, [{ ...bailian, enabled: false }], "asr"), false);
  assert.equal(isSpeechProviderReady(linked, [{ ...bailian, hasKey: false }], "asr"), false);
  assert.equal(isSpeechProviderReady(linked, [{ ...bailian, baseUrl: "https://relay.example.com/v1" }], "asr"), false);
  assert.equal(isSpeechProviderReady(linked, [bailian], "asr"), true);

  const volcengine = {
    ...defaultSpeechProviderConfig("volcengine"),
    enabled: true,
    volcAppId: "app",
    hasVolcAccessToken: true,
  };
  assert.equal(isSpeechProviderReady({ ...volcengine, volcAppId: undefined }, [], "tts"), false);
  assert.equal(isSpeechProviderReady({ ...volcengine, hasVolcAccessToken: false }, [], "tts"), false);
  assert.equal(isSpeechProviderReady(volcengine, [], "tts"), true);
  const volcApiKeyMode = { ...volcengine, volcAuthMode: "api_key" };
  assert.equal(isSpeechProviderReady(volcApiKeyMode, [], "tts"), false);
  assert.equal(isSpeechProviderReady({ ...volcApiKeyMode, hasApiKey: true }, [], "tts"), true);
});

test("linked speech presets prefill supported operations and preserve saved choices", async () => {
  const {
    defaultSpeechProviderConfig, getLinkedSpeechPreset, getSpeechOperationMode, prefillSpeechProviderConfig,
  } = await import("../dist-electron/shared/speechCatalog.js");

  const senseAudioModel = "senseaudio-asr-pro-1.5-260319";
  const senseAudio = getLinkedSpeechPreset("openai", "https://api.senseaudio.cn/v1/");
  assert.deepEqual(senseAudio, { asr: { mode: "openai", model: senseAudioModel } });
  const initial = prefillSpeechProviderConfig("openai", undefined, senseAudio);
  assert.equal(initial.asrModel, senseAudioModel);
  assert.equal(getSpeechOperationMode(initial, "asr"), "openai");
  assert.equal(getSpeechOperationMode(initial, "tts"), "off");
  assert.equal(initial.enabled, false);

  const stored = {
    ...defaultSpeechProviderConfig("openai"),
    asrMode: "openai", asrModel: "manual-asr",
    ttsMode: "openai", ttsModel: "manual-tts", ttsVoice: "manual-voice",
  };
  assert.deepEqual(prefillSpeechProviderConfig("openai", stored, senseAudio), stored);
  const filled = prefillSpeechProviderConfig("openai", { ...stored, asrModel: "  " }, senseAudio);
  assert.deepEqual(filled, { ...stored, asrModel: senseAudioModel });
  const disabled = { ...stored, asrMode: "off", asrModel: undefined };
  assert.deepEqual(prefillSpeechProviderConfig("openai", disabled, senseAudio), disabled);

  for (const baseUrl of [
    "http://api.senseaudio.cn/v1", "https://api.senseaudio.cn.example.com/v1",
    "https://api.senseaudio.cn/custom/v1", "https://proxy.example.com/v1",
  ]) {
    assert.equal(getLinkedSpeechPreset("openai", baseUrl), undefined);
  }

  const payg = getLinkedSpeechPreset("dashscope", "https://dashscope.aliyuncs.com/compatible-mode/v1");
  const tokenPlan = getLinkedSpeechPreset(
    "dashscope", "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
  );
  assert.equal(payg.asr.model, "qwen3-asr-flash");
  assert.equal(payg.tts.model, "qwen3-tts-flash");
  assert.equal(tokenPlan.asr.model, "qwen-audio-3.0-asr-flash");
  assert.equal(tokenPlan.tts.model, "qwen-audio-3.0-tts-plus");
  assert.equal(tokenPlan.tts.voice, "longanlingxin");
  const deepSeek = getLinkedSpeechPreset("deepseek", "https://api.deepseek.com/v1");
  assert.equal(deepSeek.asr.mode, "native");
  assert.equal(deepSeek.tts.voice, "stella");
});

test("speechCatalog resolves DashScope PAYG / Token Plan origins and detects key mismatch", async () => {
  const catalog = await import("../dist-electron/shared/speechCatalog.js");

  assert.equal(
    catalog.resolveDashScopeOrigin({ preset: "payg-cn" }),
    "https://dashscope.aliyuncs.com"
  );
  assert.equal(
    catalog.resolveDashScopeOrigin({ preset: "token-plan-cn" }),
    "https://token-plan.cn-beijing.maas.aliyuncs.com"
  );
  assert.equal(
    catalog.resolveDashScopeOrigin({ preset: "token-plan-intl" }),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com"
  );
  assert.equal(
    catalog.resolveDashScopeOrigin({
      preset: "custom",
      customBaseUrl: "https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/",
    }),
    "https://ws-123.cn-beijing.maas.aliyuncs.com"
  );
  assert.equal(
    catalog.resolveDashScopeOrigin({
      linkedProviderBaseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    }),
    "https://token-plan.cn-beijing.maas.aliyuncs.com"
  );

  assert.equal(
    catalog.detectDashScopeKeyEndpointMismatch("sk-sp-abc123", "https://dashscope.aliyuncs.com"),
    "token_plan_key_on_payg"
  );
  assert.equal(
    catalog.detectDashScopeKeyEndpointMismatch(
      "sk-regular-123",
      "https://token-plan.cn-beijing.maas.aliyuncs.com"
    ),
    "payg_key_on_token_plan"
  );
  assert.equal(
    catalog.detectDashScopeKeyEndpointMismatch(
      "sk-sp-abc123",
      "https://token-plan.cn-beijing.maas.aliyuncs.com"
    ),
    null
  );
});

test("DashScope TTS offers model-specific voices and keeps custom voice IDs", async () => {
  const { getDashScopeTtsVoices, resolveDashScopeTtsVoice } = await import(
    "../dist-electron/shared/speechCatalog.js"
  );
  const plus = "qwen-audio-3.0-tts-plus";
  const flash = "qwen-audio-3.0-tts-flash";

  assert.deepEqual(getDashScopeTtsVoices(plus).map(({ id }) => id), [
    "longanlingxin", "longanlufeng",
  ]);
  assert.ok(getDashScopeTtsVoices("qwen3-tts-flash").some(({ id }) => id === "Chelsie"));
  assert.equal(resolveDashScopeTtsVoice(plus, "Chelsie"), "longanlingxin");
  assert.equal(resolveDashScopeTtsVoice(flash, "longanlingxin"), "longanfengyue");
  assert.equal(resolveDashScopeTtsVoice(plus, "longanlufeng"), "longanlufeng");
  assert.equal(resolveDashScopeTtsVoice(plus, "custom-voice-id"), "custom-voice-id");
});

test("DashScope pins the speech models only on the official Token Plan hosts", async () => {
  const { getDashScopeTokenPlanModels } = await import("../dist-electron/shared/speechCatalog.js");
  const models = { asr: "qwen-audio-3.0-asr-flash", tts: "qwen-audio-3.0-tts-plus" };
  assert.deepEqual(getDashScopeTokenPlanModels("https://token-plan.cn-beijing.maas.aliyuncs.com"), models);
  assert.deepEqual(getDashScopeTokenPlanModels("https://token-plan.ap-southeast-1.maas.aliyuncs.com"), models);
  assert.equal(getDashScopeTokenPlanModels("https://dashscope.aliyuncs.com"), null);
  assert.equal(getDashScopeTokenPlanModels("https://dashscope-intl.aliyuncs.com"), null);
  assert.equal(getDashScopeTokenPlanModels("https://speech-proxy.example.com"), null);
});

test("deepseek adapter handles multipart ASR, size guard, binary TTS, and error mapping", async () => {
  const { deepseekSpeechAdapter } = await import(
    "../dist-electron/speech/providers/deepseek.js"
  );
  const { SpeechError } = await import("../dist-electron/shared/speechTypes.js");

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/v1/tools/asr")) {
      return new Response(JSON.stringify({ text: "你好世界", duration_ms: 1400 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(new Uint8Array([82, 73, 70, 70, 1, 2, 3]), {
      status: 200,
      headers: { "content-type": "audio/wav" },
    });
  };

  const baseConfig = {
    kind: "deepseek",
    credentialMode: "custom",
    apiKey: "sk-ds-test",
    baseUrl: "https://api.deepseek.com/v1",
    volcAuthMode: "app_token",
    ttsVoice: "tide",
  };

  const asrRes = await deepseekSpeechAdapter.transcribe({
    config: baseConfig,
    audio: new Uint8Array([1, 2, 3, 4]),
    mimeType: "audio/wav",
    signal: new AbortController().signal,
    fetchImpl: mockFetch,
  });
  assert.equal(asrRes.text, "你好世界");
  assert.equal(asrRes.durationMs, 1400);
  assert.equal(calls[0].url, "https://api.deepseek.com/v1/tools/asr");
  assert.ok(calls[0].init.body instanceof FormData);

  const ttsRes = await deepseekSpeechAdapter.synthesize({
    config: baseConfig,
    text: "测试语音",
    stripMarkdown: true,
    signal: new AbortController().signal,
    fetchImpl: mockFetch,
  });
  assert.equal(calls[1].url, "https://api.deepseek.com/v1/tools/tts");
  const ttsBody = JSON.parse(calls[1].init.body);
  assert.equal(ttsBody.voice_id, "tide");
  assert.equal(ttsBody.filter_markdown, true);
  assert.equal(ttsRes.mimeType, "audio/wav");
  assert.equal(ttsRes.audio.byteLength, 7);

  // Over 8 MiB guard
  await assert.rejects(
    () =>
      deepseekSpeechAdapter.transcribe({
        config: baseConfig,
        audio: new Uint8Array(8 * 1024 * 1024 + 1),
        mimeType: "audio/wav",
        signal: new AbortController().signal,
        fetchImpl: mockFetch,
      }),
    (err) => err instanceof SpeechError && err.code === "AUDIO_TOO_LARGE"
  );

  // 401 maps to UNAUTHORIZED
  await assert.rejects(
    () =>
      deepseekSpeechAdapter.synthesize({
        config: baseConfig,
        text: "hi",
        signal: new AbortController().signal,
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 }),
      }),
    (err) => err instanceof SpeechError && err.code === "UNAUTHORIZED"
  );
});

test("dashscope adapter routes Token Plan, qwen3-asr/tts-flash, qwen-audio SpeechSynthesizer, and mismatch hints", async () => {
  const { dashscopeSpeechAdapter } = await import(
    "../dist-electron/speech/providers/dashscope.js"
  );
  const { SpeechError } = await import("../dist-electron/shared/speechTypes.js");

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith("https://oss.example.com/audio.mp3")) {
      return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    }
    const parsed = JSON.parse(init.body);
    if (parsed.model === "qwen3-asr-flash") {
      return new Response(
        JSON.stringify({
          output: {
            choices: [{ message: { content: [{ text: "百炼语音识别结果" }] } }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        output: { audio: { url: "https://oss.example.com/audio.mp3?Expires=999" } },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };

  const paygConfig = {
    kind: "dashscope",
    credentialMode: "custom",
    apiKey: "sk-test-payg",
    dashscopeEndpointPreset: "payg-cn",
    volcAuthMode: "app_token",
    asrModel: "qwen3-asr-flash",
    ttsModel: "qwen3-tts-flash",
    ttsVoice: "Cherry",
  };

  const asr = await dashscopeSpeechAdapter.transcribe({
    config: paygConfig,
    audio: new Uint8Array([1, 2, 3]),
    mimeType: "audio/wav",
    signal: new AbortController().signal,
    fetchImpl: mockFetch,
  });
  assert.equal(asr.text, "百炼语音识别结果");
  assert.equal(
    calls[0].url,
    "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
  );
  const asrPayload = JSON.parse(calls[0].init.body);
  assert.ok(
    asrPayload.input.messages[1].content[0].audio.startsWith("data:audio/wav;base64,")
  );

  // qwen3-tts-flash -> multimodal-generation + secondary OSS download without Auth header
  const tts1 = await dashscopeSpeechAdapter.synthesize({
    config: paygConfig,
    text: "你好",
    signal: new AbortController().signal,
    fetchImpl: mockFetch,
  });
  assert.equal(tts1.mimeType, "audio/mpeg");
  assert.equal(tts1.audio.byteLength, 4);
  assert.equal(JSON.parse(calls[1].init.body).model, "qwen3-tts-flash");
  assert.equal(calls[2].init?.headers, undefined);

  // Saved qwen3 selections on Token Plan should use its supported model and voice.
  const tts2 = await dashscopeSpeechAdapter.synthesize({
    config: {
      ...paygConfig,
      apiKey: "sk-sp-token-plan",
      dashscopeEndpointPreset: "token-plan-cn",
      ttsVoice: "Chelsie",
    },
    text: "你好",
    signal: new AbortController().signal,
    fetchImpl: mockFetch,
  });
  assert.equal(
    calls[3].url,
    "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer"
  );
  assert.deepEqual(JSON.parse(calls[3].init.body), {
    model: "qwen-audio-3.0-tts-plus",
    input: { text: "你好", voice: "longanlingxin", format: "mp3", sample_rate: 24000 },
  });
  assert.equal(tts2.mimeType, "audio/mpeg");
  assert.equal(tts2.audio.byteLength, 4);
  assert.equal(calls[4].init?.headers, undefined);

  // Key-endpoint mismatch hint on 401
  await assert.rejects(
    () =>
      dashscopeSpeechAdapter.synthesize({
        config: {
          ...paygConfig,
          apiKey: "sk-sp-token-plan",
        },
        text: "你好",
        signal: new AbortController().signal,
        fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
      }),
    (err) =>
      err instanceof SpeechError &&
      err.code === "UNAUTHORIZED" &&
      /Token Plan/.test(err.message)
  );
});

test("DashScope replaces a saved qwen3 ASR selection on Token Plan and parses its transcript", async () => {
  const { dashscopeSpeechAdapter } = await import("../dist-electron/speech/providers/dashscope.js");
  const config = {
    apiKey: "sk-sp-token-plan",
    dashscopeEndpointPreset: "token-plan-cn",
    asrModel: "qwen3-asr-flash",
  };
  const asr = await dashscopeSpeechAdapter.transcribe({
    config,
    audio: new Uint8Array([1, 2, 3]),
    mimeType: "audio/wav",
    signal: new AbortController().signal,
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation");
      assert.deepEqual(JSON.parse(init.body), {
        model: "qwen-audio-3.0-asr-flash",
        input: {
          messages: [{
            role: "user",
            content: [{ type: "input_audio", input_audio: { data: "data:audio/wav;base64,AQID" } }],
          }],
        },
        parameters: { format: "wav" },
      });
      return Response.json({ output: { text: "百炼语音识别结果" } });
    },
  });
  assert.equal(asr.text, "百炼语音识别结果");
});

test("a speech HTTP error with an empty JSON body reports the status and missing details", async () => {
  const { mapHttpError } = await import("../dist-electron/speech/providers/types.js");
  const error = mapHttpError("dashscope", 400, "{}");
  assert.equal(error.status, 400);
  assert.equal(error.code, "INVALID_INPUT");
  assert.equal(error.message, "HTTP 400（服务端未提供错误详情）");
});

test("DashScope rejects an incompatible explicit TTS model override on Token Plan", async () => {
  const { dashscopeSpeechAdapter } = await import("../dist-electron/speech/providers/dashscope.js");
  await assert.rejects(
    () => dashscopeSpeechAdapter.synthesize({
      config: { apiKey: "sk-sp-token-plan", dashscopeEndpointPreset: "token-plan-intl" },
      model: "qwen3-tts-flash",
      text: "你好",
      signal: new AbortController().signal,
      fetchImpl: async () => assert.fail("Invalid model should be rejected before fetch"),
    }),
    (err) => err.code === "INVALID_INPUT" && /qwen-audio-3\.0-tts-plus/.test(err.message)
  );
});

test("DashScope explains the 411 error when the selected voice is rejected", async () => {
  const { dashscopeSpeechAdapter } = await import("../dist-electron/speech/providers/dashscope.js");
  await assert.rejects(
    () => dashscopeSpeechAdapter.synthesize({
      config: {
        apiKey: "sk-sp-token-plan",
        dashscopeEndpointPreset: "token-plan-cn",
        ttsModel: "qwen-audio-3.0-tts-plus",
        ttsVoice: "custom-voice-id",
      },
      text: "你好",
      signal: new AbortController().signal,
      fetchImpl: async (_url, init) => {
        assert.equal(JSON.parse(init.body).input.voice, "custom-voice-id");
        return Response.json({
          code: "InvalidParameter",
          message: "[cosyvoice:]Engine error [411]: TTS speak operation failed",
        }, { status: 400 });
      },
    }),
    (err) => err.code === "INVALID_INPUT" && /音色是否与当前模型匹配/.test(err.message)
  );
});

test("volcengine adapter handles app_token & api_key headers, ASR status, and split NDJSON TTS chunks", async () => {
  const { volcengineSpeechAdapter } = await import(
    "../dist-electron/speech/providers/volcengine.js"
  );
  const { SpeechError } = await import("../dist-electron/shared/speechTypes.js");

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/api/v3/auc/bigmodel/recognize/flash")) {
      return new Response(
        JSON.stringify({
          result: { text: "火山豆包识别文本" },
          audio_info: { duration: 2100 },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-api-status-code": "20000000",
          },
        }
      );
    }

    // Simulate TCP chunk boundaries splitting an NDJSON JSON line right in the middle
    const part1 = Buffer.from("part-one-");
    const part2 = Buffer.from("part-two");
    const lines = [
      JSON.stringify({ code: 0, data: part1.toString("base64") }),
      JSON.stringify({ code: 0, data: part2.toString("base64") }),
      JSON.stringify({ code: 20000000, message: "success" }),
    ].join("\n") + "\n";

    const mid = Math.floor(lines.length / 2);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(lines.slice(0, mid)));
        controller.enqueue(new TextEncoder().encode(lines.slice(mid)));
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  };

  const appTokenConfig = {
    kind: "volcengine",
    credentialMode: "custom",
    volcAuthMode: "app_token",
    volcAppId: "app-123",
    volcAccessToken: "tok-456",
    volcAsrResourceId: "volc.bigasr.auc_turbo",
    volcTtsResourceId: "seed-tts-2.0",
    ttsVoice: "zh_female_vv_uranus_bigtts",
  };

  const asr = await volcengineSpeechAdapter.transcribe({
    config: appTokenConfig,
    audio: new Uint8Array([9, 8, 7]),
    mimeType: "audio/wav",
    signal: new AbortController().signal,
    fetchImpl: mockFetch,
  });
  assert.equal(asr.text, "火山豆包识别文本");
  assert.equal(asr.durationMs, 2100);
  assert.equal(calls[0].init.headers["X-Api-App-Key"], "app-123");
  assert.equal(calls[0].init.headers["X-Api-Access-Key"], "tok-456");
  assert.equal(calls[0].init.headers["X-Api-Resource-Id"], "volc.bigasr.auc_turbo");

  const tts = await volcengineSpeechAdapter.synthesize({
    config: { ...appTokenConfig, volcAuthMode: "api_key", apiKey: "volc-api-key-789" },
    text: "你好火山",
    signal: new AbortController().signal,
    fetchImpl: mockFetch,
  });
  assert.equal(calls[1].init.headers["X-Api-Key"], "volc-api-key-789");
  assert.equal(calls[1].init.headers["X-Api-Resource-Id"], "seed-tts-2.0");
  assert.equal(Buffer.from(tts.audio).toString("utf8"), "part-one-part-two");

  // Volcengine custom error code inside NDJSON chunk throws SpeechError
  await assert.rejects(
    () =>
      volcengineSpeechAdapter.synthesize({
        config: appTokenConfig,
        text: "fail",
        signal: new AbortController().signal,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ code: 45000010, message: "invalid access token" }) + "\n",
            { status: 200 }
          ),
      }),
    (err) => err instanceof SpeechError && err.code === "UNAUTHORIZED"
  );
});

test("macOS entitlements, electron-builder Info.plist, and i18n speech keys stay in sync", () => {
  const plistMain = readRepoFile("../desktop/macos/entitlements.mac.plist");
  const plistInherit = readRepoFile("../desktop/macos/entitlements.mac.inherit.plist");
  const builderYml = readRepoFile("../electron-builder.yml");

  assert.match(plistMain, /com\.apple\.security\.device\.audio-input/);
  assert.match(plistInherit, /com\.apple\.security\.device\.audio-input/);
  assert.match(builderYml, /NSMicrophoneUsageDescription:/);

  const en = JSON.parse(readRepoFile("../src/locales/en.json"));
  const zh = JSON.parse(readRepoFile("../src/locales/zh-CN.json"));
  assert.equal(en.settings.tabs.speech, "Voice");
  assert.equal(zh.settings.tabs.speech, "语音");

  const collectKeys = (obj, prefix = "") =>
    Object.entries(obj).flatMap(([k, v]) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? collectKeys(v, `${prefix}${k}.`)
        : [`${prefix}${k}`]
    );
  assert.deepEqual(
    collectKeys(en.speech).sort(),
    collectKeys(zh.speech).sort(),
    "en.json and zh-CN.json speech keys must match"
  );
});

test("voice input uses click-to-record inline pill, waveform, and borderless toolbar icons", () => {
  const voiceButtonSource = readRepoFile("../src/components/CLI/VoiceInputButton.tsx");
  const voiceCssSource = readRepoFile("../src/components/CLI/VoiceControls.css");
  const stylesSource = readRepoFile("../styles.css");
  const en = JSON.parse(readRepoFile("../src/locales/en.json"));
  const zh = JSON.parse(readRepoFile("../src/locales/zh-CN.json"));

  for (const token of [
    "voice-recording-pill",
    "voice-waveform",
    "voice-wave-bar",
    "voice-pill-cancel",
    "voice-pill-confirm",
    "onClick={() => void startRecording()}",
    "closeSession(session, true)",
    "void finishRecording(session)",
    "Escape",
  ]) {
    assert.ok(voiceButtonSource.includes(token), `VoiceInputButton.tsx missing ${token}`);
  }
  assert.doesNotMatch(voiceButtonSource, /setPointerCapture|releaseOnBlur/);

  for (const selector of [
    ".voice-recording-pill",
    ".voice-waveform",
    ".voice-wave-bar",
    ".composer-tail:has(.voice-recording-pill) .scheduled-send",
    ".new-task-toolbar-tail:has(.voice-recording-pill) .scheduled-send",
  ]) {
    assert.ok(voiceCssSource.includes(selector), `VoiceControls.css missing ${selector}`);
  }

  assert.match(
    stylesSource,
    /\.voice-mic-btn,\s*\.scheduled-send-trigger\s*\{[^}]*border:\s*0;/m
  );

  for (const key of [
    "voiceInput",
    "recordingVoiceInput",
    "cancelVoiceInput",
    "confirmVoiceInput",
    "recordingTooShort",
  ]) {
    assert.equal(typeof en.speech[key], "string", `missing en.speech.${key}`);
    assert.equal(typeof zh.speech[key], "string", `missing zh.speech.${key}`);
  }
  assert.equal("releaseVoiceInput" in en.speech, false);
  assert.equal("releaseVoiceInput" in zh.speech, false);
});

test("direct dictation requires explicit confirmation and an empty composer without context", async () => {
  const { canSendDictation, insertDictation, recordingTime } = await importTranspiledTs("../electron/shared/speechDictation.ts");
  assert.equal(canSendDictation("send", "", false, "confirm"), true);
  for (const reason of ["limit", "retry", "shortcut"]) {
    assert.equal(canSendDictation("send", "", false, reason), false);
  }
  for (const old of ["draft", " ", "已有草稿"]) {
    assert.equal(canSendDictation("send", old, false, "confirm"), false);
  }
  assert.equal(canSendDictation("send", "", true, "confirm"), false);
  assert.equal(canSendDictation("insert", "", false, "confirm"), false);
  assert.equal(canSendDictation(undefined, "", false, "confirm"), false);
  assert.deepEqual(insertDictation("帮我总结", 2, 4, "整理"), { value: "帮我整理", caret: 4 });
  assert.deepEqual(insertDictation("startend", 5, 5, "middle"), { value: "start middle end", caret: 12 });
  assert.equal(recordingTime(0), "00:00");
  assert.equal(recordingTime(115), "01:55");
});

test("local cleanup preserves codes, numbers, negations and the unedited fallback", async () => {
  const { tidyDictation, voiceErrorKind } = await importTranspiledTs("../electron/shared/speechDictation.ts");
  assert.equal(tidyDictation("嗯，帮我，帮我整理。第一、复盘。第二、计划。"), "帮我整理。\n第一、复盘。\n第二、计划。");
  assert.equal(tidyDictation("Um, please, please send 22 22"), "please send 22 22");
  for (const input of ["不要，不要提交", "AB AB 123 123", "git status", "嗯，"]) {
    assert.equal(tidyDictation(input), input);
  }
  assert.equal(voiceErrorKind("NotAllowedError"), "permission");
  assert.equal(voiceErrorKind("语音服务请求超时"), "timeout");
  assert.equal(voiceErrorKind("HTTP 401"), "credentials");
});

test("pausing during synthesis suppresses playback until resume, then supports rate, seek and stop", async () => {
  const source = ts.transpileModule(readRepoFile("../src/services/speech/player.ts"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const moduleExports = {};
  const synthesized = Promise.withResolvers();
  const started = Promise.withResolvers();
  let plays = 0;
  runInNewContext(source, {
    exports: moduleExports, crypto, Blob, URL, Error,
    Audio: class {
      duration = 16;
      currentTime = 0;
      async play() { this.paused = false; plays++; started.resolve(this); }
      pause() { this.paused = true; }
      removeAttribute() {}
      load() {}
    },
    require(id) {
      if (id === "./client") return { speechClient: { synthesize: () => synthesized.promise } };
      if (id.endsWith("/speechText")) return { cleanTextForSpeech: text => text, chunkTextForSpeech: text => [text] };
      if (id === "i18next") return {};
      throw new Error(id);
    },
  });
  const player = moduleExports.speechPlayer;
  const reading = player.speakMessage("msg", "Hello", {});
  assert.equal(player.getSnapshot().status, "loading");
  player.pause();
  synthesized.resolve({ audio: new Uint8Array([1]), mimeType: "audio/wav" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(plays, 0);
  assert.equal(player.getSnapshot().status, "paused");
  player.setRate(1.25);
  player.resume();
  const element = await started.promise;
  assert.equal(element.playbackRate, 1.25);
  assert.equal(player.getSnapshot().text, "Hello");
  player.seek(0.25);
  element.ontimeupdate();
  assert.equal(element.currentTime, 4);
  assert.equal(player.getSnapshot().progress, 0.25);
  player.pause();
  assert.ok(element.paused);
  player.setRate(1.75);
  player.resume();
  assert.equal(plays, 2);
  assert.equal(element.playbackRate, 1.75);
  player.stop();
  await reading;
  assert.equal(player.getSnapshot().status, "idle");
  assert.equal(element.ontimeupdate, null);
});

test("speech IPC enforces a single microphone owner and rolls back shortcut changes on error", async () => {
  const { EventEmitter } = await import("node:events");
  const source = ts.transpileModule(readRepoFile("../electron/speech/ipc.ts"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const moduleExports = {};
  const handlers = {};
  const captureChanges = [], shortcuts = [], savedBy = [];
  let conflict = false, diskError = false;
  let prefs = { voiceShortcut: false };
  runInNewContext(source, {
    exports: moduleExports,
    require(id) {
      if (id === "electron" || id === "./service.js") return {};
      if (id === "../invokeRegistry.js") return { registerHandler: (name, fn) => { handlers[name] = fn; } };
      if (id === "./storage.js") return {
        getSpeechPreferences: () => prefs,
        saveSpeechPreferences(patch) {
          if (diskError) throw new Error("write failed");
          prefs = { ...prefs, ...patch };
          return prefs;
        },
      };
      throw new Error(id);
    },
  });
  moduleExports.registerSpeechIpc(
    sender => savedBy.push(sender),
    enabled => { shortcuts.push(enabled); return !conflict; },
    value => captureChanges.push(value)
  );
  const main = { sender: new EventEmitter() };
  const mini = { sender: new EventEmitter() };
  const capture = handlers["speech:capture"];
  const active = handlers["speech:captureStatus"];
  assert.equal(capture(main, true), true);
  assert.equal(capture(mini, true), false);
  capture(mini, false);
  assert.equal(active(), true);
  main.sender.emit("render-process-gone");
  assert.equal(capture(mini, true), true);
  main.sender.emit("destroyed");
  assert.equal(active(), true);
  mini.sender.emit("did-start-loading");
  assert.equal(active(), false);
  assert.deepEqual(captureChanges, [true, false, true, false]);
  const enable = () => handlers["speech:savePreferences"](main, { voiceShortcut: true });
  conflict = true;
  assert.throws(enable, /speech_shortcut_unavailable/);
  assert.equal(prefs.voiceShortcut, false);
  conflict = false;
  diskError = true;
  assert.throws(enable, /write failed/);
  assert.deepEqual(shortcuts, [true, true, false]);
  diskError = false;
  enable();
  assert.equal(prefs.voiceShortcut, true);
  assert.deepEqual(savedBy, [main.sender]);
});
