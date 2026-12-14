import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getLinkedSpeechPreset, inferLinkedSpeechKind, isSpeechProviderReady, SPEECH_ONLY_PROVIDER_KINDS, speechConnectionId,
} from "../../../electron/shared/speechCatalog";
import type { SpeechConfigSnapshot, SpeechOperation } from "@/services/speech/client";
import type { Provider } from "@/services/providers/types";
import { SpeechProviderPanel } from "./SpeechProviderPanel";

interface Props {
  target: SpeechOperation;
  config: SpeechConfigSnapshot;
  providers: Provider[];
  onBack: () => void;
  onActivated: () => void;
}

export function SpeechSetup({ target, config, providers, onBack, onActivated }: Props) {
  const { t } = useTranslation();
  const linked = providers.filter(p => p.enabled && p.hasKey && p.baseUrl).map(connection => {
    const id = speechConnectionId("openai", connection.id);
    const kind = config.providers[id]?.kind ?? inferLinkedSpeechKind(connection.baseUrl) ?? "openai";
    const preset = getLinkedSpeechPreset(kind, connection.baseUrl)?.[target];
    const configured = isSpeechProviderReady(config.providers[id], providers, target);
    return { id, kind, connection, preset, configured };
  });
  const active = target === "asr" ? config.preferences.activeAsrProvider : config.preferences.activeTtsProvider;
  const [choice, setChoice] = useState("");
  const fallback = linked.find(p => p.configured)?.id
    ?? linked.find(p => p.preset)?.id
    ?? SPEECH_ONLY_PROVIDER_KINDS.find(k => isSpeechProviderReady(config.providers[k], providers, target))
    ?? SPEECH_ONLY_PROVIDER_KINDS.find(k => config.providers[k]?.hasApiKey)
    ?? "dashscope";
  const id = choice || (active && (linked.some(p => p.id === active) || SPEECH_ONLY_PROVIDER_KINDS.some(k => k === active)) ? active : fallback);
  const selected = linked.find(p => p.id === id);
  const kind = selected?.kind ?? SPEECH_ONLY_PROVIDER_KINDS.find(k => k === id);
  return (
    <section className="speech-card speech-setup">
      <div className="speech-operation-heading">
        <h3 className="speech-card-title">{t(target === "asr" ? "speech.setupInput" : "speech.setupReading")}</h3>
        <button className="speech-link-btn" type="button" onClick={onBack}>{t("common.back")}</button>
      </div>
      <div className="speech-field">
        <label htmlFor="speech-source">{t("speech.pickService")}</label>
        <select id="speech-source" value={id} onChange={e => setChoice(e.target.value)}>
          {linked.length > 0 && <optgroup label={t("speech.reuse")}>
            {linked.map(item => <option key={item.id} value={item.id}>
              {item.connection.name} · {item.preset || item.configured ? t("speech.reuse") : t("speech.customModel")}
            </option>)}
          </optgroup>}
          <optgroup label={t("speech.speechOnly")}>
            {SPEECH_ONLY_PROVIDER_KINDS.map(k => <option key={k} value={k}>{t(`speech.providers.${k}.name`)}</option>)}
          </optgroup>
        </select>
        {selected && <span className="speech-hint">{t("speech.resolvedEndpointHint", { url: selected.connection.baseUrl })}</span>}
      </div>
      {kind && <SpeechProviderPanel key={id} kind={kind} connection={selected?.connection}
        setupTarget={target} onActivated={onActivated} />}
    </section>
  );
}
