import type { CSSProperties } from "react";

export const MIN_CHAT_FONT_SIZE = 12;
export const MAX_CHAT_FONT_SIZE = 24;
export const DEFAULT_CHAT_FONT_SIZE = 14;

export function normalizeChatFontSize(value: string | number | null): number {
  if (value === null || (typeof value === "string" && !value.trim())) {
    return DEFAULT_CHAT_FONT_SIZE;
  }
  const size = Number(value);
  return Number.isFinite(size)
    ? Math.max(MIN_CHAT_FONT_SIZE, Math.min(MAX_CHAT_FONT_SIZE, Math.round(size)))
    : DEFAULT_CHAT_FONT_SIZE;
}

export function chatFontStyle(size: number | undefined): CSSProperties | undefined {
  if (size === undefined) return undefined;
  return { "--fb-chat-font-size": `${size}px` } as CSSProperties;
}
