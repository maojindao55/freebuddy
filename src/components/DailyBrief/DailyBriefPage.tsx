import {
  AlertTriangle,
  ArrowRight,
  CalendarCheck,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  Loader2,
  RefreshCw,
  SlidersHorizontal
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cliClient } from "@/services/cli/client";
import type {
  DailyWorkBrief,
  DailyWorkBriefConfig,
  DailyWorkBriefConfigState,
  DailyWorkBriefItem
} from "@/services/cli/types";
import { copyToClipboard } from "@/utils/clipboard";
import {
  buildDateNavEntries,
  formatBriefMarkdown,
  formatBriefPlainText,
  sortFollowUpItems
} from "./briefHelpers";

const LIST_LIMIT = 60;
const VISIBLE_FILES_LIMIT = 3;
const COPY_RESET_MS = 2000;

function localDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function shiftDateKey(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  return localDateKey(new Date(y, m - 1, d + days));
}

function parseDateKey(key: string): Date {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}

export function DailyBriefPage({
  request,
  onOpenConversation,
  onOpenDigestSettings
}: {
  request?: { key: number; date?: string };
  onOpenConversation: (conversationId: string, messageId?: string) => void;
  onOpenDigestSettings?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [briefs, setBriefs] = useState<DailyWorkBrief[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selectedDate, setSelectedDate] = useState<string | null>(
    request?.date ?? null
  );
  const [configState, setConfigState] =
    useState<DailyWorkBriefConfigState | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pendingDates, setPendingDates] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState("");
  const [copiedFormat, setCopiedFormat] = useState<"text" | "markdown" | null>(
    null
  );
  const [warningDetailOpen, setWarningDetailOpen] = useState(false);
  const [todayKey, setTodayKey] = useState(() => localDateKey(new Date()));
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const list = await cliClient.listDailyWorkBriefs(LIST_LIMIT);
      if (!mountedRef.current) return;
      setBriefs(list);
      setTodayKey(localDateKey(new Date()));
      setSelectedDate((current) => current ?? list[0]?.localDate ?? null);
    } catch {
      // Keep the last list when the host is unavailable.
    } finally {
      if (mountedRef.current) setLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!cliClient.isAvailable()) {
      setLoaded(true);
      setConfigLoaded(true);
      return;
    }
    void reload();
    void cliClient
      .getDailyWorkBriefConfig()
      .then((state) => {
        if (state && mountedRef.current) setConfigState(state);
      })
      .catch(() => {})
      .finally(() => {
        if (mountedRef.current) setConfigLoaded(true);
      });
    return cliClient.onDailyWorkBriefChanged(() => {
      void reload();
    });
  }, [reload]);

  useEffect(() => {
    if (request?.date) setSelectedDate(request.date);
  }, [request?.key, request?.date]);

  const defaultDate =
    configState?.config.scope === "today" ? todayKey : yesterdayKey;
  const activeDate = selectedDate ?? defaultDate;

  useEffect(() => {
    setActionError("");
    setWarningDetailOpen(false);
    setCopiedFormat(null);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [activeDate]);

  const brief = briefs.find((entry) => entry.localDate === activeDate) ?? null;
  const isRunning =
    pendingDates.has(activeDate) || brief?.status === "running";
  const hasBriefContent = Boolean(
    brief && (brief.headline || brief.summary || brief.items.length > 0)
  );
  const canCopy = Boolean(
    brief &&
      (brief.status === "ready" ||
        (brief.status === "running" && hasBriefContent))
  );

  const formatDateLabel = useCallback(
    (key: string) => {
      if (key === todayKey) return t("dailyBrief.today");
      if (key === yesterdayKey) return t("dailyBrief.yesterday");
      return new Intl.DateTimeFormat(i18n.language, {
        month: "short",
        day: "numeric",
        weekday: "short"
      }).format(parseDateKey(key));
    },
    [i18n.language, t, todayKey, yesterdayKey]
  );

  const formatTokens = useCallback(
    (value: number) =>
      new Intl.NumberFormat(i18n.language, {
        notation: "compact",
        maximumFractionDigits: 1
      }).format(value),
    [i18n.language]
  );

  const formatUpdatedTime = useCallback(
    (iso: string) =>
      new Date(iso).toLocaleString(i18n.language, {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      }),
    [i18n.language]
  );

  const generate = async (localDate: string, force: boolean) => {
    if (!cliClient.isAvailable() || pendingDates.has(localDate)) return;
    setActionError("");
    setPendingDates((prev) => new Set(prev).add(localDate));
    try {
      await cliClient.generateDailyWorkBrief({ localDate, force });
    } catch (err) {
      if (mountedRef.current) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setPendingDates((prev) => {
          const next = new Set(prev);
          next.delete(localDate);
          return next;
        });
        void reload();
      }
    }
  };

  const updateConfig = async (patch: Partial<DailyWorkBriefConfig>) => {
    if (!cliClient.isAvailable()) return;
    setActionError("");
    try {
      const next = await cliClient.setDailyWorkBriefConfig(patch);
      if (next && mountedRef.current) setConfigState(next);
    } catch {
      if (mountedRef.current) {
        setActionError(t("dailyBrief.saveConfigFailed"));
      }
    }
  };

  const openItem = async (item: DailyWorkBriefItem) => {
    if (!item.conversationId && !item.topicId) return;
    setActionError("");
    const hasResolver =
      typeof window.freebuddy?.cli?.resolveDailyWorkBriefJump === "function";
    if (hasResolver) {
      try {
        const jump = await cliClient.resolveDailyWorkBriefJump({
          conversationId: item.conversationId,
          topicId: item.topicId,
          startMessageId: item.startMessageId
        });
        if (jump?.conversationId) {
          onOpenConversation(jump.conversationId, jump.messageId);
          return;
        }
        if (mountedRef.current) {
          setActionError(t("dailyBrief.conversationMissing"));
        }
        return;
      } catch {
        // Fall through to the stored reference on transient transport errors.
      }
    }
    if (item.conversationId) {
      onOpenConversation(item.conversationId, item.startMessageId);
      return;
    }
    if (mountedRef.current) {
      setActionError(t("dailyBrief.conversationMissing"));
    }
  };

  const copyBriefFormat = async (format: "text" | "markdown") => {
    if (!brief || !canCopy) return;
    setActionError("");
    const m = brief.metrics;
    const metricsLine = m
      ? [
          `${m.conversationCount} ${t("dailyBrief.metricConversations")}`,
          `${m.requestCount} ${t("dailyBrief.metricRequests")}`,
          `${m.fileCount} ${t("dailyBrief.metricFiles")}`,
          m.inputTokens > 0 || m.outputTokens > 0
            ? t("dailyBrief.metricTokens", {
                input: formatTokens(m.inputTokens),
                output: formatTokens(m.outputTokens)
              })
            : ""
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
    const dateLabel = formatDateLabel(brief.localDate);
    const sharedLabels = {
      dateLabel,
      followUpSection: t("dailyBrief.followUpSection"),
      doneSection: t("dailyBrief.doneSection"),
      kindLabel: (kind: DailyWorkBriefItem["kind"]) =>
        t(`dailyBrief.kind.${kind}`),
      nextStep: (next: string) => t("dailyBrief.nextStep", { next }),
      metricsLine
    };
    const serialized =
      format === "text"
        ? formatBriefPlainText(brief, {
            ...sharedLabels,
            plainHeader: t("dailyBrief.plainHeader", {
              date: dateLabel,
              iso: brief.localDate
            })
          })
        : formatBriefMarkdown(brief, sharedLabels);
    try {
      await copyToClipboard(serialized);
      if (!mountedRef.current) return;
      setCopiedFormat(format);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedFormat(null);
        copyTimerRef.current = null;
      }, COPY_RESET_MS);
    } catch {
      if (mountedRef.current) {
        setActionError(t("dailyBrief.copyFailed"));
      }
    }
  };

  const handleCopyPlainText = () => copyBriefFormat("text");
  const handleCopyMarkdown = () => copyBriefFormat("markdown");

  const followUpItems = useMemo(
    () => sortFollowUpItems(brief?.items ?? []),
    [brief]
  );
  const doneItems = useMemo(
    () => brief?.items.filter((item) => item.kind === "done") ?? [],
    [brief]
  );
  const dateEntries = useMemo(
    () =>
      buildDateNavEntries(briefs, activeDate, {
        loaded,
        isActiveRunning: isRunning
      }),
    [briefs, activeDate, loaded, isRunning]
  );

  const hasTodayReady = useMemo(
    () =>
      briefs.some(
        (entry) => entry.localDate === todayKey && entry.status === "ready"
      ),
    [briefs, todayKey]
  );
  const hasTodayBrief = useMemo(
    () =>
      briefs.some(
        (entry) => entry.localDate === todayKey && entry.status !== "idle"
      ),
    [briefs, todayKey]
  );
  const hasYesterdayReady = useMemo(
    () =>
      briefs.some(
        (entry) =>
          entry.localDate === yesterdayKey && entry.status === "ready"
      ),
    [briefs, yesterdayKey]
  );

  const config = configState?.config;
  const scheduleText = !config
    ? ""
    : !config.enabled
      ? t("dailyBrief.scheduleOff")
      : config.scope === "today"
        ? t("dailyBrief.scheduleToday", { time: config.timeLocal })
        : t("dailyBrief.scheduleYesterday", { time: config.timeLocal });

  const headerActionLabel = isRunning
    ? t("dailyBrief.generating")
    : brief?.status === "error"
      ? t("dailyBrief.retry")
      : brief && brief.status !== "idle"
        ? t("dailyBrief.regenerate")
        : t("dailyBrief.generate");

  const renderItem = (
    item: DailyWorkBriefItem,
    variant: "followup" | "done"
  ) => {
    const canJump = Boolean(item.conversationId || item.topicId);
    const visibleFiles = item.files.slice(0, VISIBLE_FILES_LIMIT);
    const extraFiles = item.files.length - visibleFiles.length;
    const filesText =
      extraFiles > 0
        ? `${visibleFiles.join(", ")} ${t("dailyBrief.moreFiles", { count: extraFiles })}`
        : visibleFiles.join(", ");
    const metaText = [item.conversationTitle, item.agentName]
      .filter(Boolean)
      .join(" · ");

    return (
      <li key={item.id}>
        <article
          className={`daily-brief-entry is-${variant} is-${item.kind}${canJump ? " is-clickable" : ""}`}
          onClick={
            canJump
              ? (event) => {
                  if (window.getSelection()?.toString().trim()) return;
                  if ((event.target as HTMLElement).closest("button, a")) return;
                  void openItem(item);
                }
              : undefined
          }
        >
          <div className="daily-brief-entry-main">
            <div className="daily-brief-entry-head">
              {variant === "done" ? (
                <span className="daily-brief-done-mark" aria-hidden="true">
                  <Check size={13} strokeWidth={2.4} />
                </span>
              ) : null}
              <strong>{item.title}</strong>
              {variant === "followup" ? (
                <span className={`daily-brief-kind daily-brief-kind-${item.kind}`}>
                  {t(`dailyBrief.kind.${item.kind}`)}
                </span>
              ) : null}
            </div>
            {item.detail ? (
              <p className="daily-brief-entry-detail">{item.detail}</p>
            ) : null}
            {variant === "followup" && item.next ? (
              <p className="daily-brief-entry-next">
                <ArrowRight size={12} aria-hidden="true" />
                <span>{t("dailyBrief.nextStep", { next: item.next })}</span>
              </p>
            ) : null}
            {item.files.length > 0 || metaText ? (
              <div className="daily-brief-entry-meta">
                {item.files.length > 0 ? (
                  <span
                    className="daily-brief-entry-files"
                    title={item.files.join("\n")}
                  >
                    <FileCode2 size={11} aria-hidden="true" />
                    <span>{filesText}</span>
                  </span>
                ) : null}
                {metaText ? <span>{metaText}</span> : null}
              </div>
            ) : null}
          </div>
          {canJump ? (
            <button
              type="button"
              className="daily-brief-entry-go"
              onClick={() => void openItem(item)}
              aria-label={t("dailyBrief.openItem")}
              title={t("dailyBrief.openItem")}
            >
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          ) : null}
        </article>
      </li>
    );
  };

  const renderDetail = () => {
    if (!loaded) {
      return (
        <div className="daily-brief-placeholder">
          <p>
            <Loader2 size={16} className="spin" aria-hidden="true" />
            {t("dailyBrief.loading")}
          </p>
        </div>
      );
    }

    if (!brief || brief.status === "idle" || (isRunning && !hasBriefContent)) {
      return (
        <div className="daily-brief-placeholder">
          {isRunning ? (
            <p>
              <Loader2 size={16} className="spin" aria-hidden="true" />
              {t("dailyBrief.generating")}
            </p>
          ) : (
            <>
              <p>{t("dailyBrief.noBriefForDate")}</p>
              <div className="daily-brief-placeholder-actions">
                <button
                  type="button"
                  className="daily-brief-btn primary"
                  onClick={() => void generate(activeDate, false)}
                >
                  {t("dailyBrief.generate")}
                </button>
                {activeDate === yesterdayKey && !hasTodayReady ? (
                  <button
                    type="button"
                    className="daily-brief-btn"
                    onClick={() => {
                      setSelectedDate(todayKey);
                      void generate(todayKey, false);
                    }}
                  >
                    {t("dailyBrief.generateToday")}
                  </button>
                ) : activeDate === todayKey && !hasYesterdayReady ? (
                  <button
                    type="button"
                    className="daily-brief-btn"
                    onClick={() => {
                      setSelectedDate(yesterdayKey);
                      void generate(yesterdayKey, false);
                    }}
                  >
                    {t("dailyBrief.generateYesterday")}
                  </button>
                ) : null}
              </div>
            </>
          )}
        </div>
      );
    }

    if (brief.status === "error") {
      return (
        <div className="daily-brief-error-card" role="alert">
          <div className="daily-brief-error-head">
            <AlertTriangle size={16} aria-hidden="true" />
            <strong>{t("dailyBrief.generateFailedTitle")}</strong>
          </div>
          {brief.error ? (
            <p className="daily-brief-error-message">{brief.error}</p>
          ) : null}
          <div className="daily-brief-error-actions">
            <button
              type="button"
              className="daily-brief-btn primary"
              onClick={() => void generate(activeDate, true)}
              disabled={isRunning}
            >
              <RefreshCw size={14} aria-hidden="true" />
              {t("dailyBrief.retry")}
            </button>
          </div>
        </div>
      );
    }

    if (brief.status === "empty") {
      return (
        <>
          <div className="daily-brief-empty-card">
            <CalendarCheck size={18} aria-hidden="true" />
            <p>{t("dailyBrief.emptyDay")}</p>
            {activeDate === yesterdayKey && !hasTodayBrief ? (
              <button
                type="button"
                className="daily-brief-btn"
                onClick={() => {
                  setSelectedDate(todayKey);
                  void generate(todayKey, false);
                }}
              >
                {t("dailyBrief.generateToday")}
              </button>
            ) : null}
          </div>
          <p className="daily-brief-footnote">
            {t("dailyBrief.checkedAt", {
              time: formatUpdatedTime(brief.updatedAt)
            })}
          </p>
        </>
      );
    }

    const metrics = brief.metrics;
    const hasTokens = Boolean(
      metrics && (metrics.inputTokens > 0 || metrics.outputTokens > 0)
    );
    const hasColophonStats = Boolean(
      metrics && (hasTokens || metrics.agents.length > 0)
    );
    let sectionIndex = 0;

    return (
      <>
        {isRunning ? (
          <p className="daily-brief-updating-banner" role="status">
            <Loader2 size={14} className="spin" aria-hidden="true" />
            {t("dailyBrief.regenerating")}
          </p>
        ) : null}

        <div className={`daily-brief-content${isRunning ? " is-updating" : ""}`}>
          {brief.headline || brief.summary ? (
            <div className="daily-brief-hero">
              {brief.headline ? <h3>{brief.headline}</h3> : null}
              {brief.summary ? (
                <p className="daily-brief-lead">{brief.summary}</p>
              ) : null}
            </div>
          ) : null}

          {metrics ? (
            <div className="daily-brief-byline">
              <span>
                <strong>{metrics.conversationCount}</strong>{" "}
                {t("dailyBrief.metricConversations")}
              </span>
              <span className="daily-brief-byline-sep" aria-hidden="true">
                ·
              </span>
              <span>
                <strong>{metrics.requestCount}</strong>{" "}
                {t("dailyBrief.metricRequests")}
              </span>
              <span className="daily-brief-byline-sep" aria-hidden="true">
                ·
              </span>
              <span>
                <strong>{metrics.fileCount}</strong>{" "}
                {t("dailyBrief.metricFiles")}
              </span>
            </div>
          ) : null}

          {brief.warning ? (
            <div className="daily-brief-warning" role="status">
              <AlertTriangle size={14} aria-hidden="true" />
              <div className="daily-brief-warning-body">
                <div className="daily-brief-warning-row">
                  <span>
                    {brief.warning === "no_provider"
                      ? t("dailyBrief.warningNoProvider")
                      : t("dailyBrief.warningLlmFailedSummary")}
                  </span>
                  <div className="daily-brief-warning-actions">
                    {brief.warning === "no_provider" && onOpenDigestSettings ? (
                      <button
                        type="button"
                        className="daily-brief-inline-link"
                        onClick={onOpenDigestSettings}
                      >
                        {t("dailyBrief.configureProvider")}
                      </button>
                    ) : null}
                    {brief.warning === "llm_failed" ? (
                      <>
                        <button
                          type="button"
                          className="daily-brief-inline-link"
                          onClick={() => void generate(activeDate, true)}
                          disabled={isRunning}
                        >
                          {t("dailyBrief.retry")}
                        </button>
                        {brief.warningDetail ? (
                          <button
                            type="button"
                            className="daily-brief-inline-link"
                            onClick={() =>
                              setWarningDetailOpen((open) => !open)
                            }
                            aria-expanded={warningDetailOpen}
                          >
                            {warningDetailOpen
                              ? t("dailyBrief.hideDetails")
                              : t("dailyBrief.showDetails")}
                          </button>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>
                {brief.warning === "llm_failed" &&
                brief.warningDetail &&
                warningDetailOpen ? (
                  <code className="daily-brief-warning-detail">
                    {brief.warningDetail}
                  </code>
                ) : null}
              </div>
            </div>
          ) : null}

          {followUpItems.length > 0 ? (
            <section className="daily-brief-section">
              <h4>
                <span className="daily-brief-section-num">
                  {String(++sectionIndex).padStart(2, "0")}
                </span>
                <span className="daily-brief-section-title">
                  {t("dailyBrief.followUpSection")}
                </span>
                <span className="daily-brief-section-count">
                  {followUpItems.length}
                </span>
              </h4>
              <ul className="daily-brief-list is-followup">
                {followUpItems.map((item) => renderItem(item, "followup"))}
              </ul>
            </section>
          ) : null}

          {doneItems.length > 0 ? (
            <section className="daily-brief-section">
              <h4>
                <span className="daily-brief-section-num">
                  {String(++sectionIndex).padStart(2, "0")}
                </span>
                <span className="daily-brief-section-title">
                  {t("dailyBrief.doneSection")}
                </span>
                <span className="daily-brief-section-count">
                  {doneItems.length}
                </span>
              </h4>
              <ul className="daily-brief-list is-done">
                {doneItems.map((item) => renderItem(item, "done"))}
              </ul>
            </section>
          ) : null}
        </div>

        <footer className="daily-brief-colophon">
          {hasColophonStats && metrics ? (
            <div className="daily-brief-colophon-row">
              <span className="daily-brief-colophon-label">
                {t("dailyBrief.colophon")}
              </span>
              {metrics.agents.length > 0 ? (
                <div className="daily-brief-metrics-agents">
                  {metrics.agents.map((agent) => (
                    <span key={agent.name} className="daily-brief-agent-pill">
                      <span>{agent.name}</span>
                      <strong>{agent.requestCount}</strong>
                    </span>
                  ))}
                </div>
              ) : null}
              {hasTokens ? (
                <span
                  className="daily-brief-colophon-tokens"
                  title={t("dailyBrief.metricTokensHint")}
                >
                  {t("dailyBrief.metricTokens", {
                    input: formatTokens(metrics.inputTokens),
                    output: formatTokens(metrics.outputTokens)
                  })}
                </span>
              ) : null}
            </div>
          ) : null}
          <p className="daily-brief-footnote">
            {brief.source === "llm"
              ? t("dailyBrief.sourceLlm")
              : t("dailyBrief.sourceRule")}
            {" · "}
            {t("dailyBrief.updatedAt", {
              time: formatUpdatedTime(brief.updatedAt)
            })}
          </p>
        </footer>
      </>
    );
  };

  return (
    <div className="daily-brief-page">
      <header className="daily-brief-header">
        <div className="daily-brief-title">
          <span className="daily-brief-title-icon" aria-hidden="true">
            <CalendarCheck size={18} strokeWidth={1.8} />
          </span>
          <div>
            <h2>{t("dailyBrief.title")}</h2>
            {scheduleText ? <p>{scheduleText}</p> : null}
          </div>
        </div>
        <div className="daily-brief-header-actions">
          <div className="daily-brief-date-nav">
            <div className="daily-brief-quick-dates">
              <button
                type="button"
                className={`daily-brief-btn daily-brief-quick-btn${activeDate === todayKey ? " is-active" : ""}`}
                onClick={() => setSelectedDate(todayKey)}
              >
                {t("dailyBrief.today")}
              </button>
              <button
                type="button"
                className={`daily-brief-btn daily-brief-quick-btn${activeDate === yesterdayKey ? " is-active" : ""}`}
                onClick={() => setSelectedDate(yesterdayKey)}
              >
                {t("dailyBrief.yesterday")}
              </button>
            </div>
            <div className="daily-brief-date-picker">
              <button
                type="button"
                className="daily-brief-step-btn"
                onClick={() => setSelectedDate(shiftDateKey(activeDate, -1))}
                aria-label={t("dailyBrief.prevDay")}
                title={t("dailyBrief.prevDay")}
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>
              <input
                type="date"
                className="daily-brief-date-input"
                value={activeDate}
                max={todayKey}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value && value <= todayKey) setSelectedDate(value);
                }}
                aria-label={t("dailyBrief.pickDate")}
              />
              <button
                type="button"
                className="daily-brief-step-btn"
                onClick={() => setSelectedDate(shiftDateKey(activeDate, 1))}
                disabled={activeDate >= todayKey}
                aria-label={t("dailyBrief.nextDay")}
                title={t("dailyBrief.nextDay")}
              >
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
          <button
            type="button"
            className="daily-brief-btn"
            onClick={() => void generate(activeDate, true)}
            disabled={isRunning}
          >
            {isRunning ? (
              <Loader2 size={14} className="spin" aria-hidden="true" />
            ) : (
              <RefreshCw size={14} aria-hidden="true" />
            )}
            {headerActionLabel}
          </button>
          <button
            type="button"
            className={`daily-brief-btn${settingsOpen ? " is-active" : ""}`}
            onClick={() => setSettingsOpen((open) => !open)}
            aria-expanded={settingsOpen}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            {t("dailyBrief.settings")}
          </button>
        </div>
      </header>

      {settingsOpen ? (
        <div className="daily-brief-settings">
          {!configLoaded ? (
            <p className="daily-brief-provider">{t("dailyBrief.loading")}</p>
          ) : !config ? (
            <p className="daily-brief-provider">
              {t("dailyBrief.settingsUnavailable")}
            </p>
          ) : (
            <>
              <label className="daily-brief-setting">
                <span>{t("dailyBrief.enabledLabel")}</span>
                <span className="butler-settings-switch">
                  <input
                    type="checkbox"
                    checked={config.enabled}
                    onChange={(event) =>
                      void updateConfig({ enabled: event.target.checked })
                    }
                  />
                  <span aria-hidden="true" />
                </span>
              </label>
              <label
                className={`daily-brief-setting${!config.enabled ? " is-disabled" : ""}`}
              >
                <span>{t("dailyBrief.scopeLabel")}</span>
                <select
                  value={config.scope}
                  disabled={!config.enabled}
                  onChange={(event) =>
                    void updateConfig({
                      scope:
                        event.target.value === "today" ? "today" : "yesterday"
                    })
                  }
                >
                  <option value="yesterday">
                    {t("dailyBrief.scopeYesterday")}
                  </option>
                  <option value="today">{t("dailyBrief.scopeToday")}</option>
                </select>
              </label>
              <label
                className={`daily-brief-setting${!config.enabled ? " is-disabled" : ""}`}
              >
                <span>{t("dailyBrief.timeLabel")}</span>
                <input
                  type="time"
                  value={config.timeLocal}
                  disabled={!config.enabled}
                  onChange={(event) => {
                    if (event.target.value) {
                      void updateConfig({ timeLocal: event.target.value });
                    }
                  }}
                />
              </label>
              <label
                className={`daily-brief-setting${!config.enabled ? " is-disabled" : ""}`}
              >
                <span>{t("dailyBrief.notifyLabel")}</span>
                <span className="butler-settings-switch">
                  <input
                    type="checkbox"
                    checked={config.notify}
                    disabled={!config.enabled}
                    onChange={(event) =>
                      void updateConfig({ notify: event.target.checked })
                    }
                  />
                  <span aria-hidden="true" />
                </span>
              </label>
              <p
                className={`daily-brief-provider ${configState.availability.hasAvailableProvider ? "is-ready" : "is-missing"}`}
              >
                <span>
                  {configState.availability.hasAvailableProvider
                    ? t("dailyBrief.providerReady", {
                        provider:
                          configState.availability.resolvedProviderName ?? "",
                        model: configState.availability.resolvedModel ?? ""
                      })
                    : t("dailyBrief.providerMissing")}
                </span>
                {onOpenDigestSettings ? (
                  <button
                    type="button"
                    className="daily-brief-inline-link"
                    onClick={onOpenDigestSettings}
                  >
                    {configState.availability.hasAvailableProvider
                      ? t("dailyBrief.changeProvider")
                      : t("dailyBrief.configureProvider")}
                  </button>
                ) : null}
              </p>
            </>
          )}
        </div>
      ) : null}

      {actionError ? (
        <p className="daily-brief-error" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{actionError}</span>
        </p>
      ) : null}

      <div className="daily-brief-body">
        <nav
          className="daily-brief-dates"
          aria-label={t("dailyBrief.history")}
        >
          {dateEntries.map((entry) => {
            const entryBrief = entry.brief;
            const entryRunning =
              pendingDates.has(entry.localDate) ||
              entryBrief?.status === "running";
            const followUpCount =
              entryBrief?.items.filter((item) => item.kind !== "done").length ??
              0;
            const hasBlocked =
              entryBrief?.items.some((item) => item.kind === "blocked") ??
              false;
            const statusClass = entryBrief ? ` is-${entryBrief.status}` : "";
            const subtext = entryRunning
              ? t("dailyBrief.generating")
              : !entryBrief
                ? t("dailyBrief.notGenerated")
                : entryBrief.status === "ready"
                  ? entryBrief.headline
                  : t(`dailyBrief.status.${entryBrief.status}`);

            return (
              <button
                key={entry.localDate}
                type="button"
                className={`daily-brief-date${entry.localDate === activeDate ? " active" : ""}${statusClass}`}
                onClick={() => setSelectedDate(entry.localDate)}
              >
                <span className="daily-brief-date-label">
                  <span>{formatDateLabel(entry.localDate)}</span>
                  {entryRunning ? (
                    <Loader2
                      size={12}
                      className="spin"
                      aria-hidden="true"
                    />
                  ) : followUpCount > 0 ? (
                    <span
                      className={`daily-brief-date-badge${hasBlocked ? " is-blocked" : ""}`}
                      title={t("dailyBrief.followUpCount", {
                        count: followUpCount
                      })}
                      aria-label={t("dailyBrief.followUpCount", {
                        count: followUpCount
                      })}
                    >
                      {followUpCount}
                    </span>
                  ) : null}
                </span>
                <small>{subtext}</small>
              </button>
            );
          })}
          {loaded && dateEntries.length === 0 ? (
            <p className="daily-brief-dates-empty">
              {t("dailyBrief.historyEmpty")}
            </p>
          ) : null}
        </nav>
        <main className="daily-brief-detail">
          <header className="daily-brief-masthead">
            <div className="daily-brief-detail-top">
              <div className="daily-brief-detail-eyebrow-row">
                <span className="daily-brief-eyebrow">
                  {t("dailyBrief.eyebrow")}
                </span>
                {canCopy && brief ? (
                  <span className="daily-brief-source-tag">
                    {brief.source === "llm"
                      ? t("dailyBrief.sourceLlm")
                      : t("dailyBrief.sourceRule")}
                  </span>
                ) : null}
              </div>
              {canCopy ? (
                <div className="daily-brief-copy-group">
                  <button
                    type="button"
                    className={`daily-brief-copy-btn is-primary${copiedFormat === "text" ? " is-copied" : ""}`}
                    onClick={() => void handleCopyPlainText()}
                  >
                    {copiedFormat === "text" ? (
                      <Check size={13} aria-hidden="true" />
                    ) : (
                      <FileText size={13} aria-hidden="true" />
                    )}
                    <span>
                      {copiedFormat === "text"
                        ? t("dailyBrief.copied")
                        : t("dailyBrief.copyText")}
                    </span>
                  </button>
                  <button
                    type="button"
                    className={`daily-brief-copy-btn${copiedFormat === "markdown" ? " is-copied" : ""}`}
                    onClick={() => void handleCopyMarkdown()}
                  >
                    {copiedFormat === "markdown" ? (
                      <Check size={13} aria-hidden="true" />
                    ) : (
                      <Copy size={13} aria-hidden="true" />
                    )}
                    <span>
                      {copiedFormat === "markdown"
                        ? t("dailyBrief.copied")
                        : t("dailyBrief.copyMarkdown")}
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
            <div className="daily-brief-detail-date">
              <span className="daily-brief-detail-date-main">
                {formatDateLabel(activeDate)}
              </span>
              <span className="daily-brief-detail-date-iso">{activeDate}</span>
            </div>
          </header>
          {renderDetail()}
        </main>
      </div>
    </div>
  );
}
