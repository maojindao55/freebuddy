import { getDb } from "../cli/db.js";
import { getProvider, getProviderApiKey } from "../cli/providers.js";
import { getSetting, setSetting } from "../cli/settings.js";
import { decryptSecret, encryptSecret, redactApiKey } from "../cli/store.js";
import {
  DEFAULT_SPEECH_PREFERENCES,
  SPEECH_ONLY_PROVIDER_KINDS,
  SPEECH_PROVIDER_KINDS,
  defaultSpeechProviderConfig,
  getSpeechOperationMode,
  isSpeechOperationConfigured,
  speechConnectionId,
} from "../shared/speechCatalog.js";
import {
  SpeechError,
  type DashScopeEndpointPreset,
  type SpeechConfigSnapshot,
  type SpeechCredentialMode,
  type SpeechHealth,
  type SpeechOperation,
  type SpeechOperationMode,
  type SpeechPreferences,
  type SpeechProviderConfig,
  type SpeechProviderConfigUpdate,
  type SpeechProviderKind,
  type SpeechTtsFormat,
  type VolcengineAuthMode,
} from "../shared/speechTypes.js";

const SPEECH_PREFERENCES_KEY = "speech.preferences.v2";

interface SpeechProviderRow {
  id: string;
  kind: string;
  enabled: number;
  credential_mode: string;
  linked_provider_id: string | null;
  api_key_encrypted: string | null;
  api_key_preview: string | null;
  base_url: string | null;
  dashscope_endpoint_preset: string | null;
  volc_auth_mode: string | null;
  volc_app_id: string | null;
  volc_access_token_encrypted: string | null;
  volc_access_token_preview: string | null;
  volc_asr_resource_id: string | null;
  volc_tts_resource_id: string | null;
  asr_mode: string | null;
  tts_mode: string | null;
  asr_model: string | null;
  tts_model: string | null;
  tts_voice: string | null;
  tts_format: string | null;
  tts_sample_rate: number | null;
  last_health: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
  last_checked_at: string | null;
  updated_at: string;
}

export interface ResolvedSpeechRuntimeConfig {
  id: string;
  kind: SpeechProviderKind;
  credentialMode: SpeechCredentialMode;
  linkedProviderId?: string;
  linkedProviderBaseUrl?: string;
  apiKey?: string;
  baseUrl?: string;
  dashscopeEndpointPreset?: DashScopeEndpointPreset;
  volcAuthMode: VolcengineAuthMode;
  volcAppId?: string;
  volcAccessToken?: string;
  volcAsrResourceId?: string;
  volcTtsResourceId?: string;
  asrMode?: SpeechOperationMode;
  ttsMode?: SpeechOperationMode;
  asrModel?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsFormat?: SpeechTtsFormat;
  ttsSampleRate?: number;
}

function isSpeechProviderKind(value: unknown): value is SpeechProviderKind {
  return (
    typeof value === "string" &&
    (SPEECH_PROVIDER_KINDS as readonly string[]).includes(value)
  );
}

function normalizeOptionalUrl(raw: string | null | undefined): string | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SpeechError("INVALID_INPUT", "Base URL 格式不正确，需以 http:// 或 https:// 开头");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SpeechError("INVALID_INPUT", "Base URL 格式不正确，需以 http:// 或 https:// 开头");
  }
  return trimmed;
}

function normalizeOptionalString(raw: string | null | undefined): string | undefined {
  if (raw == null) return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, min), max);
}

function normalizeCredentialMode(
  kind: SpeechProviderKind,
  raw: string | null | undefined
): SpeechCredentialMode {
  if (kind === "volcengine") return "custom";
  if (kind === "openai") return "linked_provider";
  return raw === "linked_provider" ? "linked_provider" : "custom";
}

function normalizeSpeechMode(raw: unknown): SpeechOperationMode | undefined {
  return raw === "native" || raw === "openai" || raw === "off" ? raw : undefined;
}

function normalizeDashScopePreset(raw: string | null | undefined): DashScopeEndpointPreset | undefined {
  if (
    raw === "payg-cn" ||
    raw === "payg-intl" ||
    raw === "token-plan-cn" ||
    raw === "token-plan-intl" ||
    raw === "custom"
  ) {
    return raw;
  }
  return undefined;
}

function normalizeVolcAuthMode(raw: string | null | undefined): VolcengineAuthMode {
  return raw === "api_key" ? "api_key" : "app_token";
}

function normalizeTtsFormat(raw: string | null | undefined): SpeechTtsFormat | undefined {
  if (raw === "wav" || raw === "mp3" || raw === "pcm") return raw;
  return undefined;
}

function rowToConfig(kind: SpeechProviderKind, row?: SpeechProviderRow): SpeechProviderConfig {
  const defaults = defaultSpeechProviderConfig(kind);
  if (!row) return defaults;

  const credentialMode = normalizeCredentialMode(kind, row.credential_mode);
  const asrMode = normalizeSpeechMode(row.asr_mode);
  const ttsMode = normalizeSpeechMode(row.tts_mode);
  return {
    id: row.id,
    kind,
    enabled: row.enabled !== 0,
    credentialMode,
    ...(row.linked_provider_id ? { linkedProviderId: row.linked_provider_id } : {}),
    hasApiKey: Boolean(row.api_key_encrypted),
    ...(row.api_key_preview ? { apiKeyPreview: row.api_key_preview } : {}),
    baseUrl: row.base_url ?? defaults.baseUrl,
    ...(kind === "dashscope"
      ? {
          dashscopeEndpointPreset:
            normalizeDashScopePreset(row.dashscope_endpoint_preset) ??
            defaults.dashscopeEndpointPreset,
        }
      : {}),
    ...(kind === "volcengine"
      ? {
          volcAuthMode: normalizeVolcAuthMode(row.volc_auth_mode),
          ...(row.volc_app_id ? { volcAppId: row.volc_app_id } : {}),
          hasVolcAccessToken: Boolean(row.volc_access_token_encrypted),
          ...(row.volc_access_token_preview
            ? { volcAccessTokenPreview: row.volc_access_token_preview }
            : {}),
          volcAsrResourceId: row.volc_asr_resource_id ?? defaults.volcAsrResourceId,
          volcTtsResourceId: row.volc_tts_resource_id ?? defaults.volcTtsResourceId,
        }
      : {}),
    asrMode,
    ttsMode,
    asrModel: row.asr_model ?? (asrMode === "openai" ? undefined : defaults.asrModel),
    ttsModel: row.tts_model ?? (ttsMode === "openai" ? undefined : defaults.ttsModel),
    ttsVoice: row.tts_voice ?? (ttsMode === "openai" ? undefined : defaults.ttsVoice),
    ttsFormat: normalizeTtsFormat(row.tts_format) ?? defaults.ttsFormat,
    ttsSampleRate:
      typeof row.tts_sample_rate === "number" && row.tts_sample_rate > 0
        ? row.tts_sample_rate
        : defaults.ttsSampleRate,
    lastHealth: (row.last_health as SpeechHealth | null) ?? "unknown",
    ...(row.last_latency_ms != null ? { lastLatencyMs: row.last_latency_ms } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(row.last_checked_at ? { lastCheckedAt: row.last_checked_at } : {}),
    updatedAt: row.updated_at,
  };
}

export function getSpeechPreferences(): SpeechPreferences {
  const raw = getSetting(SPEECH_PREFERENCES_KEY);
  if (!raw) return { ...DEFAULT_SPEECH_PREFERENCES };
  try {
    const parsed = JSON.parse(raw) as Partial<SpeechPreferences>;
    return {
      activeAsrProvider: typeof parsed.activeAsrProvider === "string" ? parsed.activeAsrProvider : null,
      activeTtsProvider: typeof parsed.activeTtsProvider === "string" ? parsed.activeTtsProvider : null,
      asrAfterTranscribe: parsed.asrAfterTranscribe === "send" ? "send" : "insert",
      asrMode: parsed.asrMode === "final" ? "final" : "live",
      asrCleanup: parsed.asrCleanup === true,
      voiceShortcut: parsed.voiceShortcut === true,
      announceTasks: parsed.announceTasks === true,
      asrInputDeviceId:
        typeof parsed.asrInputDeviceId === "string"
          ? parsed.asrInputDeviceId.trim()
          : "",
      ttsPlaybackRate: clampNumber(
        parsed.ttsPlaybackRate,
        DEFAULT_SPEECH_PREFERENCES.ttsPlaybackRate,
        0.5,
        2.0
      ),
      ttsStripCodeBlocks:
        typeof parsed.ttsStripCodeBlocks === "boolean"
          ? parsed.ttsStripCodeBlocks
          : DEFAULT_SPEECH_PREFERENCES.ttsStripCodeBlocks,
      ttsStripMarkdown:
        typeof parsed.ttsStripMarkdown === "boolean"
          ? parsed.ttsStripMarkdown
          : DEFAULT_SPEECH_PREFERENCES.ttsStripMarkdown,
      ttsMaxChunkChars: Math.round(
        clampNumber(
          parsed.ttsMaxChunkChars,
          DEFAULT_SPEECH_PREFERENCES.ttsMaxChunkChars,
          150,
          2000
        )
      ),
    };
  } catch {
    return { ...DEFAULT_SPEECH_PREFERENCES };
  }
}

export function saveSpeechPreferences(patch: Partial<SpeechPreferences>): SpeechPreferences {
  const current = getSpeechPreferences();
  const next: SpeechPreferences = {
    activeAsrProvider: patch.activeAsrProvider === undefined ? current.activeAsrProvider : patch.activeAsrProvider,
    activeTtsProvider: patch.activeTtsProvider === undefined ? current.activeTtsProvider : patch.activeTtsProvider,
    asrAfterTranscribe:
      patch.asrAfterTranscribe === "send" || patch.asrAfterTranscribe === "insert"
        ? patch.asrAfterTranscribe
        : current.asrAfterTranscribe,
    asrMode: patch.asrMode === "live" || patch.asrMode === "final" ? patch.asrMode : current.asrMode,
    asrCleanup: typeof patch.asrCleanup === "boolean" ? patch.asrCleanup : current.asrCleanup,
    voiceShortcut: typeof patch.voiceShortcut === "boolean" ? patch.voiceShortcut : current.voiceShortcut,
    announceTasks: typeof patch.announceTasks === "boolean" ? patch.announceTasks : current.announceTasks,
    asrInputDeviceId:
      typeof patch.asrInputDeviceId === "string"
        ? patch.asrInputDeviceId.trim()
        : current.asrInputDeviceId ?? "",
    ttsPlaybackRate: clampNumber(
      patch.ttsPlaybackRate ?? current.ttsPlaybackRate,
      current.ttsPlaybackRate,
      0.5,
      2.0
    ),
    ttsStripCodeBlocks:
      typeof patch.ttsStripCodeBlocks === "boolean"
        ? patch.ttsStripCodeBlocks
        : current.ttsStripCodeBlocks,
    ttsStripMarkdown:
      typeof patch.ttsStripMarkdown === "boolean"
        ? patch.ttsStripMarkdown
        : current.ttsStripMarkdown,
    ttsMaxChunkChars: Math.round(
      clampNumber(
        patch.ttsMaxChunkChars ?? current.ttsMaxChunkChars,
        current.ttsMaxChunkChars,
        150,
        2000
      )
    ),
  };
  setSetting(SPEECH_PREFERENCES_KEY, JSON.stringify(next));
  return next;
}

function readSpeechProvider(id: string): SpeechProviderRow | undefined {
  return getDb().prepare("SELECT * FROM speech_provider_connections WHERE id = ?")
    .get(id) as SpeechProviderRow | undefined;
}

export function getSpeechConfig(): SpeechConfigSnapshot {
  const rows = getDb()
    .prepare("SELECT * FROM speech_provider_connections")
    .all() as SpeechProviderRow[];
  const providers = Object.fromEntries(SPEECH_ONLY_PROVIDER_KINDS.map((kind) => [kind, defaultSpeechProviderConfig(kind)]));
  for (const row of rows) {
    if (isSpeechProviderKind(row.kind)) providers[row.id] = rowToConfig(row.kind, row);
  }

  return {
    preferences: getSpeechPreferences(),
    providers,
  };
}

export function saveSpeechProvider(input: SpeechProviderConfigUpdate): SpeechProviderConfig {
  const { defaultFor } = input;
  if (defaultFor === undefined) return writeSpeechProvider(input);
  if (defaultFor !== "asr" && defaultFor !== "tts") {
    throw new SpeechError("INVALID_INPUT", "请选择默认语音功能");
  }

  return getDb().transaction(() => {
    const saved = writeSpeechProvider({ ...input, enabled: true });
    requireSpeechOperation(resolveSpeechRuntimeConfig(saved.id), defaultFor);
    saveSpeechPreferences(defaultFor === "asr"
      ? { activeAsrProvider: saved.id }
      : { activeTtsProvider: saved.id });
    return saved;
  })();
}

function writeSpeechProvider(input: SpeechProviderConfigUpdate): SpeechProviderConfig {
  if (!isSpeechProviderKind(input.kind)) {
    throw new SpeechError("INVALID_INPUT", `Unsupported speech provider: ${String(input.kind)}`);
  }

  const db = getDb();
  const credentialMode = normalizeCredentialMode(input.kind, input.credentialMode);
  const linkedProviderId = credentialMode === "linked_provider"
    ? normalizeOptionalString(input.linkedProviderId) : undefined;
  if (credentialMode === "linked_provider") {
    const provider = linkedProviderId ? getProvider(linkedProviderId) : undefined;
    if (!provider) {
      throw new SpeechError("INVALID_INPUT", "请先选择要复用的模型服务商", { provider: input.kind });
    }
  }
  const id = speechConnectionId(input.kind, linkedProviderId);
  const row = readSpeechProvider(id);
  const existing = row?.kind === input.kind ? row : undefined;
  const defaults = defaultSpeechProviderConfig(input.kind);
  const now = new Date().toISOString();
  const asrMode = normalizeSpeechMode(input.asrMode ?? existing?.asr_mode);
  const ttsMode = normalizeSpeechMode(input.ttsMode ?? existing?.tts_mode);
  const nativeAsrModel = asrMode === "openai" ? undefined : defaults.asrModel;
  const nativeTtsModel = ttsMode === "openai" ? undefined : defaults.ttsModel;
  const nativeTtsVoice = ttsMode === "openai" ? undefined : defaults.ttsVoice;

  let apiKeyEncrypted = existing?.api_key_encrypted ?? null;
  let apiKeyPreview = existing?.api_key_preview ?? null;
  if (input.clearApiKey) {
    apiKeyEncrypted = null;
    apiKeyPreview = null;
  } else if (!linkedProviderId && typeof input.apiKey === "string" && input.apiKey.trim()) {
    const trimmed = input.apiKey.trim();
    apiKeyEncrypted = encryptSecret(trimmed);
    apiKeyPreview = redactApiKey(trimmed);
  }

  let volcAccessTokenEncrypted = existing?.volc_access_token_encrypted ?? null;
  let volcAccessTokenPreview = existing?.volc_access_token_preview ?? null;
  if (input.clearVolcAccessToken) {
    volcAccessTokenEncrypted = null;
    volcAccessTokenPreview = null;
  } else if (typeof input.volcAccessToken === "string" && input.volcAccessToken.trim()) {
    const trimmed = input.volcAccessToken.trim();
    volcAccessTokenEncrypted = encryptSecret(trimmed);
    volcAccessTokenPreview = redactApiKey(trimmed);
  }

  const baseUrl = linkedProviderId ? null :
    input.baseUrl === undefined
      ? existing?.base_url ?? defaults.baseUrl ?? null
      : normalizeOptionalUrl(input.baseUrl) ?? defaults.baseUrl ?? null;

  const dashscopeEndpointPreset =
    !linkedProviderId && input.kind === "dashscope"
      ? (input.dashscopeEndpointPreset === undefined
          ? existing?.dashscope_endpoint_preset ?? defaults.dashscopeEndpointPreset ?? null
          : normalizeDashScopePreset(input.dashscopeEndpointPreset) ??
            defaults.dashscopeEndpointPreset ??
            null)
      : null;

  const volcAuthMode =
    input.kind === "volcengine"
      ? normalizeVolcAuthMode(input.volcAuthMode ?? existing?.volc_auth_mode)
      : null;
  const volcAppId =
    input.kind === "volcengine"
      ? (input.volcAppId === undefined
          ? existing?.volc_app_id ?? null
          : normalizeOptionalString(input.volcAppId) ?? null)
      : null;
  const volcAsrResourceId =
    input.kind === "volcengine"
      ? (input.volcAsrResourceId === undefined
          ? existing?.volc_asr_resource_id ?? defaults.volcAsrResourceId ?? null
          : normalizeOptionalString(input.volcAsrResourceId) ?? defaults.volcAsrResourceId ?? null)
      : null;
  const volcTtsResourceId =
    input.kind === "volcengine"
      ? (input.volcTtsResourceId === undefined
          ? existing?.volc_tts_resource_id ?? defaults.volcTtsResourceId ?? null
          : normalizeOptionalString(input.volcTtsResourceId) ?? defaults.volcTtsResourceId ?? null)
      : null;

  const asrModel =
    input.asrModel === undefined
      ? existing?.asr_model ?? nativeAsrModel ?? null
      : normalizeOptionalString(input.asrModel) ?? nativeAsrModel ?? null;
  const ttsModel =
    input.ttsModel === undefined
      ? existing?.tts_model ?? nativeTtsModel ?? null
      : normalizeOptionalString(input.ttsModel) ?? nativeTtsModel ?? null;
  const ttsVoice =
    input.ttsVoice === undefined
      ? existing?.tts_voice ?? nativeTtsVoice ?? null
      : normalizeOptionalString(input.ttsVoice) ?? nativeTtsVoice ?? null;
  const ttsFormat =
    input.ttsFormat === undefined
      ? existing?.tts_format ?? defaults.ttsFormat ?? null
      : normalizeTtsFormat(input.ttsFormat) ?? defaults.ttsFormat ?? null;
  const ttsSampleRate =
    input.ttsSampleRate === undefined
      ? existing?.tts_sample_rate ?? defaults.ttsSampleRate ?? null
      : typeof input.ttsSampleRate === "number" && input.ttsSampleRate > 0
        ? Math.round(input.ttsSampleRate)
        : defaults.ttsSampleRate ?? null;

  const enabled =
    input.enabled === undefined ? (existing ? existing.enabled : 1) : input.enabled ? 1 : 0;

  db.prepare(
    `INSERT INTO speech_provider_connections (
      id, kind, enabled, credential_mode, linked_provider_id,
      api_key_encrypted, api_key_preview, base_url, dashscope_endpoint_preset,
      volc_auth_mode, volc_app_id, volc_access_token_encrypted, volc_access_token_preview,
      volc_asr_resource_id, volc_tts_resource_id,
      asr_mode, tts_mode, asr_model, tts_model, tts_voice, tts_format, tts_sample_rate, updated_at
    ) VALUES (
      @id, @kind, @enabled, @credential_mode, @linked_provider_id,
      @api_key_encrypted, @api_key_preview, @base_url, @dashscope_endpoint_preset,
      @volc_auth_mode, @volc_app_id, @volc_access_token_encrypted, @volc_access_token_preview,
      @volc_asr_resource_id, @volc_tts_resource_id,
      @asr_mode, @tts_mode, @asr_model, @tts_model, @tts_voice, @tts_format, @tts_sample_rate, @updated_at
    )
    ON CONFLICT(id) DO UPDATE SET
      kind = excluded.kind,
      enabled = excluded.enabled,
      credential_mode = excluded.credential_mode,
      linked_provider_id = excluded.linked_provider_id,
      api_key_encrypted = excluded.api_key_encrypted,
      api_key_preview = excluded.api_key_preview,
      base_url = excluded.base_url,
      dashscope_endpoint_preset = excluded.dashscope_endpoint_preset,
      volc_auth_mode = excluded.volc_auth_mode,
      volc_app_id = excluded.volc_app_id,
      volc_access_token_encrypted = excluded.volc_access_token_encrypted,
      volc_access_token_preview = excluded.volc_access_token_preview,
      volc_asr_resource_id = excluded.volc_asr_resource_id,
      volc_tts_resource_id = excluded.volc_tts_resource_id,
      asr_mode = excluded.asr_mode,
      tts_mode = excluded.tts_mode,
      asr_model = excluded.asr_model,
      tts_model = excluded.tts_model,
      tts_voice = excluded.tts_voice,
      tts_format = excluded.tts_format,
      tts_sample_rate = excluded.tts_sample_rate,
      updated_at = excluded.updated_at`
  ).run({
    id,
    kind: input.kind,
    enabled,
    credential_mode: credentialMode,
    linked_provider_id: linkedProviderId ?? null,
    api_key_encrypted: apiKeyEncrypted,
    api_key_preview: apiKeyPreview,
    base_url: baseUrl,
    dashscope_endpoint_preset: dashscopeEndpointPreset,
    volc_auth_mode: volcAuthMode,
    volc_app_id: volcAppId,
    volc_access_token_encrypted: volcAccessTokenEncrypted,
    volc_access_token_preview: volcAccessTokenPreview,
    volc_asr_resource_id: volcAsrResourceId,
    volc_tts_resource_id: volcTtsResourceId,
    asr_mode: asrMode ?? null,
    tts_mode: ttsMode ?? null,
    asr_model: asrModel,
    tts_model: ttsModel,
    tts_voice: ttsVoice,
    tts_format: ttsFormat,
    tts_sample_rate: ttsSampleRate,
    updated_at: now,
  });

  return rowToConfig(input.kind, readSpeechProvider(id));
}

export function recordSpeechProviderHealth(
  id: string,
  health: { ok: boolean; latencyMs?: number; error?: string }
): void {
  const existing = getDb()
    .prepare("SELECT id FROM speech_provider_connections WHERE id = ?")
    .get(id) as { id: string } | undefined;
  if (!existing) return;

  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE speech_provider_connections
       SET last_health = ?, last_latency_ms = ?, last_error = ?, last_checked_at = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(
      health.ok ? "ok" : "error",
      health.latencyMs ?? null,
      health.error ?? null,
      now,
      now,
      id
    );
}

/**
 * Resolves plaintext credentials strictly inside Electron main process.
 * Never returns these secrets over IPC.
 */
export function resolveSpeechRuntimeConfig(
  id: string,
  draftOverride?: SpeechProviderConfigUpdate
): ResolvedSpeechRuntimeConfig {
  const row = readSpeechProvider(id);
  const kind = draftOverride?.kind ?? row?.kind ?? id;
  if (!isSpeechProviderKind(kind)) {
    throw new SpeechError("NOT_CONFIGURED", "语音服务商未配置");
  }
  const saved = rowToConfig(kind, row?.kind === kind ? row : undefined);
  if (!draftOverride && !saved.enabled) {
    throw new SpeechError("NOT_CONFIGURED", "语音服务商未启用", { provider: kind });
  }

  const credentialMode = normalizeCredentialMode(
    kind,
    draftOverride?.credentialMode ?? saved.credentialMode
  );
  const linkedProviderId =
    credentialMode === "linked_provider"
      ? (draftOverride?.linkedProviderId !== undefined
          ? normalizeOptionalString(draftOverride.linkedProviderId)
          : saved.linkedProviderId)
      : undefined;

  let baseUrl =
    draftOverride?.baseUrl !== undefined
      ? normalizeOptionalUrl(draftOverride.baseUrl) ?? saved.baseUrl
      : saved.baseUrl;

  let dashscopeEndpointPreset =
    kind === "dashscope"
      ? (draftOverride?.dashscopeEndpointPreset !== undefined
          ? normalizeDashScopePreset(draftOverride.dashscopeEndpointPreset) ??
            saved.dashscopeEndpointPreset
          : saved.dashscopeEndpointPreset)
      : undefined;

  const volcAuthMode = normalizeVolcAuthMode(draftOverride?.volcAuthMode ?? saved.volcAuthMode);
  const volcAppId =
    draftOverride?.volcAppId !== undefined
      ? normalizeOptionalString(draftOverride.volcAppId)
      : saved.volcAppId;
  const volcAsrResourceId =
    draftOverride?.volcAsrResourceId !== undefined
      ? normalizeOptionalString(draftOverride.volcAsrResourceId) ?? saved.volcAsrResourceId
      : saved.volcAsrResourceId;
  const volcTtsResourceId =
    draftOverride?.volcTtsResourceId !== undefined
      ? normalizeOptionalString(draftOverride.volcTtsResourceId) ?? saved.volcTtsResourceId
      : saved.volcTtsResourceId;

  const asrMode = normalizeSpeechMode(draftOverride?.asrMode) ?? saved.asrMode;
  const ttsMode = normalizeSpeechMode(draftOverride?.ttsMode) ?? saved.ttsMode;
  const asrModel =
    draftOverride?.asrModel !== undefined
      ? normalizeOptionalString(draftOverride.asrModel) ?? (asrMode === "openai" ? undefined : saved.asrModel)
      : saved.asrModel;
  const ttsModel =
    draftOverride?.ttsModel !== undefined
      ? normalizeOptionalString(draftOverride.ttsModel) ?? (ttsMode === "openai" ? undefined : saved.ttsModel)
      : saved.ttsModel;
  const ttsVoice =
    draftOverride?.ttsVoice !== undefined
      ? normalizeOptionalString(draftOverride.ttsVoice) ?? (ttsMode === "openai" ? undefined : saved.ttsVoice)
      : saved.ttsVoice;
  const ttsFormat =
    draftOverride?.ttsFormat !== undefined
      ? normalizeTtsFormat(draftOverride.ttsFormat) ?? saved.ttsFormat
      : saved.ttsFormat;
  const ttsSampleRate =
    typeof draftOverride?.ttsSampleRate === "number" && draftOverride.ttsSampleRate > 0
      ? Math.round(draftOverride.ttsSampleRate)
      : saved.ttsSampleRate;

  let apiKey: string | undefined;
  let linkedProviderBaseUrl: string | undefined;

  if (credentialMode === "linked_provider") {
    if (!linkedProviderId) {
      throw new SpeechError("NOT_CONFIGURED", "请先选择要复用的模型服务商", {
        provider: kind,
      });
    }
    const provider = getProvider(linkedProviderId);
    if (!provider || !provider.enabled) {
      throw new SpeechError("INVALID_CREDENTIALS", "关联的模型服务商不存在或已停用", {
        provider: kind,
      });
    }
    const linkedKey = getProviderApiKey(linkedProviderId)?.trim();
    if (!linkedKey) {
      throw new SpeechError("INVALID_CREDENTIALS", "关联的模型服务商尚未填写 API Key", {
        provider: kind,
      });
    }
    apiKey = linkedKey;
    linkedProviderBaseUrl = provider.baseUrl;
    baseUrl = provider.baseUrl;
    dashscopeEndpointPreset = undefined;
  } else {
    if (draftOverride?.clearApiKey) {
      apiKey = undefined;
    } else if (typeof draftOverride?.apiKey === "string" && draftOverride.apiKey.trim()) {
      apiKey = draftOverride.apiKey.trim();
    } else {
      apiKey = decryptSecret(row?.api_key_encrypted ?? undefined)?.trim() || undefined;
    }
  }

  let volcAccessToken: string | undefined;
  if (kind === "volcengine") {
    if (draftOverride?.clearVolcAccessToken) {
      volcAccessToken = undefined;
    } else if (
      typeof draftOverride?.volcAccessToken === "string" &&
      draftOverride.volcAccessToken.trim()
    ) {
      volcAccessToken = draftOverride.volcAccessToken.trim();
    } else {
      volcAccessToken =
        decryptSecret(row?.volc_access_token_encrypted ?? undefined)?.trim() || undefined;
    }

    if (volcAuthMode === "api_key") {
      if (!apiKey) {
        throw new SpeechError("NOT_CONFIGURED", "请先填写火山引擎语音 API Key", {
          provider: kind,
        });
      }
    } else if (!volcAppId || !volcAccessToken) {
      throw new SpeechError(
        "NOT_CONFIGURED",
        "请先填写火山引擎智能语音控制台的 App ID 和 Access Token",
        { provider: kind }
      );
    }
  } else if (!apiKey) {
    throw new SpeechError(
      "NOT_CONFIGURED",
      kind === "deepseek"
        ? "请先配置 DeepSeek API Key 或关联已有 DeepSeek 服务商"
        : "请先配置阿里云百炼 API Key 或关联已有百炼服务商",
      { provider: kind }
    );
  }

  return {
    id,
    kind,
    credentialMode,
    linkedProviderId,
    linkedProviderBaseUrl,
    apiKey,
    baseUrl,
    dashscopeEndpointPreset,
    volcAuthMode,
    volcAppId,
    volcAccessToken,
    volcAsrResourceId,
    volcTtsResourceId,
    asrMode,
    ttsMode,
    asrModel,
    ttsModel,
    ttsVoice,
    ttsFormat,
    ttsSampleRate,
  };
}

export function requireSpeechOperation(config: ResolvedSpeechRuntimeConfig, target: SpeechOperation): SpeechOperationMode {
  const mode = getSpeechOperationMode(config, target);
  if (!isSpeechOperationConfigured(config, target, config.linkedProviderBaseUrl)) {
    if (mode === "native") {
      throw new SpeechError("INVALID_INPUT", "所选服务商连接不支持此语音接口", { provider: config.kind });
    }
    const message = target === "asr" ? "请配置语音识别接口和模型" : "请配置语音朗读接口、模型和音色";
    throw new SpeechError("NOT_CONFIGURED", message, { provider: config.kind });
  }
  return mode;
}
