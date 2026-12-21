import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "antd";
import { CalendarDays, Clock3, ImagePlus, ListTree, ShieldCheck, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  ConversationMessage, ConversationShareSummary, DailyWorkBrief
} from "@/services/cli/types";
import { cliClient } from "@/services/cli/client";
import { useConversationStore } from "@/store/conversationStore";
import {
  errorKey, imCall, useIM, type BriefShare, type MomentKind, type SessionShare
} from "@/store/imStore";
import { formatDuration } from "@/utils/duration";
import { redactIM, shareableTurn } from "@/utils/imShare";
import { AgentIdentityChip, formatCompactTokens, formatShortDate } from "./agentMeta";
import { BriefCard } from "./BriefCard";
import { compressPhoto } from "./Media";
import { SessionCard } from "./SessionCard";

interface Result {
  message: ConversationMessage;
  elapsed?: number;
}

const EDITOR_MODES: { id: MomentKind; labelKey: string }[] = [
  { id: "session", labelKey: "im.feed.modeSession" },
  { id: "brief", labelKey: "im.feed.modeBrief" }
];

export function MomentEditor({
  result,
  briefPresetDate,
  sessionConversationId,
  initialMode,
  close,
  posted
}: {
  result?: Result;
  briefPresetDate?: string;
  sessionConversationId?: string;
  initialMode?: MomentKind;
  close(): void;
  posted(): void;
}) {
  const { t } = useTranslation();
  const { uid, mutedUntil, serverTime } = useIM();
  const turn = result?.message;
  const conversations = useConversationStore(s => s.conversations);
  const source = turn ? conversations.find(c => c.id === turn.conversationId) : undefined;
  const recentConversations = useMemo(
    () => conversations.filter(c => !c.archived && c.kind !== "game").slice(0, 15),
    [conversations]
  );

  const [mode, setMode] = useState<MomentKind>(() =>
    result ? "session" : briefPresetDate ? "brief" : initialMode ?? "session"
  );
  const [text, setText] = useState(() =>
    turn ? (shareableTurn(turn)?.text ?? "").split(/\n\s*\n/)[0].slice(0, 360) : ""
  );
  const [agent, setAgent] = useState(() => redactIM(turn?.agentName || source?.agentName || "").slice(0, 40));
  const elapsed = result?.elapsed ?? (turn && Date.parse(turn.updatedAt) - Date.parse(turn.createdAt));
  const [duration, setDuration] = useState(elapsed && elapsed > 0 && elapsed <= 31536000000 ? Math.ceil(elapsed / 1000) : 0);
  const [image, setImage] = useState("");

  // Session share state (real local conversation data)
  const [selectedConvId, setSelectedConvId] = useState(() => sessionConversationId ?? turn?.conversationId ?? "");
  const [sessionSummary, setSessionSummary] = useState<ConversationShareSummary | null>(null);
  const [loadingSession, setLoadingSession] = useState(false);
  const [sessionTitle, setSessionTitle] = useState("");
  const [selectedTopicIds, setSelectedTopicIds] = useState<string[]>([]);
  const [showSessionSeconds, setShowSessionSeconds] = useState(true);
  const [showSessionTokens, setShowSessionTokens] = useState(true);
  const [showSessionFiles, setShowSessionFiles] = useState(true);

  // Daily brief share state (real local DailyWorkBrief data)
  const [readyBriefs, setReadyBriefs] = useState<DailyWorkBrief[]>([]);
  const [briefsLoaded, setBriefsLoaded] = useState(false);
  const [selectedBriefDate, setSelectedBriefDate] = useState(briefPresetDate ?? "");
  const [selectedBrief, setSelectedBrief] = useState<DailyWorkBrief | null>(null);
  const [loadingBrief, setLoadingBrief] = useState(false);
  const [briefHeadline, setBriefHeadline] = useState("");
  const [briefSummary, setBriefSummary] = useState("");
  const [selectedBriefItemIds, setSelectedBriefItemIds] = useState<string[]>([]);
  const [showBriefTokens, setShowBriefTokens] = useState(true);
  const [showBriefFiles, setShowBriefFiles] = useState(true);
  const [showBriefAgents, setShowBriefAgents] = useState(true);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [review, setReview] = useState(false);
  const touched = useRef(false);
  const nonce = useRef("");
  const file = useRef<HTMLInputElement>(null);

  const applyBrief = (brief: DailyWorkBrief | null) => {
    setSelectedBrief(brief);
    if (!brief) {
      setBriefHeadline("");
      setBriefSummary("");
      setSelectedBriefItemIds([]);
      return;
    }
    setSelectedBriefDate(brief.localDate);
    setBriefHeadline(redactIM(brief.headline).replace(/[\r\n\t]+/g, " ").trim().slice(0, 120));
    setBriefSummary(redactIM(brief.summary).replace(/\s+/g, " ").trim().slice(0, 300));
    setSelectedBriefItemIds(brief.items.slice(0, 15).map(it => it.id));
  };

  const loadSession = async (convId: string) => {
    setSelectedConvId(convId);
    if (!convId) {
      setSessionSummary(null);
      setSessionTitle("");
      setSelectedTopicIds([]);
      return;
    }
    setLoadingSession(true);
    setError("");
    try {
      const next = await cliClient.getConversationShareSummary(convId);
      if (next) {
        setSessionSummary(next);
        setSessionTitle(redactIM(next.title).replace(/[\r\n\t]+/g, " ").trim().slice(0, 120));
        setSelectedTopicIds(next.topics.map(tp => tp.id));
      } else {
        setSessionSummary(null);
        setError("im.session.unavailable");
      }
    } catch {
      setSessionSummary(null);
      setError("im.session.unavailable");
    } finally {
      setLoadingSession(false);
    }
  };

  const loadBrief = async (date: string) => {
    setSelectedBriefDate(date);
    if (!date) {
      applyBrief(null);
      return;
    }
    const cached = readyBriefs.find(b => b.localDate === date);
    if (cached) {
      applyBrief(cached);
      return;
    }
    setLoadingBrief(true);
    setError("");
    try {
      const next = await cliClient.getDailyWorkBrief(date);
      if (next && next.status === "ready" && next.items.length > 0) {
        applyBrief(next);
      } else {
        applyBrief(null);
        setError("im.brief.unavailable");
      }
    } catch {
      applyBrief(null);
      setError("im.brief.unavailable");
    } finally {
      setLoadingBrief(false);
    }
  };

  useEffect(() => {
    const initialConv = sessionConversationId ?? turn?.conversationId ?? "";
    if (!initialConv) return;
    let active = true;
    setLoadingSession(true);
    void cliClient.getConversationShareSummary(initialConv).then(next => {
      if (!active) return;
      if (next) {
        setSessionSummary(next);
        setSessionTitle(redactIM(next.title).replace(/[\r\n\t]+/g, " ").trim().slice(0, 120));
        setSelectedTopicIds(next.topics.map(tp => tp.id));
      } else {
        setError("im.session.unavailable");
      }
    }).catch(() => {
      if (active) setError("im.session.unavailable");
    }).finally(() => {
      if (active) setLoadingSession(false);
    });
    return () => { active = false; };
  }, [sessionConversationId, turn?.conversationId]);

  useEffect(() => {
    if (mode !== "brief" && !briefPresetDate) return;
    let active = true;
    setLoadingBrief(true);
    void Promise.all([
      cliClient.listDailyWorkBriefs(14).catch(() => []),
      briefPresetDate ? cliClient.getDailyWorkBrief(briefPresetDate).catch(() => null) : Promise.resolve(null)
    ]).then(([list, preset]) => {
      if (!active) return;
      const ready = (list ?? []).filter(b => b.status === "ready" && b.items.length > 0);
      setReadyBriefs(ready);
      setBriefsLoaded(true);
      if (briefPresetDate) {
        if (preset && preset.status === "ready" && preset.items.length > 0) {
          applyBrief(preset);
        } else {
          const fromList = ready.find(b => b.localDate === briefPresetDate);
          if (fromList) applyBrief(fromList);
          else setError("im.brief.unavailable");
        }
      } else if (!selectedBrief && ready.length > 0) {
        applyBrief(ready[0]);
      }
    }).finally(() => {
      if (active) setLoadingBrief(false);
    });
    return () => { active = false; };
  }, [mode, briefPresetDate]);

  useEffect(() => {
    if (!turn) return;
    let active = true;
    void cliClient.getConversationDigest(turn.conversationId).then(digest => {
      const topic = digest?.topics.find(item => item.endMessageId === turn.id && item.source === "llm");
      const line = topic?.summary || (digest?.lastMessageId === turn.id && digest.source === "llm" && digest.overallSummary);
      if (line && active && !touched.current) setText(redactIM(line).slice(0, 2000));
    }).catch(() => {});
    return () => { active = false; };
  }, [turn?.id, turn?.conversationId]);

  const toggleTopic = (id: string) => {
    setSelectedTopicIds(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]);
  };
  const toggleBriefItem = (id: string) => {
    setSelectedBriefItemIds(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]);
  };

  const selectedTopics = sessionSummary
    ? sessionSummary.topics
        .filter(tp => selectedTopicIds.includes(tp.id))
        .map(tp => ({
          title: redactIM(tp.title).replace(/[\r\n\t]+/g, " ").trim().slice(0, 120),
          status: tp.status,
          ...(tp.turns > 0 ? { turns: tp.turns } : {})
        }))
        .filter(tp => tp.title.length > 0)
    : [];
  const cleanedSessionTitle = sessionTitle.replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
  const selectedConv = selectedConvId ? conversations.find(c => c.id === selectedConvId) : undefined;
  const activeSession: SessionShare | undefined =
    mode === "session" && sessionSummary && cleanedSessionTitle && selectedTopics.length > 0
      ? {
          title: cleanedSessionTitle,
          ...(sessionSummary.agentName ? { agent: sessionSummary.agentName } : {}),
          ...(sessionSummary.adapter ? { adapter: sessionSummary.adapter } : {}),
          ...(sessionSummary.model ? { model: sessionSummary.model } : {}),
          ...(showSessionSeconds && sessionSummary.seconds > 0 ? { seconds: sessionSummary.seconds } : {}),
          ...(showSessionTokens && sessionSummary.tokens > 0 ? { tokens: sessionSummary.tokens } : {}),
          ...(sessionSummary.turns > 0 ? { turns: sessionSummary.turns } : {}),
          ...(showSessionFiles && sessionSummary.files > 0 ? { files: sessionSummary.files } : {}),
          source: sessionSummary.source,
          topics: selectedTopics
        }
      : undefined;

  const chosenBriefItems = selectedBrief
    ? selectedBrief.items
        .filter(it => selectedBriefItemIds.includes(it.id))
        .slice(0, 15)
        .map(it => ({
          kind: it.kind,
          title: redactIM(it.title).replace(/[\r\n\t]+/g, " ").trim().slice(0, 120),
          ...(it.agentName ? { agent: redactIM(it.agentName).replace(/[\r\n\t]+/g, " ").trim().slice(0, 40) } : {})
        }))
        .filter(it => it.title.length > 0)
    : [];
  const cleanedBriefHeadline = briefHeadline.replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);
  const cleanedBriefSummary = briefSummary.replace(/\s+/g, " ").trim().slice(0, 300);
  const briefTotalTokens = selectedBrief
    ? selectedBrief.metrics.inputTokens + selectedBrief.metrics.outputTokens
    : 0;
  const briefAgents = selectedBrief && showBriefAgents
    ? selectedBrief.metrics.agents
        .map(a => {
          const name = redactIM(a.name).replace(/[\r\n\t]+/g, " ").trim().slice(0, 40);
          const matchAdapter = conversations.find(c => c.agentName === a.name)?.adapter;
          return name && a.requestCount > 0
            ? { name, ...(matchAdapter ? { adapter: matchAdapter } : {}), runs: a.requestCount }
            : null;
        })
        .filter((a): a is NonNullable<typeof a> => Boolean(a))
        .slice(0, 6)
    : [];
  const activeBrief: BriefShare | undefined =
    mode === "brief" && selectedBrief && cleanedBriefHeadline && chosenBriefItems.length > 0
      ? {
          date: selectedBrief.localDate,
          headline: cleanedBriefHeadline,
          ...(cleanedBriefSummary ? { summary: cleanedBriefSummary } : {}),
          source: selectedBrief.source,
          ...(selectedBrief.metrics.requestCount > 0 ? { runs: selectedBrief.metrics.requestCount } : {}),
          ...(selectedBrief.metrics.conversationCount > 0 ? { conversations: selectedBrief.metrics.conversationCount } : {}),
          ...(showBriefFiles && selectedBrief.metrics.fileCount > 0 ? { files: selectedBrief.metrics.fileCount } : {}),
          ...(showBriefTokens && briefTotalTokens > 0 ? { tokens: briefTotalTokens } : {}),
          ...(briefAgents.length > 0 ? { agents: briefAgents } : {}),
          items: chosenBriefItems
        }
      : undefined;

  const attach = async (photo: File) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try { setImage(await compressPhoto(photo)); } catch { setError("im.badImage"); }
    finally { setBusy(false); }
  };
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const kind: MomentKind | "" = activeBrief ? "brief" : activeSession ? "session" : "";
      const hasCard = Boolean(activeSession || activeBrief);
      await imCall(uid, "momentPublish", {
        nonce: nonce.current,
        text: text.trim(),
        agent: hasCard ? "" : agent.trim(),
        seconds: hasCard ? 0 : duration,
        image,
        kind,
        ...(activeSession ? { session: activeSession } : {}),
        ...(activeBrief ? { brief: activeBrief } : {})
      });
      posted();
    } catch (err) { setError(errorKey(err)); setBusy(false); }
  };
  const muted = mutedUntil > serverTime;
  const titleKey = review
    ? "im.social.review"
    : result
      ? "im.social.result"
      : mode === "brief"
        ? "im.feed.modeBrief"
        : "im.feed.modeSession";
  const hasContent = Boolean(text.trim() || image || activeSession || activeBrief);

  return <Modal open width={580} title={t(titleKey)} footer={null} closable={!busy} onCancel={busy ? undefined : close}>
    <div className="im-dialog im-moment-editor">
      {!result && !review && (
        <div className="im-editor-modes" role="tablist">
          {EDITOR_MODES.map(m => (
            <button
              key={m.id}
              type="button"
              role="tab"
              aria-selected={mode === m.id}
              aria-pressed={mode === m.id}
              onClick={() => { setMode(m.id); setError(""); }}
            >
              {t(m.labelKey)}
            </button>
          ))}
        </div>
      )}
      <small>{t(mode === "brief" ? "im.brief.privacy" : "im.social.visibility")}</small>
      {review ? <>
        {text.trim() && <div className="im-text">{text.trim()}</div>}
        {!activeSession && !activeBrief && (agent.trim() || duration > 0) && (
          <strong>{[agent.trim(), duration ? formatDuration(duration * 1000) : ""].filter(Boolean).join(" · ")}</strong>
        )}
        {activeSession && <SessionCard session={activeSession} preview />}
        {activeBrief && <BriefCard brief={activeBrief} preview />}
      </> : <>
        {turn && <small>{t("im.social.draftHint")}</small>}
        <textarea autoFocus rows={3} maxLength={2000} aria-label={t(titleKey)} value={text}
          placeholder={t(mode === "brief" ? "im.brief.notePlaceholder" : "im.social.placeholder")}
          onChange={e => { touched.current = true; setText(e.target.value); }}
          onPaste={e => {
            const photo = e.clipboardData.files[0];
            if (photo?.type.startsWith("image/")) { e.preventDefault(); void attach(photo); }
          }} />

        {mode === "session" && (
          <>
            {!result && !sessionSummary && (
              <div className="im-session-picker">
                <label htmlFor="im-session-select">
                  <ListTree size={13} aria-hidden="true" />
                  <span>{t("im.session.pickConversation")}</span>
                </label>
                <select
                  id="im-session-select"
                  value={selectedConvId}
                  disabled={loadingSession}
                  onChange={e => void loadSession(e.target.value)}
                >
                  <option value="">{t("im.session.pickPlaceholder")}</option>
                  {recentConversations.map(conv => (
                    <option key={conv.id} value={conv.id}>
                      {conv.title} · {conv.agentName}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {loadingSession && <small>{t("account.loading")}</small>}

            {sessionSummary && (
              <div className="im-session-editor">
                <div className="im-session-editor-head">
                  <AgentIdentityChip
                    agent={sessionSummary.agentName}
                    adapter={sessionSummary.adapter}
                    model={sessionSummary.model}
                    agentId={selectedConv?.agentId}
                  />
                  <span className="im-session-source-badge">
                    <ShieldCheck size={12} aria-hidden="true" />
                    {t("im.session.verified")}
                    {" · "}
                    {t(sessionSummary.source === "llm" ? "im.session.sourceLlm" : "im.session.sourceRule")}
                  </span>
                  <button
                    type="button"
                    className="im-session-detach"
                    onClick={() => void loadSession("")}
                    title={t("im.session.detach")}
                    aria-label={t("im.session.detach")}
                  >
                    <X size={13} aria-hidden="true" />
                    <span>{t("im.session.detach")}</span>
                  </button>
                </div>

                {sessionSummary.topics.length === 0 ? (
                  <small>{t("im.session.emptyTopics")}</small>
                ) : (
                  <>
                    <label className="im-session-field">
                      <span>{t("im.session.titleLabel")}</span>
                      <input
                        type="text"
                        maxLength={120}
                        value={sessionTitle}
                        onChange={e => setSessionTitle(e.target.value)}
                      />
                    </label>

                    <div className="im-session-meta-line">
                      {sessionSummary.seconds > 0 && (
                        <span className="im-session-meta-item">
                          <Clock3 size={11} aria-hidden="true" />
                          {formatDuration(sessionSummary.seconds * 1000)}
                        </span>
                      )}
                      {sessionSummary.tokens > 0 && (
                        <span className="im-session-meta-item">
                          <span className="im-session-dot-sep" aria-hidden="true">·</span>
                          {formatCompactTokens(sessionSummary.tokens)} {t("im.session.tokens")}
                        </span>
                      )}
                      {sessionSummary.turns > 0 && (
                        <span className="im-session-meta-item">
                          <span className="im-session-dot-sep" aria-hidden="true">·</span>
                          {t("im.session.turns", { count: sessionSummary.turns })}
                        </span>
                      )}
                      {sessionSummary.files > 0 && (
                        <span className="im-session-meta-item">
                          <span className="im-session-dot-sep" aria-hidden="true">·</span>
                          {t("im.session.files", { count: sessionSummary.files })}
                        </span>
                      )}
                    </div>

                    <div className="im-session-topic-select">
                      <div className="im-session-topic-select-head">
                        <span>{t("im.session.topicsLabel")}</span>
                        <small>{t("im.session.topicsCount", { selected: selectedTopicIds.length, total: sessionSummary.topics.length })}</small>
                      </div>
                      <div className="im-session-topic-list">
                        {sessionSummary.topics.map((topic, idx) => (
                          <label key={topic.id} className="im-session-topic-check">
                            <input
                              type="checkbox"
                              checked={selectedTopicIds.includes(topic.id)}
                              onChange={() => toggleTopic(topic.id)}
                            />
                            <span className={`im-session-dot is-${topic.status}`} aria-hidden="true" />
                            <span className="im-session-topic-check-text">
                              {idx + 1}. {topic.title}
                            </span>
                            <small>{t(`im.session.status.${topic.status}`)}</small>
                          </label>
                        ))}
                      </div>
                    </div>

                    {(sessionSummary.seconds > 0 || sessionSummary.tokens > 0 || sessionSummary.files > 0) && (
                      <div className="im-editor-toggles">
                        {sessionSummary.seconds > 0 && (
                          <label>
                            <input type="checkbox" checked={showSessionSeconds} onChange={e => setShowSessionSeconds(e.target.checked)} />
                            {t("im.session.showSeconds")}
                          </label>
                        )}
                        {sessionSummary.tokens > 0 && (
                          <label>
                            <input type="checkbox" checked={showSessionTokens} onChange={e => setShowSessionTokens(e.target.checked)} />
                            {t("im.session.showTokens")}
                          </label>
                        )}
                        {sessionSummary.files > 0 && (
                          <label>
                            <input type="checkbox" checked={showSessionFiles} onChange={e => setShowSessionFiles(e.target.checked)} />
                            {t("im.session.showFiles")}
                          </label>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </>
        )}

        {mode === "brief" && (
          <>
            {readyBriefs.length > 0 && (!selectedBrief || readyBriefs.length > 1) && (
              <div className="im-session-picker">
                <label htmlFor="im-brief-select">
                  <CalendarDays size={13} aria-hidden="true" />
                  <span>{t("im.brief.pickBrief")}</span>
                </label>
                <select
                  id="im-brief-select"
                  value={selectedBriefDate}
                  disabled={loadingBrief}
                  onChange={e => void loadBrief(e.target.value)}
                >
                  <option value="">{t("im.brief.pickPlaceholder")}</option>
                  {readyBriefs.map(b => (
                    <option key={b.localDate} value={b.localDate}>
                      {formatShortDate(b.localDate)} · {b.headline}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {loadingBrief && <small>{t("account.loading")}</small>}

            {briefsLoaded && !loadingBrief && readyBriefs.length === 0 && !selectedBrief && (
              <small className="im-brief-empty">{t("im.brief.emptyLocal")}</small>
            )}

            {selectedBrief && (
              <div className="im-session-editor">
                <div className="im-session-editor-head">
                  <span className="im-brief-date">
                    <CalendarDays size={12} aria-hidden="true" />
                    {formatShortDate(selectedBrief.localDate)}
                  </span>
                  <span className="im-session-source-badge">
                    <ShieldCheck size={12} aria-hidden="true" />
                    {t(selectedBrief.source === "llm" ? "im.session.sourceLlm" : "im.session.sourceRule")}
                  </span>
                  <button
                    type="button"
                    className="im-session-detach"
                    onClick={() => void loadBrief("")}
                    title={t("im.brief.detach")}
                    aria-label={t("im.brief.detach")}
                  >
                    <X size={13} aria-hidden="true" />
                    <span>{t("im.brief.detach")}</span>
                  </button>
                </div>

                <label className="im-session-field">
                  <span>{t("im.brief.headlineLabel")}</span>
                  <input
                    type="text"
                    maxLength={120}
                    value={briefHeadline}
                    onChange={e => setBriefHeadline(e.target.value)}
                  />
                </label>

                <label className="im-session-field">
                  <span>{t("im.brief.summaryLabel")}</span>
                  <input
                    type="text"
                    maxLength={300}
                    value={briefSummary}
                    placeholder={t("im.brief.summaryPlaceholder")}
                    onChange={e => setBriefSummary(e.target.value)}
                  />
                </label>

                <div className="im-session-meta-line">
                  {selectedBrief.metrics.requestCount > 0 && (
                    <span className="im-session-meta-item">
                      {t("im.brief.runs", { count: selectedBrief.metrics.requestCount })}
                    </span>
                  )}
                  {selectedBrief.metrics.conversationCount > 0 && (
                    <span className="im-session-meta-item">
                      <span className="im-session-dot-sep" aria-hidden="true">·</span>
                      {t("im.brief.conversations", { count: selectedBrief.metrics.conversationCount })}
                    </span>
                  )}
                  {selectedBrief.metrics.fileCount > 0 && (
                    <span className="im-session-meta-item">
                      <span className="im-session-dot-sep" aria-hidden="true">·</span>
                      {t("im.brief.files", { count: selectedBrief.metrics.fileCount })}
                    </span>
                  )}
                  {briefTotalTokens > 0 && (
                    <span className="im-session-meta-item">
                      <span className="im-session-dot-sep" aria-hidden="true">·</span>
                      {formatCompactTokens(briefTotalTokens)} {t("im.brief.tokens")}
                    </span>
                  )}
                </div>

                <div className="im-session-topic-select">
                  <div className="im-session-topic-select-head">
                    <span>{t("im.brief.itemsLabel")}</span>
                    <small>{t("im.brief.itemsCount", { selected: selectedBriefItemIds.length, total: selectedBrief.items.length })}</small>
                  </div>
                  <div className="im-session-topic-list">
                    {selectedBrief.items.slice(0, 15).map((item, idx) => (
                      <label key={item.id} className="im-session-topic-check">
                        <input
                          type="checkbox"
                          checked={selectedBriefItemIds.includes(item.id)}
                          onChange={() => toggleBriefItem(item.id)}
                        />
                        <span
                          className={`im-session-dot is-${item.kind === "done" ? "done" : item.kind === "blocked" ? "blocked" : "open"}`}
                          aria-hidden="true"
                        />
                        <span className="im-session-topic-check-text">
                          {idx + 1}. {item.title}
                        </span>
                        <small>{t(`im.brief.status.${item.kind}`)}</small>
                      </label>
                    ))}
                  </div>
                </div>

                {(briefTotalTokens > 0 || selectedBrief.metrics.fileCount > 0 || selectedBrief.metrics.agents.length > 0) && (
                  <div className="im-editor-toggles">
                    {briefTotalTokens > 0 && (
                      <label>
                        <input type="checkbox" checked={showBriefTokens} onChange={e => setShowBriefTokens(e.target.checked)} />
                        {t("im.brief.showTokens")}
                      </label>
                    )}
                    {selectedBrief.metrics.fileCount > 0 && (
                      <label>
                        <input type="checkbox" checked={showBriefFiles} onChange={e => setShowBriefFiles(e.target.checked)} />
                        {t("im.brief.showFiles")}
                      </label>
                    )}
                    {selectedBrief.metrics.agents.length > 0 && (
                      <label>
                        <input type="checkbox" checked={showBriefAgents} onChange={e => setShowBriefAgents(e.target.checked)} />
                        {t("im.brief.showAgents")}
                      </label>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        <div className="im-moment-tools">
          {mode === "session" && !activeSession && (
            <input maxLength={40} type="text" value={agent} aria-label={t("im.activity.agent")}
              placeholder={t("im.social.agentHint")} onChange={e => setAgent(e.target.value)} />
          )}
          {!!duration && !activeSession && !activeBrief && (
            <button title={t("im.social.hideTime")} onClick={() => setDuration(0)}>
              {formatDuration(duration * 1000)}<X size={13} />
            </button>
          )}
          <button disabled={busy} onClick={() => file.current?.click()}><ImagePlus size={17} />{t("im.image")}</button>
          <input hidden type="file" ref={file} accept="image/png,image/jpeg,image/webp" onChange={e => {
            const photo = e.target.files?.[0]; e.target.value = ""; if (photo) void attach(photo);
          }} />
        </div>
      </>}
      {image && <div className="im-moment-image"><img src={image} alt={t("im.image")} />
        {!review && <button aria-label={t("im.social.remove")} onClick={() => setImage("")}><X size={16} /></button>}
      </div>}
      {(error || muted) && <small role="alert">{t(muted ? "im.muted" : error)}</small>}
      <div className="im-actions">
        {review && <button disabled={busy} onClick={() => { setReview(false); setError(""); }}>{t("im.back")}</button>}
        <button className="im-primary" disabled={busy || muted || !hasContent} onClick={() => {
          if (review) void submit();
          else { touched.current = true; nonce.current = crypto.randomUUID(); setReview(true); }
        }}>{t(review ? "im.social.publish" : "im.social.review")}</button>
      </div>
    </div>
  </Modal>;
}
