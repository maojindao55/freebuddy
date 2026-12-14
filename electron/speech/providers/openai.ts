import { SpeechError } from "../../shared/speechTypes.js";
import type { ResolvedSpeechRuntimeConfig } from "../storage.js";
import { mapHttpError, type SpeechAdapter } from "./types.js";

function audioEndpoint(config: ResolvedSpeechRuntimeConfig, operation: "transcriptions" | "speech"): URL {
  const base = config.linkedProviderBaseUrl;
  if (!base || !config.apiKey) {
    throw new SpeechError("NOT_CONFIGURED", "请先配置服务商的 Base URL 和 API Key", { provider: config.kind });
  }
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = `${path || "/v1"}/audio/${operation}`;
  url.hash = "";
  return url;
}

export const openAiSpeechAdapter: SpeechAdapter = {
  kind: "openai",

  async transcribe({ config, audio, mimeType, language, signal, fetchImpl }) {
    if (!config.asrModel) {
      throw new SpeechError("NOT_CONFIGURED", "请配置语音识别模型", { provider: config.kind });
    }
    const form = new FormData();
    const filename = mimeType.toLowerCase().includes("ogg") ? "speech.ogg" : "speech.wav";
    form.append("file", new Blob([Buffer.from(audio)], { type: mimeType }), filename);
    form.append("model", config.asrModel);
    if (language) form.append("language", language);

    const response = await fetchImpl(audioEndpoint(config, "transcriptions"), {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}` },
      body: form,
      redirect: "error",
      signal,
    });
    if (!response.ok) throw mapHttpError(config.kind, response.status, await response.text());

    const result = await response.json().catch(() => null) as { text?: unknown; duration?: unknown } | null;
    if (typeof result?.text !== "string") {
      throw new SpeechError("PROVIDER_ERROR", "语音识别接口未返回有效的 text 字段", { provider: config.kind });
    }
    return {
      text: result.text.trim(),
      ...(typeof result.duration === "number" && Number.isFinite(result.duration)
        ? { durationMs: Math.round(result.duration * 1000) }
        : {}),
    };
  },

  async synthesize({ config, text, voice, model, signal, fetchImpl }) {
    const response = await fetchImpl(audioEndpoint(config, "speech"), {
      method: "POST",
      headers: { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: model || config.ttsModel,
        input: text,
        voice: voice || config.ttsVoice,
        response_format: "mp3",
      }),
      redirect: "error",
      signal,
    });
    if (!response.ok) throw mapHttpError(config.kind, response.status, await response.text());

    const mimeType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    const audio = new Uint8Array(await response.arrayBuffer());
    const hasMp3Header = (audio[0] === 0x49 && audio[1] === 0x44 && audio[2] === 0x33) ||
      (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0);
    if (!audio.length || (!mimeType?.startsWith("audio/") && !hasMp3Header)) {
      throw new SpeechError("PROVIDER_ERROR", "语音朗读接口未返回可播放的音频", { provider: config.kind });
    }
    return { audio, mimeType: mimeType?.startsWith("audio/") ? mimeType : "audio/mpeg" };
  },
};
