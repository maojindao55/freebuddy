import {
  AlertTriangle,
  ArrowRight,
  CalendarCheck,
  ChevronRight,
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

const LIST_LIMIT = 60;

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
  onOpenConversation
}: {
  request?: { key: number; date?: string };
  onOpenConversation: (conversationId: string, messageId?: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const [briefs, setBriefs] = useState<DailyWorkBrief[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selectedDate, setSelectedDate] = useState<string | null>(
    request?.date ?? null
  );
  const [configState, setConfigState] =
    useState<DailyWorkBriefConfigState | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pendingDates, setPendingDates] = useState<Set<string>>(new Set());
  const [actionError, setActionError] = useState("");
  const [todayKey, setTodayKey] = useState(() => localDateKey(new Date()));
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
      return;
    }
    void reload();
    void cliClient
      .getDailyWorkBriefConfig()
      .then((state) => {
        if (state && mountedRef.current) setConfigState(state);
      })
      .catch(() => {});
    return cliClient.onDailyWorkBriefChanged(() => {
      void reload();
    });
  }, [reload]);

  useEffect(() => {
    if (request?.date) setSelectedDate(request.date);
  }, [request?.key, request?.date]);

  const activeDate = selectedDate ?? yesterdayKey;
  const brief = briefs.find((entry) => entry.localDate === activeDate) ?? null;
  const isRunning =
    pendingDates.has(activeDate) || brief?.status === "running";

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

  const formatTokens = (value: number) =>
    new Intl.NumberFormat(i18n.language, {
      notation: "compact",
      maximumFractionDigits: 1
    }).format(value);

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
    try {
      const next = await cliClient.setDailyWorkBriefConfig(patch);
      if (next && mountedRef.current) setConfigState(next);
    } catch {
      // Ignore host-only setting update errors in restricted sessions.
    }
  };

  const openItem = async (item: DailyWorkBriefItem) => {
    if (!item.conversationId && !item.topicId) return;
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
    } catch {
      // Fall through to the stored reference.
    }
    if (item.conversationId) {
      onOpenConversation(item.conversationId, item.startMessageId);
    }
  };

  const doneItems = useMemo(
    () => brief?.items.filter((item) => item.kind === "done") ?? [],
    [brief]
  );
  const followUpItems = useMemo(
    () => brief?.items.filter((item) => item.kind !== "done") ?? [],
    [brief]
  );

  const config = configState?.config;
  const scheduleText = !config
    ? ""
    : !config.enabled
      ? t("dailyBrief.scheduleOff")
      : config.scope === "today"
        ? t("dailyBrief.scheduleToday", { time: config.timeLocal })
        : t("dailyBrief.scheduleYesterday", { time: config.timeLocal });

  const renderItem = (item: DailyWorkBriefItem) => {
    const canJump = Boolean(item.conversationId || item.topicId);
    const meta = [
      item.conversationTitle,
      item.agentName,
      item.files.length > 0
        ? t("dailyBrief.fileCount", { count: item.files.length })
        : ""
    ].filter(Boolean);
    return (
      <li key={item.id}>
        <button
          type="button"
          className="daily-brief-entry"
          onClick={() => void openItem(item)}
          disabled={!canJump}
          title={
            canJump
              ? t("dailyBrief.openItem")
              : undefined
          }
        >
          <span className={`daily-brief-kind daily-brief-kind-${item.kind}`}>
            {t(`dailyBrief.kind.${item.kind}`)}
          </span>
          <span className="daily-brief-entry-body">
            <strong>{item.title}</strong>
            {item.detail ? <span>{item.detail}</span> : null}
            {item.next ? (
              <span className="daily-brief-entry-next">
                <ArrowRight size={12} aria-hidden="true" />
                {t("dailyBrief.nextStep", { next: item.next })}
              </span>
            ) : null}
            {meta.length > 0 ? (
              <small
                className="daily-brief-entry-meta"
                title={item.files.length > 0 ? item.files.join("\n") : undefined}
              >
                {meta.join(" · ")}
              </small>
            ) : null}
          </span>
          {canJump ? (
            <ChevronRight
              size={16}
              className="daily-brief-entry-go"
              aria-hidden="true"
            />
          ) : null}
        </button>
      </li>
    );
  };

  const renderDetail = () => {
    if (!brief || brief.status === "idle") {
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
              <button
                type="button"
                className="daily-brief-btn primary"
                onClick={() => void generate(activeDate, false)}
              >
                {t("dailyBrief.generate")}
              </button>
            </>
          )}
        </div>
      );
    }

    const metrics = brief.metrics;
    return (
      <>
        <div className="daily-brief-hero">
          <h3>{brief.headline || formatDateLabel(brief.localDate)}</h3>
          {brief.summary ? <p>{brief.summary}</p> : null}
        </div>

        {brief.status !== "empty" && metrics ? (
          <div className="daily-brief-metrics">
            <span>
              <strong>{metrics.conversationCount}</strong>
              {t("dailyBrief.metricConversations")}
            </span>
            <span>
              <strong>{metrics.requestCount}</strong>
              {t("dailyBrief.metricRequests")}
            </span>
            <span>
              <strong>{metrics.fileCount}</strong>
              {t("dailyBrief.metricFiles")}
            </span>
            {metrics.inputTokens > 0 || metrics.outputTokens > 0 ? (
              <span title={t("dailyBrief.metricTokensHint")}>
                {t("dailyBrief.metricTokens", {
                  input: formatTokens(metrics.inputTokens),
                  output: formatTokens(metrics.outputTokens)
                })}
              </span>
            ) : null}
            {metrics.agents.length > 0 ? (
              <span className="daily-brief-metrics-agents">
                {metrics.agents
                  .map((agent) => `${agent.name} ${agent.requestCount}`)
                  .join(" · ")}
              </span>
            ) : null}
          </div>
        ) : null}

        {brief.warning ? (
          <p className="daily-brief-warning" role="status">
            <AlertTriangle size={14} aria-hidden="true" />
            {brief.warning === "no_provider"
              ? t("dailyBrief.warningNoProvider")
              : t("dailyBrief.warningLlmFailed", {
                  detail: brief.warningDetail ?? ""
                })}
          </p>
        ) : null}

        {brief.status === "error" && brief.error ? (
          <p className="daily-brief-error" role="alert">
            {brief.error}
          </p>
        ) : null}

        {brief.status === "empty" ? (
          <p className="daily-brief-placeholder-text">
            {t("dailyBrief.emptyDay")}
          </p>
        ) : null}

        {followUpItems.length > 0 ? (
          <section className="daily-brief-section">
            <h4>
              {t("dailyBrief.followUpSection")}
              <span>{followUpItems.length}</span>
            </h4>
            <ul>{followUpItems.map(renderItem)}</ul>
          </section>
        ) : null}

        {doneItems.length > 0 ? (
          <section className="daily-brief-section">
            <h4>
              {t("dailyBrief.doneSection")}
              <span>{doneItems.length}</span>
            </h4>
            <ul>{doneItems.map(renderItem)}</ul>
          </section>
        ) : null}

        <p className="daily-brief-footnote">
          {brief.source === "llm"
            ? t("dailyBrief.sourceLlm")
            : t("dailyBrief.sourceRule")}
          {" · "}
          {t("dailyBrief.updatedAt", {
            time: new Date(brief.updatedAt).toLocaleString(i18n.language, {
              month: "numeric",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit"
            })
          })}
        </p>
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
            className="daily-brief-btn"
            onClick={() => void generate(activeDate, true)}
            disabled={isRunning}
          >
            {isRunning ? (
              <Loader2 size={14} className="spin" aria-hidden="true" />
            ) : (
              <RefreshCw size={14} aria-hidden="true" />
            )}
            {brief && brief.status !== "idle"
              ? t("dailyBrief.regenerate")
              : t("dailyBrief.generate")}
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

      {settingsOpen && config ? (
        <div className="daily-brief-settings">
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
          <label className="daily-brief-setting">
            <span>{t("dailyBrief.scopeLabel")}</span>
            <select
              value={config.scope}
              onChange={(event) =>
                void updateConfig({
                  scope: event.target.value === "today" ? "today" : "yesterday"
                })
              }
            >
              <option value="yesterday">{t("dailyBrief.scopeYesterday")}</option>
              <option value="today">{t("dailyBrief.scopeToday")}</option>
            </select>
          </label>
          <label className="daily-brief-setting">
            <span>{t("dailyBrief.timeLabel")}</span>
            <input
              type="time"
              value={config.timeLocal}
              onChange={(event) => {
                if (event.target.value) {
                  void updateConfig({ timeLocal: event.target.value });
                }
              }}
            />
          </label>
          <label className="daily-brief-setting">
            <span>{t("dailyBrief.notifyLabel")}</span>
            <span className="butler-settings-switch">
              <input
                type="checkbox"
                checked={config.notify}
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
            {configState.availability.hasAvailableProvider
              ? t("dailyBrief.providerReady", {
                  provider: configState.availability.resolvedProviderName ?? "",
                  model: configState.availability.resolvedModel ?? ""
                })
              : t("dailyBrief.providerMissing")}
          </p>
        </div>
      ) : null}

      {actionError ? (
        <p className="daily-brief-error" role="alert">
          {actionError}
        </p>
      ) : null}

      <div className="daily-brief-body">
        <nav className="daily-brief-dates" aria-label={t("dailyBrief.history")}>
          {!briefs.some((entry) => entry.localDate === activeDate) ? (
            <button type="button" className="daily-brief-date active">
              <span className="daily-brief-date-label">
                {formatDateLabel(activeDate)}
              </span>
              <small>
                {isRunning
                  ? t("dailyBrief.generating")
                  : t("dailyBrief.notGenerated")}
              </small>
            </button>
          ) : null}
          {briefs.map((entry) => (
            <button
              key={entry.localDate}
              type="button"
              className={`daily-brief-date${entry.localDate === activeDate ? " active" : ""} is-${entry.status}`}
              onClick={() => setSelectedDate(entry.localDate)}
            >
              <span className="daily-brief-date-label">
                {formatDateLabel(entry.localDate)}
                {entry.items.some((item) => item.kind !== "done") ? (
                  <span className="daily-brief-date-dot" aria-hidden="true" />
                ) : null}
              </span>
              <small>
                {entry.status === "ready"
                  ? entry.headline
                  : t(`dailyBrief.status.${entry.status}`)}
              </small>
            </button>
          ))}
          {loaded && briefs.length === 0 ? (
            <p className="daily-brief-dates-empty">{t("dailyBrief.historyEmpty")}</p>
          ) : null}
        </nav>
        <main className="daily-brief-detail">
          <div className="daily-brief-detail-date">
            {formatDateLabel(activeDate)}
            <span>{activeDate}</span>
          </div>
          {renderDetail()}
        </main>
      </div>
    </div>
  );
}
