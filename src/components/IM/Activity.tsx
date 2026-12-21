import { useEffect, useRef, useState } from "react";
import { Modal } from "antd";
import { Activity as Pulse, ChevronRight, Clock3, PencilLine, Plus, Radio } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useConversationStore, type ConversationState } from "@/store/conversationStore";
import { builtinCliMembers } from "@/config/aiMembers";
import { endActivity, errorKey, publishActivity, startAutoStatus, setSharingMode, updateAutoStatus, useIM, type Activity, type SharingMode } from "@/store/imStore";
import { cliClient } from "@/services/cli/client";
import { sanitizeActivityText, shareableActivityTitle } from "@/utils/imShare";
import { Avatar } from "./Avatar";
import { AgentAvatar } from "../CLI/AgentAvatar";
import { inferAgentAdapter } from "./agentMeta";

// Track a single assistant turn. Starting another turn in the same conversation
// must not silently re-enable a previous publication.
function runningTurn(state: ConversationState, id: string) {
  const live = state.live[id];
  if (live && (live.status === "starting" || live.status === "running")) return live.messageId;
  return state.messages[id]?.find(m => m.role === "assistant" &&
    (m.status === "starting" || m.status === "running") && m.id !== live?.messageId)?.id;
}

export function useActivityTracking() {
  const tracked = useIM(s => s.tracked);
  const uid = useIM(s => s.uid);
  const sharing = useIM(s => s.joined && s.momentUnread !== undefined && s.mutedUntil <= s.serverTime ? s.sharing : "off");
  const ownStatus = useIM(s => s.activities.some(a => a.uid === uid));
  const attempted = useRef("");
  const task = useConversationStore(s => {
    if (sharing === "off") return "";
    for (const [id, live] of Object.entries(s.live)) {
      if (live?.status !== "running") continue;
      const c = s.conversations.find(c => c.id === id);
      if (c && (!c.kind || c.kind === "default")) return JSON.stringify([id, live.messageId, c.agentId]);
    }
    return "";
  });
  useEffect(() => {
    if (!task) { attempted.current = ""; return; }
    if (tracked || ownStatus) return;
    const key = uid + sharing + task;
    if (attempted.current === key) return;
    attempted.current = key;
    const [conversationId, messageId, agentId] = JSON.parse(task) as string[];
    // Never reveal a custom agent name or a project-specific label.
    const name = builtinCliMembers.find(m => m.id === agentId)?.name ?? "";
    const conv = useConversationStore.getState().conversations.find(c => c.id === conversationId);
    const title = sharing === "title" ? shareableActivityTitle(conv) : "";
    void startAutoStatus(uid, { conversationId, messageId }, name, () =>
      runningTurn(useConversationStore.getState(), conversationId) === messageId,
      title
    ).catch(() => { /* No retries that could override an explicit withdrawal. */ });
  }, [task, sharing, uid, ownStatus, tracked]);
  const lastTitleAttempt = useRef("");
  const trackedTitle = useConversationStore(s => {
    if (!tracked?.automatic || sharing !== "title" || tracked.titleUnsupported) return "";
    const conv = s.conversations.find(c => c.id === tracked.conversationId);
    return shareableActivityTitle(conv);
  });
  useEffect(() => {
    if (!tracked?.automatic || sharing !== "title" || tracked.titleUnsupported) {
      lastTitleAttempt.current = "";
      return;
    }
    if (trackedTitle === (tracked.text ?? "")) return;
    const attemptKey = `${uid}:${tracked.nonce}:${trackedTitle}`;
    if (lastTitleAttempt.current === attemptKey) return;
    lastTitleAttempt.current = attemptKey;
    void updateAutoStatus(
      uid,
      { conversationId: tracked.conversationId, messageId: tracked.messageId },
      trackedTitle,
      () => runningTurn(useConversationStore.getState(), tracked.conversationId) === tracked.messageId
    ).catch(() => { /* No retry loop if update fails or server is older. */ });
  }, [tracked, sharing, uid, trackedTitle]);
  const running = useConversationStore(s => tracked && runningTurn(s, tracked.conversationId) === tracked.messageId);
  useEffect(() => {
    if (tracked && !running) {
      void endActivity(uid, tracked.nonce).catch(() => {
        // Local renewal already stopped. The server will expire a missed stop.
      });
    }
  }, [tracked, running, uid]);
}

const SHARING_MODE_KEYS: Record<SharingMode, string> = {
  off: "im.social.off",
  status: "im.social.status",
  agent: "im.social.agent",
  title: "im.social.agentTitle"
};

function clipOptionTitle(title: string, max = 24): string {
  const chars = Array.from(title);
  return chars.length > max ? chars.slice(0, max).join("").trimEnd() + "…" : title;
}

export function SharingChoice({ value, change }: { value: SharingMode; change(mode: SharingMode): void }) {
  const { t } = useTranslation();
  return <div className="im-sharing-choice">
    <label>{t("im.social.auto")}
      <select value={value} onChange={e => change(e.target.value as SharingMode)}>
        {(["off", "status", "agent", "title"] as const).map(mode =>
          <option key={mode} value={mode}>{t(SHARING_MODE_KEYS[mode])}</option>)}
      </select>
    </label>
    <small>{t(value === "title" ? "im.social.privacyTitle" : "im.social.privacy")}</small>
  </div>;
}

export function SharingSettings({ close }: { close(): void }) {
  const { t } = useTranslation();
  const { uid, sharing } = useIM();
  const [value, change] = useState(sharing);
  return <Modal open title={t("im.social.settings")} onCancel={close} footer={null} width={430}>
    <div className="im-dialog">
      <SharingChoice value={value} change={change} />
      <div className="im-actions"><button className="im-primary" onClick={() => {
        if (value !== sharing) setSharingMode(uid, value);
        close();
      }}>{t("im.save")}</button></div>
    </div>
  </Modal>;
}

export function ActivityStatus({ activity }: { activity: Activity }) {
  const { t } = useTranslation();
  return <div className="im-activity-status">
    <small><Pulse size={14} />{t("im.activity.title")}
      {activity.agent && <bdi>{activity.agent}</bdi>}
    </small>
    <div>{activity.text || t(activity.agent ? "im.activity.using" : "im.social.working", { agent: activity.agent })}</div>
    <small>{activity.linked ? t("im.activity.linked") : t("im.activity.until", {
      time: new Date(activity.expires).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    })}</small>
  </div>;
}

export function ActivityStrip({ onEdit, onBrowse }: {
  onEdit(): void;
  onBrowse(): void;
}) {
  const { t } = useTranslation();
  const { activities, activityTotal, people, uid, activityEnabled } = useIM();
  if (!activityEnabled) return null;
  const count = activityTotal ?? activities.length;
  const mine = activities.some(a => a.uid === uid);
  const latest = activities[0];
  const latestName = latest
    ? (latest.uid === uid ? t("im.activity.you") : people[latest.uid]?.name || latest.uid)
    : "";
  const latestDesc = latest
    ? (latest.text || t(latest.agent ? "im.activity.using" : "im.social.working", { agent: latest.agent }))
    : "";
  const latestAdapter = latest?.agent ? inferAgentAdapter(latest.agent) : undefined;
  return <section className="im-live-bar" aria-label={t("im.peek.title")}>
    {count > 0 && latest ? (
      <button type="button" className="im-live-bar-main" onClick={onBrowse} aria-label={t("im.activity.board")}>
        <span className="im-peek-dot" aria-hidden="true" />
        <span className="im-live-stack" aria-hidden="true">
          {activities.slice(0, 3).map(a => <Avatar person={people[a.uid]} key={a.uid} />)}
        </span>
        <span className="im-live-summary">
          <strong>{latestName}</strong>
          {latestAdapter && (
            <AgentAvatar adapter={latestAdapter} className="im-live-agent-icon" />
          )}
          <span className="im-live-text">{latestDesc}</span>
        </span>
        <span className="im-live-count">{t("im.peek.liveCount", { count })}</span>
        <ChevronRight size={13} className="im-live-chevron" aria-hidden="true" />
      </button>
    ) : (
      <div className="im-live-empty">
        <span className="im-peek-dot is-idle" aria-hidden="true" />
        <span>{t("im.peek.empty")}</span>
      </div>
    )}
    <span className="im-live-divider" aria-hidden="true" />
    <button type="button" className="im-live-edit" onClick={onEdit}>
      {mine ? <PencilLine size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}
      {t(mine ? "im.activity.edit" : "im.activity.publish")}
    </button>
  </section>;
}

export function ActivityEditor({ close, fromConversation }: { close(): void; fromConversation?: string }) {
  const { t } = useTranslation();
  const { activities, people, uid, mutedUntil, tracked } = useIM();
  const mine = activities.find(a => a.uid === uid);
  const members = useConversationStore(s => s.members);
  const conversations = useConversationStore(s => s.conversations);
  // Subscribe to run changes, not every streaming text fragment.
  const keys = useConversationStore(s => JSON.stringify(s.conversations.map(c => runningTurn(s, c.id) ?? "")));
  const ids: string[] = JSON.parse(keys);
  const runs = conversations.flatMap((c, i) => ids[i] ? [{
    conversationId: c.id,
    messageId: ids[i],
    agent: c.agentName,
    title: shareableActivityTitle(c)
  }] : []);
  const initialChoice = runs.find(r =>
    fromConversation ? r.conversationId === fromConversation : tracked?.messageId === r.messageId
  )?.messageId ?? "";
  const initialRun = runs.find(r => r.messageId === initialChoice);
  const sourceConv = fromConversation ? conversations.find(c => c.id === fromConversation) : undefined;
  const initialAutoTitle = !mine?.text
    ? (initialRun?.title || shareableActivityTitle(sourceConv))
    : "";
  const autoFilledText = useRef<string | undefined>(initialAutoTitle || undefined);
  const [choice, setChoice] = useState(initialChoice);
  const run = runs.find(r => r.messageId === choice);
  const [minutes, setMinutes] = useState(() => {
    const duration = mine && Math.round((mine.expires - mine.updated) / 60000);
    return duration && [30, 60, 240].includes(duration) ? duration : 60;
  });
  const [text, setText] = useState(() => mine?.text || initialAutoTitle);
  const [manualAgent, setManualAgent] = useState(() =>
    mine?.agent ?? (!mine && !initialRun && sourceConv?.agentName && sourceConv.agentName.length <= 40 ? sourceConv.agentName : "")
  );
  const agent = (run?.agent ?? manualAgent).trim();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ended = !!choice && !run;
  const muted = mutedUntil > Date.now();
  const names = [...new Set([manualAgent, ...(people[uid]?.agents ?? []), ...members.map(m => m.name)])]
    .filter(name => name.trim() && name.length <= 40);
  const suggest = async () => {
    if (!run || busy) return;
    setBusy(true);
    setError("");
    try {
      const digest = await cliClient.getConversationDigest(run.conversationId).catch(() => null);
      const task = conversations.find(c => c.id === run.conversationId);
      const proposal = (digest?.source === "llm" ? sanitizeActivityText(digest.topics.at(-1)?.summary) : "")
        || shareableActivityTitle(task);
      if (proposal) {
        autoFilledText.current = undefined;
        setText(proposal);
      } else {
        setError("im.social.noSummary");
      }
    } finally { setBusy(false); }
  };
  const save = async (remove: boolean) => {
    if (busy) return;
    if (!remove && choice && (!run || runningTurn(useConversationStore.getState(), run.conversationId) !== choice)) {
      setError("im.activity.ended");
      return;
    }
    setBusy(true);
    try {
      if (remove && mine) await endActivity(uid, mine.nonce);
      else await publishActivity(uid, text, agent, minutes, run);
      close();
    } catch (e) {
      setError(errorKey(e));
      setBusy(false);
    }
  };
  return <Modal open title={t("im.activity.title")} footer={null} width={470} closable={!busy} onCancel={busy ? undefined : close}>
    <div className="im-dialog im-activity-editor">
      <small>{t("im.activity.hint")}</small>
      <label>{t("im.activity.description")}
        <input type="text" maxLength={80} autoFocus placeholder={t("im.activity.placeholder")}
          value={text} onChange={e => {
            autoFilledText.current = undefined;
            setText(e.target.value);
          }} />
      </label>
      {run && <button disabled={busy} onClick={suggest}>{t("im.social.suggest")}</button>}
      <div className="im-activity-options">
        <label>{t("im.activity.agent")}
          <select value={agent} disabled={!!choice} onChange={e => setManualAgent(e.target.value)}>
            <option value="">{t("im.activity.noAgent")}</option>
            {[...new Set([...names, agent])].filter(Boolean).map(name => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
        <label>{t("im.activity.duration")}
          <select value={choice ? "run-" + choice : String(minutes)} onChange={e => {
            const value = e.target.value;
            if (value.startsWith("run-")) {
              const nextChoice = value.slice(4);
              const nextRun = runs.find(r => r.messageId === nextChoice);
              setChoice(nextChoice);
              if (nextRun?.title && (!text.trim() || text === autoFilledText.current)) {
                autoFilledText.current = nextRun.title;
                setText(nextRun.title);
              }
            } else {
              setChoice("");
              setMinutes(Number(value));
            }
          }}>
            {[30,60,240].map(n => <option key={n} value={n}>{t("im.activity.minutes" + n)}</option>)}
            {ended && <option disabled value={"run-" + choice}>{t("im.activity.ended")}</option>}
            {runs.map((r, i) => <option value={"run-" + r.messageId} key={r.messageId}>
              {r.title
                ? t("im.activity.followTitle", { agent: r.agent, title: clipOptionTitle(r.title) })
                : t("im.activity.follow", { agent: r.agent, number: i + 1 })}
            </option>)}
          </select>
        </label>
      </div>
      <div className="im-activity-preview">
        <div className="im-row">
          <Avatar person={people[uid]} />
          <div className="im-expand">
            <span className="im-activity-person"><strong>{people[uid]?.name || uid}</strong>{agent && <bdi>{agent}</bdi>}</span>
            <div className="im-text">{text.trim() || (agent ? t("im.activity.using", { agent }) : t("im.activity.hidden"))}</div>
          </div>
        </div>
        <small>{choice ? <Radio size={13} /> : <Clock3 size={13} />}
          {t(choice ? "im.activity.linked" : "im.activity.timed", { duration: t("im.activity.minutes" + minutes) })}
        </small>
      </div>
      {(error || ended || muted) && <small role="alert">{t(ended ? "im.activity.ended" : muted ? "im.muted" : error)}</small>}
      <div className="im-actions">
        {mine && <button className="im-activity-stop" disabled={busy} onClick={() => save(true)}>{t("im.activity.stop")}</button>}
        <button className="im-primary" disabled={busy || muted || ended || agent.length > 40 || !(text.trim() || agent)}
          onClick={() => save(false)}>{t(mine ? "im.activity.update" : "im.activity.submit")}</button>
      </div>
    </div>
  </Modal>;
}

// A shortcut from a running task opens the same consent and preview as the lobby.
export function ActivityAction({ conversationId }: { conversationId: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const enabled = useIM(s => s.activityEnabled);
  const sharing = useIM(s => s.tracked?.conversationId === conversationId);
  if (!enabled) return null;
  return <>
    <button type="button" className="titlebar-icon-button" onClick={() => setOpen(true)}
      title={t("im.activity.title")} aria-label={t("im.activity.title")}>
      <Pulse size={15} color={sharing ? "var(--fb-brand)" : undefined} />
    </button>
    {open && <ActivityEditor close={() => setOpen(false)} fromConversation={conversationId} />}
  </>;
}
