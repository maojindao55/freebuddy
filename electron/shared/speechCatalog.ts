import type {
  DashScopeEndpointPreset,
  SpeechOperation,
  SpeechOperationMode,
  SpeechPreferences,
  SpeechProviderConfig,
  SpeechProviderKind,
} from "./speechTypes.js";

export const SPEECH_ONLY_PROVIDER_KINDS = [
  "deepseek",
  "dashscope",
  "volcengine",
] as const;

export const SPEECH_PROVIDER_KINDS: readonly SpeechProviderKind[] = [...SPEECH_ONLY_PROVIDER_KINDS, "openai"];

export function speechConnectionId(kind: SpeechProviderKind, linkedProviderId?: string): string {
  return linkedProviderId ? `linked:${linkedProviderId}` : kind;
}

type SpeechConnection = { id: string; enabled?: boolean; hasKey: boolean; baseUrl: string };

export function hasSpeechCredentials(
  config: SpeechProviderConfig | undefined,
  connection?: SpeechConnection
): boolean {
  if (!config) return false;
  if (config.kind === "volcengine") {
    return config.volcAuthMode === "api_key"
      ? config.hasApiKey
      : Boolean(config.volcAppId?.trim() && config.hasVolcAccessToken);
  }
  if (config.credentialMode === "linked_provider") {
    return Boolean(connection?.id === config.linkedProviderId && connection?.enabled && connection.hasKey);
  }
  return config.hasApiKey;
}

export function getSpeechOperationMode(
  config: Pick<SpeechProviderConfig, "kind" | "asrMode" | "ttsMode">,
  target: SpeechOperation,
): SpeechOperationMode {
  return (target === "asr" ? config.asrMode : config.ttsMode) ?? (config.kind === "openai" ? "off" : "native");
}

export function canUseNativeSpeech(kind: SpeechProviderKind, linkedBaseUrl?: string): boolean {
  return kind !== "openai" && (linkedBaseUrl === undefined || inferLinkedSpeechKind(linkedBaseUrl) === kind);
}

export function isSpeechOperationConfigured(
  config: Pick<SpeechProviderConfig, "kind" | "asrMode" | "ttsMode" | "asrModel" | "ttsModel" | "ttsVoice">,
  target: SpeechOperation,
  linkedBaseUrl?: string,
): boolean {
  const mode = getSpeechOperationMode(config, target);
  if (mode === "native") return canUseNativeSpeech(config.kind, linkedBaseUrl);
  if (mode === "openai" && linkedBaseUrl && config.kind !== "volcengine") {
    return target === "asr" ? Boolean(config.asrModel?.trim()) : Boolean(config.ttsModel?.trim() && config.ttsVoice?.trim());
  }
  return false;
}

export function isSpeechProviderReady(
  config: SpeechProviderConfig | undefined,
  linkedProviders: readonly SpeechConnection[],
  target: SpeechOperation,
): boolean {
  if (!config?.enabled) return false;
  const connection = linkedProviders.find(({ id }) => id === config.linkedProviderId);
  return hasSpeechCredentials(config, connection) && isSpeechOperationConfigured(config, target, connection?.baseUrl);
}

export const DASHSCOPE_ENDPOINT_ORIGINS: Record<
  Exclude<DashScopeEndpointPreset, "custom">,
  string
> = {
  "payg-cn": "https://dashscope.aliyuncs.com",
  "payg-intl": "https://dashscope-intl.aliyuncs.com",
  "token-plan-cn": "https://token-plan.cn-beijing.maas.aliyuncs.com",
  "token-plan-intl": "https://token-plan.ap-southeast-1.maas.aliyuncs.com",
};

export interface SpeechVoicePreset {
  id: string;
  label: string;
  resourceId?: string;
}

export interface SpeechModelPreset {
  id: string;
  label: string;
}

export interface SpeechProviderCatalogEntry {
  kind: SpeechProviderKind;
  defaultBaseUrl: string;
  consoleUrl: string;
  docsUrl: string;
  asrModels: readonly SpeechModelPreset[];
  ttsModels: readonly SpeechModelPreset[];
  ttsVoices: readonly SpeechVoicePreset[];
  volcAsrResourceIds?: readonly SpeechModelPreset[];
  volcTtsResourceIds?: readonly SpeechModelPreset[];
}

export const SPEECH_CATALOG: Record<SpeechProviderKind, SpeechProviderCatalogEntry> = {
  openai: {
    kind: "openai",
    defaultBaseUrl: "",
    consoleUrl: "",
    docsUrl: "",
    asrModels: [],
    ttsModels: [],
    ttsVoices: [],
  },
  deepseek: {
    kind: "deepseek",
    defaultBaseUrl: "https://api.deepseek.com",
    consoleUrl: "https://platform.deepseek.com/api_keys",
    docsUrl: "https://api-docs.deepseek.com/",
    asrModels: [{ id: "deepseek-asr", label: "DeepSeek ASR (/v1/tools/asr)" }],
    ttsModels: [{ id: "deepseek-tts", label: "DeepSeek TTS (/v1/tools/tts)" }],
    ttsVoices: [
      { id: "stella", label: "Stella (海星 · 女声)" },
      { id: "tide", label: "Tide (暗潮 · 男声)" },
    ],
  },
  dashscope: {
    kind: "dashscope",
    defaultBaseUrl: DASHSCOPE_ENDPOINT_ORIGINS["payg-cn"],
    consoleUrl: "https://bailian.console.aliyun.com/",
    docsUrl: "https://help.aliyun.com/zh/model-studio/",
    asrModels: [
      { id: "qwen3-asr-flash", label: "qwen3-asr-flash (推荐 · 同步识别)" },
      { id: "qwen-audio-3.0-asr-flash", label: "qwen-audio-3.0-asr-flash" },
    ],
    ttsModels: [
      { id: "qwen3-tts-flash", label: "qwen3-tts-flash (推荐)" },
      { id: "qwen-audio-3.0-tts-flash", label: "qwen-audio-3.0-tts-flash" },
      { id: "qwen-audio-3.0-tts-plus", label: "qwen-audio-3.0-tts-plus" },
    ],
    ttsVoices: [
      { id: "Cherry", label: "Cherry (芊悦 · 亲切女声)" },
      { id: "Ethan", label: "Ethan (晨煦 · 阳光男声)" },
      { id: "Serena", label: "Serena (苏瑶 · 温柔女声)" },
      { id: "Chelsie", label: "Chelsie (千雪 · 二次元)" },
      { id: "Nofish", label: "Nofish (不吃鱼 · 设计师)" },
      { id: "Jennifer", label: "Jennifer (詹妮弗 · 电影女声)" },
      { id: "Ryan", label: "Ryan (甜茶 · 活力男声)" },
      { id: "Katerina", label: "Katerina (卡捷琳娜 · 御姐)" },
      { id: "Elias", label: "Elias (墨讲师 · 学术)" },
      { id: "Jada", label: "Jada (上海话 · 阿珍)" },
      { id: "Dylan", label: "Dylan (北京话 · 晓东)" },
      { id: "Sunny", label: "Sunny (四川话 · 晴儿)" },
      { id: "Li", label: "Li (南京话 · 老李)" },
      { id: "Marcus", label: "Marcus (陕西话 · 秦川)" },
      { id: "Roy", label: "Roy (闽南语 · 阿杰)" },
      { id: "Peter", label: "Peter (天津话 · 李彼得)" },
      { id: "Rocky", label: "Rocky (粤语 · 阿强)" },
      { id: "Kiki", label: "Kiki (粤语 · 阿清)" },
      { id: "Eric", label: "Eric (四川话 · 程川)" },
    ],
  },
  volcengine: {
    kind: "volcengine",
    defaultBaseUrl: "https://openspeech.bytedance.com",
    consoleUrl: "https://console.volcengine.com/speech/app",
    docsUrl: "https://www.volcengine.com/docs/6561",
    asrModels: [{ id: "bigmodel", label: "豆包录音文件识别极速版 (bigmodel)" }],
    ttsModels: [
      { id: "seed-tts-2.0", label: "豆包语音合成大模型 2.0 (seed-tts-2.0)" },
      { id: "seed-tts-1.0", label: "豆包语音合成大模型 1.0 (seed-tts-1.0)" },
    ],
    volcAsrResourceIds: [
      { id: "volc.bigasr.auc_turbo", label: "volc.bigasr.auc_turbo (录音极速版)" },
    ],
    volcTtsResourceIds: [
      { id: "seed-tts-2.0", label: "seed-tts-2.0 (豆包语音合成 2.0)" },
      { id: "seed-tts-1.0", label: "seed-tts-1.0 (豆包语音合成 1.0)" },
    ],
    ttsVoices: [
      { id: "zh_female_vv_uranus_bigtts", label: "Vivi 2.0 (通用女声 · 2.0)", resourceId: "seed-tts-2.0" },
      { id: "zh_female_xiaohe_uranus_bigtts", label: "小何 2.0 (自然女声 · 2.0)", resourceId: "seed-tts-2.0" },
      { id: "zh_male_m191_uranus_bigtts", label: "云舟 2.0 (沉稳男声 · 2.0)", resourceId: "seed-tts-2.0" },
      { id: "zh_male_taocheng_uranus_bigtts", label: "小天 2.0 (活力男声 · 2.0)", resourceId: "seed-tts-2.0" },
      { id: "zh_female_shuangkuaisisi_moon_bigtts", label: "爽快思思 (1.0)", resourceId: "seed-tts-1.0" },
      { id: "zh_male_wennuanahu_moon_bigtts", label: "温暖阿虎 (1.0)", resourceId: "seed-tts-1.0" },
      { id: "zh_female_tianmeixiaoyuan_moon_bigtts", label: "甜美小媛 (1.0)", resourceId: "seed-tts-1.0" },
      { id: "zh_male_shaonianzixin_moon_bigtts", label: "少年梓辛 (1.0)", resourceId: "seed-tts-1.0" },
    ],
  },
};

// Qwen-Audio and Qwen3 TTS use separate system voice lists.
const QWEN_AUDIO_TTS_VOICES: Readonly<Record<string, readonly SpeechVoicePreset[]>> = {
  "qwen-audio-3.0-tts-plus": [
    { id: "longanlingxin", label: "龙安灵心 (longanlingxin)" },
    { id: "longanlufeng", label: "龙安鲁风 (longanlufeng)" },
  ],
  "qwen-audio-3.0-tts-flash": [
    { id: "longanfengyue", label: "龙安风悦 (longanfengyue)" },
    { id: "longanyuanfei", label: "龙安元妃 (longanyuanfei)" },
    { id: "longanlingxi", label: "龙安灵希 (longanlingxi)" },
    { id: "longanxiaoxin", label: "龙安小昕 (longanxiaoxin)" },
  ],
};

export function getDashScopeTtsVoices(model: string): readonly SpeechVoicePreset[] {
  const id = model.trim().toLowerCase();
  if (!id || /^qwen3-tts-flash(?:-\d{4}-\d{2}-\d{2})?$/.test(id)) {
    return SPEECH_CATALOG.dashscope.ttsVoices;
  }
  return Object.hasOwn(QWEN_AUDIO_TTS_VOICES, id) ? QWEN_AUDIO_TTS_VOICES[id] : [];
}

export function resolveDashScopeTtsVoice(model: string, voice?: string): string {
  const selected = voice?.trim() ?? "";
  const presets = getDashScopeTtsVoices(model);
  const defaultVoice = presets[0]?.id;
  if (!defaultVoice) return selected;
  if (!selected || presets.some(({ id }) => id === selected)) return selected || defaultVoice;

  // Old configurations could save a system voice from a different model.
  const otherPresets = [SPEECH_CATALOG.dashscope.ttsVoices, ...Object.values(QWEN_AUDIO_TTS_VOICES)];
  return otherPresets.some((voices) => voices.some(({ id }) => id === selected))
    ? defaultVoice
    : selected;
}

export const DEFAULT_SPEECH_PREFERENCES: SpeechPreferences = {
  activeAsrProvider: null,
  activeTtsProvider: null,
  asrAfterTranscribe: "insert",
  asrInputDeviceId: "",
  asrMode: "live",
  asrCleanup: false,
  voiceShortcut: false,
  announceTasks: false,
  ttsPlaybackRate: 1.0,
  ttsStripCodeBlocks: true,
  ttsStripMarkdown: true,
  ttsMaxChunkChars: 500,
};

export function defaultSpeechProviderConfig(kind: SpeechProviderKind): SpeechProviderConfig {
  switch (kind) {
    case "openai":
      return {
        id: kind, kind, enabled: false, credentialMode: "linked_provider", hasApiKey: false,
      };
    case "deepseek":
      return {
        id: kind,
        kind: "deepseek",
        enabled: false,
        credentialMode: "custom",
        hasApiKey: false,
        baseUrl: SPEECH_CATALOG.deepseek.defaultBaseUrl,
        asrModel: "deepseek-asr",
        ttsModel: "deepseek-tts",
        ttsVoice: "stella",
        ttsFormat: "wav",
        ttsSampleRate: 24000,
        lastHealth: "unknown",
      };
    case "dashscope":
      return {
        id: kind,
        kind: "dashscope",
        enabled: false,
        credentialMode: "custom",
        hasApiKey: false,
        baseUrl: DASHSCOPE_ENDPOINT_ORIGINS["payg-cn"],
        dashscopeEndpointPreset: "payg-cn",
        asrModel: "qwen3-asr-flash",
        ttsModel: "qwen3-tts-flash",
        ttsVoice: "Cherry",
        ttsFormat: "mp3",
        ttsSampleRate: 24000,
        lastHealth: "unknown",
      };
    case "volcengine":
      return {
        id: kind,
        kind: "volcengine",
        enabled: false,
        credentialMode: "custom",
        hasApiKey: false,
        hasVolcAccessToken: false,
        baseUrl: SPEECH_CATALOG.volcengine.defaultBaseUrl,
        volcAuthMode: "app_token",
        volcAsrResourceId: "volc.bigasr.auc_turbo",
        volcTtsResourceId: "seed-tts-2.0",
        asrModel: "bigmodel",
        ttsModel: "seed-tts-2.0",
        ttsVoice: "zh_female_vv_uranus_bigtts",
        ttsFormat: "mp3",
        ttsSampleRate: 24000,
        lastHealth: "unknown",
      };
  }
}

function normalizeOriginCandidate(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    // Strip standard DashScope suffixes if user pasted a full compatible-mode or API path.
    const cleanPath = parsed.pathname
      .replace(/\/+$/, "")
      .replace(/\/compatible-mode\/v1$/i, "")
      .replace(/\/apps\/anthropic$/i, "")
      .replace(/\/api\/v1.*$/i, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export function inferDashScopePresetFromUrl(rawUrl: string | undefined): DashScopeEndpointPreset | null {
  const normalized = normalizeOriginCandidate(rawUrl);
  if (!normalized) return null;
  let host = "";
  try {
    host = new URL(normalized).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === "dashscope.aliyuncs.com") return "payg-cn";
  if (host === "dashscope-intl.aliyuncs.com") return "payg-intl";
  if (host === "token-plan.cn-beijing.maas.aliyuncs.com") return "token-plan-cn";
  if (host === "token-plan.ap-southeast-1.maas.aliyuncs.com") return "token-plan-intl";
  if (host.endsWith(".maas.aliyuncs.com") || host.endsWith(".aliyuncs.com")) return "custom";
  return null;
}

export function inferLinkedSpeechKind(baseUrl: string): SpeechProviderKind | null {
  const origin = normalizeOriginCandidate(baseUrl);
  if (!origin) return null;
  const url = new URL(origin);
  if (url.protocol !== "https:") return null;
  if (url.hostname === "api.deepseek.com") return "deepseek";
  const preset = inferDashScopePresetFromUrl(origin);
  if ((preset && preset !== "custom") ||
    /^[\w-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(url.hostname)) {
    return "dashscope";
  }
  return null;
}

const DASHSCOPE_TOKEN_PLAN_MODELS = {
  asr: "qwen-audio-3.0-asr-flash",
  tts: "qwen-audio-3.0-tts-plus",
} as const;

export function getDashScopeTokenPlanModels(origin: string) {
  const preset = inferDashScopePresetFromUrl(origin);
  return preset === "token-plan-cn" || preset === "token-plan-intl"
    ? DASHSCOPE_TOKEN_PLAN_MODELS
    : null;
}

interface LinkedSpeechPreset {
  asr?: { mode: Exclude<SpeechOperationMode, "off">; model: string };
  tts?: { mode: Exclude<SpeechOperationMode, "off">; model: string; voice: string };
}

const OPENAI_LINKED_SPEECH_PRESETS: Readonly<Record<string, LinkedSpeechPreset>> = {
  "https://api.senseaudio.cn/v1": {
    asr: { mode: "openai", model: "senseaudio-asr-pro-1.5-260319" },
  },
};

export function getLinkedSpeechPreset(kind: SpeechProviderKind, baseUrl: string): LinkedSpeechPreset | undefined {
  if (kind === "openai") {
    if (!URL.canParse(baseUrl)) return undefined;
    const url = new URL(baseUrl);
    const path = url.pathname.replace(/\/+$/, "") || "/v1";
    return OPENAI_LINKED_SPEECH_PRESETS[`${url.origin}${path}`];
  }
  if (!canUseNativeSpeech(kind, baseUrl)) return undefined;
  const defaults = defaultSpeechProviderConfig(kind);
  const tokenPlan = kind === "dashscope" ? getDashScopeTokenPlanModels(baseUrl) : null;
  const asrModel = tokenPlan?.asr ?? defaults.asrModel;
  const ttsModel = tokenPlan?.tts ?? defaults.ttsModel;
  const ttsVoice = tokenPlan ? resolveDashScopeTtsVoice(tokenPlan.tts) : defaults.ttsVoice;
  return {
    asr: asrModel ? { mode: "native", model: asrModel } : undefined,
    tts: ttsModel && ttsVoice ? { mode: "native", model: ttsModel, voice: ttsVoice } : undefined,
  };
}

export function prefillSpeechProviderConfig(
  kind: SpeechProviderKind,
  saved?: SpeechProviderConfig,
  preset?: LinkedSpeechPreset,
): SpeechProviderConfig {
  const config = saved ?? defaultSpeechProviderConfig(kind);
  if (!preset) return config;

  const asrMode = saved?.asrMode ?? preset.asr?.mode;
  const ttsMode = saved?.ttsMode ?? preset.tts?.mode;
  const asr = preset.asr?.mode === asrMode ? preset.asr : undefined;
  const tts = preset.tts?.mode === ttsMode ? preset.tts : undefined;
  return {
    ...config,
    asrMode,
    ttsMode,
    asrModel: saved?.asrModel?.trim() ? saved.asrModel : asr?.model ?? config.asrModel,
    ttsModel: saved?.ttsModel?.trim() ? saved.ttsModel : tts?.model ?? config.ttsModel,
    ttsVoice: saved?.ttsVoice?.trim() ? saved.ttsVoice : tts?.voice ?? config.ttsVoice,
  };
}

export function resolveDashScopeOrigin(options: {
  preset?: DashScopeEndpointPreset;
  customBaseUrl?: string;
  linkedProviderBaseUrl?: string;
}): string {
  if (options.preset === "custom") {
    return (
      normalizeOriginCandidate(options.customBaseUrl) ??
      normalizeOriginCandidate(options.linkedProviderBaseUrl) ??
      DASHSCOPE_ENDPOINT_ORIGINS["payg-cn"]
    );
  }
  if (options.preset && options.preset in DASHSCOPE_ENDPOINT_ORIGINS) {
    return DASHSCOPE_ENDPOINT_ORIGINS[options.preset];
  }
  if (options.linkedProviderBaseUrl) {
    const inferred = inferDashScopePresetFromUrl(options.linkedProviderBaseUrl);
    if (inferred && inferred !== "custom") {
      return DASHSCOPE_ENDPOINT_ORIGINS[inferred];
    }
    if (inferred === "custom") {
      const normalized = normalizeOriginCandidate(options.linkedProviderBaseUrl);
      if (normalized) return normalized;
    }
  }
  return normalizeOriginCandidate(options.customBaseUrl) ?? DASHSCOPE_ENDPOINT_ORIGINS["payg-cn"];
}

export type DashScopeKeyMismatch = "token_plan_key_on_payg" | "payg_key_on_token_plan" | null;

export function detectDashScopeKeyEndpointMismatch(
  apiKey: string | undefined,
  origin: string
): DashScopeKeyMismatch {
  const key = (apiKey ?? "").trim();
  if (!key) return null;
  let host = "";
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
  const isTokenPlanKey = key.startsWith("sk-sp-");
  const isTokenPlanHost = host.startsWith("token-plan.") && host.endsWith(".maas.aliyuncs.com");
  const isPaygHost = host === "dashscope.aliyuncs.com" || host === "dashscope-intl.aliyuncs.com";

  if (isTokenPlanKey && isPaygHost) return "token_plan_key_on_payg";
  if (!isTokenPlanKey && isTokenPlanHost) return "payg_key_on_token_plan";
  return null;
}
