import i18next from "i18next";
import {
  chunkTextForSpeech,
  cleanTextForSpeech,
} from "../../../electron/shared/speechText";
import { speechClient, type SpeechPreferences } from "./client";

export type SpeechPlaybackStatus = "idle" | "loading" | "playing" | "paused" | "error";

export interface SpeechPlaybackSnapshot {
  activeMessageId: string | null;
  status: SpeechPlaybackStatus;
  error?: string;
  index?: number;
  count?: number;
  text?: string;
  progress?: number;
  rate?: number;
}

type PlaybackListener = (snapshot: SpeechPlaybackSnapshot) => void;

class SpeechPlaybackController {
  private snapshot: SpeechPlaybackSnapshot = {
    activeMessageId: null,
    status: "idle",
  };
  private listeners = new Set<PlaybackListener>();
  private runToken = 0;
  private paused = false;
  private rate = 1;
  private resumePending: (() => void) | null = null;
  private startAudio: (() => void) | null = null;

  pause(): void {
    if (this.snapshot.status !== "loading" && this.snapshot.status !== "playing") return;
    this.paused = true;
    this.activeAudio?.pause();
    this.emit({ ...this.snapshot, status: "paused" });
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.emit({ ...this.snapshot, status: this.activeAudio ? "playing" : "loading" });
    this.resumePending?.();
    this.startAudio?.();
  }

  setRate(rate: number): void {
    if (!Number.isFinite(rate)) return;
    this.rate = Math.min(2, Math.max(0.5, rate));
    if (this.activeAudio) this.activeAudio.playbackRate = this.rate;
    this.emit({ ...this.snapshot, rate: this.rate });
  }

  seek(fraction: number): void {
    const audio = this.activeAudio;
    if (audio && Number.isFinite(fraction) && Number.isFinite(audio.duration)) {
      audio.currentTime = Math.max(0, Math.min(1, fraction)) * audio.duration;
    }
  }
  private activeAudio: HTMLAudioElement | null = null;
  private activeObjectUrl: string | null = null;
  private activeAudioReject: ((err?: unknown) => void) | null = null;
  private inFlightRequestIds = new Set<string>();

  subscribe(listener: PlaybackListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getSnapshot(): SpeechPlaybackSnapshot {
    return this.snapshot;
  }

  private emit(next: SpeechPlaybackSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  private cleanupAudio(): void {
    if (this.activeAudio) {
      this.startAudio = null;
      this.activeAudio.ontimeupdate = null;
      this.activeAudio.onended = null;
      this.activeAudio.onerror = null;
      try {
        this.activeAudio.pause();
        this.activeAudio.removeAttribute("src");
        this.activeAudio.load();
      } catch {
        // ignore audio cleanup failures
      }
      this.activeAudio = null;
    }
    if (this.activeObjectUrl) {
      try {
        URL.revokeObjectURL(this.activeObjectUrl);
      } catch {
        // ignore
      }
      this.activeObjectUrl = null;
    }
    if (this.activeAudioReject) {
      const reject = this.activeAudioReject;
      this.activeAudioReject = null;
      reject(new Error("stopped"));
    }
  }

  stop(): void {
    this.runToken += 1;
    this.paused = false;
    this.resumePending?.();
    this.resumePending = null;
    const ids = [...this.inFlightRequestIds];
    this.inFlightRequestIds.clear();
    for (const id of ids) {
      if (speechClient.isAvailable()) {
        void speechClient.cancel(id).catch(() => {});
      }
    }
    this.cleanupAudio();
    this.emit({ activeMessageId: null, status: "idle" });
  }

  private playSingleBuffer(
    token: number,
    audioBytes: Uint8Array,
    mimeType: string,
    playbackRate: number
  ): Promise<void> {
    if (this.runToken !== token) return Promise.resolve();
    this.cleanupAudio();

    const copy = new Uint8Array(audioBytes.byteLength);
    copy.set(audioBytes);
    const blob = new Blob([copy.buffer], { type: mimeType || "audio/mpeg" });
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    audio.playbackRate = Math.min(Math.max(playbackRate || 1.0, 0.5), 2.0);

    this.activeObjectUrl = url;
    this.activeAudio = audio;

    return new Promise<void>((resolve, reject) => {
      this.activeAudioReject = reject;

      const finish = (err?: unknown) => {
        if (this.activeAudio === audio) {
          this.activeAudioReject = null;
          this.cleanupAudio();
        } else {
          try {
            URL.revokeObjectURL(url);
          } catch {
            // ignore
          }
        }
        if (err) reject(err);
        else resolve();
      };

      audio.onended = () => finish();
      audio.onerror = () => finish(new Error("Failed to decode or play synthesized audio"));

      audio.ontimeupdate = () => {
        if (this.activeAudio === audio && Number.isFinite(audio.duration) && audio.duration > 0) {
          this.emit({ ...this.snapshot, progress: audio.currentTime / audio.duration });
        }
      };
      this.startAudio = () => {
        void audio.play().catch((err) => {
          if (this.activeAudio !== audio || this.paused) return;
          if (err?.name !== "AbortError" || audio.paused) finish(err);
        });
      };
      this.startAudio();
    });
  }

  async playPreview(
    id: string,
    audioBytes: Uint8Array,
    mimeType: string,
    playbackRate = 1.0
  ): Promise<void> {
    this.stop();
    const token = this.runToken;
    this.emit({ activeMessageId: id, status: "playing" });
    try {
      await this.playSingleBuffer(token, audioBytes, mimeType, playbackRate);
      if (this.runToken === token) {
        this.emit({ activeMessageId: null, status: "idle" });
      }
    } catch (err) {
      if (this.runToken === token) {
        this.emit({
          activeMessageId: id,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }
  }

  async speakMessage(
    messageId: string,
    rawText: string,
    prefs: SpeechPreferences
  ): Promise<void> {
    this.stop();
    const token = this.runToken;

    this.rate = prefs.ttsPlaybackRate || 1;
    const cleaned = cleanTextForSpeech(rawText, {
      stripCodeBlocks: prefs.ttsStripCodeBlocks,
      stripMarkdown: prefs.ttsStripMarkdown,
    });
    const chunks = chunkTextForSpeech(cleaned, prefs.ttsMaxChunkChars);
    if (chunks.length === 0) {
      this.emit({
        activeMessageId: messageId,
        status: "error",
        error: i18next.t("speech.emptyText"),
      });
      return;
    }

    const requestChunk = (idx: number) => {
      const requestId = crypto.randomUUID();
      this.inFlightRequestIds.add(requestId);
      return speechClient
        .synthesize({
          requestId,
          text: chunks[idx],
          provider: prefs.activeTtsProvider ?? undefined,
          stripCodeBlocks: false,
          stripMarkdown: false,
        })
        .finally(() => {
          this.inFlightRequestIds.delete(requestId);
        })
        .then(result => ({ ok: true as const, result }), (error: unknown) => {
          return { ok: false as const, error };
        });
    };

    try {
      let nextPromise = requestChunk(0);

      for (let i = 0; i < chunks.length; i += 1) {
        if (this.runToken !== token) return;
        const part = { activeMessageId: messageId, index: i, count: chunks.length, text: chunks[i], progress: 0 };
        this.emit({ ...part, rate: this.rate, status: this.paused ? "paused" : "loading" });

        const chunk = await nextPromise;
        if (this.runToken !== token) return;
        if (!chunk.ok) throw chunk.error;
        while (this.paused && this.runToken === token) {
          await new Promise<void>((resolve) => { this.resumePending = resolve; });
          this.resumePending = null;
        }
        if (this.runToken !== token) return;
        const synthesized = chunk.result;

        // Prefetch the next chunk while playing the current one to keep speech seamless.
        if (i + 1 < chunks.length) {
          nextPromise = requestChunk(i + 1);
        }

        this.emit({ ...part, rate: this.rate, status: "playing" });
        await this.playSingleBuffer(
          token,
          synthesized.audio,
          synthesized.mimeType,
          this.rate
        );
      }

      if (this.runToken === token) {
        this.emit({ activeMessageId: null, status: "idle" });
      }
    } catch (err) {
      if (this.runToken !== token) return;
      const message = err instanceof Error ? err.message : String(err);
      if (message === "stopped" || /cancelled/i.test(message)) {
        this.emit({ activeMessageId: null, status: "idle" });
        return;
      }
      this.emit({
        ...this.snapshot,
        status: "error",
        error: message,
      });
    }
  }
}

export const speechPlayer = new SpeechPlaybackController();
