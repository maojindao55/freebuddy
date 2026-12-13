export interface ModelTokenLimits {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
}

/** Model metadata and number inputs use token counts, not compaction thresholds. */
export function tokenLimit(value: unknown): number | undefined {
  const count = typeof value === "string" ? Number(value) : value;
  return typeof count === "number" && Number.isSafeInteger(count) && count > 0
    ? count
    : undefined;
}
