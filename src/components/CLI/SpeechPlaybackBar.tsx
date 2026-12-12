import { LoaderCircle, Pause, Play, RotateCcw, Square, Volume2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import i18next from "i18next";
import { cleanTextForSpeech } from "../../../electron/shared/speechText";
import { speechClient } from "@/services/speech/client";
import { watchSpeechCapture } from "@/services/speech/capture";
import { speechPlayer } from "@/services/speech/player";
import { useSpeechProviderReady, useSpeechStore } from "@/store/speechStore";
import { useConversationStore } from "@/store/conversationStore";
import { useTaskReceiptStore } from "@/store/taskReceiptStore";
import type { TaskReceiptCompletion } from "@/utils/taskReceipt";
import "./VoiceControls.css";

function announceTask(event: TaskReceiptCompletion) {
  const state = useSpeechStore.getState();
  if (!state.config?.preferences.announceTasks || state.capturing || state.playbackStatus !== "idle") return;
  const live = event.conversationId && useConversationStore.getState().live[event.conversationId];
  const title = cleanTextForSpeech(event.title).slice(0, 60);
  const status = i18next.t(event.result === "success" ? "speech.announceSuccess" : "speech.announceFailure", { title });
  // Read only a short excerpt of the completed response. Never include tool
  // traces, hidden reasoning or the contents of a previous turn.
  let excerpt = "";
  if (live && live.status === "done" && event.result === "success" &&
      (live.taskSessionId === event.id || event.id === `${event.conversationId}:${live.messageId}`)) {
    const text = live.items.flatMap(item => item.kind === "text" && item.role === "assistant" ? [item.content] : []).join("\n");
    const lines = cleanTextForSpeech(text).split("\n").filter(Boolean);
    const question = [...lines].reverse().find(line => /[?？]$/.test(line));
    excerpt = [lines[0]?.slice(0, 100), question !== lines[0] ? question?.slice(-80) : ""].filter(Boolean).join(" ");
  }
  void state.speakMessage("task:" + event.id, [status, excerpt].join(" ")).catch(() => {});
}

function useAnnouncements(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    return useTaskReceiptStore.subscribe((state, previous) => {
      if (state.completions === previous.completions) return;
      const event = state.completions.find(c => !previous.completions.some(p => p.id === c.id));
      if (event && !event.id.startsWith("task-receipt-preview-")) announceTask(event);
    });
  }, [ready]);
}

function highlightPassage(id: string, passage: string) {
  const root = document.querySelector(`[data-message-id="${CSS.escape(id)}"] .msg-items`);
  if (!root || !passage) return;
  const compact = (s: string) => s.replace(/\s+/g, "");
  const search = compact(passage);
  const blocks = root.querySelectorAll<HTMLElement>("p, li, h1, h2, h3, h4, h5, h6, .stream-text, pre");
  const matches = Array.from(blocks).filter(node => compact(node.textContent ?? "").includes(search));
  const block = matches.sort((a, b) => (a.textContent?.length ?? 0) - (b.textContent?.length ?? 0))[0];
  if (!block) return;
  block.classList.add("speech-current-passage");
  return () => block.classList.remove("speech-current-passage");
}

export function SpeechPlaybackBar() {
  const { t } = useTranslation();
  const ready = useSpeechProviderReady("tts");
  const playback = useSpeechStore(s => s.playback);
  const capturing = useSpeechStore(s => s.capturing);
  const retry = useSpeechStore(s => s.retryPlayback);
  const { activeMessageId: id, text, status, index, count, progress, rate } = playback;
  const [selection, setSelection] = useState<{ messageId: string; text: string }>();
  useEffect(() => {
    if (!speechClient.isAvailable()) return;
    void useSpeechStore.getState().load();
    return watchSpeechCapture();
  }, []);
  useAnnouncements(ready);
  useEffect(() => {
    if (id && text && status !== "error") return highlightPassage(id, text);
  }, [id, text, status, index]);

  useEffect(() => {
    if (!ready) return;
    const update = () => {
      const range = window.getSelection();
      const anchor = range?.anchorNode;
      const root = (anchor instanceof Element ? anchor : anchor?.parentElement)?.closest(".msg-assistant .msg-items");
      const messageId = root?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
      const text = range && root && root.contains(range.focusNode) && !range.isCollapsed ? range.toString().trim() : "";
      setSelection(messageId && text ? { messageId, text } : undefined);
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [ready]);
  const paused = status === "paused";
  const failed = status === "error";
  const label = status === "loading" ? t("speech.synthesizing") :
    paused ? t(capturing ? "speech.pauseReason" : "speech.paused") : t("speech.nowReading");
  if (!id && (!ready || !selection || capturing)) return null;
  if (id?.startsWith("preview-")) return null;
  return (
    <div className="speech-player" role="group" aria-label={t("speech.readAloud")}>
      {ready && selection && !capturing && (
        <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => {
          void useSpeechStore.getState().speakMessage(selection.messageId, selection.text).catch(() => {});
          window.getSelection()?.removeAllRanges();
          setSelection(undefined);
        }}><Volume2 size={14} /> {t("speech.readSelection")}</button>
      )}
      {id && (failed ? <>
        <span role="alert" className="speech-player-error">{t("speech.readingFailed")} · {playback.error}</span>
        {retry && <button type="button" disabled={capturing || !ready} onClick={retry}>
          <RotateCcw size={14} />{t("speech.retryReading")}
        </button>}
      </> : <>
        <button type="button" disabled={capturing} title={t(paused ? "speech.resume" : "speech.pause")}
          aria-label={t(paused ? "speech.resume" : "speech.pause")}
          onClick={() => paused ? speechPlayer.resume() : speechPlayer.pause()}>
          {paused ? <Play size={15} /> : <Pause size={15} />}
        </button>
        {status === "loading" && <LoaderCircle size={14} className="spin" />}
        <span role="status" title={text}>{label} {count ? `${(index ?? 0) + 1}/${count}` : ""}</span>
        <input type="range" min={0} max={100} value={Math.round((progress ?? 0) * 100)}
          aria-label={t("speech.position")} disabled={status === "loading"}
          onChange={e => speechPlayer.seek(Number(e.target.value) / 100)} />
        <select aria-label={t("speech.speed")} value={rate ?? 1} onChange={e => speechPlayer.setRate(Number(e.target.value))}>
          {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map(v => <option key={v} value={v}>{v}×</option>)}
        </select>
      </>)}
      {id && <button type="button" aria-label={t(failed ? "speech.dismissError" : "speech.stopReading")}
        title={t(failed ? "speech.dismissError" : "speech.stopReading")} onClick={() => speechPlayer.stop()}>
        {failed ? <X size={15} /> : <Square size={13} />}
      </button>}
    </div>
  );
}
