import { shell, systemPreferences, type WebContents } from "electron";
import { registerHandler } from "../invokeRegistry.js";
import type {
  SpeechMicrophoneRequestResult,
  SpeechMicrophoneStatus,
  SpeechPreferences,
  SpeechProviderConfigUpdate,
  SpeechSynthesizeRequest,
  SpeechTestRequest,
  SpeechTranscribeRequest,
} from "../shared/speechTypes.js";
import {
  cancelSpeechRequest,
  synthesizeSpeech,
  testSpeechProvider,
  transcribeSpeech,
} from "./service.js";
import {
  getSpeechConfig,
  getSpeechPreferences,
  saveSpeechPreferences,
  saveSpeechProvider,
} from "./storage.js";

function normalizeMacMicStatus(raw: string): SpeechMicrophoneStatus["status"] {
  if (
    raw === "granted" ||
    raw === "denied" ||
    raw === "restricted" ||
    raw === "not-determined"
  ) {
    return raw;
  }
  return "unknown";
}

export function getMicrophoneStatus(): SpeechMicrophoneStatus {
  if (process.platform === "darwin") {
    return {
      platform: process.platform,
      status: normalizeMacMicStatus(systemPreferences.getMediaAccessStatus("microphone")),
    };
  }
  return {
    platform: process.platform,
    status: "granted",
  };
}

export async function requestMicrophonePermission(): Promise<SpeechMicrophoneRequestResult> {
  if (process.platform === "darwin") {
    const current = getMicrophoneStatus().status;
    if (current === "granted") {
      return { granted: true, status: "granted" };
    }
    const granted = await systemPreferences.askForMediaAccess("microphone");
    const status = getMicrophoneStatus().status;
    return { granted, status };
  }
  return { granted: true, status: "granted" };
}

export function registerSpeechIpc(
  onConfigChanged: (sender: WebContents) => void,
  setShortcut: (enabled: boolean) => boolean,
  onCaptureChanged: (active: boolean) => void,
): void {
  let owner: WebContents | undefined;
  function release() {
    owner?.off("destroyed", release);
    owner?.off("render-process-gone", release);
    owner?.off("did-start-loading", release);
    owner = undefined;
    onCaptureChanged(false);
  }
  registerHandler("speech:captureStatus", () => Boolean(owner));
  registerHandler("speech:capture", ({ sender }, active: boolean) => {
    if (active) {
      if (owner) return false;
      owner = sender;
      sender.once("destroyed", release);
      sender.once("render-process-gone", release);
      sender.once("did-start-loading", release);
      onCaptureChanged(true);
    } else if (owner === sender) {
      release();
    }
    return true;
  });
  registerHandler("speech:openMicrophoneSettings", async () => {
    const url = process.platform === "darwin"
      ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
      : process.platform === "win32" ? "ms-settings:privacy-microphone" : undefined;
    if (!url) return false;
    await shell.openExternal(url);
    return true;
  });
  registerHandler("speech:getConfig", () => getSpeechConfig());
  registerHandler("speech:saveProvider", ({ sender }, input: SpeechProviderConfigUpdate) => {
    const saved = saveSpeechProvider(input);
    onConfigChanged(sender);
    return saved;
  });
  registerHandler("speech:savePreferences", ({ sender }, patch: Partial<SpeechPreferences>) => {
    const before = getSpeechPreferences().voiceShortcut;
    if (typeof patch.voiceShortcut === "boolean" && patch.voiceShortcut !== before && !setShortcut(patch.voiceShortcut)) {
      throw new Error("speech_shortcut_unavailable");
    }
    let saved: SpeechPreferences;
    try {
      saved = saveSpeechPreferences(patch);
    } catch (err) {
      if (patch.voiceShortcut !== undefined) setShortcut(before);
      throw err;
    }
    onConfigChanged(sender);
    return saved;
  });
  registerHandler("speech:testProvider", (_e, req: SpeechTestRequest) =>
    testSpeechProvider(req)
  );
  registerHandler("speech:transcribe", (_e, req: SpeechTranscribeRequest) =>
    transcribeSpeech(req)
  );
  registerHandler("speech:synthesize", (_e, req: SpeechSynthesizeRequest) =>
    synthesizeSpeech(req)
  );
  registerHandler("speech:cancel", (_e, requestId: string) =>
    cancelSpeechRequest(String(requestId ?? ""))
  );
  registerHandler("speech:microphoneStatus", () => getMicrophoneStatus());
  registerHandler("speech:requestMicrophone", () => requestMicrophonePermission());
}
