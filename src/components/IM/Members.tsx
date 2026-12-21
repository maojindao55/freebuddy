import { useEffect, useState } from "react";
import { Modal, Select } from "antd";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAccountStore } from "@/store/accountStore";
import { useConversationStore } from "@/store/conversationStore";
import { errorKey, imCall, syncIM, useIM, type BriefShare, type SessionShare } from "@/store/imStore";
import { Avatar } from "./Avatar";
import { ActivityStatus } from "./Activity";
import { BriefCard } from "./BriefCard";
import { Photo } from "./Media";
import { SessionCard } from "./SessionCard";

interface Report {
  id: number;
  reason: string;
  sender: string;
  text: string;
  picture: boolean;
  brief?: BriefShare;
  session?: SessionShare;
  muted: boolean;
}
export type Sheet = { kind: "blocked" | "reports" }
  | { kind: "person"; target: string }
  | { kind: "report"; id: number };

export function Members({ sheet, editActivity, setSheet }: { sheet: Sheet; editActivity(): void; setSheet: (sheet?: Sheet) => void }) {
  const { t } = useTranslation();
  const { uid, people, admin, blocked, activities, activityEnabled } = useIM();
  const accountProfile = useAccountStore(s => s.session?.profile);
  const p = sheet.kind === "person" ? people[sheet.target] : undefined;
  const me = p?.uid === uid;
  const activity = activities.find(a => a.uid === p?.uid);
  // Continue monitoring a profile opened from a later page of the board.
  useEffect(() => {
    if (!p || me) return;
    useIM.setState({ activityWatch: [p.uid] });
    return () => useIM.setState({ activityWatch: [] });
  }, [p?.uid, me]);
  const [bio, setBio] = useState(p?.bio ?? "");
  const [agents, setAgents] = useState(p?.agents ?? []);
  const [text, setText] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reports, setReports] = useState<Report[]>();
  const members = useConversationStore(s => s.members);
  const close = () => setSheet();
  const loadReports = () => imCall<Report[]>(uid, "reports").then(setReports);
  useEffect(() => {
    if (sheet.kind === "reports") void loadReports().catch(e => setError(errorKey(e)));
  }, [sheet.kind, uid]);
  const run = async (action: string, data: object) => {
    if (busy) return;
    setBusy(true);
    try {
      await imCall(uid, action, data);
      if (sheet.kind === "reports") await loadReports();
      else close();
      void syncIM(action === "block" ? "reset" : "refresh");
    } catch (err) {
      setError(errorKey(err));
    } finally {
      setBusy(false);
    }
  };
  const mute = (target: string, muted: boolean) => <button disabled={busy}
    onClick={() => run("mute", { target, enable: !muted })}>{t(muted ? "im.unmute" : "im.mute")}</button>;
  return <Modal open title={t("im." + (me ? "me" : sheet.kind === "blocked" ? "blockedList" : sheet.kind))} footer={null} onCancel={close} width={460}>
    <div className="im-dialog">
      {p && <>
        <div className="im-row"><Avatar person={p} />
          <div className="im-expand"><strong>{p.name || p.uid}</strong>
            <small>{t(p.online ? "im.online" : "im.offline")} · {p.uid}</small></div>
          <button title={t("im.copy")} onClick={async () => {
            await navigator.clipboard.writeText(p.uid);
            setCopied(true);
          }}>{copied ? <Check size={15} /> : <Copy size={15} />}</button>
        </div>
        {me && (
          <small className="im-avatar-note">
            {t(accountProfile?.avatarStatus === "pending"
              ? "im.avatarPending"
              : accountProfile?.avatarStatus === "rejected"
                ? "im.avatarRejected"
                : !p.avatar
                  ? "im.avatarHint"
                  : "account.editHint")}
          </small>
        )}
        {activityEnabled && (me || activity) && <div className="im-status-row">
          {activity ? <ActivityStatus activity={activity} /> : <small>{t("im.activity.hidden")}</small>}
          {me && <button onClick={editActivity}>{t(activity ? "im.activity.edit" : "im.activity.publish")}</button>}
        </div>}
        {me ? <>
          <label>{t("im.bio")}<textarea rows={3} maxLength={160} value={bio} onChange={e => setBio(e.target.value)} /></label>
          <label>{t("im.agents")}</label>
          <Select mode="tags" value={agents} maxCount={5} onChange={setAgents}
            options={[...new Set(members.map(m => m.name))].map(value => ({ value }))} />
          <div className="im-actions">
            <button onClick={() => setSheet({ kind: "blocked" })}>{t("im.blockedList")}</button>
            <button disabled={busy} className="im-primary" onClick={() => run("profile", { agents, bio })}>{t("im.save")}</button>
          </div>
        </> : <>
          <p className="im-text">{p.bio || t("im.noBio")}</p>
          {p.agents.length > 0 && <div className="im-tags">{p.agents.map((tag, i) => <span key={i}>{tag}</span>)}</div>}
          <div className="im-actions">
            <button disabled={busy} onClick={() => run("block", { target: p.uid, enable: !blocked.includes(p.uid) })}>
              {t(blocked.includes(p.uid) ? "im.unblock" : "im.block")}
            </button>
            {admin && mute(p.uid, p.muted)}
          </div>
        </>}
      </>}
      {sheet.kind === "blocked" && <div className="im-scroll">
        {blocked.map(id =>
          <button key={id} className="im-row" onClick={() => setSheet({ kind: "person", target: id })}>
            <Avatar person={people[id]} />
            <span className="im-expand"><strong>{people[id]?.name || id}</strong><small>{id} · {activities.find(a => a.uid === id)?.text || people[id]?.agents.join(" / ")}</small></span>
          </button>)}
        {!blocked.length && <small>{t("im.emptyList")}</small>}
      </div>}
      {sheet.kind === "report" && <>
        <small>{t("im.social.reportHint")}</small>
        <textarea autoFocus maxLength={300} rows={3} value={text} onChange={e => setText(e.target.value)} />
        <button disabled={busy || !text.trim()} className="im-primary" onClick={() => run("momentReport", { id: sheet.id, text })}>
          {t("im.submit")}
        </button>
      </>}
      {sheet.kind === "reports" && <div className="im-scroll">
        {reports?.map(r => <section className="im-turn" key={r.id}>
          <strong>{r.sender}</strong>
          <p className="im-text">{r.reason}</p>
          <blockquote className="im-text">{r.text}</blockquote>
          {r.session && <SessionCard session={r.session} preview />}
          {r.brief && <BriefCard brief={r.brief} preview />}
          {r.picture && <Photo uid={uid} id={r.id} evidence />}
          <div className="im-actions">
            {r.sender !== uid && mute(r.sender, r.muted)}
            <button disabled={busy} onClick={() => run("resolve", { id: r.id })}>{t("im.resolve")}</button>
          </div>
        </section>)}
        {reports?.length === 0 && <small>{t("im.emptyList")}</small>}
      </div>}
      {error && <span role="alert">{t(error)}</span>}
    </div>
  </Modal>;
}
