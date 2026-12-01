import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useProviderStore } from "@/store/providerStore";
import { providersClient } from "@/services/providers/client";
import { copyToClipboard } from "@/utils/clipboard";
import { FREEBIE_BUNDLED_PROVIDERS } from "@/config/freebie";
import type {
  Provider,
  ProviderEndpointTestResult,
  ProviderModel,
  ProviderPreset,
  ProviderProtocol,
} from "@/services/providers/types";
import {
  defaultEnvKeyForProtocol,
  providerUsesAnthropicUrl,
  providerUsesOpenAiUrl,
} from "@/services/providers/types";
import { ProviderModelManager } from "./ProviderModelManager";
import {
  inferContextWindow,
  inferModelCapabilities,
  inferModelGroup,
} from "@/services/providers/modelUtils";
import { ProviderBrandIcon } from "./ProviderBrandIcon";
import { SpeechProviderPanel } from "./SpeechProviderPanel";
import { DASHSCOPE_ENDPOINT_ORIGINS, inferDashScopePresetFromUrl, inferLinkedSpeechKind, speechConnectionId } from "../../../electron/shared/speechCatalog";
import { useSpeechStore } from "@/store/speechStore";

const DASHSCOPE_NATIVE_PRESET: Omit<ProviderPreset, "name"> = {
  id: "dashscope-native",
  protocol: "openai-chat",
  baseUrl: `${DASHSCOPE_ENDPOINT_ORIGINS["payg-cn"]}/compatible-mode/v1`,
  consoleUrl: "https://bailian.console.aliyun.com/",
  icon: "qwen",
  models: [],
};

type ProviderPanel = "models" | "connection" | "speech";

const PROTOCOLS: ProviderProtocol[] = [
  "openai-chat",
  "openai-responses",
  "anthropic",
  "deepseek",
];

const PROTOCOL_CONFIG: Record<
  ProviderProtocol,
  { labelKey: string; descKey: string; defaultUrl: string }
> = {
  "openai-chat": {
    labelKey: "providers.protoOpenAiChat",
    descKey: "providers.protoOpenAiChatDesc",
    defaultUrl: "https://api.openai.com/v1",
  },
  "openai-responses": {
    labelKey: "providers.protoOpenAiResponses",
    descKey: "providers.protoOpenAiResponsesDesc",
    defaultUrl: "https://api.openai.com/v1",
  },
  anthropic: {
    labelKey: "providers.protoAnthropic",
    descKey: "providers.protoAnthropicDesc",
    defaultUrl: "https://api.anthropic.com/v1",
  },
  deepseek: {
    labelKey: "providers.protoDeepSeek",
    descKey: "providers.protoDeepSeekDesc",
    defaultUrl: "https://api.deepseek.com",
  },
};

function detectConsoleUrl(baseUrl: string, presetId?: string): string | undefined {
  if (inferLinkedSpeechKind(baseUrl) === "dashscope") return DASHSCOPE_NATIVE_PRESET.consoleUrl;
  if (presetId) {
    const p = FREEBIE_BUNDLED_PROVIDERS.find((x) => x.id === presetId);
    if (p?.consoleUrl) return p.consoleUrl;
  }
  const clean = baseUrl.trim().toLowerCase().replace(/\/+$/, "");
  if (!clean) return undefined;
  const matched = FREEBIE_BUNDLED_PROVIDERS.find(
    (x) => x.baseUrl.toLowerCase().replace(/\/+$/, "") === clean,
  );
  if (matched?.consoleUrl) return matched.consoleUrl;

  if (clean.includes("api.openai.com")) return "https://platform.openai.com/api-keys";
  if (clean.includes("anthropic.com")) return "https://console.anthropic.com/settings/keys";
  if (clean.includes("deepseek.com")) return "https://platform.deepseek.com/api_keys";
  if (clean.includes("siliconflow.cn")) return "https://cloud.siliconflow.cn/account/ak";
  if (clean.includes("openrouter.ai")) return "https://openrouter.ai/keys";
  if (clean.includes("moonshot.cn")) return "https://platform.moonshot.cn/console/api-keys";
  if (clean.includes("bigmodel.cn")) return "https://bigmodel.cn/usercenter/apikeys";
  if (clean.includes("dashscope.aliyuncs.com")) return "https://dashscope.console.aliyun.com/apiKey";
  if (clean.includes("groq.com")) return "https://console.groq.com/keys";
  if (clean.includes("mistral.ai")) return "https://console.mistral.ai/api-keys";
  return undefined;
}

/**
 * Normalise a model list to a canonical string so dirty-checking matches what
 * the backend actually persists (`parseModels` drops undefined optional fields
 * and JSON.stringify key order is stable). Comparing raw objects made the
 * auto-save loop forever because `undefined` fields came back stripped.
 */
function normalizeModels(list: ProviderModel[]): string {
  const norm = list
    .map((m) => ({
      id: m.id,
      name: m.name ?? "",
      contextWindow: m.contextWindow ?? 0,
      maxTokens: m.maxTokens ?? 0,
      supportsVision: m.supportsVision ?? false,
      supportsReasoning: m.supportsReasoning ?? false,
      supportsTools: m.supportsTools ?? false,
      group: m.group ?? "",
      enabled: m.enabled !== false,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify(norm);
}

export interface ProviderEditorProps {
  initial?: Provider;
  /** Bundled preset to prefill the "new provider" form with. */
  presetId?: string;
  allowSpeech?: boolean;
  onSaved: (saved: Provider) => void;
  onDeleted?: (id: string) => void;
}

export function ProviderEditor({
  initial,
  presetId,
  allowSpeech = false,
  onSaved,
  onDeleted,
}: ProviderEditorProps) {
  const { t } = useTranslation();
  const upsert = useProviderStore((s) => s.upsert);
  const remove = useProviderStore((s) => s.remove);
  const applyHealth = useProviderStore((s) => s.applyHealth);

  const preset = useMemo(
    () => initial || !presetId ? undefined : presetId === DASHSCOPE_NATIVE_PRESET.id
      ? { ...DASHSCOPE_NATIVE_PRESET, name: t("speech.providers.dashscope.name") }
      : FREEBIE_BUNDLED_PROVIDERS.find((p) => p.id === presetId),
    [initial, presetId, t],
  );

  const panelId = useId();
  const [requestedPanel, setActivePanel] = useState<ProviderPanel>(initial ? "models" : "connection");
  const savedSpeechKind = useSpeechStore((state) =>
    initial ? state.config?.providers[speechConnectionId("openai", initial.id)]?.kind : undefined);
  const speechKind = allowSpeech && initial
    ? savedSpeechKind ?? inferLinkedSpeechKind(initial.baseUrl) ?? "openai"
    : null;
  const panels: ProviderPanel[] = speechKind ? ["models", "connection", "speech"] : ["models", "connection"];
  const activePanel = panels.includes(requestedPanel) ? requestedPanel : "connection";
  const [name, setName] = useState(initial?.name ?? preset?.name ?? "");
  const [selectedProtocols, setSelectedProtocols] = useState<ProviderProtocol[]>(
    () => {
      if (initial?.protocols && initial.protocols.length > 0) {
        return initial.protocols;
      }
      if (initial?.protocol) {
        return [initial.protocol];
      }
      if (preset) {
        return preset.protocols?.length ? [...preset.protocols] : [preset.protocol];
      }
      return ["openai-chat"];
    },
  );

  const primaryProtocol = useMemo<ProviderProtocol>(() => {
    if (selectedProtocols.includes("openai-chat")) return "openai-chat";
    if (selectedProtocols.includes("openai-responses")) return "openai-responses";
    if (selectedProtocols.includes("anthropic")) return "anthropic";
    if (selectedProtocols.includes("deepseek")) return "deepseek";
    return selectedProtocols[0] ?? "openai-chat";
  }, [selectedProtocols]);

  const initialBaseline = useMemo(() => {
    if (!initial) {
      const presetProtos = preset
        ? preset.protocols?.length
          ? [...preset.protocols]
          : [preset.protocol]
        : (["openai-chat"] as ProviderProtocol[]);
      const presetOpenAi = providerUsesOpenAiUrl(presetProtos);
      return {
        openAiBaseUrl: preset
          ? presetOpenAi
            ? preset.baseUrl
            : ""
          : PROTOCOL_CONFIG["openai-chat"].defaultUrl,
        anthropicBaseUrl: preset
          ? preset.anthropicBaseUrl ?? (!presetOpenAi ? preset.baseUrl : "")
          : "",
      };
    }
    const initProtos = initial.protocols?.length ? initial.protocols : [initial.protocol];
    const initOpenAi = providerUsesOpenAiUrl(initProtos);
    const initAnthropicOnly = !initOpenAi && providerUsesAnthropicUrl(initProtos);
    return {
      openAiBaseUrl: initAnthropicOnly ? "" : initial.baseUrl,
      anthropicBaseUrl: initial.anthropicBaseUrl ?? (initAnthropicOnly ? initial.baseUrl : ""),
    };
  }, [initial, preset]);

  const [baseUrl, setBaseUrl] = useState(initialBaseline.openAiBaseUrl);
  const [anthropicBaseUrl, setAnthropicBaseUrl] = useState(initialBaseline.anthropicBaseUrl);

  const hasOpenAiEndpoint = useMemo(
    () => providerUsesOpenAiUrl(selectedProtocols),
    [selectedProtocols],
  );
  const hasAnthropicEndpoint = useMemo(
    () => providerUsesAnthropicUrl(selectedProtocols),
    [selectedProtocols],
  );
  const hasRequiredUrl = useMemo(
    () => (hasOpenAiEndpoint ? Boolean(baseUrl.trim()) : Boolean(anthropicBaseUrl.trim())),
    [hasOpenAiEndpoint, baseUrl, anthropicBaseUrl],
  );
  const primaryEndpointUrl = useMemo(() => {
    const trimmedOpenAi = baseUrl.trim();
    const trimmedAnthropic = anthropicBaseUrl.trim();
    if (hasOpenAiEndpoint) return trimmedOpenAi || trimmedAnthropic;
    return trimmedAnthropic || trimmedOpenAi;
  }, [hasOpenAiEndpoint, baseUrl, anthropicBaseUrl]);

  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [keyCopied, setKeyCopied] = useState(false);
  const [models, setModels] = useState<ProviderModel[]>(() => {
    if (initial) return initial.models;
    return (preset?.models ?? []).map((m) => {
      const caps = inferModelCapabilities(m.id);
      return {
        id: m.id,
        name: m.name,
        enabled: true,
        contextWindow: m.contextWindow ?? preset?.contextWindow ?? inferContextWindow(m.id),
        supportsTools: caps.tools,
        supportsReasoning: caps.reasoning,
        supportsVision: m.supportsVision ?? caps.vision,
        group: inferModelGroup(m.id),
      };
    });
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    latencyMs?: number;
    error?: string;
    count?: number;
    endpoints?: ProviderEndpointTestResult[];
  } | null>(null);
  const [errorExpanded, setErrorExpanded] = useState(false);

  /** Last moment any change (connection or models) was persisted. */
  const [savedAt, setSavedAt] = useState<Date | null>(null);

  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelMessage, setModelMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const envPlaceholder = useMemo(
    () => defaultEnvKeyForProtocol(primaryProtocol),
    [primaryProtocol],
  );

  const consoleUrl = useMemo(
    () => detectConsoleUrl(primaryEndpointUrl, initial?.presetId ?? presetId),
    [primaryEndpointUrl, initial?.presetId, presetId],
  );

  const keyPlaceholder = useMemo(() => {
    if (initial?.hasKey && initial?.apiKeyPreview) {
      return t("providers.savedKeyHint", { preview: initial.apiKeyPreview });
    }
    return t("providers.apiKey");
  }, [initial, t]);

  const onCopyKey = useCallback(async () => {
    if (apiKey.trim()) {
      await copyToClipboard(apiKey.trim());
      setKeyCopied(true);
      setTimeout(() => setKeyCopied(false), 1500);
      return;
    }
    if (initial?.id) {
      try {
        const fullKey = await providersClient.getApiKey(initial.id);
        if (fullKey) {
          await copyToClipboard(fullKey);
          setKeyCopied(true);
          setTimeout(() => setKeyCopied(false), 1500);
        }
      } catch {
        // ignore
      }
    }
  }, [apiKey, initial?.id]);

  const toggleProtocol = (proto: ProviderProtocol) => {
    setSelectedProtocols((prev) => {
      if (prev.includes(proto)) {
        if (prev.length <= 1) return prev;
        return prev.filter((p) => p !== proto);
      }
      return [...prev, proto];
    });
  };

  const testConnection = useCallback(
    async (endpoint: "all" | "openai" | "anthropic" = "all") => {
      const targetUrl =
        endpoint === "anthropic"
          ? anthropicBaseUrl.trim() || baseUrl.trim()
          : endpoint === "openai"
            ? baseUrl.trim()
            : primaryEndpointUrl;
      if (!targetUrl) {
        setTestResult({
          ok: false,
          error: t("providers.baseUrl") + " " + t("providers.noKey"),
        });
        return null;
      }
      setTesting(true);
      setErrorExpanded(false);
      setTestResult(null);
      try {
        const activeModel = models.find((m) => m.enabled !== false)?.id ?? models[0]?.id;
        const res = await providersClient.test({
          id: initial?.id,
          baseUrl: hasOpenAiEndpoint ? baseUrl.trim() || anthropicBaseUrl.trim() : anthropicBaseUrl.trim(),
          anthropicBaseUrl: hasAnthropicEndpoint ? anthropicBaseUrl.trim() || undefined : undefined,
          protocol: primaryProtocol,
          protocols: selectedProtocols,
          endpoint,
          apiKey: apiKey.trim() || undefined,
          model: activeModel,
        });
        setTestResult({
          ok: res.ok,
          latencyMs: res.latencyMs,
          error: res.error,
          count: res.models?.length,
          endpoints: res.endpoints,
        });
        // Reflect the result on the sidebar health dot immediately, without a
        // full refresh that would clobber unsaved form state.
        if (initial?.id) {
          applyHealth(initial.id, {
            ok: res.ok,
            latencyMs: res.latencyMs,
            error: res.error,
            checkedAt: res.checkedAt,
          });
        }
        return res;
      } catch (e) {
        const err = e instanceof Error ? e.message : String(e);
        setTestResult({ ok: false, error: err });
        return null;
      } finally {
        setTesting(false);
      }
    },
    [
      anthropicBaseUrl,
      baseUrl,
      primaryEndpointUrl,
      hasOpenAiEndpoint,
      hasAnthropicEndpoint,
      primaryProtocol,
      selectedProtocols,
      apiKey,
      models,
      initial?.id,
      applyHealth,
      t,
    ],
  );

  const onFetchModels = useCallback(async () => {
    setFetchingModels(true);
    setModelMessage(null);
    try {
      const res = await testConnection(hasOpenAiEndpoint ? "openai" : "anthropic");
      if (!res) return;
      if (!res.ok) {
        setModelMessage({
          type: "error",
          text: t("providers.fetchFailed", { error: res.error || "Network error" }),
        });
        return;
      }
      if (!res.models || res.models.length === 0) {
        setModelMessage({ type: "error", text: t("providers.noModelsFound") });
        return;
      }
      const fetchedModelIds = res.models;
      setModels((prev) => {
        const existingMap = new Map(prev.map((m) => [m.id, m]));
        const result: ProviderModel[] = [...prev];
        for (const id of fetchedModelIds) {
          if (!existingMap.has(id)) {
            const defaultCtx = inferContextWindow(id);
            const caps = inferModelCapabilities(id);
            result.push({
              id,
              contextWindow: defaultCtx,
              supportsTools: caps.tools,
              supportsReasoning: caps.reasoning,
              supportsVision: caps.vision,
              group: inferModelGroup(id),
              enabled: false,
            });
          }
        }
        return result;
      });
      setModelMessage({
        type: "success",
        text: t("providers.fetchSuccess", { count: fetchedModelIds.length }),
      });
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      setModelMessage({
        type: "error",
        text: t("providers.fetchFailed", { error: err }),
      });
    } finally {
      setFetchingModels(false);
    }
  }, [testConnection, t]);

  const handleDelete = async () => {
    if (!initial) return;
    if (!window.confirm(t("providers.deleteConfirm", { name: initial.name }))) return;
    try {
      await remove(initial.id);
      onDeleted?.(initial.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const connectionDirty = useMemo(() => {
    if (!initial) return true;
    if (name.trim() !== initial.name) return true;
    // Backend normalises baseUrl by stripping trailing slashes; compare the
    // same way so a saved value never shows as dirty again.
    const currentOpenAi = hasOpenAiEndpoint ? baseUrl.trim().replace(/\/+$/, "") : "";
    const currentAnthropic = hasAnthropicEndpoint
      ? anthropicBaseUrl.trim().replace(/\/+$/, "")
      : "";
    if (currentOpenAi !== initialBaseline.openAiBaseUrl.trim().replace(/\/+$/, "")) {
      return true;
    }
    if (currentAnthropic !== initialBaseline.anthropicBaseUrl.trim().replace(/\/+$/, "")) {
      return true;
    }
    if (apiKey.trim() !== "") return true;
    const initProtos = initial.protocols?.length ? initial.protocols : [initial.protocol];
    if (
      initProtos.length !== selectedProtocols.length ||
      !initProtos.every((p) => selectedProtocols.includes(p))
    ) {
      return true;
    }
    return false;
  }, [
    initial,
    initialBaseline,
    name,
    hasOpenAiEndpoint,
    hasAnthropicEndpoint,
    baseUrl,
    anthropicBaseUrl,
    apiKey,
    selectedProtocols,
  ]);

  const modelsDirty = useMemo(() => {
    return normalizeModels(models) !== normalizeModels(initial?.models ?? []);
  }, [initial?.models, models]);

  const isDirty = connectionDirty || modelsDirty;

  const submit = useCallback(async () => {
    if (models.length > 0 && !models.some((m) => m.enabled !== false)) {
      setError(t("providers.atLeastOneModelEnabled"));
      return;
    }
    setSaving(true);
    setError("");
    try {
      const saved = await upsert({
        id: initial?.id,
        presetId: initial?.presetId ?? presetId,
        name: name.trim(),
        protocol: primaryProtocol,
        protocols: selectedProtocols,
        baseUrl: hasOpenAiEndpoint ? baseUrl.trim() : anthropicBaseUrl.trim(),
        anthropicBaseUrl: hasAnthropicEndpoint ? anthropicBaseUrl.trim() : "",
        envKey: envPlaceholder,
        apiKey: apiKey.trim() || undefined,
        models,
        wireApi: selectedProtocols.includes("openai-responses") ? "responses" : "chat",
      });
      setSavedAt(new Date());
      onSaved(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [
    initial,
    presetId,
    name,
    primaryProtocol,
    selectedProtocols,
    hasOpenAiEndpoint,
    hasAnthropicEndpoint,
    baseUrl,
    anthropicBaseUrl,
    envPlaceholder,
    apiKey,
    models,
    upsert,
    onSaved,
    t,
  ]);

  // Unified save model: every change (connection fields OR model list) on an
  // existing provider is debounce-auto-saved; the header status pill reports
  // unsaved / saving / saved instead of a separate manual save button.
  useEffect(() => {
    if (!initial?.id || !isDirty || saving) {
      return;
    }
    if (models.length > 0 && !models.some((m) => m.enabled !== false)) {
      return;
    }
    if (!name.trim() || !hasRequiredUrl) {
      return;
    }
    const timer = setTimeout(() => {
      void submit();
    }, 800);
    return () => clearTimeout(timer);
  }, [initial?.id, isDirty, saving, models, name, hasRequiredUrl, submit]);

  return (
    <div className="provider-detail-workspace">
      {/* Workspace Header */}
      <div className="provider-detail-header">
        <div className="provider-detail-title-wrap">
          <ProviderBrandIcon
            nameOrId={name.trim() || initial?.name || initial?.presetId || presetId || initial?.id || ""}
            lobeIconId={initial?.icon ?? preset?.icon}
            size={34}
            className="provider-detail-brand-icon"
          />
          <div className="provider-detail-title-text">
            <h3>
              {initial
                ? name.trim() || initial.name || t("providers.edit")
                : t("providers.newProvider")}
            </h3>
            <div className="provider-detail-meta">
            <span
              className="provider-endpoint"
              title={[
                hasOpenAiEndpoint ? baseUrl.trim() : "",
                hasAnthropicEndpoint ? anthropicBaseUrl.trim() : "",
              ]
                .filter(Boolean)
                .join(" | ")}
            >
              {(() => {
                const strip = (u: string) => u.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
                const openAiClean = hasOpenAiEndpoint && baseUrl.trim() ? strip(baseUrl) : "";
                const claudeClean =
                  hasAnthropicEndpoint && anthropicBaseUrl.trim() ? strip(anthropicBaseUrl) : "";
                if (openAiClean && claudeClean && claudeClean !== openAiClean) {
                  return `${openAiClean} · Anthropic: ${claudeClean}`;
                }
                return openAiClean || claudeClean;
              })()}
            </span>
            {initial?.lastHealth === "ok" ? (
              <span className="provider-health-badge ok" title={initial.lastCheckedAt}>
                <span className="provider-health-dot" />
                {initial.lastLatencyMs ? `${initial.lastLatencyMs}ms` : t("providers.statusOk")}
              </span>
            ) : initial?.lastHealth === "error" ? (
              <span
                className="provider-health-badge error"
                title={initial.lastError || initial.lastCheckedAt}
              >
                <span className="provider-health-dot" />
                {initial.lastError ? initial.lastError.slice(0, 24) : t("providers.statusError")}
              </span>
            ) : null}
            {/* Unified save status: every change auto-saves; this pill is the
                single source of truth for "is my change persisted?". */}
            {initial ? (
              saving ? (
                <span className="provider-save-status saving">
                  <RefreshCw size={11} className="spinning" />
                  <span>{t("common.saving")}</span>
                </span>
              ) : isDirty ? (
                <span className="provider-save-status unsaved">
                  <span className="provider-save-status-dot" />
                  <span>{t("providers.unsavedChanges")}</span>
                </span>
              ) : savedAt ? (
                <span className="provider-save-status saved">
                  <Check size={11} />
                  <span>
                    {t("providers.savedAt", {
                      time: savedAt.toLocaleTimeString([], { hour12: false }),
                    })}
                  </span>
                </span>
              ) : null
            ) : null}
            </div>
          </div>
        </div>

        <div className="provider-detail-actions">
          {activePanel !== "speech" && (
          <button
            type="button"
            className="provider-header-btn secondary"
            disabled={testing || !hasRequiredUrl}
            onClick={() => void testConnection("all")}
            title={t("providers.testFormHint")}
          >
            <RefreshCw size={14} className={testing ? "spinning" : ""} />
            <span>{testing ? t("providers.testing") : t("providers.testConnection")}</span>
          </button>
          )}
          {!initial ? (
            <button
              type="button"
              className="provider-header-btn primary"
              disabled={saving || !name.trim() || !hasRequiredUrl}
              onClick={() => void submit()}
            >
              {saving ? (
                <RefreshCw size={14} className="spinning" />
              ) : (
                <Check size={14} />
              )}
              <span>{saving ? t("common.saving") : t("providers.createProvider")}</span>
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="providers-error" role="alert">
          {error}
        </div>
      ) : null}
      {isDirty && models.length > 0 && !models.some((model) => model.enabled !== false) && (
        <div className="providers-error" role="alert">
          {t("providers.atLeastOneModelEnabled")}
        </div>
      )}

      <div className="provider-section-nav" role="tablist" aria-label={t("providers.providerSections")}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const offset = event.key === "ArrowLeft" ? -1 : 1;
          const nextIndex = (panels.indexOf(activePanel) + offset + panels.length) % panels.length;
          const next = event.key === "Home" ? panels[0] : event.key === "End" ? panels[panels.length - 1] : panels[nextIndex];
          setActivePanel(next);
          event.currentTarget.querySelector<HTMLButtonElement>(`[data-panel="${next}"]`)?.focus();
        }}>
        {panels.map((panel) => (
          <button key={panel} id={`${panelId}-${panel}-tab`} role="tab" type="button"
            data-panel={panel} aria-selected={activePanel === panel}
            aria-controls={`${panelId}-${panel}`} tabIndex={activePanel === panel ? 0 : -1}
            onClick={() => setActivePanel(panel)}>
            {t(panel === "speech" ? "speech.capabilityTab" : panel === "models" ? "providers.modelsTab" : "providers.connectionTab")}
            {panel === "models" && <span className="provider-tab-count">{models.length}</span>}
          </button>
        ))}
      </div>
      {activePanel !== "speech" && (testResult || modelMessage) && (
        <div className="provider-feedback" role="status">
            {testResult ? (
              <div className="provider-test-result-wrap">
                <div className={`provider-test-pill ${testResult.ok ? "ok" : "error"}`}>
                  {testResult.ok ? (
                    <>
                      <CheckCircle2 size={14} />
                      <span>{t("providers.testSuccess", { latency: testResult.latencyMs ?? 0 })}</span>
                      {testResult.count ? (
                        <span className="provider-test-pill-extra">
                          ({t("providers.modelsCount", { count: testResult.count })})
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <AlertTriangle size={14} />
                      <span>{t("providers.testFailedShort")}</span>
                      <button
                        type="button"
                        className="provider-test-detail-toggle"
                        onClick={() => setErrorExpanded((v) => !v)}
                      >
                        {errorExpanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                        <span>
                          {errorExpanded ? t("providers.collapseDetail") : t("providers.viewDetail")}
                        </span>
                      </button>
                    </>
                  )}
                </div>
                {testResult.endpoints && testResult.endpoints.length > 1 ? (
                  <div className="provider-endpoint-results">
                    {testResult.endpoints.map((ep) => (
                      <span
                        key={ep.endpoint}
                        className={`provider-endpoint-pill ${ep.ok ? "ok" : "error"}`}
                        title={ep.error || ep.baseUrl}
                      >
                        <strong>
                          {t(
                            ep.endpoint === "anthropic"
                              ? "providers.endpointClaude"
                              : "providers.endpointOpenAi",
                          )}
                        </strong>
                        <span>
                          {ep.ok
                            ? `${ep.latencyMs}ms${ep.models?.length ? ` · ${ep.models.length}` : ""}`
                            : ep.error || t("providers.testFailedShort")}
                        </span>
                      </span>
                    ))}
                  </div>
                ) : null}
                {!testResult.ok && errorExpanded ? (
                  <div className="provider-test-detail">
                    <pre className="provider-test-detail-error">
                      {testResult.error || t("providers.statusError")}
                    </pre>
                    {consoleUrl ? (
                      <a
                        href={consoleUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="provider-key-console-link"
                      >
                        {t("providers.troubleshootKey")}
                        <ExternalLink size={11} />
                      </a>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
            {modelMessage ? (
              <div
                className={`provider-test-pill ${modelMessage.type === "success" ? "ok" : "error"}`}
              >
                {modelMessage.type === "success" ? (
                  <CheckCircle2 size={14} />
                ) : (
                  <AlertTriangle size={14} />
                )}
                <span>{modelMessage.text}</span>
              </div>
            ) : null}
        </div>
      )}

      {/* Keep panels mounted so switching tabs preserves form and filter state. */}
      <div className="provider-editor-compact">
        <div className="provider-compact-config provider-panel" id={`${panelId}-connection`}
          role="tabpanel" aria-labelledby={`${panelId}-connection-tab`} hidden={activePanel !== "connection"} tabIndex={0}>
          <div className="provider-connection-intro">
            <h4>{t("providers.connectionTab")}</h4>
            <p>{t(initial ? "providers.connectionAutosaveHint" : "providers.connectionCreateHint")}</p>
          </div>
          <div className="provider-compact-row">
            <label className="provider-compact-field provider-compact-name">
              <span>{t("providers.name")}</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("providers.modelNamePlaceholder")}
              />
            </label>
          </div>

          <div className="provider-compact-field provider-compact-protos">
            <span>{t("providers.supportedProtocols")}</span>
            <div className="provider-proto-pills">
              {PROTOCOLS.map((p) => {
                const active = selectedProtocols.includes(p);
                const cfg = PROTOCOL_CONFIG[p];
                return (
                  <button
                    key={p}
                    type="button"
                    className={`provider-proto-pill ${active ? "active" : ""}`}
                    aria-pressed={active}
                    onClick={() => {
                      toggleProtocol(p);
                      if (!active) {
                        if (p === "anthropic") {
                          const willHaveOpenAi = providerUsesOpenAiUrl(selectedProtocols);
                          if (!anthropicBaseUrl.trim() && !willHaveOpenAi) {
                            setAnthropicBaseUrl(cfg.defaultUrl);
                          }
                        } else if (!baseUrl.trim()) {
                          setBaseUrl(cfg.defaultUrl);
                        }
                      }
                    }}
                    title={t(cfg.descKey)}
                  >
                    <div className={`proto-pill-check ${active ? "checked" : ""}`}>
                      {active ? <Check size={10} /> : null}
                    </div>
                    <span>{t(cfg.labelKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="provider-compact-field provider-compact-url">
            <div className="provider-url-stack">
              {allowSpeech && hasOpenAiEndpoint && (
                initial?.presetId === DASHSCOPE_NATIVE_PRESET.id || preset?.id === DASHSCOPE_NATIVE_PRESET.id ||
                inferLinkedSpeechKind(baseUrl) === "dashscope" || (initial && inferLinkedSpeechKind(initial.baseUrl) === "dashscope")
              ) && (
                <div className="speech-field">
                  <label htmlFor={`${panelId}-dashscope-channel`}>{t("speech.dashscopeEndpoint")}</label>
                  <select id={`${panelId}-dashscope-channel`}
                    value={inferDashScopePresetFromUrl(baseUrl) ?? "custom"}
                    onChange={(event) => {
                      const origin = DASHSCOPE_ENDPOINT_ORIGINS[event.target.value as keyof typeof DASHSCOPE_ENDPOINT_ORIGINS];
                      setBaseUrl(origin ? `${origin}/compatible-mode/v1` : "");
                      if (origin && hasAnthropicEndpoint && inferLinkedSpeechKind(anthropicBaseUrl) === "dashscope") {
                        setAnthropicBaseUrl(`${origin}/apps/anthropic`);
                      }
                    }}>
                    <option value="payg-cn">{t("speech.dashscopePresetPaygCn")}</option>
                    <option value="payg-intl">{t("speech.dashscopePresetPaygIntl")}</option>
                    <option value="token-plan-cn">{t("speech.dashscopePresetTokenPlanCn")}</option>
                    <option value="token-plan-intl">{t("speech.dashscopePresetTokenPlanIntl")}</option>
                    <option value="custom">{t("speech.dashscopePresetCustom")}</option>
                  </select>
                </div>
              )}
              {hasOpenAiEndpoint ? (
                <div className="provider-url-item">
                  <div className="provider-url-label-row">
                    <label htmlFor={`${panelId}-openai-url`}>
                      {hasAnthropicEndpoint ? t("providers.openAiBaseUrl") : t("providers.baseUrl")}
                    </label>
                    {hasAnthropicEndpoint ? (
                      <button
                        type="button"
                        className="provider-url-test-btn"
                        disabled={testing || !baseUrl.trim()}
                        onClick={() => void testConnection("openai")}
                      >
                        {t("providers.testEndpoint")}
                      </button>
                    ) : null}
                  </div>
                  <input
                    id={`${panelId}-openai-url`}
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder="https://..."
                  />
                </div>
              ) : null}

              {hasAnthropicEndpoint ? (
                <div className="provider-url-item">
                  <div className="provider-url-label-row">
                    <label htmlFor={`${panelId}-claude-url`}>
                      {hasOpenAiEndpoint ? t("providers.claudeBaseUrl") : t("providers.baseUrl")}
                    </label>
                    {hasOpenAiEndpoint ? (
                      <button
                        type="button"
                        className="provider-url-test-btn"
                        disabled={testing || (!anthropicBaseUrl.trim() && !baseUrl.trim())}
                        onClick={() => void testConnection("anthropic")}
                      >
                        {t("providers.testEndpoint")}
                      </button>
                    ) : null}
                  </div>
                  <input
                    id={`${panelId}-claude-url`}
                    value={anthropicBaseUrl}
                    onChange={(e) => setAnthropicBaseUrl(e.target.value)}
                    placeholder={
                      hasOpenAiEndpoint
                        ? t("providers.claudeBaseUrlPlaceholderShared")
                        : "https://api.anthropic.com/v1"
                    }
                  />
                </div>
              ) : null}
            </div>
          </div>

          <div className="provider-compact-field provider-compact-key">
            <div className="provider-key-label-row">
              <label htmlFor={`${panelId}-api-key`}>{t("providers.apiKey")}</label>
              {consoleUrl ? (
                <a
                  href={consoleUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="provider-key-console-link"
                >
                  {t("providers.getKey")}
                  <ExternalLink size={12} />
                </a>
              ) : null}
            </div>
            <div className="provider-key-input-wrapper">
              <input
                id={`${panelId}-api-key`}
                type={showKey ? "text" : "password"}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={keyPlaceholder}
                autoComplete="off"
                spellCheck={false}
              />
              <div className="provider-key-actions">
                <button
                  type="button"
                  className="provider-eye-btn"
                  title={showKey ? t("providers.hideKey") : t("providers.showKey")}
                  onClick={() => setShowKey(!showKey)}
                >
                  {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
                {(apiKey || initial?.hasKey) && (
                  <button
                    type="button"
                    className="provider-eye-btn"
                    title={keyCopied ? t("providers.keyCopied") : t("providers.copyKey")}
                    onClick={() => void onCopyKey()}
                  >
                    {keyCopied ? (
                      <Check size={14} className="copied-icon" />
                    ) : (
                      <Copy size={14} />
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>

          <div className="provider-connection-footer">
          {initial && onDeleted && (
            <button
              type="button"
              className="provider-header-btn danger"
              onClick={handleDelete}
              title={t("providers.deleteProvider")}
            >
              <Trash2 size={14} />
              <span>{t("providers.deleteProvider")}</span>
            </button>
          )}
          </div>
        </div>

        {/* Full-width Model Management */}
        <div className="provider-compact-models provider-panel" id={`${panelId}-models`}
          role="tabpanel" aria-labelledby={`${panelId}-models-tab`} hidden={activePanel !== "models"} tabIndex={0}>
          <ProviderModelManager
            models={models}
            onChange={setModels}
            toolbarActions={
              <button
              type="button"
              className="provider-secondary-btn"
              disabled={fetchingModels || !hasRequiredUrl || (!apiKey.trim() && !initial?.hasKey)}
              onClick={() => void onFetchModels()}
            >
              <Download
                size={14}
                className={fetchingModels ? "spinning" : ""}
                aria-hidden="true"
              />
              {fetchingModels
                ? t("providers.fetchingModels")
                : t("providers.fetchModels")}
            </button>
            }
          />
        </div>
        {speechKind && initial && (
          <div className="provider-panel" id={`${panelId}-speech`} role="tabpanel"
            aria-labelledby={`${panelId}-speech-tab`} hidden={activePanel !== "speech"} tabIndex={0}>
            <SpeechProviderPanel key={speechKind} kind={speechKind} connection={initial} active={activePanel === "speech"} />
          </div>
        )}
      </div>
    </div>
  );
}
