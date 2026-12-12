import i18next from "i18next";
import { useSpeechStore } from "@/store/speechStore";
import { speechPlayer } from "./player";

function captureChanged(active: boolean) {
  if (active) {
    if (speechPlayer.getSnapshot().activeMessageId?.startsWith("preview-")) speechPlayer.stop();
    else speechPlayer.pause();
  }
  useSpeechStore.setState({ capturing: active });
}

export function watchSpeechCapture() {
  const api = window.freebuddy?.speech;
  if (!api?.onCaptureChanged) return;
  let fresh = true;
  const off = api.onCaptureChanged(active => {
    fresh = false;
    captureChanged(active);
  });
  void api.captureStatus().then(active => { if (fresh) captureChanged(active); }).catch(() => {});
  return () => { fresh = false; off(); };
}

// Main and mini windows share the same microphone. Ownership is scoped to the
// requesting webContents, including when it disappears without React unmounting.
export async function acquireMicrophone(signal: AbortSignal) {
  signal.throwIfAborted();
  const api = window.freebuddy?.speech;
  if (useSpeechStore.getState().capturing || (api?.capture && !(await api.capture(true)))) {
    throw new Error(i18next.t("speech.micBusy"));
  }
  const release = () => {
    if (api?.capture) void api.capture(false).catch(() => captureChanged(false));
    else captureChanged(false);
  };
  if (signal.aborted) {
    release();
    signal.throwIfAborted();
  }
  captureChanged(true);
  signal.addEventListener("abort", release, { once: true });
}

export async function openMicrophoneSettings() {
  return window.freebuddy?.speech?.openMicrophoneSettings?.().catch(() => false) ?? false;
}
