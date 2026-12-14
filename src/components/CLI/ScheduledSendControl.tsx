import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import { createPortal } from "react-dom";
import { AlarmClock, ArrowLeft, CalendarDays, ChevronRight, Clock4, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { cliClient } from "@/services/cli/client";
import type { ScheduledSend } from "@/store/scheduledSendStore";
import {
  SCHEDULED_SEND_PRESET_MINUTES,
  SCHEDULED_SEND_RESET_BUFFER_MS,
  formatCountdown,
  formatScheduledFireTime,
  isValidScheduledFireAt,
  parseDateTimeLocalInputValue,
  pickCodexUsageResetAt,
  presetFireAt,
  supportsCodexUsageReset,
  toDateTimeLocalInputValue,
  type ScheduledSendTriggerKind
} from "@/utils/scheduledSend";

type PanelPosition = {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  maxHeight: number;
};

function computePanelPosition(trigger: HTMLElement): PanelPosition {
  const width = Math.min(284, window.innerWidth - 16);
  const gap = 10;
  const rect = trigger.getBoundingClientRect();
  const left = Math.min(
    Math.max(8, rect.right - width),
    window.innerWidth - width - 8
  );
  const spaceAbove = rect.top - gap - 8;
  const spaceBelow = window.innerHeight - rect.bottom - gap - 8;
  if (spaceAbove >= 340 || spaceAbove >= spaceBelow) {
    return { bottom: window.innerHeight - rect.top + gap, left, width, maxHeight: spaceAbove };
  }
  return { top: rect.bottom + gap, left, width, maxHeight: spaceBelow };
}

type CodexResetState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; fireAt: number }
  | { kind: "unavailable" };

type ControlProps = {
  adapter?: string;
  disabled?: boolean;
  /** False when the composer has nothing (text or attachments) to schedule yet. */
  canSchedule: boolean;
  onSchedule: (fireAt: number, triggerKind: ScheduledSendTriggerKind) => void;
};

export function ScheduledSendControl({
  adapter,
  disabled,
  canSchedule,
  onSchedule
}: ControlProps) {
  const { t, i18n } = useTranslation();
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const customInputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const [now, setNow] = useState(Date.now);
  const [showCustom, setShowCustom] = useState(false);
  const [customValue, setCustomValue] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);
  const [codexReset, setCodexReset] = useState<CodexResetState>({ kind: "idle" });
  const showCodexReset = supportsCodexUsageReset(adapter);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) {
      setPosition(null);
      return;
    }
    const update = () => {
      if (triggerRef.current) setPosition(computePanelPosition(triggerRef.current));
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (disabled || !canSchedule) setOpen(false);
  }, [disabled, canSchedule]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (!showCodexReset || !cliClient.isAvailable()) {
      setCodexReset({ kind: "idle" });
      return;
    }
    let active = true;
    setCodexReset({ kind: "loading" });
    cliClient
      .codexUsage()
      .then((result) => {
        if (!active) return;
        const resetAt = result.ok
          ? pickCodexUsageResetAt(result.windows)
          : undefined;
        setCodexReset(
          resetAt === undefined
            ? { kind: "unavailable" }
            : { kind: "ready", fireAt: resetAt + SCHEDULED_SEND_RESET_BUFFER_MS }
        );
      })
      .catch(() => {
        if (active) setCodexReset({ kind: "unavailable" });
      });
    return () => {
      active = false;
    };
  }, [open, showCodexReset]);

  const commit = (fireAt: number, triggerKind: ScheduledSendTriggerKind) => {
    if (!canSchedule || disabled) return;
    onSchedule(fireAt, triggerKind);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const commitCustom = () => {
    const fireAt = parseDateTimeLocalInputValue(customValue);
    if (!isValidScheduledFireAt(fireAt)) {
      setCustomError(t("scheduledSend.customInvalid"));
      return;
    }
    commit(fireAt, "schedule");
  };

  const panelVisible = canSchedule && !disabled && open && Boolean(position);
  useEffect(() => {
    if (!panelVisible) return;
    if (showCustom) customInputRef.current?.focus();
    else panelRef.current?.focus();
  }, [panelVisible, showCustom]);

  if (!canSchedule) return null;

  return (
    <div className="scheduled-send" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`scheduled-send-trigger${open ? " open" : ""}`}
        title={t("scheduledSend.trigger")}
        aria-label={t("scheduledSend.trigger")}
        disabled={disabled}
        aria-expanded={panelVisible}
        aria-controls={panelVisible ? panelId : undefined}
        aria-haspopup="dialog"
        onClick={() => {
          if (!open) {
            setNow(Date.now());
            setShowCustom(false);
            setCodexReset({ kind: "idle" });
          }
          setOpen(!open);
        }}
      >
        <Clock4 aria-hidden="true" strokeWidth={1.8} />
      </button>
      {panelVisible
        ? createPortal(
            <div
              ref={panelRef}
              id={panelId}
              className="scheduled-send-panel"
              role="dialog"
              tabIndex={-1}
              aria-label={showCustom ? t("scheduledSend.customLabel") : t("scheduledSend.trigger")}
              style={position ?? undefined}
            >
              {showCustom ? (
                <>
                  <div className="scheduled-send-panel-title">
                    <button
                      type="button"
                      className="scheduled-send-back"
                      aria-label={t("common.back")}
                      onClick={() => setShowCustom(false)}
                    >
                      <ArrowLeft size={16} aria-hidden="true" />
                    </button>
                    {t("scheduledSend.customLabel")}
                  </div>
                  <form className="scheduled-send-custom" noValidate onSubmit={(event) => {
                    event.preventDefault();
                    commitCustom();
                  }}>
                    <input
                      ref={customInputRef}
                      type="datetime-local"
                      className="scheduled-send-custom-input"
                      aria-label={t("scheduledSend.customLabel")}
                      aria-invalid={Boolean(customError)}
                      value={customValue}
                      min={toDateTimeLocalInputValue(now)}
                      onChange={(event) => {
                        setCustomValue(event.target.value);
                        setCustomError(null);
                      }}
                    />
                    {customError && <div className="scheduled-send-error" role="alert">{customError}</div>}
                    <button type="submit" className="scheduled-send-custom-confirm">
                      {t("scheduledSend.customConfirm")}
                    </button>
                  </form>
                </>
              ) : (
                <>
                  <div className="scheduled-send-panel-title">{t("scheduledSend.trigger")}</div>
                  <div className="scheduled-send-presets">
                    {SCHEDULED_SEND_PRESET_MINUTES.map((minutes) => {
                      const fireAt = presetFireAt(minutes, now);
                      return (
                        <button
                          key={minutes}
                          type="button"
                          className="scheduled-send-preset"
                          onClick={() => commit(fireAt, "delay")}
                        >
                          <span>{minutes >= 60
                            ? t("scheduledSend.presetHours", { count: minutes / 60 })
                            : t("scheduledSend.presetMinutes", { count: minutes })}</span>
                          <span className="scheduled-send-time">{formatScheduledFireTime(fireAt, now, i18n.language)}</span>
                        </button>
                      );
                    })}
                    {showCodexReset && (codexReset.kind === "loading" || codexReset.kind === "ready") && (
                      <button
                        type="button"
                        className="scheduled-send-preset"
                        disabled={codexReset.kind !== "ready"}
                        onClick={() => {
                          if (codexReset.kind === "ready") commit(codexReset.fireAt, "quota_reset");
                        }}
                      >
                        <span>{codexReset.kind === "ready"
                          ? t("scheduledSend.quotaReset")
                          : t("scheduledSend.quotaResetLoading")}</span>
                        {codexReset.kind === "ready" && (
                          <span className="scheduled-send-time">{formatScheduledFireTime(codexReset.fireAt, now, i18n.language)}</span>
                        )}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className="scheduled-send-preset scheduled-send-custom-trigger"
                    onClick={() => {
                      setCustomValue(toDateTimeLocalInputValue(Date.now() + 60 * 60_000));
                      setCustomError(null);
                      setShowCustom(true);
                    }}
                  >
                    <CalendarDays size={16} aria-hidden="true" />
                    <span>{t("scheduledSend.customLabel")}</span>
                    <ChevronRight size={15} aria-hidden="true" />
                  </button>
                </>
              )}
            </div>,
            document.body
          )
        : null}
    </div>
  );
}

type MetaProps = {
  entry: ScheduledSend;
  now: number;
  onSendNow: () => void;
  onRetry: () => void;
  onEdit: () => void;
  onCancel: () => void;
};

/** Compact countdown row rendered under the scheduled message bubble. */
export function ScheduledSendMeta({
  entry,
  now,
  onSendNow,
  onRetry,
  onEdit,
  onCancel
}: MetaProps) {
  const { t, i18n } = useTranslation();
  const fireTime = formatScheduledFireTime(entry.fireAt, now, i18n.language);

  let statusText: string;
  switch (entry.status) {
    case "waiting":
      statusText = t("scheduledSend.statusWaiting");
      break;
    case "sending":
      statusText = t("scheduledSend.statusSending");
      break;
    case "failed":
      statusText = t("scheduledSend.statusFailed", { err: entry.error ?? "" });
      break;
    case "missed":
      statusText = t("scheduledSend.statusMissed", { time: fireTime });
      break;
    default:
      statusText = t("scheduledSend.statusPending", {
        time: fireTime,
        countdown: formatCountdown(entry.fireAt - now)
      });
  }

  const busy = entry.status === "sending";

  return (
    <div
      className={`scheduled-send-meta scheduled-send-meta-${entry.status}`}
      role="status"
      title={entry.status === "pending" ? t("scheduledSend.keepAppOpen") : undefined}
    >
      <AlarmClock aria-hidden="true" size={13} strokeWidth={1.9} />
      <span className="scheduled-send-meta-status">{statusText}</span>
      {busy ? null : (
        <span className="scheduled-send-meta-actions">
          {entry.status === "failed" ? (
            <button type="button" onClick={onRetry}>
              {t("scheduledSend.retry")}
            </button>
          ) : (
            <button type="button" onClick={onSendNow}>
              {t("scheduledSend.sendNow")}
            </button>
          )}
          <button type="button" onClick={onEdit}>
            {t("scheduledSend.edit")}
          </button>
          <button
            type="button"
            className="scheduled-send-meta-cancel"
            aria-label={t("scheduledSend.cancel")}
            title={t("scheduledSend.cancel")}
            onClick={onCancel}
          >
            <X aria-hidden="true" size={12} strokeWidth={2.2} />
          </button>
        </span>
      )}
    </div>
  );
}
