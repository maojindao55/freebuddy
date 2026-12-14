import { create } from "zustand";
import { isSpeechProviderReady } from "../../electron/shared/speechCatalog";
import {
  speechClient,
  type SpeechConfigSnapshot,
  type SpeechPreferences,
  type SpeechProviderConfig,
  type SpeechProviderConfigUpdate,
  type SpeechTestRequest,
  type SpeechTestResult,
  type SpeechTranscribeResult,
} from "@/services/speech/client";
import {
  speechPlayer,
  type SpeechPlaybackStatus,
  type SpeechPlaybackSnapshot,
} from "@/services/speech/player";
import { useProviderStore } from "./providerStore";

interface SpeechState {
  config: SpeechConfigSnapshot | null;
  loaded: boolean;
  loading: boolean;
  error?: string;
  speakingMessageId: string | null;
  playbackStatus: SpeechPlaybackStatus;
  playbackError?: string;
  playback: SpeechPlaybackSnapshot;
  capturing: boolean;
  dictationRequest: number;
  retryPlayback?: () => void;
  load(): Promise<void>;
  refresh(): Promise<void>;
  saveProvider(input: SpeechProviderConfigUpdate): Promise<SpeechProviderConfig>;
  savePreferences(patch: Partial<SpeechPreferences>): Promise<SpeechPreferences>;
  testProvider(req: SpeechTestRequest): Promise<SpeechTestResult>;
  transcribe(
    audio: Uint8Array,
    options?: { requestId?: string; mimeType?: string; provider?: string }
  ): Promise<SpeechTranscribeResult>;
  speakMessage(messageId: string, text: string): Promise<void>;
  playPreview(id: string, audio: Uint8Array, mimeType: string): Promise<void>;
  stopSpeaking(): void;
}

export const useSpeechStore = create<SpeechState>((set, get) => {
  let refreshVersion = 0;
  speechPlayer.subscribe((snap) => {
    set({
      speakingMessageId: snap.activeMessageId,
      playbackStatus: snap.status,
      playbackError: snap.error,
      playback: snap,
      ...(snap.status === "idle" ? { retryPlayback: undefined } : {}),
    });
  });

  return {
    config: null,
    loaded: false,
    loading: false,
    error: undefined,
    capturing: false,
    dictationRequest: 0,
    playback: speechPlayer.getSnapshot(),
    speakingMessageId: null,
    playbackStatus: "idle",
    playbackError: undefined,

    async load() {
      if (get().loaded || get().loading) return;
      await get().refresh();
    },

    async refresh() {
      const version = ++refreshVersion;
      if (!speechClient.isAvailable()) {
        set({ loaded: true, loading: false, config: null });
        return;
      }
      set({ loading: true, error: undefined });
      try {
        const config = await speechClient.getConfig();
        if (version === refreshVersion) set({ config, loaded: true, error: undefined });
      } catch (err) {
        if (version !== refreshVersion) return;
        set({
          loaded: true,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (version === refreshVersion) set({ loading: false });
      }
    },

    async saveProvider(input) {
      const saved = await speechClient.saveProvider(input);
      if (input.defaultFor && get().config) {
        set(({ config }) => {
          if (!config) return {};
          const preferences = input.defaultFor === "asr"
            ? { ...config.preferences, activeAsrProvider: saved.id }
            : { ...config.preferences, activeTtsProvider: saved.id };
          return { config: { preferences, providers: { ...config.providers, [saved.id]: saved } } };
        });
      } else {
        await get().refresh();
      }
      return saved;
    },

    async savePreferences(patch) {
      const prefs = await speechClient.savePreferences(patch);
      set((state) => ({
        config: state.config ? { ...state.config, preferences: prefs } : state.config,
      }));
      return prefs;
    },

    async testProvider(req) {
      const result = await speechClient.testProvider(req);
      if (!req.draft) {
        await get().refresh();
      }
      return result;
    },

    async transcribe(audio, options) {
      return speechClient.transcribe({
        audio,
        mimeType: options?.mimeType ?? "audio/wav",
        requestId: options?.requestId,
        provider: options?.provider,
      });
    },

    async speakMessage(messageId, text) {
      if (!get().loaded) {
        await get().load();
      }
      const prefs = get().config?.preferences;
      if (!prefs || !prefs.activeTtsProvider) {
        throw new Error("TTS provider not configured");
      }
      if (get().capturing) return;
      const pending = speechPlayer.speakMessage(messageId, text, prefs);
      set({ retryPlayback: () => { void get().speakMessage(messageId, text).catch(() => {}); } });
      await pending;
    },

    async playPreview(id, audio, mimeType) {
      if (get().capturing) throw new Error("Microphone in use");
      const rate = get().config?.preferences.ttsPlaybackRate ?? 1.0;
      await speechPlayer.playPreview(id, audio, mimeType, rate);
    },

    stopSpeaking() {
      speechPlayer.stop();
    },
  };
});

export function useSpeechProviderReady(target: "asr" | "tts"): boolean {
  const provider = useSpeechStore(({ config }) => {
    if (!config) return undefined;
    const kind = target === "asr"
      ? config.preferences.activeAsrProvider
      : config.preferences.activeTtsProvider;
    return kind ? config.providers[kind] : undefined;
  });
  return useProviderStore((state) => isSpeechProviderReady(provider, state.providers, target));
}
