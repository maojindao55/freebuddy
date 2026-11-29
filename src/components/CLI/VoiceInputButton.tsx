import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { LoaderCircle, Mic, X } from "lucide-react";
import { nanoid } from "nanoid";
import { speechClient, type SpeechProviderKind } from "@/services/speech/client";
import { SpeechRecorder } from "@/services/speech/recorder";
import { useSpeechProviderReady, useSpeechStore } from "@/store/speechStore";
import "./VoiceControls.css";

const FIRST_PREVIEW_MS = 800;
const PREVIEW_INTERVAL_MS = 1200;
const PREVIEW_RETRY_MS = 2400;
const MIN_PREVIEW_AUDIO_MS = 600;
const MIN_SIGNAL_PEAK = 0.001;

type VoiceHold = { pointerId: number } | { key: string };
type VoicePhase = "idle" | "starting" | "recording" | "transcribing";

interface VoiceSession {
  hold: VoiceHold;
  provider: SpeechProviderKind;
  recorder: SpeechRecorder;
  abort: AbortController;
  originalDraft: string;
  writtenDraft: string;
  selectionStart: number;
  selectionEnd: number;
  previewText: string;
  previewFromSample: number;
  nextPreviewAt: number;
  previewBusy: boolean;
  finishing: boolean;
  requestIds: Set<string>;
}

function disposeSession(session: VoiceSession): void {
  session.abort.abort();
  session.recorder.cancel();
  for (const requestId of session.requestIds) {
    void speechClient.cancel(requestId).catch(() => {});
  }
  session.requestIds.clear();
}

function joinPreviewText(previous: string, next: string): string {
  if (!previous) return next;
  const needsSpace =
    !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。！？、]$/u.test(previous) &&
    !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。！？、,.!?;:]/u.test(next);
  return previous + (needsSpace ? " " : "") + next;
}

export interface VoiceInputButtonProps {
  draft: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onDraft: (next: string) => void;
  onAutoSend?: () => void;
  onOpenSpeechSettings?: () => void;
  disabled?: boolean;
}

export function VoiceInputButton({
  draft,
  textareaRef,
  onDraft,
  onAutoSend,
  onOpenSpeechSettings,
  disabled = false,
}: VoiceInputButtonProps) {
  const { t } = useTranslation();
  const available = speechClient.isAvailable();
  const loaded = useSpeechStore((s) => s.loaded);
  const load = useSpeechStore((s) => s.load);
  const asrReady = useSpeechProviderReady("asr");
  const activeAsrProvider = useSpeechStore((s) => s.config?.preferences.activeAsrProvider);
  const asrAfterTranscribe = useSpeechStore((s) => s.config?.preferences.asrAfterTranscribe);
  const asrInputDeviceId = useSpeechStore((s) => s.config?.preferences.asrInputDeviceId);
  const transcribe = useSpeechStore((s) => s.transcribe);

  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef<VoiceSession | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const pendingAutoSend = useRef<string | null>(null);

  useEffect(() => {
    if (available && !loaded) void load();
  }, [available, loaded, load]);

  useEffect(() => () => {
    const session = sessionRef.current;
    sessionRef.current = null;
    if (session) disposeSession(session);
  }, []);

  useEffect(() => {
    if (phase !== "idle" || pendingAutoSend.current === null) return;
    const expectedDraft = pendingAutoSend.current;
    pendingAutoSend.current = null;
    if (draft === expectedDraft) onAutoSend?.();
  }, [draft, onAutoSend, phase]);

  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(null), 6000);
    return () => window.clearTimeout(timer);
  }, [error]);

  const closeSession = useCallback((session: VoiceSession, restoreDraft = false) => {
    if (sessionRef.current !== session) return;
    sessionRef.current = null;
    disposeSession(session);
    if (restoreDraft && draftRef.current === session.writtenDraft && session.writtenDraft !== session.originalDraft) {
      draftRef.current = session.originalDraft;
      onDraft(session.originalDraft);
    }
    setPhase("idle");
  }, [onDraft]);

  useEffect(() => {
    const session = sessionRef.current;
    if (session && (!asrReady || !available || disabled ||
        session.provider !== activeAsrProvider || draft !== session.writtenDraft)) {
      closeSession(session);
    }
  }, [activeAsrProvider, asrReady, available, closeSession, disabled, draft]);

  const publishText = useCallback((session: VoiceSession, text: string) => {
    if (sessionRef.current !== session || draftRef.current !== session.writtenDraft) return;
    const before = session.originalDraft.slice(0, session.selectionStart);
    const after = session.originalDraft.slice(session.selectionEnd);
    const lead = before && !/\s$/.test(before) ? " " : "";
    const trail = after && !/^\s/.test(after) ? " " : "";
    const caret = before.length + lead.length + text.length;
    const nextDraft = before + lead + text + trail + after;
    session.writtenDraft = nextDraft;
    draftRef.current = nextDraft;
    onDraft(nextDraft);
    return caret;
  }, [onDraft]);

  const transcribeAudio = useCallback(async (session: VoiceSession, wav: Uint8Array) => {
    const requestId = `asr-${nanoid()}`;
    session.requestIds.add(requestId);
    try {
      const result = await transcribe(wav, { provider: session.provider, requestId });
      return result.text.trim();
    } finally {
      session.requestIds.delete(requestId);
    }
  }, [transcribe]);

  const updatePreview = async (session: VoiceSession, elapsedMs: number) => {
    if (sessionRef.current !== session || session.finishing || session.previewBusy ||
        elapsedMs < session.nextPreviewAt) return;
    session.nextPreviewAt = elapsedMs + PREVIEW_INTERVAL_MS;
    session.previewBusy = true;
    try {
      const audio = await session.recorder.snapshot(session.previewFromSample);
      if (sessionRef.current !== session || session.finishing || audio.durationMs < MIN_PREVIEW_AUDIO_MS) return;
      if (audio.peak < MIN_SIGNAL_PEAK) {
        session.previewFromSample = audio.endSample;
        return;
      }
      const text = await transcribeAudio(session, audio.wav);
      if (sessionRef.current !== session) return;
      session.previewFromSample = audio.endSample;
      if (!text) return;
      session.previewText = joinPreviewText(session.previewText, text);
      publishText(session, session.previewText);
    } catch {
      session.nextPreviewAt = elapsedMs + PREVIEW_RETRY_MS;
    } finally {
      session.previewBusy = false;
    }
  };

  const finishRecording = useCallback(async (session: VoiceSession) => {
    if (sessionRef.current !== session || session.finishing) return;
    if (!session.recorder.isRecording) {
      closeSession(session);
      return;
    }
    session.finishing = true;
    setPhase("transcribing");

    try {
      const audio = await session.recorder.stop();
      if (sessionRef.current !== session) return;
      if (audio.durationMs < 250) {
        setError(t("speech.recordingTooShort"));
        return;
      }
      if (audio.peak < MIN_SIGNAL_PEAK) {
        setError(t("speech.micSilent"));
        return;
      }

      const text = await transcribeAudio(session, audio.wav);
      if (sessionRef.current !== session) return;
      if (!text) {
        if (!session.previewText) setError(t("speech.emptyTranscript"));
        return;
      }

      const caret = publishText(session, text);
      if (caret === undefined) return;
      if (asrAfterTranscribe === "send" && onAutoSend) {
        pendingAutoSend.current = session.writtenDraft;
      } else {
        window.setTimeout(() => {
          if (sessionRef.current || draftRef.current !== session.writtenDraft) return;
          const textarea = textareaRef.current;
          textarea?.focus({ preventScroll: true });
          textarea?.setSelectionRange(caret, caret);
        }, 0);
      }
    } catch (err) {
      if (sessionRef.current === session) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/cancelled/i.test(message)) setError(message);
      }
    } finally {
      closeSession(session);
    }
  }, [asrAfterTranscribe, closeSession, onAutoSend, publishText, t, textareaRef, transcribeAudio]);

  useEffect(() => {
    const cancelOnEscape = (event: KeyboardEvent) => {
      const session = sessionRef.current;
      if (!session || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeSession(session, true);
    };
    const releaseOnBlur = () => {
      const session = sessionRef.current;
      if (session) void finishRecording(session);
    };
    if (phase === "idle") return;
    window.addEventListener("keydown", cancelOnEscape, true);
    window.addEventListener("blur", releaseOnBlur);
    return () => {
      window.removeEventListener("keydown", cancelOnEscape, true);
      window.removeEventListener("blur", releaseOnBlur);
    };
  }, [closeSession, finishRecording, phase]);

  const startRecording = async (hold: VoiceHold) => {
    if (!activeAsrProvider || !asrReady || disabled || sessionRef.current) return;
    const originalDraft = draftRef.current;
    const textarea = textareaRef.current;
    const session: VoiceSession = {
      hold,
      provider: activeAsrProvider,
      recorder: new SpeechRecorder(),
      abort: new AbortController(),
      originalDraft,
      writtenDraft: originalDraft,
      selectionStart: textarea?.selectionStart ?? originalDraft.length,
      selectionEnd: textarea?.selectionEnd ?? originalDraft.length,
      previewText: "",
      previewFromSample: 0,
      nextPreviewAt: FIRST_PREVIEW_MS,
      previewBusy: false,
      finishing: false,
      requestIds: new Set(),
    };
    sessionRef.current = session;
    setError(null);
    setPhase("starting");

    try {
      const { status } = await speechClient.microphoneStatus();
      if (sessionRef.current !== session) return;
      if (status === "not-determined") {
        const result = await speechClient.requestMicrophone();
        if (sessionRef.current !== session) return;
        if (!result.granted) {
          setError(t("speech.micDenied"));
          closeSession(session);
          return;
        }
      } else if (status === "denied" || status === "restricted") {
        setError(t("speech.micDenied"));
        closeSession(session);
        return;
      }

      await session.recorder.start({
        signal: session.abort.signal,
        deviceId: asrInputDeviceId,
        onElapsed: (elapsedMs) => void updatePreview(session, elapsedMs),
        onAutoStop: () => void finishRecording(session),
      });
      if (sessionRef.current === session) setPhase("recording");
    } catch (err) {
      if (sessionRef.current !== session) return;
      const message = err instanceof Error ? err.message : String(err);
      setError(/denied|permission|notallowed/i.test(message) ? t("speech.micDenied") : message);
      closeSession(session);
    }
  };

  const releasePointer = (pointerId: number) => {
    const session = sessionRef.current;
    if (session && "pointerId" in session.hold && session.hold.pointerId === pointerId) {
      void finishRecording(session);
    }
  };

  if (!available || (!asrReady && phase === "idle")) return null;

  const isRecording = phase === "recording";
  const isTranscribing = phase === "transcribing";
  const busy = phase === "starting" || isTranscribing;
  return (
    <div className="voice-input-wrap">
      <button
        type="button"
        className={`voice-mic-btn${isRecording ? " recording" : ""}`}
        disabled={disabled && phase === "idle"}
        title={t(isRecording ? "speech.releaseVoiceInput" : isTranscribing ? "speech.transcribing" : "speech.voiceInput")}
        aria-label={t("speech.voiceInput")}
        aria-pressed={isRecording}
        aria-busy={busy}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary || disabled || sessionRef.current) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          void startRecording({ pointerId: event.pointerId });
        }}
        onPointerUp={(event) => releasePointer(event.pointerId)}
        onPointerCancel={(event) => releasePointer(event.pointerId)}
        onLostPointerCapture={(event) => releasePointer(event.pointerId)}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if (event.key !== " " && event.key !== "Enter") return;
          event.preventDefault();
          if (!event.repeat) void startRecording({ key: event.key });
        }}
        onKeyUp={(event) => {
          const session = sessionRef.current;
          if (session && "key" in session.hold && session.hold.key === event.key) {
            event.preventDefault();
            void finishRecording(session);
          }
        }}
        onBlur={() => {
          const session = sessionRef.current;
          if (session && "key" in session.hold) void finishRecording(session);
        }}
      >
        {busy ? <LoaderCircle className="spin" aria-hidden="true" /> :
          <Mic strokeWidth={1.8} aria-hidden="true" />}
      </button>
      <span className="sr-only" role="status">
        {isRecording ? t("speech.releaseVoiceInput") : isTranscribing ? t("speech.transcribing") : ""}
      </span>
      {error && (
        <div className="voice-error-popover" role="alert">
          <span className="voice-error-text" title={error}>
            {error}
          </span>
          {onOpenSpeechSettings && (
            <button
              type="button"
              className="voice-error-action"
              onClick={() => {
                setError(null);
                onOpenSpeechSettings();
              }}
            >
              {t("speech.openVoiceSettings")}
            </button>
          )}
          <button
            type="button"
            className="voice-error-close"
            title={t("speech.dismissError")}
            aria-label={t("speech.dismissError")}
            onClick={() => setError(null)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
