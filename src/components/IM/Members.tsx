import { useEffect, useState } from "react";
import { Modal, Select } from "antd";
import { Check, Copy, MessagesSquare } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useConversationStore } from "@/store/conversationStore";
import { errorKey, imCall, openRoom, searchIM, syncIM, useIM, type Post } from "@/store/imStore";
import { Avatar } from "./Avatar";
import { ActivityStatus } from "./Activity";
import { Photo } from "./Media";
import { ExcerptView } from "./ShareExcerpt";

type Report = Omit<Post, "stamp"> & { reason: string; muted: boolean };
export type Sheet = { kind: "directory" | "blocked" | "reports" }
  | { kind: "person"; target: string }
  | { kind: "report"; id: number };

export function Members({ sheet, editActivity, setSheet }: { sheet: Sheet; editActivity(): void; setSheet: (sheet?: Sheet) => void }) {
  const { t } = useTranslation();
  const { uid, people, directory, admin, blocked, activities, activityEnabled } = useIM();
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
    if (sheet.kind === "directory") return () => { if (useIM.getState().search) searchIM(""); };
  }, [sheet.kind, uid]);
  const run = async (action: string, data: object) => {
    if (busy) return;
    setBusy(true);
    try {
      await imCall(uid, action, data);
      if (sheet.kind === "reports") await loadReports();
      else close();
      if (action === "block" && p && useIM.getState().room === p.uid) openRoom("lobby");
      else void syncIM(action === "block" ? "reset" : "refresh");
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
            {!blocked.includes(p.uid) && <button className="im-primary" onClick={() => { close(); openRoom(p.uid); }}>
              <MessagesSquare size={16} />{t("im.dm")}
            </button>}
          </div>
        </>}
      </>}
      {sheet.kind === "directory" && <input autoFocus placeholder={t("im.lookup")} value={text} maxLength={12}
        onChange={e => {
          const query = e.target.value.trim().toUpperCase();
          setText(query);
          if (query.length === 12 || !query) searchIM(query);
        }} />}
      {(sheet.kind === "directory" || sheet.kind === "blocked") && <div className="im-scroll">
        {(sheet.kind === "blocked" ? blocked : directory).map(id =>
          <button key={id} className="im-row" onClick={() => setSheet({ kind: "person", target: id })}>
            <Avatar person={people[id]} />
            <span className="im-expand"><strong>{people[id]?.name || id}</strong><small>{id} · {activities.find(a => a.uid === id)?.text || people[id]?.agents.join(" / ")}</small></span>
          </button>)}
        {!(sheet.kind === "blocked" ? blocked : directory).length && <small>{t("im.emptyList")}</small>}
      </div>}
      {sheet.kind === "report" && <>
        <small>{t("im.reportHint")}</small>
        <textarea autoFocus maxLength={300} rows={3} value={text} onChange={e => setText(e.target.value)} />
        <button disabled={busy || !text.trim()} className="im-primary" onClick={() => run("report", { id: sheet.id, text })}>
          {t("im.submit")}
        </button>
      </>}
      {sheet.kind === "reports" && <div className="im-scroll">
        {reports?.map(r => <section className="im-turn" key={r.id}>
          <strong>{r.sender}</strong>
          <p className="im-text">{r.reason}</p>
          <blockquote className="im-text">{r.text}</blockquote>
          {r.share && <ExcerptView share={r.share} />}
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
