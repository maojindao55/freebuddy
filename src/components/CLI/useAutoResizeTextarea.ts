import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

export interface TextareaAutoHeightInput {
  scrollHeight: number;
  minHeight: number;
  maxHeight: number;
}

export interface TextareaAutoHeightResult {
  height: number;
  overflowY: "hidden" | "auto";
}

export function computeTextareaAutoHeight({
  scrollHeight,
  minHeight,
  maxHeight
}: TextareaAutoHeightInput): TextareaAutoHeightResult {
  const safeMin = Number.isFinite(minHeight) && minHeight > 0 ? minHeight : 0;
  const safeMax =
    Number.isFinite(maxHeight) && maxHeight > 0
      ? Math.max(safeMin, maxHeight)
      : Number.POSITIVE_INFINITY;
  const raw = Number.isFinite(scrollHeight) ? scrollHeight : safeMin;
  const clamped = Math.min(safeMax, Math.max(safeMin, Math.ceil(raw)));
  const overflowY = raw > safeMax + 0.5 ? "auto" : "hidden";
  return { height: clamped, overflowY };
}

function parseCssPx(raw: string): number {
  if (!raw || raw === "none" || raw === "auto") return 0;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function syncTextareaAutoHeight(
  el: HTMLTextAreaElement
): TextareaAutoHeightResult | null {
  if (el.clientWidth === 0) return null;
  const computed = window.getComputedStyle(el);
  const minHeight = parseCssPx(computed.minHeight);
  const maxHeight = parseCssPx(computed.maxHeight);
  const borderY =
    parseCssPx(computed.borderTopWidth) + parseCssPx(computed.borderBottomWidth);

  const wasHidden =
    el.style.overflowY === "hidden" || computed.overflowY === "hidden";
  const isCaretAtEnd =
    el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
  const prevScrollTop = el.scrollTop;

  el.style.height = "0px";
  const measured = el.scrollHeight + borderY;
  const next = computeTextareaAutoHeight({
    scrollHeight: measured,
    minHeight,
    maxHeight
  });
  el.style.height = `${next.height}px`;
  el.style.overflowY = next.overflowY;

  if (next.overflowY === "auto") {
    el.scrollTop = wasHidden && isCaretAtEnd ? el.scrollHeight : prevScrollTop;
  } else {
    el.scrollTop = 0;
  }
  return next;
}

export function useAutoResizeTextarea(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  resetKey?: string
): void {
  const lastWidthRef = useRef<number>(0);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    lastWidthRef.current = Math.round(el.clientWidth);
    syncTextareaAutoHeight(el);
  }, [ref, value, resetKey]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const handleWindowResize = () => {
      syncTextareaAutoHeight(el);
    };
    window.addEventListener("resize", handleWindowResize);

    if (typeof ResizeObserver === "undefined") {
      return () => {
        window.removeEventListener("resize", handleWindowResize);
      };
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const nextWidth = Math.round(entry?.contentRect.width ?? el.clientWidth);
      if (nextWidth > 0 && nextWidth !== lastWidthRef.current) {
        lastWidthRef.current = nextWidth;
        syncTextareaAutoHeight(el);
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", handleWindowResize);
    };
  }, [ref, resetKey]);
}
