import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, LoaderCircle, Mic, X } from "lucide-react";
import { nanoid } from "nanoid";
import { speechClient } from "@/services/speech/client";
import { acquireMicrophone, openMicrophoneSettings } from "@/services/speech/capture";
import { canSendDictation, insertDictation, recordingTime, tidyDictation, voiceErrorKind } from "../../../electron/shared/speechDictation";
import { SpeechRecorder, SPEECH_DEFAULT_MAX_DURATION_SEC } from "@/services/speech/recorder";
import { normalizeWaveformLevel } from "@/services/speech/wavEncoder";
import { useSpeechProviderReady, useSpeechStore } from "@/store/speechStore";
import { useProviderStore } from "@/store/providerStore";
import "./VoiceControls.css";

const EMPTY_WAVE_LEVELS = Array<number>(18).fill(0);
const MIN_SIGNAL_PEAK = 0.001;
const RETRY_WINDOW_MS = 60_000;
type VoicePhase = "idle" | "notice" | "starting" | "recording" | "transcribing" | "recover";

interface VoiceSession {
  provider: string;
  noticeKey: string;
  recorder: SpeechRecorder;
  abort: AbortController;
  originalDraft: string;
  selectionStart: number;
  selectionEnd: number;
  previewText: string;
  previewFromSample: number;
  nextPreviewAt: number;
  previewBusy: boolean;
  finishing: boolean;
  direct: boolean;
  requestIds: Set<string>;
  audio?: Uint8Array;
  retryTimer?: number;
}

function disposeSession(session: VoiceSession): void {
  window.clearTimeout(session.retryTimer);
  session.audio = undefined;
  session.abort.abort();
  session.recorder.cancel();
  for (const requestId of session.requestIds) void speechClient.cancel(requestId).catch(() => {});
  session.requestIds.clear();
}

export interface VoiceInputButtonProps {
  draft: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  previewRef: RefObject<HTMLDivElement | null>;
  onDraft: (next: string) => void;
  onAutoSend?: () => void;
  onOpenSpeechSettings?: () => void;
  onActiveChange: (active: boolean) => void;
  hasContext: boolean;
  disabled?: boolean;
}

export function VoiceInputButton({
  draft, textareaRef, previewRef, onDraft, onAutoSend, onOpenSpeechSettings,
  onActiveChange, hasContext, disabled = false,
}: VoiceInputButtonProps) {
  const { t } = useTranslation();
  const available = speechClient.isAvailable();
  const loaded = useSpeechStore(s => s.loaded);
  const load = useSpeechStore(s => s.load);
  const asrReady = useSpeechProviderReady("asr");
  const config = useSpeechStore(s => s.config);
  const prefs = config?.preferences;
  const provider = prefs?.activeAsrProvider ? config?.providers[prefs.activeAsrProvider] : undefined;
  const linked = useProviderStore(s => s.providers.find(p => p.id === provider?.linkedProviderId));
  const providerName = linked?.name ?? (provider ? t(`speech.providers.${provider.kind}.name`) : "");
  const live = prefs?.asrMode !== "final";
  const noticeKey = `freebuddy.voice.notice.${provider?.id}.${provider?.updatedAt}.${linked?.updatedAt}.${live}`;
  const transcribe = useSpeechStore(s => s.transcribe);
  const shortcut = useSpeechStore(s => s.dictationRequest);
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const [seconds, setSeconds] = useState(0);
  const [levels, setLevels] = useState(EMPTY_WAVE_LEVELS);
  const [preview, setPreview] = useState("");
  const [error, setError] = useState("");
  const [permission, setPermission] = useState(false);
  const [hint, setHint] = useState("");
  const [undo, setUndo] = useState<{ value: string; raw: string }>();
  const shortcutNotice = useRef(false);
  const sessionRef = useRef<VoiceSession | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const pendingAutoSend = useRef<string | null>(null);
  const canDirect = !hasContext && !disabled && !prefs?.asrCleanup && prefs?.asrAfterTranscribe === "send" && !!onAutoSend;

  useEffect(() => { if (available && !loaded) void load(); }, [available, loaded, load]);
  useEffect(() => () => {
    const current = sessionRef.current;
    sessionRef.current = null;
    if (current) disposeSession(current);
    onActiveChange(false);
  }, [onActiveChange]);

  useEffect(() => {
    if (phase !== "idle" || pendingAutoSend.current === null) return;
    const expected = pendingAutoSend.current;
    pendingAutoSend.current = null;
    if (canDirect && draft === expected && asrReady) onAutoSend?.();
  }, [draft, onAutoSend, phase, canDirect, asrReady]);

  useEffect(() => {
    if (!hint) return;
    const timer = window.setTimeout(() => setHint(""), 6000);
    return () => window.clearTimeout(timer);
  }, [hint]);
  useEffect(() => { if (undo && undo.value !== draft) setUndo(undefined); }, [undo, draft]);

  const closeSession = useCallback((session: VoiceSession, restoreFocus = false) => {
    if (sessionRef.current !== session) return;
    sessionRef.current = null;
    disposeSession(session);
    setLevels(EMPTY_WAVE_LEVELS);
    setPreview("");
    setPhase("idle");
    onActiveChange(false);
    if (restoreFocus) textareaRef.current?.focus({ preventScroll: true });
  }, [onActiveChange, textareaRef]);

  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    if (!canDirect) session.direct = false;
    if (!asrReady || !available || disabled || session.noticeKey !== noticeKey || draft !== session.originalDraft) {
      if (draft !== session.originalDraft) setHint(t("speech.editStopped"));
      closeSession(session);
      setError("");
    }
  }, [noticeKey, asrReady, available, closeSession, disabled, draft, canDirect, t]);

  function acceptText(session: VoiceSession, text: string, direct: boolean, raw = text) {
    if (sessionRef.current !== session || draftRef.current !== session.originalDraft) return;
    const insert = (s: string) => insertDictation(session.originalDraft, session.selectionStart, session.selectionEnd, s);
    const { value, caret } = insert(text);
    setError("");
    closeSession(session);
    if (direct && session.direct && text === raw) pendingAutoSend.current = value;
    else {
      if (text !== raw) setUndo({ value, raw: insert(raw).value });
      window.setTimeout(() => {
        if (sessionRef.current || draftRef.current !== value) return;
        textareaRef.current?.focus({ preventScroll: true });
        textareaRef.current?.setSelectionRange(caret, caret);
      }, 0);
    }
    onDraft(value);
  }

  async function transcribeAudio(session: VoiceSession, wav: Uint8Array) {
    const requestId = `asr-${nanoid()}`;
    session.requestIds.add(requestId);
    try {
      const result = await transcribe(wav, { provider: session.provider, requestId });
      return result.text.trim();
    } finally {
      session.requestIds.delete(requestId);
    }
  }

  async function updatePreview(session: VoiceSession, elapsedMs: number) {
    if (!live || sessionRef.current !== session || session.finishing || session.previewBusy ||
        elapsedMs < session.nextPreviewAt) return;
    session.nextPreviewAt = elapsedMs + 1200;
    session.previewBusy = true;
    try {
      const audio = await session.recorder.snapshot(session.previewFromSample);
      if (sessionRef.current !== session || session.finishing || audio.durationMs < 600) return;
      if (audio.peak < MIN_SIGNAL_PEAK) {
        session.previewFromSample = audio.endSample;
        return;
      }
      const text = await transcribeAudio(session, audio.wav);
      if (sessionRef.current !== session || session.finishing) return;
      session.previewFromSample = audio.endSample;
      if (!text) return;
      const prev = session.previewText;
      session.previewText = insertDictation(prev, prev.length, prev.length, text).value;
      setPreview(session.previewText);
    } catch {
      session.nextPreviewAt = elapsedMs + 2400;
    } finally {
      session.previewBusy = false;
    }
  }

  async function finishRecording(session: VoiceSession, reason: "confirm" | "limit" | "retry" | "shortcut" = "confirm") {
    if (sessionRef.current !== session || session.finishing) return;
    session.finishing = true;
    window.clearTimeout(session.retryTimer);
    setPhase("transcribing");
    setError("");
    try {
      if (reason !== "retry") {
        for (const id of session.requestIds) void speechClient.cancel(id).catch(() => {});
        const audio = await session.recorder.stop();
        session.abort.abort();
        if (sessionRef.current !== session) return;
        if (audio.durationMs < 250 || audio.peak < MIN_SIGNAL_PEAK) {
          setError(t(audio.durationMs < 250 ? "speech.recordingTooShort" : "speech.micSilent"));
          closeSession(session);
          return;
        }
        if (audio.durationMs >= SPEECH_DEFAULT_MAX_DURATION_SEC * 1000) reason = "limit";
        session.audio = audio.wav;
      }
      if (!session.audio) { closeSession(session); return; }
      const raw = await transcribeAudio(session, session.audio);
      if (sessionRef.current !== session) return;
      if (!raw) throw new Error(t("speech.emptyTranscript"));
      const text = prefs?.asrCleanup ? tidyDictation(raw) : raw;
      if (reason === "limit") setHint(t("speech.limitReached"));
      acceptText(session, text, canSendDictation(prefs?.asrAfterTranscribe, session.originalDraft, hasContext, reason), raw);
    } catch (err) {
      if (sessionRef.current !== session) return;
      const message = err instanceof Error ? err.message : String(err);
      const kind = voiceErrorKind(message);
      setError(kind === "timeout" ? t("speech.timeout") : kind === "credentials" ? t("speech.checkKey") : message);
      session.finishing = false;
      session.direct = false;
      if (reason === "retry") session.audio = undefined;
      if (!session.audio && !session.previewText) { closeSession(session); return; }
      setPhase("recover");
      if (!session.audio) return;
      session.retryTimer = window.setTimeout(() => {
        if (sessionRef.current !== session) return;
        session.audio = undefined;
        setError(t("speech.retryExpired"));
        if (!session.previewText) closeSession(session);
      }, RETRY_WINDOW_MS);
    }
  }

  async function startRecording(agreed = false, fromShortcut = false) {
    if (!provider || !asrReady || disabled || sessionRef.current) return;
    setPermission(false);
    setError("");
    setHint("");
    setUndo(undefined);
    try { agreed ||= localStorage.getItem(noticeKey) === "yes"; } catch { /* session only */ }
    if (!agreed) { shortcutNotice.current = fromShortcut; setPhase("notice"); return; }
    try { localStorage.setItem(noticeKey, "yes"); } catch { /* ask next time */ }
    const originalDraft = draftRef.current;
    const textarea = textareaRef.current;
    const session: VoiceSession = {
      provider: provider.id, noticeKey, recorder: new SpeechRecorder(), abort: new AbortController(), originalDraft,
      selectionStart: textarea?.selectionStart ?? originalDraft.length,
      selectionEnd: textarea?.selectionEnd ?? originalDraft.length,
      direct: !fromShortcut && canDirect && originalDraft.length === 0,
      previewText: "", previewFromSample: 0, nextPreviewAt: 800, previewBusy: false,
      finishing: false, requestIds: new Set(),
    };
    sessionRef.current = session;
    onActiveChange(true);
    setSeconds(0);
    setPhase("starting");
    textarea?.focus({ preventScroll: true });
    try {
      const { status } = await speechClient.microphoneStatus();
      if (sessionRef.current !== session) return;
      if (status === "denied" || status === "restricted" ||
          (status === "not-determined" && !(await speechClient.requestMicrophone()).granted)) {
        throw new Error("permission denied");
      }
      await acquireMicrophone(session.abort.signal);
      await session.recorder.start({
        signal: session.abort.signal, deviceId: prefs?.asrInputDeviceId,
        onElapsed: ms => {
          if (sessionRef.current !== session || session.finishing) return;
          setSeconds(Math.floor(ms / 1000));
          if (ms < SPEECH_DEFAULT_MAX_DURATION_SEC * 1000) void updatePreview(session, ms);
        },
        onLevel: rms => {
          if (sessionRef.current !== session || session.finishing) return;
          setLevels(prev => [normalizeWaveformLevel(rms), ...prev.slice(0, -1)]);
        },
        onAutoStop: () => void finishRecording(session, "limit"),
      });
      if (sessionRef.current === session) setPhase("recording");
    } catch (err) {
      if (sessionRef.current !== session) return;
      const message = err instanceof Error ? err.message : String(err);
      const denied = voiceErrorKind(message) === "permission";
      setPermission(denied);
      setError(denied ? t("speech.micDenied") : message);
      closeSession(session);
    }
  }

  useEffect(() => {
    if (!shortcut || !loaded || !onOpenSpeechSettings || useSpeechStore.getState().dictationRequest !== shortcut) return;
    useSpeechStore.setState({ dictationRequest: 0 });
    if (Date.now() - shortcut > 3000 || document.querySelector('dialog[open], .modal-backdrop, [aria-modal="true"]')) return;
    if (!asrReady) { onOpenSpeechSettings(); return; }
    if (sessionRef.current) {
      if (phase === "recording") void finishRecording(sessionRef.current, "shortcut");
    } else void startRecording(false, true);
  }, [shortcut, loaded, asrReady, onOpenSpeechSettings, phase]);

  useEffect(() => {
    if (phase === "idle") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const session = sessionRef.current;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (session) closeSession(session, true);
        else setPhase("idle");
        setError("");
      } else if (session && event.key === "Enter" && !event.shiftKey &&
          (event.target === textareaRef.current || event.target === document.body)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat && phase === "recording") void finishRecording(session);
      }
    };
    const onHidden = () => {
      const session = sessionRef.current;
      if (document.hidden && session && (phase === "starting" || phase === "recording")) {
        closeSession(session);
        setHint(t("speech.hiddenStopped"));
      }
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("visibilitychange", onHidden);
    };
  });

  if (!available || (!asrReady && phase === "idle")) return null;
  const isRecording = phase === "recording";
  const session = sessionRef.current;
  const remaining = Math.max(0, SPEECH_DEFAULT_MAX_DURATION_SEC - seconds);
  const action = t(session?.direct && canDirect ? "speech.finishSend" : "speech.finishInsert");
  const status = phase === "starting" ? t("speech.starting") : phase === "transcribing" ? t("speech.transcribing")
    : remaining <= 10 ? t("speech.remaining", { count: remaining }) : t("speech.recording");
  const explain = t(live ? "speech.liveNotice" : "speech.finalNotice", { name: providerName });
  // Compact built-in aliases in narrow composers, but keep user-defined names intact.
  const aliasAt = linked ? -1 : providerName.indexOf(" (");
  const dismiss = () => {
    if (session) closeSession(session, true);
    setError(""); setHint(""); setUndo(undefined); setPhase("idle");
  };
  return (
    <div className="voice-input-wrap">
      {phase === "idle" || phase === "notice" || phase === "recover" ? (
        <button type="button" className="voice-mic-btn" disabled={disabled || phase !== "idle"}
          title={t("speech.voiceInput")} aria-label={t("speech.voiceInput")}
          onClick={() => void startRecording()}>
          <Mic strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : (
        <div className={`voice-recording-pill ${phase}`} role="group"
          aria-label={t("speech.recordingVoiceInput")} aria-busy={!isRecording}>
          <button type="button" className="voice-pill-btn voice-pill-cancel" title={t("speech.cancelVoiceInput")}
            aria-label={t("speech.cancelVoiceInput")} onClick={dismiss}><X /></button>
          <span className={remaining <= 10 ? "voice-time warning" : "voice-time"}>{recordingTime(seconds)}</span>
          <div className="voice-waveform" aria-hidden="true">
            {levels.map((level, index) => (
              <span key={index} className="voice-wave-bar" style={{ height: 2.5 + level * 13.5 }} />
            ))}
          </div>
          <button type="button" className="voice-pill-btn voice-pill-confirm" disabled={!isRecording}
            title={action} aria-label={action} onClick={() => { if (session) void finishRecording(session); }}>
            {isRecording ? <><Check />{action}</> : <LoaderCircle className="spin" />}
          </button>
        </div>
      )}
      {session && phase !== "recover" && previewRef.current && createPortal(
        <div className="voice-preview">
          <div className="voice-preview-heading">
            <strong role="status">{status}</strong>
            <span className="voice-preview-provider" title={providerName}>
              {aliasAt < 0 ? providerName : (
                <>{providerName.slice(0, aliasAt)}<span className="voice-provider-alias">{providerName.slice(aliasAt)}</span></>
              )}
            </span>
            {preview && <span>{t("speech.previewLabel")}</span>}
          </div>
          <div className="voice-preview-text" dir="auto">
            <span>{preview || t(live ? "speech.previewHint" : "speech.localHint")}</span>
          </div>
        </div>,
        previewRef.current
      )}
      {phase === "notice" && (
        <div className="voice-popup" role="dialog" aria-label={t("speech.voiceInput")}>
          <div>{explain} {t("speech.voiceHelp")}</div>
          <div className="voice-actions">
            <button type="button" autoFocus onClick={() => void startRecording(true, shortcutNotice.current)}>{t("speech.start")}</button>
            {onOpenSpeechSettings && <button type="button" onClick={() => { dismiss(); onOpenSpeechSettings(); }}>{t("speech.openVoiceSettings")}</button>}
            <button type="button" onClick={dismiss}>{t("common.cancel")}</button>
          </div>
        </div>
      )}
      {error && (
        <div className="voice-popup voice-error-popover">
          <strong role="alert">{error} {preview && t("speech.partial")}</strong>
          {preview && <div dir="auto">{preview}</div>}
          {session?.audio && <div>{t("speech.retryHint")}</div>}
          <div className="voice-actions">
            {session?.audio && <button type="button" onClick={() => void finishRecording(session, "retry")}>{t("speech.retry")}</button>}
            {session && preview && <button type="button" onClick={() => acceptText(session, preview, false)}>{t("speech.keep")}</button>}
            {!session && <button type="button" onClick={() => void startRecording()}>{t("speech.recordAgain")}</button>}
            {permission && <button type="button" onClick={async () => {
              if (!await openMicrophoneSettings()) setError(t("speech.permissionPath"));
            }}>{t("speech.systemSettings")}</button>}
            {onOpenSpeechSettings && !permission && <button type="button" onClick={() => { dismiss(); onOpenSpeechSettings(); }}>{t("speech.openVoiceSettings")}</button>}
            <button type="button" onClick={dismiss}>{t(session ? "speech.restore" : "speech.dismissError")}</button>
          </div>
        </div>
      )}
      {(hint || undo) && phase === "idle" && !error && (
        <div className="voice-popup" role="status">
          {hint} {undo && t("speech.cleaned")}
          <div className="voice-actions">
            {undo && <button type="button" onClick={() => { if (draft === undo.value) onDraft(undo.raw); dismiss(); }}>{t("speech.undo")}</button>}
            <button type="button" onClick={dismiss}>{t("speech.dismissError")}</button>
          </div>
        </div>
      )}
    </div>
  );
}
