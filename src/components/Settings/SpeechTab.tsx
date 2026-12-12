import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Info, Mic, RefreshCw } from "lucide-react";
import { isSpeechProviderReady } from "../../../electron/shared/speechCatalog";
import { speechClient, type SpeechPreferences } from "@/services/speech/client";
import { useProviderStore } from "@/store/providerStore";
import { useSpeechStore } from "@/store/speechStore";
import { monitorMicrophoneLevel } from "@/services/speech/microphoneLevel";
import { acquireMicrophone, openMicrophoneSettings } from "@/services/speech/capture";
import { SpeechSetup } from "./SpeechSetup";
import "./SpeechTab.css";

interface AudioInputDeviceOption {
  deviceId: string;
  label: string;
}

export function SpeechTab({ onConfigureProviders, onActivated, quick = false }: {
  onConfigureProviders?: () => void;
  onActivated: () => void;
  quick?: boolean;
}) {
  const [setup, setSetup] = useState<"asr" | "tts" | null>(() =>
    quick && !useSpeechStore.getState().config?.preferences.activeAsrProvider ? "asr" : null);
  const { t } = useTranslation();
  const config = useSpeechStore((state) => state.config);
  const loadSpeech = useSpeechStore((state) => state.load);
  const savePreferences = useSpeechStore((state) => state.savePreferences);
  const speechError = useSpeechStore((state) => state.error);
  const llmProviders = useProviderStore((state) => state.providers);
  const loadProviders = useProviderStore((state) => state.load);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const [audioDevices, setAudioDevices] = useState<AudioInputDeviceOption[]>([]);
  const [micTesting, setMicTesting] = useState(false);
  const [micTestLevel, setMicTestLevel] = useState(0);
  const [micTestPeak, setMicTestPeak] = useState(0);
  const [micTestError, setMicTestError] = useState<string | null>(null);
  const micTestRef = useRef<AbortController | null>(null);

  const refreshAudioDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const inputs = list
        .filter((d) => d.kind === "audioinput" && d.deviceId !== "")
        .map((d, index) => ({
          deviceId: d.deviceId,
          label: d.label || `${t("speech.asrInputDevice")} #${index + 1}`,
        }));
      setAudioDevices(inputs);
    } catch {
      // ignore enumeration errors when mic permission has not been granted
    }
  }, [t]);

  useEffect(() => {
    if (!speechClient.isAvailable()) return;
    void refreshAudioDevices();
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    const handleChange = () => {
      void refreshAudioDevices();
    };
    md.addEventListener("devicechange", handleChange);
    return () => {
      md.removeEventListener("devicechange", handleChange);
    };
  }, [refreshAudioDevices]);

  useEffect(() => {
    return () => {
      micTestRef.current?.abort();
      micTestRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!speechClient.isAvailable()) return;
    void loadSpeech();
    void loadProviders();
  }, [loadSpeech, loadProviders]);

  if (!speechClient.isAvailable()) {
    return <div className="speech-banner info"><Info size={16} />{t("speech.desktopOnly")}</div>;
  }
  if (!config) {
    return <div role="status">{speechError ?? t("common.loading")}</div>;
  }

  const prefs = config.preferences;
  const providers = Object.values(config.providers);
  const asrProviders = providers.filter((provider) => isSpeechProviderReady(provider, llmProviders, "asr"));
  const ttsProviders = providers.filter((provider) => isSpeechProviderReady(provider, llmProviders, "tts"));
  const renderProvider = (provider: (typeof providers)[number]) => (
    <option key={provider.id} value={provider.id}>
      {llmProviders.find(({ id }) => id === provider.linkedProviderId)?.name ?? t(`speech.providers.${provider.kind}.name`)}
    </option>
  );

  async function updatePreferences(patch: Partial<SpeechPreferences>) {
    setPreferenceError(null);
    try {
      await savePreferences(patch);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setPreferenceError(message.includes("speech_shortcut_unavailable") ? t("speech.shortcutBusy") : message);
    }
  }

  const stopMicTest = () => {
    micTestRef.current?.abort();
    micTestRef.current = null;
    setMicTesting(false);
    setMicTestLevel(0);
  };

  const startMicTest = async () => {
    if (micTestRef.current) {
      stopMicTest();
      return;
    }
    const controller = new AbortController();
    micTestRef.current = controller;
    const { signal } = controller;
    setMicTesting(true);
    setMicTestError(null);
    setMicTestPeak(0);
    setMicTestLevel(0);
    try {
      const statusRes = await speechClient.microphoneStatus();
      signal.throwIfAborted();
      if (statusRes.status === "not-determined") {
        const reqRes = await speechClient.requestMicrophone();
        signal.throwIfAborted();
        if (!reqRes.granted) {
          throw new Error(t("speech.micDenied"));
        }
      } else if (statusRes.status === "denied" || statusRes.status === "restricted") {
        throw new Error(t("speech.micDenied"));
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error(t("speech.micTestNoSignal"));
      }

      await acquireMicrophone(signal);
      await monitorMicrophoneLevel(prefs.asrInputDeviceId?.trim(), signal, (level, peak) => {
        setMicTestLevel(level);
        setMicTestPeak(peak);
      });
      if (!signal.aborted) void refreshAudioDevices();
    } catch (err) {
      if (signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      setMicTestError(
        /denied|permission|notallowed/i.test(msg) ? t("speech.micDenied") : msg
      );
      stopMicTest();
    }
  };

  if (setup) return (
    <SpeechSetup target={setup} providers={llmProviders} config={config}
      onBack={() => setSetup(null)} onActivated={onActivated} />
  );

  function setupButton(target: "asr" | "tts") {
    return <button type="button" className="speech-btn" onClick={() => {
      stopMicTest();
      setSetup(target);
    }}>{t(target === "asr" ? "speech.setupInput" : "speech.setupReading")}</button>;
  }

  return (
    <div className="speech-tab">
      {asrProviders.length === 0 && ttsProviders.length === 0 && (
        <div className="speech-banner info speech-no-providers">
          <Info size={16} />
          <span>{t("speech.noReadyProviders")}</span>
          {onConfigureProviders && <button type="button" className="speech-link-btn" onClick={onConfigureProviders}>
            {t("speech.manageProviders")}
          </button>}
        </div>
      )}
      {preferenceError && <div className="speech-banner error" role="alert">{preferenceError}</div>}

      <section className="speech-card">
        <div className="speech-operation-heading">
          <h3 className="speech-card-title">{t("speech.inputSection")}</h3>
          {setupButton("asr")}
        </div>
        <div className="speech-field">
          <label htmlFor="speech-active-asr">{t("speech.activeAsr")}</label>
          <select
            id="speech-active-asr"
            value={asrProviders.some(({ id }) => id === prefs.activeAsrProvider) ? prefs.activeAsrProvider ?? "" : ""}
            onChange={(event) => void updatePreferences({ activeAsrProvider: event.target.value || null })}
          >
            <option value="">{t("speech.disabledOption")}</option>
            {asrProviders.map(renderProvider)}
          </select>
        </div>
        <div className="speech-routing-grid">
          <div className="speech-field">
            <label htmlFor="speech-recognition">{t("speech.recognition")}</label>
            <select id="speech-recognition" value={prefs.asrMode} onChange={event =>
              void updatePreferences({ asrMode: event.target.value === "final" ? "final" : "live" })}>
              <option value="live">{t("speech.liveMode")}</option>
              <option value="final">{t("speech.finalMode")}</option>
            </select>
          </div>
          <div className="speech-field">
            <label htmlFor="speech-asr-action">{t("speech.asrAfterTranscribe")}</label>
            <select
              id="speech-asr-action"
              value={prefs.asrAfterTranscribe}
              onChange={(e) =>
                void updatePreferences({
                  asrAfterTranscribe: e.target.value === "send" ? "send" : "insert",
                })
              }
            >
              <option value="insert">{t("speech.asrActionInsert")}</option>
              <option value="send">{t("speech.asrActionSend")}</option>
            </select>
          </div>
        </div>
        <div className="speech-hint">
          {t(prefs.asrMode === "final" ? "speech.finalHint" : "speech.liveHint")}
          {prefs.asrAfterTranscribe === "send" && " " + t("speech.directHint")}
        </div>
        <div className="speech-checks">
          <label><input type="checkbox" checked={prefs.asrCleanup}
            onChange={e => void updatePreferences({ asrCleanup: e.target.checked })} />
            {t("speech.tidy")}</label>
          <label><input type="checkbox" checked={prefs.voiceShortcut}
            onChange={e => void updatePreferences({ voiceShortcut: e.target.checked })} />
            {t("speech.shortcut", { keys: window.freebuddy?.platform === "darwin" ? "⌘ ⇧ Y" : "Ctrl + Shift + Y" })}</label>
        </div>
        <div className="speech-mic-row">
          <div className="speech-field">
            <label htmlFor="speech-mic-device">{t("speech.asrInputDevice")}</label>
            <div className="speech-secret-row">
              <select
                id="speech-mic-device"
                value={prefs.asrInputDeviceId ?? ""}
                onChange={(e) => {
                  if (micTesting) stopMicTest();
                  void updatePreferences({ asrInputDeviceId: e.target.value });
                }}
              >
                <option value="">{t("speech.micSystemDefault")}</option>
                {audioDevices.map((dev) => (
                  <option key={dev.deviceId} value={dev.deviceId}>
                    {dev.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="speech-icon-toggle"
                onClick={() => void refreshAudioDevices()}
                title={t("speech.micRefreshDevices")}
                aria-label={t("speech.micRefreshDevices")}
              >
                <RefreshCw size={14} />
              </button>
              <button
                type="button"
                className="speech-btn"
                onClick={() => void startMicTest()}
              >
                <Mic size={14} />
                <span>
                  {micTesting ? t("speech.micTestStop") : t("speech.micTestStart")}
                </span>
              </button>
            </div>
          </div>

          <span className="speech-hint">{t("speech.localTest")}</span>
          {micTesting && (
            <div className="speech-mic-meter-row">
              <div className="speech-mic-meter-track">
                <div
                  className="speech-mic-meter-fill"
                  style={{ width: `${Math.min(100, Math.round(micTestLevel * 500))}%` }}
                />
              </div>
              <span className="speech-hint">
                {micTestPeak >= 0.001
                  ? t("speech.micTestActive")
                  : t("speech.micTestNoSignal")}
              </span>
            </div>
          )}

          {micTestError && (
            <div className="speech-banner error">
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{micTestError}</span>
              {micTestError === t("speech.micDenied") && <button type="button" className="speech-link-btn"
                onClick={async () => { if (!await openMicrophoneSettings()) setMicTestError(t("speech.permissionPath")); }}>
                {t("speech.systemSettings")}
              </button>}
            </div>
          )}
        </div>
      </section>

      <section className="speech-card">
        <div className="speech-operation-heading">
          <h3 className="speech-card-title">{t("speech.readAloudSection")}</h3>
          {setupButton("tts")}
        </div>
        <div className="speech-routing-grid">
          <div className="speech-field">
            <label htmlFor="speech-active-tts">{t("speech.activeTts")}</label>
            <select
              id="speech-active-tts"
              value={ttsProviders.some(({ id }) => id === prefs.activeTtsProvider) ? prefs.activeTtsProvider ?? "" : ""}
              onChange={(event) => void updatePreferences({ activeTtsProvider: event.target.value || null })}
            >
              <option value="">{t("speech.disabledOption")}</option>
              {ttsProviders.map(renderProvider)}
            </select>
          </div>
          <div className="speech-field">
            <label htmlFor="speech-playback-rate">{t("speech.ttsPlaybackRate")}</label>
            <select
              id="speech-playback-rate"
              value={String(prefs.ttsPlaybackRate)}
              onChange={(e) =>
                void updatePreferences({ ttsPlaybackRate: Number(e.target.value) || 1.0 })
              }
            >
              {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((rate) => (
                <option key={rate} value={String(rate)}>
                  {rate}x
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="speech-checks">
          <label><input type="checkbox" checked={prefs.announceTasks}
            onChange={e => void updatePreferences({ announceTasks: e.target.checked })} />
            {t("speech.announce")}</label>
          <span className="speech-hint">{t("speech.announceHint")}</span>
        </div>
      </section>

      <details className="speech-card speech-more">
        <summary>{t("speech.moreOptions")}</summary>
        <div className="speech-more-content">
          <div className="speech-checkboxes">
            <label className="speech-checkbox-label">
              <input
                type="checkbox"
                checked={prefs.ttsStripCodeBlocks}
                onChange={(e) =>
                  void updatePreferences({ ttsStripCodeBlocks: e.target.checked })
                }
              />
              <span>{t("speech.ttsStripCodeBlocks")}</span>
            </label>
            <label className="speech-checkbox-label">
              <input
                type="checkbox"
                checked={prefs.ttsStripMarkdown}
                onChange={(e) =>
                  void updatePreferences({ ttsStripMarkdown: e.target.checked })
                }
              />
              <span>{t("speech.ttsStripMarkdown")}</span>
            </label>
          </div>
        </div>
      </details>
    </div>
  );
}

export function SpeechSettingsDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useTranslation();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog className="voice-settings-dialog" ref={ref} onCancel={onClose} aria-label={t("settings.tabs.speech")}>
      <header>
        <strong>{t("settings.tabs.speech")}</strong>
        <button type="button" className="speech-btn" onClick={onClose}>{t("common.close")}</button>
      </header>
      <SpeechTab quick onActivated={onClose} />
    </dialog>
  );
}
