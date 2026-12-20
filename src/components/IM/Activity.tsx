import { useEffect, useState } from "react";
import { Modal } from "antd";
import { Activity as Pulse, ChevronRight, Clock3, PencilLine, Plus, Radio } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useConversationStore, type ConversationState } from "@/store/conversationStore";
import { endActivity, errorKey, publishActivity, useIM, type Activity } from "@/store/imStore";
import { Avatar } from "./Avatar";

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
  const running = useConversationStore(s => tracked && runningTurn(s, tracked.conversationId) === tracked.messageId);
  useEffect(() => {
    if (tracked && !running) {
      void endActivity(uid, tracked.nonce).catch(() => {
        // Local renewal already stopped. The server will expire a missed stop.
      });
    }
  }, [tracked, running, uid]);
}

export function ActivityStatus({ activity }: { activity: Activity }) {
  const { t } = useTranslation();
  return <div className="im-activity-status">
    <small><Pulse size={14} />{t("im.activity.title")}
      {activity.agent && <bdi>{activity.agent}</bdi>}
    </small>
    <div>{activity.text || t("im.activity.using", { agent: activity.agent })}</div>
    <small>{activity.linked ? t("im.activity.linked") : t("im.activity.until", {
      time: new Date(activity.expires).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    })}</small>
  </div>;
}

export function ActivityStrip({ onEdit, onBrowse }: { onEdit(): void; onBrowse(): void }) {
  const { t } = useTranslation();
  const { activities, activityTotal, people, uid, activityEnabled } = useIM();
  if (!activityEnabled) return null;
  const count = activityTotal ?? activities.length;
  const mine = activities.some(a => a.uid === uid);
  const latest = activities[0];
  const summary = latest && count <= 5
    ? (latest.uid === uid ? t("im.activity.you") : people[latest.uid]?.name || latest.uid)
      + " · " + (latest.text || t("im.activity.using", { agent: latest.agent }))
    : "";
  return <section className="im-activity" aria-label={t("im.activity.title")}>
    {count > 0 && <button className="im-activity-open" onClick={onBrowse} aria-label={t("im.activity.board")}>
      <Pulse size={16} /><strong>{t("im.activity.title")}</strong>
      <span className="im-stack" aria-hidden="true">
        {activities.slice(0, 4).map(a => <Avatar person={people[a.uid]} key={a.uid} />)}
      </span>
      <span className="im-snippet">{summary}</span>
      <span className="im-browse">{t("im.activity.browse", { count })}</span><ChevronRight size={14} />
    </button>}
    <button className="im-activity-edit" onClick={onEdit}>
      {mine ? <PencilLine size={14} /> : <Plus size={14} />}{t(mine ? "im.activity.edit" : "im.activity.publish")}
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
    conversationId: c.id, messageId: ids[i], agent: c.agentName
  }] : []);
  const [choice, setChoice] = useState(() =>
    runs.find(r => fromConversation ? r.conversationId === fromConversation : tracked?.messageId === r.messageId)?.messageId ?? "");
  const run = runs.find(r => r.messageId === choice);
  const [minutes, setMinutes] = useState(() => {
    const duration = mine && Math.round((mine.expires - mine.updated) / 60000);
    return duration && [30, 60, 240].includes(duration) ? duration : 60;
  });
  const [text, setText] = useState(mine?.text ?? "");
  const [manualAgent, setManualAgent] = useState(mine?.agent ?? "");
  const agent = (run?.agent ?? manualAgent).trim();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ended = !!choice && !run;
  const muted = mutedUntil > Date.now();
  const names = [...new Set([manualAgent, ...(people[uid]?.agents ?? []), ...members.map(m => m.name)])]
    .filter(name => name.trim() && name.length <= 40);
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
          value={text} onChange={e => setText(e.target.value)} />
      </label>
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
            if (value.startsWith("run-")) setChoice(value.slice(4));
            else { setChoice(""); setMinutes(Number(value)); }
          }}>
            {[30,60,240].map(n => <option key={n} value={n}>{t("im.activity.minutes" + n)}</option>)}
            {ended && <option disabled value={"run-" + choice}>{t("im.activity.ended")}</option>}
            {runs.map((r, i) => <option value={"run-" + r.messageId} key={r.messageId}>
              {t("im.activity.follow", { agent: r.agent, number: i+1 })}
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
