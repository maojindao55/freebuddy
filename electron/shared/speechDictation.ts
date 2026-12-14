// Preserve the original selection until the user accepts a final transcript.
export function insertDictation(draft: string, start: number, end: number, text: string) {
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  const separator = (a: string, b: string) =>
    /[a-z0-9]$/i.test(a) && /^[a-z0-9]/i.test(b) ? " " : "";
  const prefix = before + separator(before, text) + text;
  return { value: prefix + separator(text, after) + after, caret: prefix.length };
}

export function canSendDictation(
  action: "insert" | "send" | undefined,
  original: string,
  hasContext: boolean,
  reason: "confirm" | "limit" | "retry" | "shortcut",
) {
  return action === "send" && original.length === 0 && !hasContext && reason === "confirm";
}

// Local, reversible edits only. Do not rewrite arbitrary repeated tokens (IDs,
// numbers, commands or negations), and never send a changed instruction directly.
export function tidyDictation(raw: string): string {
  const text = raw.trim();
  const result = text
    .replace(/(^|[，。！？、,!?\n]\s*)(?:(?:嗯+|呃+|唔+|um+|uh+)[,，、\s]+)+/gi, "$1")
    .replace(/(^|[，。！？、,!?\n]\s*)(请帮我|帮我|我想要|我想|请你|please|can you)(?:[,，\s]+\2)+/gi, "$1$2")
    .replace(/([。；！？])\s*(?=第[一二三四五六七八九十]+[、，,])/g, "$1\n")
    .trim();
  return result || text;
}

export function recordingTime(seconds: number): string {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
}

export function voiceErrorKind(message: string) {
  if (/denied|permission|notallowed|麦克风权限/i.test(message)) return "permission";
  if (/401|403|unauthorized|api.?key|密钥|鉴权|凭证|未配置/i.test(message)) return "credentials";
  if (/timeout|timed out|超时/i.test(message)) return "timeout";
  return "other";
}
