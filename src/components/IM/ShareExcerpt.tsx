import { useEffect, useMemo, useState } from "react";
import { Modal } from "antd";
import { GitFork, Send } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Conversation } from "@/services/cli/types";
import { useConversationStore } from "@/store/conversationStore";
import { errorKey, imCall, openRoom, useIM, type Excerpt } from "@/store/imStore";
import { forkDraft, redactIM, shareableTurn } from "@/utils/imShare";

export function ExcerptView({ share, onFork }: { share: Excerpt; onFork?: (draft: string) => void }) {
  const { t } = useTranslation();
  return <>
    <div className="im-scroll">
      <strong>{share.title}</strong> · {share.agent}
      {share.turns.map((turn, i) => <section key={i} className="im-turn">
        <small>{turn.role === "user" ? t("im.user") : share.agent}</small>
        <div className="im-text">{turn.text}</div>
      </section>)}
    </div>
    {onFork && <div className="im-actions">
      <small>{t("im.forkHint")}</small>
      <button className="im-primary" onClick={() => onFork(forkDraft(share, t("im.notice")))}>
        <GitFork size={16} />{t("im.fork")}
      </button>
    </div>}
  </>;
}

export function ShareExcerpt({ source, close }: { source: Conversation; close: () => void }) {
  const { t } = useTranslation();
  const { uid, room, people, rooms, directory, blocked } = useIM();
  const messages = useConversationStore(s => s.messages[source.id]);
  const more = useConversationStore(s => s.olderMessagesAvailable[source.id]);
  const [title, setTitle] = useState(() => redactIM(source.title).slice(0, 100));
  const [to, setTo] = useState(room);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<Excerpt>();
  const [nonce, setNonce] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const agent = redactIM(source.agentName).slice(0, 60) || "Agent";
  const choices = useMemo(() => (messages ?? []).flatMap(m => {
    const turn = shareableTurn(m);
    return turn ? [{ id: m.id, ...turn }] : [];
  }), [messages]);
  useEffect(() => {
    if (!messages) void useConversationStore.getState().loadMessages(source.id).catch(() => setError("im.unavailable"));
  }, [source.id, messages]);
  const turns = choices.flatMap(({ id, role }) => Object.hasOwn(selected, id) ? [{ role, text: selected[id] }] : []);
  const length = turns.reduce((n, turn) => n + turn.text.length, 0);
  const valid = title.trim() && turns.length && turns.length <= 30 && length <= 24000
    && turns.every(turn => turn.text.trim() && turn.text.length <= 16000);
  const name = (id: string) => id === "lobby" ? t("im.public") : (people[id]?.name || "") + " · " + id;
  const send = async () => {
    if (!preview || pending) return;
    setPending(true);
    try {
      await imCall(uid, "send", { room: to, nonce, share: preview });
      close();
      openRoom(to);
    } catch (e) {
      setError(errorKey(e));
      setPending(false);
    }
  };
  return <Modal open title={t("im.share")} onCancel={pending ? undefined : close} footer={null} width={620}>
    <div className="im-dialog">
      {preview ? <>
        <strong>{t("im.recipient")} · {name(to)}</strong>
        <ExcerptView share={preview} />
        <small>{t("im.review")}</small>
        <div className="im-actions">
          <button disabled={pending} onClick={() => { setPreview(undefined); setError(""); }}>{t("im.back")}</button>
          <button className="im-primary" disabled={pending || blocked.includes(to)} onClick={send}>
            <Send size={15} />{t(to === "lobby" ? "im.publish" : "im.send")}
          </button>
        </div>
      </> : <>
        <small>{t("im.redact")}</small>
        <select aria-label={t("im.recipient")} value={to} onChange={e => setTo(e.target.value)}>
          {[...new Set([to, ...rooms.map(r => r.peer), ...directory])].map(id =>
            <option key={id} value={id}>{name(id)}</option>)}
        </select>
        <input aria-label={t("im.topic")} maxLength={100} value={title} onChange={e => setTitle(e.target.value)} />
        <div className="im-scroll">
          {more && <button onClick={() => void useConversationStore.getState().loadOlderMessages(source.id)
            .catch(() => setError("im.unavailable"))}>{t("im.older")}</button>}
          {!choices.length && <p>{t("im.noTurns")}</p>}
          {choices.map(({ id, role, text }) => <section className="im-turn" key={id}>
            <label><input type="checkbox" checked={Object.hasOwn(selected, id)} onChange={e => {
              const next = { ...selected };
              if (e.target.checked) next[id] = text;
              else delete next[id];
              setSelected(next);
            }} /> {role === "user" ? t("im.user") : agent}
              {!(Object.hasOwn(selected, id)) && <div className="im-text im-cut">{text}</div>}
            </label>
            {Object.hasOwn(selected, id) && <textarea value={selected[id]} rows={4} maxLength={16000}
              onChange={e => setSelected({ ...selected, [id]: e.target.value })} />}
          </section>)}
        </div>
        <div className="im-actions">
          <small>{t("im.turns", { count: turns.length })} / 30 · {length} / 24000</small>
          <button className="im-primary" disabled={!valid || blocked.includes(to)} onClick={() => {
            setNonce(crypto.randomUUID());
            setPreview({ title: title.trim(), agent, turns });
          }}>{t("im.preview")}</button>
        </div>
      </>}
      {error && <span role="alert">{t(error)}</span>}
    </div>
  </Modal>;
}
