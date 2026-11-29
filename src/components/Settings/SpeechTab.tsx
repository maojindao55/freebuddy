import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Info, Mic, RefreshCw } from "lucide-react";
import { isSpeechProviderReady } from "../../../electron/shared/speechCatalog";
import { speechClient, type SpeechPreferences } from "@/services/speech/client";
import { useProviderStore } from "@/store/providerStore";
import { useSpeechStore } from "@/store/speechStore";
import "./SpeechTab.css";

interface AudioInputDeviceOption {
  deviceId: string;
  label: string;
}

export function SpeechTab({ onConfigureProviders }: { onConfigureProviders: () => void }) {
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
  const micTestCleanupRef = useRef<(() => void) | null>(null);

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
      micTestCleanupRef.current?.();
      micTestCleanupRef.current = null;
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
      setPreferenceError(err instanceof Error ? err.message : String(err));
    }
  }

  const stopMicTest = () => {
    micTestCleanupRef.current?.();
    micTestCleanupRef.current = null;
    setMicTesting(false);
    setMicTestLevel(0);
  };

  const startMicTest = async () => {
    if (micTesting) {
      stopMicTest();
      return;
    }
    setMicTestError(null);
    setMicTestPeak(0);
    setMicTestLevel(0);
    try {
      const statusRes = await speechClient.microphoneStatus();
      if (statusRes.status === "not-determined") {
        const reqRes = await speechClient.requestMicrophone();
        if (!reqRes.granted) {
          setMicTestError(t("speech.micDenied"));
          return;
        }
      } else if (statusRes.status === "denied" || statusRes.status === "restricted") {
        setMicTestError(t("speech.micDenied"));
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        setMicTestError(t("speech.micTestNoSignal"));
        return;
      }

      const deviceId = prefs.asrInputDeviceId?.trim();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { deviceId: { ideal: deviceId } } : true,
        video: false,
      });
      void refreshAudioDevices();

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      const buf = new Float32Array(analyser.fftSize);
      source.connect(analyser);

      let maxPeak = 0;
      const timer = window.setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        let framePeak = 0;
        for (let i = 0; i < buf.length; i += 1) {
          const v = buf[i];
          const abs = Math.abs(v);
          if (abs > framePeak) framePeak = abs;
          sum += v * v;
        }
        const rms = Math.min(1, Math.sqrt(sum / buf.length));
        if (framePeak > maxPeak) {
          maxPeak = framePeak;
          setMicTestPeak(maxPeak);
        }
        setMicTestLevel(rms);
      }, 60);

      micTestCleanupRef.current = () => {
        window.clearInterval(timer);
        try {
          analyser.disconnect();
        } catch {
          // ignore
        }
        try {
          source.disconnect();
        } catch {
          // ignore
        }
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // ignore
          }
        }
        if (ctx.state !== "closed") {
          void ctx.close().catch(() => {});
        }
      };
      setMicTesting(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setMicTestError(
        /denied|permission|notallowed/i.test(msg) ? t("speech.micDenied") : msg
      );
      stopMicTest();
    }
  };

  return (
    <div className="speech-tab">
      {asrProviders.length === 0 && ttsProviders.length === 0 && (
        <div className="speech-banner info speech-no-providers">
          <Info size={16} />
          <span>{t("speech.noReadyProviders")}</span>
          <button type="button" className="speech-btn" onClick={onConfigureProviders}>
            {t("speech.configureProviders")}
          </button>
        </div>
      )}
      {preferenceError && <div className="speech-banner error" role="alert">{preferenceError}</div>}

      <section className="speech-card">
        <h3 className="speech-card-title">{t("speech.inputSection")}</h3>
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
            </div>
          )}
        </div>
      </section>

      <section className="speech-card">
        <h3 className="speech-card-title">{t("speech.readAloudSection")}</h3>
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
              {[0.75, 1, 1.25, 1.5, 1.75, 2].map((rate) => (
                <option key={rate} value={String(rate)}>
                  {rate}x
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      <details className="speech-card speech-more">
        <summary>{t("speech.moreOptions")}</summary>
        <div className="speech-more-content">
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
