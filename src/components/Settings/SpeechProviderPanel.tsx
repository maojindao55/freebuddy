import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, CheckCircle2, ExternalLink, Eye, EyeOff, Loader2, Mic, Volume2 } from "lucide-react";
import {
  DASHSCOPE_ENDPOINT_ORIGINS,
  SPEECH_CATALOG,
  SPEECH_ONLY_PROVIDER_KINDS,
  canUseNativeSpeech,
  defaultSpeechProviderConfig,
  detectDashScopeKeyEndpointMismatch,
  getDashScopeTokenPlanModels,
  getDashScopeTtsVoices,
  getLinkedSpeechPreset,
  getSpeechOperationMode,
  hasSpeechCredentials,
  isSpeechOperationConfigured,
  isSpeechProviderReady,
  prefillSpeechProviderConfig,
  resolveDashScopeOrigin,
  resolveDashScopeTtsVoice,
  speechConnectionId,
} from "../../../electron/shared/speechCatalog";
import { cliClient } from "@/services/cli/client";
import type { Provider } from "@/services/providers/types";
import {
  speechClient,
  type DashScopeEndpointPreset,
  type SpeechOperation,
  type SpeechOperationMode,
  type SpeechProviderConfig,
  type SpeechProviderConfigUpdate,
  type SpeechProviderKind,
  type SpeechTestResult,
  type VolcengineAuthMode,
} from "@/services/speech/client";
import { acquireMicrophone, openMicrophoneSettings } from "@/services/speech/capture";
import { SpeechRecorder } from "@/services/speech/recorder";
import { useSpeechStore } from "@/store/speechStore";
import { ProviderBrandIcon } from "./ProviderBrandIcon";
import "./SpeechTab.css";

type SpeechOnlyProviderKind = (typeof SPEECH_ONLY_PROVIDER_KINDS)[number];

export const SPEECH_BRAND_ICONS: Record<SpeechOnlyProviderKind, string> = {
  deepseek: "deepseek", dashscope: "qwen", volcengine: "doubao",
};

const CUSTOM_OPTION = "__custom__";
const ASR_TEST_SECONDS = 4;

function waitForAsrSample(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ASR_TEST_SECONDS * 1000);
    const abort = () => {
      window.clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

interface ProviderFormDraft {
  enabled: boolean;
  apiKey: string;
  clearApiKey: boolean;
  baseUrl: string;
  dashscopeEndpointPreset: DashScopeEndpointPreset;
  volcAuthMode: VolcengineAuthMode;
  volcAppId: string;
  volcAccessToken: string;
  clearVolcAccessToken: boolean;
  volcAsrResourceId: string;
  volcTtsResourceId: string;
  asrMode: SpeechOperationMode;
  ttsMode: SpeechOperationMode;
  asrModel: string;
  ttsModel: string;
  ttsVoice: string;
}

interface ProviderVoiceTest {
  configuration: string;
  result: SpeechTestResult;
}

function configToDraft(cfg: SpeechProviderConfig): ProviderFormDraft {
  const ttsMode = getSpeechOperationMode(cfg, "tts");
  const ttsModel = cfg.ttsModel ?? "";
  return {
    enabled: cfg.enabled,
    apiKey: "",
    clearApiKey: false,
    baseUrl: cfg.baseUrl ?? SPEECH_CATALOG[cfg.kind].defaultBaseUrl,
    dashscopeEndpointPreset: cfg.dashscopeEndpointPreset ?? "payg-cn",
    volcAuthMode: cfg.volcAuthMode ?? "app_token",
    volcAppId: cfg.volcAppId ?? "",
    volcAccessToken: "",
    clearVolcAccessToken: false,
    volcAsrResourceId: cfg.volcAsrResourceId ?? "volc.bigasr.auc_turbo",
    volcTtsResourceId: cfg.volcTtsResourceId ?? "seed-tts-2.0",
    asrMode: getSpeechOperationMode(cfg, "asr"),
    ttsMode,
    asrModel: cfg.asrModel ?? "",
    ttsModel,
    ttsVoice: cfg.kind === "dashscope" && ttsMode === "native"
      ? resolveDashScopeTtsVoice(ttsModel, cfg.ttsVoice)
      : cfg.ttsVoice ?? "",
  };
}

function openExternalUrl(url: string): void {
  if (cliClient.isAvailable()) {
    void cliClient.openBrowserExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

function SelectOrCustom({
  id,
  label,
  value,
  options,
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: ReadonlyArray<{ id: string; label: string }>;
  placeholder?: string;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation();
  const isPreset = options.some((opt) => opt.id === value);
  const [forcingCustom, setForcingCustom] = useState(false);
  const hasPresets = options.length > 0;
  const showCustomInput = !hasPresets || forcingCustom || (Boolean(value) && !isPreset);

  return (
    <div className="speech-field">
      <label htmlFor={id}>{label}</label>
      <div className="speech-custom-input-wrap">
        {hasPresets && (
          <select
            id={id}
            value={showCustomInput ? CUSTOM_OPTION : value}
            onChange={(e) => {
              const val = e.target.value;
              if (val === CUSTOM_OPTION) {
                setForcingCustom(true);
              } else {
                setForcingCustom(false);
                onChange(val);
              }
            }}
          >
            {options.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
            <option value={CUSTOM_OPTION}>{t("speech.customOption")}</option>
          </select>
        )}
        {showCustomInput && (
          <input
            id={hasPresets ? undefined : id}
            type="text"
            aria-label={hasPresets ? label : undefined}
            value={value}
            placeholder={placeholder}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
      </div>
    </div>
  );
}

interface SpeechProviderPanelProps {
  kind: SpeechProviderKind;
  connection?: Provider;
  section?: "connection" | "speech";
  active?: boolean;
  setupTarget?: SpeechOperation;
  onActivated?: () => void;
}

export function SpeechOnlyProviderEditor({ kind }: { kind: SpeechOnlyProviderKind }) {
  const { t } = useTranslation();
  const saved = useSpeechStore((state) => state.config?.providers[kind]);
  const [section, setSection] = useState<"connection" | "speech">(saved?.updatedAt ? "speech" : "connection");
  const icon = SPEECH_BRAND_ICONS[kind];
  return (
    <div className="speech-only-editor">
      <div className="speech-only-heading">
        <ProviderBrandIcon nameOrId={icon} lobeIconId={icon} size={24} />
        <h3>{t(`speech.providers.${kind}.name`)}</h3>
      </div>
      <div className="provider-section-nav" aria-label={t("providers.providerSections")}>
        <button type="button" aria-pressed={section === "connection"} onClick={() => setSection("connection")}>
          {t("providers.connectionTab")}
        </button>
        <button type="button" aria-pressed={section === "speech"} onClick={() => setSection("speech")}>
          {t("speech.capabilityTab")}
        </button>
      </div>
      <SpeechProviderPanel kind={kind} section={section} />
    </div>
  );
}

export function SpeechProviderPanel({
  kind: selectedKind,
  connection,
  section = "speech",
  active = true,
  setupTarget,
  onActivated,
}: SpeechProviderPanelProps) {
  const { t } = useTranslation();
  const id = speechConnectionId(selectedKind, connection?.id);
  const saved = useSpeechStore((state) => {
    const config = state.config?.providers[id];
    return config?.kind === selectedKind ? config : undefined;
  });
  const saveProvider = useSpeechStore((state) => state.saveProvider);
  const testProvider = useSpeechStore((state) => state.testProvider);
  const playPreview = useSpeechStore((state) => state.playPreview);
  const preferences = useSpeechStore((state) => state.config?.preferences);
  const linkedBaseUrl = connection?.baseUrl;
  const preset = useMemo(
    () => linkedBaseUrl ? getLinkedSpeechPreset(selectedKind, linkedBaseUrl) : undefined,
    [selectedKind, linkedBaseUrl],
  );
  const initialConfig = useMemo(() => {
    const config = prefillSpeechProviderConfig(selectedKind, saved, preset);
    if (setupTarget && selectedKind === "openai" && linkedBaseUrl && getSpeechOperationMode(config, setupTarget) === "off") {
      return { ...config, [setupTarget === "asr" ? "asrMode" : "ttsMode"]: "openai" };
    }
    return config;
  }, [selectedKind, saved, preset, setupTarget, linkedBaseUrl]);
  const [draft, setDraft] = useState(() => configToDraft(initialConfig));
  const [showApiKey, setShowApiKey] = useState(false);
  const [showVolcToken, setShowVolcToken] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingTarget, setTestingTarget] = useState<SpeechOperation | null>(null);
  const [asrPhase, setAsrPhase] = useState<"recording" | "transcribing" | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<SpeechOperation, ProviderVoiceTest>>>({});
  const testSession = useRef<{ requestId: string; abort: AbortController } | null>(null);

  const cancelTest = useCallback(() => {
    const session = testSession.current;
    if (!session) return;
    testSession.current = null;
    session.abort.abort();
    const speech = useSpeechStore.getState();
    if (speech.speakingMessageId === `preview-${id}`) speech.stopSpeaking();
    void speechClient.cancel(session.requestId).catch(() => {});
    setTestingTarget(null);
    setAsrPhase(null);
  }, [id]);

  useEffect(() => {
    if (!active || section !== "speech") cancelTest();
    return cancelTest;
  }, [active, section, cancelTest]);

  useEffect(() => {
    setDraft(configToDraft(initialConfig));
    setShowApiKey(false);
    setShowVolcToken(false);
  }, [initialConfig]);

  const savedConfig = saved ?? defaultSpeechProviderConfig(selectedKind);
  const catalog = SPEECH_CATALOG[selectedKind];
  const resolvedDashScopeOrigin = selectedKind === "dashscope"
    ? resolveDashScopeOrigin(connection
        ? { linkedProviderBaseUrl: connection.baseUrl }
        : { preset: draft.dashscopeEndpointPreset, customBaseUrl: draft.baseUrl })
    : "";
  const dashScopeMismatch = !connection && selectedKind === "dashscope"
    ? detectDashScopeKeyEndpointMismatch(draft.apiKey, resolvedDashScopeOrigin)
    : null;
  const tokenPlanModels = getDashScopeTokenPlanModels(resolvedDashScopeOrigin);
  const asrModel = (draft.asrMode === "native" ? tokenPlanModels?.asr ?? draft.asrModel : draft.asrModel).trim();
  const ttsModel = (draft.ttsMode === "native" ? tokenPlanModels?.tts ?? draft.ttsModel : draft.ttsModel).trim();
  const ttsVoice = selectedKind === "dashscope" && draft.ttsMode === "native"
    ? resolveDashScopeTtsVoice(ttsModel, draft.ttsVoice) : draft.ttsVoice;
  const voiceOptions = selectedKind === "dashscope" && draft.ttsMode === "native"
    ? getDashScopeTtsVoices(ttsModel) : catalog.ttsVoices;
  const credentialMode = connection ? "linked_provider" : "custom";
  const hasCredentials = hasSpeechCredentials({
    ...savedConfig,
    enabled: true,
    credentialMode,
    linkedProviderId: connection?.id,
    hasApiKey: !draft.clearApiKey && Boolean(draft.apiKey.trim() || savedConfig.hasApiKey),
    volcAuthMode: draft.volcAuthMode,
    volcAppId: draft.volcAppId,
    hasVolcAccessToken: !draft.clearVolcAccessToken && Boolean(draft.volcAccessToken.trim() || savedConfig.hasVolcAccessToken),
  }, connection);
  const busy = saving || testingTarget !== null;

  const buildPayload = (): SpeechProviderConfigUpdate => ({
    kind: selectedKind,
    enabled: connection ? draft.asrMode !== "off" || draft.ttsMode !== "off" : draft.enabled,
    credentialMode,
    asrMode: draft.asrMode,
    ttsMode: draft.ttsMode,
    asrModel,
    ttsModel,
    ttsVoice: ttsVoice.trim(),
    ...(connection ? { linkedProviderId: connection.id } : {
      baseUrl: draft.baseUrl.trim() || null,
      ...(draft.clearApiKey ? { clearApiKey: true } : { apiKey: draft.apiKey.trim() || undefined }),
      ...(selectedKind === "dashscope" && { dashscopeEndpointPreset: draft.dashscopeEndpointPreset }),
      ...(selectedKind === "volcengine" && {
        volcAuthMode: draft.volcAuthMode,
        volcAppId: draft.volcAppId.trim() || null,
        volcAsrResourceId: draft.volcAsrResourceId.trim() || null,
        volcTtsResourceId: draft.volcTtsResourceId.trim() || null,
        ...(draft.clearVolcAccessToken ? { clearVolcAccessToken: true } : {
          volcAccessToken: draft.volcAccessToken.trim() || undefined,
        }),
      }),
    }),
  });

  function testConfiguration(target: SpeechOperation): string {
    const {
      enabled, asrMode, asrModel, volcAsrResourceId, ttsMode, ttsModel, ttsVoice, volcTtsResourceId, ...common
    } = buildPayload();
    return JSON.stringify([
      common,
      connection?.baseUrl, connection?.enabled, connection?.updatedAt, connection?.hasKey,
      savedConfig.apiKeyPreview, savedConfig.volcAccessTokenPreview,
      target === "asr" ? [asrMode, asrModel, volcAsrResourceId] : [ttsMode, ttsModel, ttsVoice, volcTtsResourceId],
    ]);
  }

  function updateMode(target: SpeechOperation, mode: SpeechOperationMode) {
    const suggested = defaultSpeechProviderConfig(selectedKind);
    const asr = preset?.asr?.mode === mode ? preset.asr : undefined;
    const tts = preset?.tts?.mode === mode ? preset.tts : undefined;
    setDraft((prev) => target === "asr"
      ? { ...prev, asrMode: mode, asrModel: asr?.model ?? (mode === "native" ? suggested.asrModel ?? "" : "") }
      : {
          ...prev, ttsMode: mode,
          ttsModel: tts?.model ?? (mode === "native" ? suggested.ttsModel ?? "" : ""),
          ttsVoice: tts?.voice ?? (mode === "native" ? suggested.ttsVoice ?? "" : ""),
        });
  }

  async function handleSave(defaultFor?: SpeechOperation) {
    setSaving(true);
    setSaveFeedback(null);
    try {
      const input = buildPayload();
      const next = await saveProvider(defaultFor ? { ...input, defaultFor } : input);
      setDraft(configToDraft(prefillSpeechProviderConfig(selectedKind, next, preset)));
      const name = connection?.name ?? t(`speech.providers.${selectedKind}.name`);
      if (defaultFor) onActivated?.();
      setSaveFeedback({ ok: true, text: defaultFor
        ? t(defaultFor === "asr" ? "speech.defaultAsrSaved" : "speech.defaultTtsSaved", { name })
        : t("common.saved") });
    } catch (err) {
      setSaveFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  }

  async function handleTest(target: SpeechOperation) {
    if (testSession.current) return;
    const session = { requestId: crypto.randomUUID(), abort: new AbortController() };
    const { signal } = session.abort;
    testSession.current = session;
    setTestingTarget(target);
    setTestResults((prev) => ({ ...prev, [target]: undefined }));
    setSaveFeedback(null);
    const draftConfig = buildPayload();
    const configuration = testConfiguration(target);
    const finishTest = (result: SpeechTestResult) => {
      setTestResults((prev) => ({ ...prev, [target]: { configuration, result } }));
    };
    try {
      let sampleAudio: Uint8Array | undefined;
      if (target === "asr") {
        const { status } = await speechClient.microphoneStatus();
        signal.throwIfAborted();
        if (status === "denied" || status === "restricted" ||
          (status === "not-determined" && !(await speechClient.requestMicrophone()).granted)) {
          throw new Error(t("speech.micDenied"));
        }
        signal.throwIfAborted();

        const recorder = new SpeechRecorder();
        await acquireMicrophone(signal);
        try {
          await recorder.start({ signal, deviceId: preferences?.asrInputDeviceId });
          signal.throwIfAborted();
          setAsrPhase("recording");
          await waitForAsrSample(signal);
          const sample = await recorder.stop();
          signal.throwIfAborted();
          sampleAudio = sample.wav;
          setAsrPhase("transcribing");
        } finally {
          recorder.cancel();
        }
      }

      const res = await testProvider({ kind: selectedKind, providerId: id, requestId: session.requestId, target, draft: draftConfig, sampleAudio });
      signal.throwIfAborted();
      if (target === "tts" && res.ok && res.audio && res.mimeType) {
        await playPreview(`preview-${id}`, res.audio, res.mimeType);
      }
      signal.throwIfAborted();
      finishTest(res);
    } catch (err) {
      if (!signal.aborted) {
        const message = err instanceof Error ? err.message : String(err);
        finishTest({
          ok: false,
          latencyMs: 0,
          error: target === "asr" && /denied|permission|notallowed/i.test(message) ? t("speech.micDenied") : message,
          checkedAt: new Date().toISOString(),
        });
      }
    } finally {
      session.abort.abort();
      if (testSession.current === session) {
        testSession.current = null;
        setTestingTarget(null);
        setAsrPhase(null);
      }
    }
  }

  function renderOperation(target: SpeechOperation) {
    const isAsr = target === "asr";
    const mode = isAsr ? draft.asrMode : draft.ttsMode;
    const nativeAvailable = canUseNativeSpeech(selectedKind, connection?.baseUrl);
    const canTest = hasCredentials && isSpeechOperationConfigured({
      kind: selectedKind, asrMode: draft.asrMode, ttsMode: draft.ttsMode, asrModel, ttsModel, ttsVoice,
    }, target, connection?.baseUrl);
    // Keep the disclosure stable as the user fills in a custom model or voice.
    const showAdvanced = !setupTarget || !isSpeechOperationConfigured(initialConfig, target, linkedBaseUrl);
    const isDefault = isSpeechProviderReady(saved, connection ? [connection] : [], target) &&
      (isAsr ? preferences?.activeAsrProvider : preferences?.activeTtsProvider) === id;
    const test = testResults[target];
    const result = test?.configuration === testConfiguration(target) ? test?.result : undefined;
    const isTesting = testingTarget === target;
    const model = isAsr ? asrModel : ttsModel;
    const modelLabel = t(isAsr ? "speech.asrModel" : "speech.ttsModel");
    const modelFieldId = `speech-${target}-model`;
    const suggested = preset?.[target];
    const compatibleModel = suggested?.mode === "openai" ? suggested.model : undefined;
    const updateModel = (value: string) => setDraft((prev) => isAsr
      ? { ...prev, asrModel: value } : { ...prev, ttsModel: value });
    const showNativeModel = Boolean(tokenPlanModels) || (isAsr ? selectedKind !== "deepseek" : selectedKind === "dashscope");

    return (
      <section key={target} className="speech-card speech-operation">
        <div className="speech-operation-heading">
          <h3 className="speech-card-title">{t(isAsr ? "speech.inputSection" : "speech.readAloudSection")}</h3>
          {isDefault && <span className="speech-default-badge">{t(isAsr ? "speech.defaultAsrBadge" : "speech.defaultTtsBadge")}</span>}
        </div>
        {(connection || !isAsr || showNativeModel || mode === "openai") && (
          <details className="speech-advanced" open={showAdvanced || undefined}>
            <summary>{t("speech.modelOptions")}</summary>
            {connection && (
              <div className="speech-field">
                <label htmlFor={`speech-${target}-mode`}>{t("speech.apiProtocol")}</label>
                <select id={`speech-${target}-mode`} value={mode} disabled={busy}
                  onChange={(event) => updateMode(target, event.target.value as SpeechOperationMode)}>
                  <option value="off">{t("speech.disabledOption")}</option>
                  {(nativeAvailable || mode === "native") && (
                    <option value="native" disabled={!nativeAvailable}>
                      {t("speech.nativeProtocol", { name: t(`speech.providers.${selectedKind}.name`) })}
                    </option>
                  )}
                  <option value="openai">{t("speech.openAiAudioProtocol")}</option>
                </select>
                {mode === "native" && !nativeAvailable && <span className="speech-hint">{t("speech.nativeProtocolUnavailable")}</span>}
              </div>
            )}
            {mode !== "off" && (
              <fieldset className="speech-operation-fields" disabled={busy}>
                {mode === "openai" ? (
                  <SelectOrCustom id={modelFieldId} label={modelLabel}
                    value={isAsr ? draft.asrModel : draft.ttsModel}
                    options={compatibleModel ? [{ id: compatibleModel, label: t("speech.recommendedModel", { model: compatibleModel }) }] : []}
                    placeholder={t("speech.modelIdPlaceholder")}
                    onChange={updateModel}
                  />
                ) : showNativeModel && (tokenPlanModels ? (
                  <div className="speech-field">
                    <label htmlFor={modelFieldId}>{modelLabel}</label>
                    <input id={modelFieldId} type="text" value={model} readOnly />
                  </div>
                ) : (
                  <SelectOrCustom id={modelFieldId} label={modelLabel}
                    value={isAsr ? draft.asrModel : draft.ttsModel} options={isAsr ? catalog.asrModels : catalog.ttsModels}
                    onChange={updateModel}
                  />
                ))}
                {mode === "native" && selectedKind === "volcengine" && (
                  <SelectOrCustom id={`speech-volc-${target}-res`}
                    label={t(isAsr ? "speech.volcAsrResourceId" : "speech.volcTtsResourceId")}
                    value={isAsr ? draft.volcAsrResourceId : draft.volcTtsResourceId}
                    options={(isAsr ? catalog.volcAsrResourceIds : catalog.volcTtsResourceIds) ?? []}
                    onChange={(value) => setDraft((prev) => isAsr
                      ? { ...prev, volcAsrResourceId: value } : { ...prev, volcTtsResourceId: value })}
                  />
                )}
                {!isAsr && (mode === "openai" ? (
                  <div className="speech-field">
                    <label htmlFor="speech-tts-voice">{t("speech.ttsVoice")}</label>
                    <input id="speech-tts-voice" type="text" value={draft.ttsVoice}
                      placeholder={t("speech.voiceIdPlaceholder")}
                      onChange={(event) => setDraft((prev) => ({ ...prev, ttsVoice: event.target.value }))} />
                  </div>
                ) : (
                  <SelectOrCustom key={voiceOptions[0]?.id ?? "custom"} id="speech-tts-voice"
                    label={t("speech.ttsVoice")} value={ttsVoice} options={voiceOptions}
                    onChange={(value) => setDraft((prev) => ({ ...prev, ttsVoice: value }))}
                  />
                ))}
              </fieldset>
            )}
          </details>
        )}
        {mode !== "off" && (
          <>
            {isAsr && !isTesting && <span className="speech-hint">{t("speech.testNotice", { name: connection?.name ?? t(`speech.providers.${selectedKind}.name`) })}</span>}
            <div className="speech-operation-actions">
              {isAsr && isTesting ? (
                <button type="button" className="speech-btn" onClick={cancelTest}>{t("speech.cancelAsrTest")}</button>
              ) : (
                <button type="button" className={setupTarget && !result?.ok ? "speech-btn primary" : "speech-btn"} disabled={busy || !canTest} onClick={() => void handleTest(target)}>
                  {isTesting ? <Loader2 size={14} className="spin" /> : isAsr ? <Mic size={14} /> : <Volume2 size={14} />}
                  {t(isAsr ? "speech.testAsr" : "speech.previewTts")}
                </button>
              )}
              {canTest && !isTesting && !result && <span className="speech-hint">{t("speech.untested")}</span>}
            </div>
            {isAsr && asrPhase && (
              <div className="speech-banner info" role="status">
                {asrPhase === "recording" ? <Mic size={16} /> : <Loader2 size={16} className="spin" />}
                {asrPhase === "recording" ? t("speech.asrTestRecording", { seconds: ASR_TEST_SECONDS }) : t("speech.transcribing")}
              </div>
            )}
            {result && (
              <div className={`speech-banner speech-test-result ${result.ok ? "success" : "error"}`}>
                {result.ok ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
                <div className="speech-test-feedback" role={result.ok ? "status" : "alert"}>
                  <span>{result.ok
                    ? t(isAsr ? "speech.asrTestSuccess" : "speech.ttsTestSuccess", { ms: result.latencyMs })
                    : t(isAsr ? "speech.asrTestFailed" : "speech.ttsTestFailed")}</span>
                  {result.details?.asr?.text && <span>{result.details.asr.text}</span>}
                  {result.error && <span>{result.error}</span>}
                  {isAsr && result.error === t("speech.micDenied") && (
                    <button type="button" className="speech-link-btn" onClick={async () => {
                      if (!await openMicrophoneSettings()) setSaveFeedback({ ok: false, text: t("speech.permissionPath") });
                    }}>{t("speech.systemSettings")}</button>
                  )}
                </div>
                {result.ok && canTest && (!isDefault || setupTarget) && (
                  <button type="button" className="speech-btn primary" disabled={busy} onClick={() => void handleSave(target)}>
                    {t(setupTarget ? (isAsr ? "speech.enableInput" : "speech.enableReading") : isAsr ? "speech.saveDefaultAsr" : "speech.saveDefaultTts")}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </section>
    );
  }

  return (
    <div className="speech-provider-panel">
      {!connection && (section === "connection" || setupTarget) && (
        <fieldset className="speech-operation-fields" disabled={busy}>
          <button type="button" className="speech-link-btn speech-console-link" onClick={() => openExternalUrl(catalog.consoleUrl)}>
            {t("speech.openConsole")}
            <ExternalLink size={12} />
          </button>
          {selectedKind === "volcengine" && (
            <div className="speech-field">
              <label htmlFor="speech-volc-auth">{t("speech.volcAuthMode")}</label>
              <select id="speech-volc-auth" value={draft.volcAuthMode}
                onChange={(event) => setDraft({ ...draft, volcAuthMode: event.target.value as VolcengineAuthMode })}>
                <option value="app_token">{t("speech.volcAuthAppToken")}</option>
                <option value="api_key">{t("speech.volcAuthApiKey")}</option>
              </select>
            </div>
          )}
          {selectedKind === "volcengine" && draft.volcAuthMode === "app_token" ? (
            <div className="speech-routing-grid">
              <div className="speech-field">
                <label htmlFor="speech-volc-appid">{t("speech.volcAppId")}</label>
                <input
                  id="speech-volc-appid"
                  type="text"
                  value={draft.volcAppId}
                  placeholder="App ID"
                  onChange={(e) =>
                    setDraft((prev) =>
                      prev
                        ? { ...prev, volcAppId: e.target.value }
                        : prev
                    )
                  }
                />
              </div>
              <div className="speech-field">
                <label htmlFor="speech-volc-token">{t("speech.volcAccessToken")}</label>
                <div className="speech-secret-row">
                  <input
                    id="speech-volc-token"
                    type={showVolcToken ? "text" : "password"}
                    value={draft.volcAccessToken}
                    placeholder={
                      savedConfig.hasVolcAccessToken && !draft.clearVolcAccessToken
                        ? savedConfig.volcAccessTokenPreview || t("speech.keySavedPlaceholder")
                        : t("speech.volcAccessTokenPlaceholder")
                    }
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              volcAccessToken: e.target.value,
                              clearVolcAccessToken: false,
                            }
                          : prev
                      )
                    }
                  />
                  <button
                    type="button"
                    className="speech-icon-toggle"
                    onClick={() => setShowVolcToken((v) => !v)}
                    title={t("speech.toggleKeyVisibility")}
                  >
                    {showVolcToken ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                  {savedConfig.hasVolcAccessToken && !draft.clearVolcAccessToken && (
                    <button
                      type="button"
                      className="speech-icon-toggle"
                      onClick={() =>
                        setDraft((prev) =>
                          prev
                            ? { ...prev, volcAccessToken: "", clearVolcAccessToken: true }
                            : prev
                        )
                      }
                    >
                      {t("speech.clearKey")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="speech-field">
              <label htmlFor="speech-api-key">{t("speech.apiKey")}</label>
              <div className="speech-secret-row">
                <input
                  id="speech-api-key"
                  type={showApiKey ? "text" : "password"}
                  value={draft.apiKey}
                  placeholder={
                    savedConfig.hasApiKey && !draft.clearApiKey
                      ? savedConfig.apiKeyPreview || t("speech.keySavedPlaceholder")
                      : selectedKind === "dashscope"
                        ? "sk-... / sk-sp-..."
                        : "sk-..."
                  }
                  onChange={(e) =>
                    setDraft((prev) =>
                      prev
                        ? {
                            ...prev,
                            apiKey: e.target.value,
                            clearApiKey: false,
                          }
                        : prev
                    )
                  }
                />
                <button
                  type="button"
                  className="speech-icon-toggle"
                  onClick={() => setShowApiKey((v) => !v)}
                  title={t("speech.toggleKeyVisibility")}
                >
                  {showApiKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                {savedConfig.hasApiKey && !draft.clearApiKey && (
                  <button
                    type="button"
                    className="speech-icon-toggle"
                    onClick={() =>
                      setDraft((prev) =>
                        prev ? { ...prev, apiKey: "", clearApiKey: true } : prev
                      )
                    }
                  >
                    {t("speech.clearKey")}
                  </button>
                )}
              </div>
            </div>
          )}
          {selectedKind === "dashscope" && (
            <>
              <div className="speech-field">
                <label htmlFor="speech-dashscope-preset">{t("speech.dashscopeEndpoint")}</label>
                <select
                  id="speech-dashscope-preset"
                  value={draft.dashscopeEndpointPreset}
                  onChange={(e) => {
                    const preset = e.target.value as DashScopeEndpointPreset;
                    setDraft((prev) =>
                      prev
                        ? {
                            ...prev,
                            dashscopeEndpointPreset: preset,
                            ...(preset !== "custom"
                              ? { baseUrl: DASHSCOPE_ENDPOINT_ORIGINS[preset] }
                              : {}),
                          }
                        : prev
                    );
                  }}
                >
                  <option value="payg-cn">{t("speech.dashscopePresetPaygCn")}</option>
                  <option value="payg-intl">{t("speech.dashscopePresetPaygIntl")}</option>
                  <option value="token-plan-cn">{t("speech.dashscopePresetTokenPlanCn")}</option>
                  <option value="token-plan-intl">{t("speech.dashscopePresetTokenPlanIntl")}</option>
                  <option value="custom">{t("speech.dashscopePresetCustom")}</option>
                </select>
                <span className="speech-hint">
                  {t("speech.resolvedEndpointHint", { url: resolvedDashScopeOrigin })}
                </span>
              </div>

              {dashScopeMismatch && (
                <div className="speech-banner warn">
                  <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>
                    {dashScopeMismatch === "token_plan_key_on_payg"
                      ? t("speech.dashscopeMismatchTokenPlanKey")
                      : t("speech.dashscopeMismatchPaygKey")}
                  </span>
                </div>
              )}
            </>
          )}

          {(selectedKind !== "dashscope" || draft.dashscopeEndpointPreset === "custom") && (
            <div className="speech-field">
              <label htmlFor="speech-base-url">{t("speech.baseUrl")}</label>
              <input
                id="speech-base-url"
                type="url"
                value={draft.baseUrl}
                placeholder={catalog.defaultBaseUrl}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, baseUrl: e.target.value } : prev))
                }
              />
            </div>
          )}
        </fieldset>
      )}
      {section === "speech" && (
        <>
          {!connection && !setupTarget && (
            <div className="speech-provider-state">
              <label className="speech-checkbox-label speech-enable">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  disabled={busy || (!hasCredentials && !draft.enabled)}
                  onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })}
                />
                {t("speech.enableProvider")}
              </label>
            </div>
          )}
          {!hasCredentials && <p className="speech-hint">{t("speech.credentialsNeeded")}</p>}
          {setupTarget ? renderOperation(setupTarget) : (
            <div className="speech-routing-grid speech-operation-grid">
              {(["asr", "tts"] as const).map(renderOperation)}
            </div>
          )}
        </>
      )}
      {saveFeedback && (
        <div className={`speech-banner ${saveFeedback.ok ? "success" : "error"}`} role={saveFeedback.ok ? "status" : "alert"}>
          {saveFeedback.ok ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />}
          {saveFeedback.text}
        </div>
      )}
      {!setupTarget && <div className="speech-footer-actions">
        <button type="button" className="speech-btn" disabled={busy} onClick={() => void handleSave()}>
          {saving && <Loader2 size={14} className="spin" />}
          {t(saving ? "common.saving" : "speech.saveConfig")}
        </button>
      </div>}
    </div>
  );
}
