import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Modal } from "antd";
import {
  ArrowDown, Check, ChevronRight, Copy, Flag, GitFork, ImagePlus, MessageCirclePlus, MessagesSquare,
  Reply, Send, ShieldCheck, Users, X
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { Conversation } from "@/services/cli/types";
import { useAccountStore } from "@/store/accountStore";
import { errorKey, imCall, openRoom, saveIMDraft, syncIM, useIM, type Excerpt, type Post, type Preview } from "@/store/imStore";
import { excerptText } from "@/utils/imShare";
import { AccountLogin } from "../AccountLogin";
import { ActivityList } from "./ActivityList";
import { ActivityEditor, ActivityStrip } from "./Activity";
import { Avatar } from "./Avatar";
import { Members, type Sheet } from "./Members";
import { Photo, compressPhoto } from "./Media";
import { ExcerptView, ShareExcerpt } from "./ShareExcerpt";
import "./im.css";

interface PageProps {
  source?: Conversation;
  onFork(draft: string): void;
  onCloseShare(): void;
}

function time(stamp: number) {
  const date = new Date(stamp);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function IMPage(props: PageProps) {
  const { t } = useTranslation();
  const session = useAccountStore(s => s.session);
  const { uid, ready, joined, pending, error } = useIM();
  const [login, setLogin] = useState(false);
  const back = useCallback(() => setLogin(false), []);
  if (session && uid === session.uid && joined) return <Community key={uid} {...props} />;
  return <div className="fb-im im-welcome">
    {login && !session ? <AccountLogin onBack={back} /> : <>
      <div className="im-mark"><MessagesSquare size={32} /></div>
      <h2>{t("im.lobby")}</h2>
      <p>{t("im.welcome")}</p>
      {!session ? <button className="im-primary" onClick={() => setLogin(true)}>{t("account.wechatLogin")}</button>
        : error ? <><small role="alert">{t(error)}</small>
          <button disabled={pending} onClick={() => syncIM()}>{t("account.retry")}</button></>
        : !ready || uid !== session.uid ? <small>{t("account.loading")}</small> : <>
          <small>{t("im.consent")}</small>
          <button className="im-primary" disabled={pending} onClick={() => syncIM("join")}>
            {t("im.join")} · {session.profile?.nickname || uid}
          </button>
        </>}
    </>}
    {props.source && <button onClick={props.onCloseShare}>{t("im.cancelShare")}</button>}
  </div>;
}

function Community({ source, onCloseShare, onFork }: PageProps) {
  const { t } = useTranslation();
  const { uid, room, rooms, people, error, admin } = useIM();
  const [sheet, setSheet] = useState<Sheet>();
  const [activity, setActivity] = useState<"list" | "edit">();
  const [share, setShare] = useState<Excerpt>();
  const card = (target: string) => setSheet({ kind: "person", target });
  const label = (id: string) => id === "lobby" ? t("im.lobby") : people[id]?.name || id;
  const summary = (m: Preview) => m.title || m.text || (m.picture ? t("im.image") : t("im.noMessages"));
  return <div className="fb-im">
    <aside className="im-rooms">
      <header>
        <strong>{t("im.chats")}</strong>
        {admin && <button title={t("im.reports")} onClick={() => setSheet({ kind: "reports" })}><ShieldCheck size={17} /></button>}
        <button title={t("im.directory")} onClick={() => setSheet({ kind: "directory" })}><MessageCirclePlus size={18} /></button>
      </header>
      <div className="im-expand">
        {rooms.map(r => <button key={r.peer} className={"im-row" + (room === r.peer ? " is-active" : "")}
          onClick={() => { if (room !== r.peer) openRoom(r.peer); }}>
          <Avatar person={people[r.peer]} lobby={r.peer === "lobby"} />
          <span className="im-expand"><strong>{label(r.peer)}</strong>
            <small>{r.peer === "lobby" && r.latest.sender ? label(r.latest.sender) + " · " : ""}{summary(r.latest)}</small>
          </span>
          <span className="im-meta">{r.stamp > 0 && <time>{time(r.stamp)}</time>}
            {r.unread > 0 && <span className="im-badge">{r.unread > 99 ? "99+" : r.unread}</span>}</span>
        </button>)}
      </div>
      <button className="im-row im-self" onClick={() => card(uid)}>
        <Avatar person={people[uid]} />
        <span className="im-expand"><strong>{label(uid)}</strong><small>{t("im.me")}</small></span>
        <ChevronRight size={16} />
      </button>
    </aside>
    <main className="im-main">
      {error && <button role="alert" onClick={() => syncIM()}>{t(error)} · {t("account.retry")}</button>}
      <Thread key={room} label={label} summary={summary} sheet={setSheet} show={setShare}
        activity={setActivity} covered={Boolean(share || sheet || source || activity)} />
    </main>
    {sheet && <Members key={sheet.kind} sheet={sheet} setSheet={setSheet} editActivity={() => setActivity("edit")} />}
    {activity === "edit" && <ActivityEditor close={() => setActivity(undefined)} />}
    {activity === "list" && <ActivityList close={() => setActivity(undefined)}
      onCard={id => { setActivity(undefined); card(id); }} />}
    {share && <Modal open title={t("im.excerpt")} footer={null} onCancel={() => setShare(undefined)} width={620}>
      <div className="im-dialog"><ExcerptView share={share} onFork={onFork} /></div>
    </Modal>}
    {source && <ShareExcerpt key={source.id} source={source} close={onCloseShare} />}
  </div>;
}

interface ThreadProps {
  label(id: string): string;
  summary(m: Preview): string;
  sheet(next: Sheet): void;
  show(share: Excerpt): void;
  activity(mode: "list" | "edit"): void;
  covered: boolean;
}
function Thread({ label, summary, sheet, show, activity, covered }: ThreadProps) {
  const { t } = useTranslation();
  const { uid, room, people, online, messages, loaded, more, pending, rooms, mutedUntil } = useIM();
  const lobby = room === "lobby";
  const [quote, setQuote] = useState<Post>();
  const [copied, setCopied] = useState(0);
  const [bottom, setBottom] = useState(true);
  const feed = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const last = messages.at(-1)?.id;
  const unread = rooms.find(r => r.peer === room)?.unread;
  const card = (target: string) => sheet({ kind: "person", target });
  const scrollEnd = () => {
    const el = feed.current;
    if (el) el.scrollTop = el.scrollHeight;
    setBottom(true);
  };
  useLayoutEffect(() => { if (bottom) scrollEnd(); }, [last, bottom]);
  useLayoutEffect(() => {
    // Keep the newest message in view when the activity strip expands.
    if (!bottom || !feed.current) return;
    const observer = new ResizeObserver(scrollEnd);
    observer.observe(feed.current);
    return () => observer.disconnect();
  }, [bottom]);
  useEffect(() => {
    if (!bottom || !last || !unread || !loaded || covered) return;
    const read = async () => {
      if (!document.hasFocus() || document.hidden) return;
      try {
        await imCall(uid, "read", { room, id: last });
        useIM.setState(s => ({
          rooms: s.rooms.map(r => r.peer === room && r.latest.id <= last ? { ...r, unread: 0 } : r)
        }));
      } catch { /* The next sync will retry. */ }
    };
    const timer = window.setTimeout(read, 250);
    window.addEventListener("focus", read);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", read); };
  }, [bottom, last, unread, uid, room, loaded, covered, pending]);
  const copy = async (post: Post) => {
    if (post.share || post.text) await navigator.clipboard.writeText(post.share ? excerptText(post.share) : post.text);
    else {
      const { image } = await imCall<{ image: string }>(uid, "image", { id: post.id });
      if (!image.startsWith("data:image/jpeg;base64,")) return;
      const bitmap = await createImageBitmap(await (await fetch(image)).blob());
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
      bitmap.close();
      const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve));
      if (png) await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    }
    setCopied(post.id);
    window.setTimeout(() => setCopied(0), 1500);
  };
  return <>
    <header>
      <button onClick={() => lobby ? sheet({ kind: "directory" }) : card(room)}>
        <strong>{label(room)}</strong>
        <small>{lobby ? t("im.public") : room}</small>
      </button>
      <button onClick={() => lobby ? sheet({ kind: "directory" }) : card(room)}>
        {lobby ? <><Users size={15} />{t("im.onlineCount", { count: online })}</>
          : t(people[room]?.online ? "im.online" : "im.offline")}
      </button>
    </header>
    {lobby && <ActivityStrip onEdit={() => activity("edit")} onBrowse={() => activity("list")} />}
    <div className="im-feed" ref={feed} onScroll={e => {
      const el = e.currentTarget;
      setBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 26);
    }}>
      {more && <button className="im-older" disabled={pending} onClick={() => {
        setBottom(false);
        void syncIM("older");
      }}>{t("im.older")}</button>}
      {!messages.length && <div className="im-empty">
        <Avatar lobby={lobby} person={people[room]} />
        <strong>{label(room)}</strong>
        <small>{!loaded ? t("account.loading") : t(lobby ? "im.firstLobby" : "im.firstDM")}</small>
      </div>}
      {messages.map(m => <article key={m.id} className={m.sender === uid ? "is-self" : ""}>
        <button className="im-face" title={label(m.sender)} onClick={() => card(m.sender)}>
          <Avatar person={people[m.sender]} />
        </button>
        <div className="im-body">
          <div className="im-author">
            <button onClick={() => card(m.sender)}>{label(m.sender)}</button><time>{time(m.stamp)}</time>
          </div>
          <div className="im-bubble">
            {m.quote && <blockquote>{label(m.quote.sender)} · {summary(m.quote)}</blockquote>}
            {m.picture && <Photo uid={uid} id={m.id} />}
            {m.text && <div className="im-text">{m.text}</div>}
            {m.share && <button className="im-share-card" onClick={() => show(m.share!)}>
              <small><GitFork size={14} />{t("im.excerpt")} · {m.share.agent}</small>
              <strong>{m.share.title}</strong>
              <span>{t("im.turns", { count: m.share.turns.length })} · {t("im.openExcerpt")} <ChevronRight size={14} /></span>
            </button>}
          </div>
        </div>
        <div className="im-tools">
          <button title={t("im.quote")} onClick={() => { setQuote(m); input.current?.focus(); }}><Reply size={15} /></button>
          <button title={t("im.copy")} onClick={() => void copy(m).catch(() => setCopied(-m.id))}>
            {copied === m.id ? <Check size={15} /> : copied === -m.id ? t("account.retry") : <Copy size={14} />}
          </button>
          {m.sender !== uid && <button title={t("im.report")} onClick={() => sheet({ kind: "report", id: m.id })}><Flag size={14} /></button>}
        </div>
      </article>)}
    </div>
    {!bottom && <button className="im-down" onClick={scrollEnd}><ArrowDown size={14} />{t("im.latest")}</button>}
    <Composer uid={uid} room={room} muted={mutedUntil > Date.now()} input={input}
      reply={quote?.id} quote={quote && label(quote.sender) + " · " + (quote.share?.title || summary(quote))}
      clear={() => setQuote(undefined)} sent={scrollEnd} />
  </>;
}

function Composer({ uid, room, reply, quote, muted, clear, input, sent }: {
  uid: string; room: string; reply?: number; quote?: string; muted: boolean;
  clear(): void; sent(): void; input: React.RefObject<HTMLTextAreaElement | null>;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(() => useIM.getState().drafts[room] ?? "");
  const unsent = useRef(text);
  useEffect(() => () => {
    saveIMDraft(uid, room, unsent.current);
  }, [uid, room]);
  const [image, setImage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const attempt = useRef<{ text: string; image: string; reply?: number; nonce: string } | null>(null);
  const attach = async (photo: File) => {
    setBusy(true);
    setError("");
    try { setImage(await compressPhoto(photo)); }
    catch { setError("im.badImage"); }
    finally { setBusy(false); }
  };
  const ready = !muted && !busy && (text.trim() || image);
  const send = async () => {
    if (!ready) return;
    setBusy(true);
    setError("");
    if (attempt.current?.text !== text || attempt.current.image !== image || attempt.current.reply !== reply) {
      attempt.current = { text, image, reply, nonce: crypto.randomUUID() };
    }
    try {
      await imCall(uid, "send", { room, ...attempt.current });
      attempt.current = null;
      setImage("");
      unsent.current = "";
      if (useIM.getState().drafts[room] === text) saveIMDraft(uid, room, "");
      setText("");
      clear();
      sent();
      void syncIM();
      requestAnimationFrame(() => input.current?.focus());
    } catch (err) { setError(errorKey(err)); }
    finally { setBusy(false); }
  };
  return <div className="im-compose">
    {quote && <button className="im-quote" onClick={clear}><Reply size={14} /><small>{quote}</small><X size={14} /></button>}
    {image && <button disabled={busy} onClick={() => setImage("")}><img alt={t("im.image")} src={image} /><X size={14} /></button>}
    <textarea ref={input} maxLength={4000} value={text} disabled={busy || muted} rows={2}
      placeholder={t(muted ? "im.muted" : room === "lobby" ? "im.say" : "im.sayDM")}
      onChange={e => { unsent.current = e.target.value; setText(e.target.value); }}
      onPaste={e => {
        const photo = e.clipboardData.files[0];
        if (photo) { e.preventDefault(); void attach(photo); }
      }}
      onKeyDown={e => {
        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          void send();
        }
      }} />
    <div className="im-actions">
      <input type="file" ref={file} hidden accept="image/jpeg,image/png,image/webp" onChange={e => {
        if (e.target.files?.[0]) void attach(e.target.files[0]);
        e.target.value = "";
      }} />
      <button title={t("im.image")} disabled={busy || muted} onClick={() => file.current?.click()}><ImagePlus size={18} /></button>
      {error ? <small role="alert">{t(error)}</small> : <small>{t("im.keys")}</small>}
      <button className="im-primary" disabled={!ready} onClick={send}><Send size={15} />{t("im.send")}</button>
    </div>
  </div>;
}
