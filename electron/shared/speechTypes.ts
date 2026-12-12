export type SpeechProviderKind = "deepseek" | "dashscope" | "volcengine" | "openai";
export type SpeechOperation = "asr" | "tts";
export type SpeechOperationMode = "off" | "native" | "openai";

export type SpeechCredentialMode = "custom" | "linked_provider";

export type DashScopeEndpointPreset =
  | "payg-cn"
  | "payg-intl"
  | "token-plan-cn"
  | "token-plan-intl"
  | "custom";

export type VolcengineAuthMode = "app_token" | "api_key";

export type SpeechErrorCode =
  | "NOT_CONFIGURED"
  | "INVALID_CREDENTIALS"
  | "UNAUTHORIZED"
  | "RATE_LIMITED"
  | "AUDIO_TOO_LARGE"
  | "TEXT_TOO_LONG"
  | "TIMEOUT"
  | "CANCELLED"
  | "NETWORK_ERROR"
  | "PROVIDER_ERROR"
  | "INVALID_INPUT";

export class SpeechError extends Error {
  readonly code: SpeechErrorCode;
  readonly provider?: SpeechProviderKind;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    code: SpeechErrorCode,
    message: string,
    options?: {
      provider?: SpeechProviderKind;
      status?: number;
      retryable?: boolean;
      cause?: unknown;
    }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SpeechError";
    this.code = code;
    this.provider = options?.provider;
    this.status = options?.status;
    this.retryable = options?.retryable ?? (code === "TIMEOUT" || code === "RATE_LIMITED" || code === "NETWORK_ERROR");
  }
}

export type SpeechHealth = "unknown" | "ok" | "error";

export type SpeechTtsFormat = "wav" | "mp3" | "pcm";

/** Sanitized configuration persisted in DB and exposed to the renderer. Never carries plaintext secrets. */
export interface SpeechProviderConfig {
  id: string;
  kind: SpeechProviderKind;
  enabled: boolean;
  credentialMode: SpeechCredentialMode;
  linkedProviderId?: string;
  hasApiKey: boolean;
  apiKeyPreview?: string;
  baseUrl?: string;
  dashscopeEndpointPreset?: DashScopeEndpointPreset;
  volcAuthMode?: VolcengineAuthMode;
  volcAppId?: string;
  hasVolcAccessToken?: boolean;
  volcAccessTokenPreview?: string;
  volcAsrResourceId?: string;
  volcTtsResourceId?: string;
  asrMode?: SpeechOperationMode;
  ttsMode?: SpeechOperationMode;
  asrModel?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsFormat?: SpeechTtsFormat;
  ttsSampleRate?: number;
  lastHealth?: SpeechHealth;
  lastLatencyMs?: number;
  lastError?: string;
  lastCheckedAt?: string;
  updatedAt?: string;
}

export interface SpeechProviderConfigUpdate {
  kind: SpeechProviderKind;
  defaultFor?: SpeechOperation;
  enabled?: boolean;
  credentialMode?: SpeechCredentialMode;
  linkedProviderId?: string | null;
  apiKey?: string;
  clearApiKey?: boolean;
  baseUrl?: string | null;
  dashscopeEndpointPreset?: DashScopeEndpointPreset | null;
  volcAuthMode?: VolcengineAuthMode | null;
  volcAppId?: string | null;
  volcAccessToken?: string;
  clearVolcAccessToken?: boolean;
  volcAsrResourceId?: string | null;
  volcTtsResourceId?: string | null;
  asrMode?: SpeechOperationMode;
  ttsMode?: SpeechOperationMode;
  asrModel?: string | null;
  ttsModel?: string | null;
  ttsVoice?: string | null;
  ttsFormat?: SpeechTtsFormat | null;
  ttsSampleRate?: number | null;
}

export interface SpeechPreferences {
  activeAsrProvider: string | null;
  activeTtsProvider: string | null;
  asrAfterTranscribe: "insert" | "send";
  asrInputDeviceId?: string;
  asrMode: "live" | "final";
  asrCleanup: boolean;
  voiceShortcut: boolean;
  announceTasks: boolean;
  ttsPlaybackRate: number;
  ttsStripCodeBlocks: boolean;
  ttsStripMarkdown: boolean;
  ttsMaxChunkChars: number;
}

export interface SpeechConfigSnapshot {
  preferences: SpeechPreferences;
  providers: Record<string, SpeechProviderConfig>;
}

export interface SpeechTranscribeRequest {
  requestId?: string;
  audio: Uint8Array;
  mimeType?: string;
  provider?: string;
  language?: string;
}

export interface SpeechTranscribeResult {
  text: string;
  durationMs?: number;
  provider: SpeechProviderKind;
  latencyMs: number;
}

export interface SpeechSynthesizeRequest {
  requestId?: string;
  text: string;
  provider?: string;
  voice?: string;
  model?: string;
  stripMarkdown?: boolean;
  stripCodeBlocks?: boolean;
  skipCache?: boolean;
}

export interface SpeechSynthesizeResult {
  audio: Uint8Array;
  mimeType: string;
  provider: SpeechProviderKind;
  latencyMs: number;
  cached?: boolean;
}

export interface SpeechTestRequest {
  kind: SpeechProviderKind;
  providerId?: string;
  requestId?: string;
  target: "tts" | "asr" | "both";
  draft?: SpeechProviderConfigUpdate;
  sampleText?: string;
  sampleAudio?: Uint8Array;
}

export interface SpeechTestDetail {
  ok: boolean;
  error?: string;
  text?: string;
  latencyMs: number;
}

export interface SpeechTestResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  checkedAt: string;
  audio?: Uint8Array;
  mimeType?: string;
  details?: {
    tts?: SpeechTestDetail;
    asr?: SpeechTestDetail;
  };
}

export interface SpeechMicrophoneStatus {
  platform: string;
  status: "granted" | "denied" | "restricted" | "not-determined" | "unknown";
}

export interface SpeechMicrophoneRequestResult {
  granted: boolean;
  status: SpeechMicrophoneStatus["status"];
}
