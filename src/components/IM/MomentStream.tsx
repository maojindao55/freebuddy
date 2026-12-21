import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Modal } from "antd";
import {
  ArrowLeft, ArrowUp, Bell, CalendarDays, Clock3, Flag,
  MessageCircle, PenLine, RefreshCw, Send, Sparkles, Trash2, X, Zap
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  errorKey, imCall, markMomentsSeen, syncIM, useIM,
  type BriefShare, type MomentKind, type Person, type ReactionKind, type SessionShare, type SocialView
} from "@/store/imStore";
import { formatDuration } from "@/utils/duration";
import type { Sheet } from "./Members";
import { Avatar } from "./Avatar";
import { BriefCard } from "./BriefCard";
import { Photo } from "./Media";
import { MomentEditor } from "./MomentEditor";
import { SessionCard } from "./SessionCard";

interface Comment {
  id: number;
  stamp: number;
  sender: string;
  text: string;
  replyTo?: string;
}
interface Moment extends Comment {
  picture: boolean;
  agent?: string;
  seconds?: number;
  kind?: MomentKind;
  session?: SessionShare;
  brief?: BriefShare;
  liked: boolean;
  likes: number;
  reaction?: ReactionKind;
  reactions?: Partial<Record<ReactionKind, number>>;
  peeks?: number;
  count: number;
  comments?: Comment[];
}
interface Alert {
  id: number;
  root: number;
  actor: string;
  kind: "like" | "fire" | "peek" | "lol" | "reply" | "comment";
  seen: boolean;
  stamp: number;
  text: string;
}
interface Page {
  items: Moment[];
  alerts: Alert[];
  more: boolean;
  people: Record<string, Person>;
}
interface Actions {
  card(id: string): void;
  sheet(next: Sheet): void;
}
type FeedFilter = "all" | "hot" | MomentKind;

const REACTIONS: { kind: ReactionKind; emoji: string }[] = [
  { kind: "fire", emoji: "🔥" },
  { kind: "peek", emoji: "👀" },
  { kind: "lol", emoji: "😂" }
];

const POST_KIND_BADGE_KEY: Record<MomentKind, string> = {
  session: "im.feed.badgeSession",
  brief: "im.feed.badgeBrief"
};

const FEED_FILTERS: { id: FeedFilter; labelKey: string }[] = [
  { id: "all", labelKey: "im.feed.filterAll" },
  { id: "hot", labelKey: "im.feed.filterHot" },
  { id: "session", labelKey: "im.feed.filterSession" },
  { id: "brief", labelKey: "im.feed.filterBrief" }
];

async function fetchPage(uid: string, action: string, data: object) {
  const cached = Object.values(useIM.getState().people).filter(p => p.avatar).slice(-300);
  const avatars = Object.fromEntries(cached.map(p => [p.uid, p.version]));
  const page = await imCall<Page>(uid, action, { ...data, avatars });
  useIM.setState(s => {
    const people = { ...s.people };
    for (const p of Object.values(page.people)) {
      const old = people[p.uid];
      people[p.uid] = old && old.version === p.version && !p.avatar ? { ...p, avatar: old.avatar } : p;
    }
    return { people };
  });
  return page;
}

function Stamp({ stamp }: { stamp: number }) {
  const { t, i18n } = useTranslation();
  const now = useIM(s => s.serverTime);
  const minutes = Math.floor((now - stamp) / 60000);
  const date = new Date(stamp);
  return <time title={date.toLocaleString()} dateTime={date.toISOString()}>
    {minutes < 1 ? t("im.activity.now") : minutes < 60
      ? new Intl.RelativeTimeFormat(i18n.language).format(-minutes, "minute")
      : date.toLocaleString(i18n.language, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
  </time>;
}

export function MomentStream({ view, status, refreshKey = 0, ...actions }: Actions & {
  view: Exclude<SocialView, "live">; status: ReactNode; refreshKey?: number;
}) {
  const { t } = useTranslation();
  const { uid, people, mutedUntil, serverTime, momentUnread } = useIM();
  const muted = mutedUntil > serverTime;
  const [detail, setDetail] = useState(0);
  const [filter, setFilter] = useState<FeedFilter>("all");
  const [editorMode, setEditorMode] = useState<MomentKind | null>(null);
  const [items, setItems] = useState<Moment[]>([]);
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [newer, setNewer] = useState(false);
  const request = useRef(0);
  const scroll = useRef<HTMLDivElement>(null);
  const inbox = view === "alerts" && !detail;
  const mine = view === "mine";
  const isFeed = view === "feed" && !detail;

  const query = useCallback((before?: number) => fetchPage(uid, inbox ? "momentAlerts" : "momentFeed", {
    before,
    target: mine ? uid : undefined,
    id: detail || undefined,
    sort: isFeed && filter === "hot" ? "hot" : undefined,
    kind: isFeed && filter !== "all" && filter !== "hot" ? filter : undefined
  }), [uid, inbox, detail, mine, isFeed, filter]);

  const load = useCallback(async (before?: number) => {
    const ticket = ++request.current;
    setLoading(true);
    setError("");
    try {
      const page = await query(before);
      if (ticket !== request.current) return;
      setItems(old => before ? [...old, ...page.items] : page.items);
      setAlerts(old => before ? [...old, ...page.alerts] : page.alerts);
      setMore(page.more);
      if (!before) {
        setNewer(false);
        scroll.current?.scrollTo(0, 0);
        if (isFeed && filter === "all") {
          const seenId = page.items[0]?.id ?? useIM.getState().momentLatest ?? 0;
          if (seenId > 0) markMomentsSeen(uid, seenId);
        }
        if (inbox && page.alerts.some(a => !a.seen)) {
          await imCall(uid, "momentRead", { id: page.alerts[0].id });
          void syncIM();
        }
      }
    } catch (e) {
      if (ticket === request.current) setError(errorKey(e));
    } finally {
      if (ticket === request.current) setLoading(false);
    }
  }, [query, uid, inbox]);

  useEffect(() => {
    setItems([]); setAlerts([]); setMore(false);
    void load();
    return () => { request.current++; };
  }, [load, refreshKey]);

  // Keep the reader's position. New entries appear only after confirmation.
  useEffect(() => {
    if (inbox || loading || detail || (isFeed && filter === "hot")) return;
    let active = true;
    const refresh = async () => {
      if (document.hidden) return;
      const ticket = request.current;
      try {
        const page = await query();
        if (!active || ticket !== request.current) return;
        const updates = new Map(page.items.map(item => [item.id, item]));
        setItems(old => {
          const floor = page.more ? page.items.at(-1)!.id : 0;
          return old.filter(m => m.id < floor || updates.has(m.id)).map(m => updates.get(m.id) ?? m);
        });
        setNewer((page.items[0]?.id ?? 0) > (items[0]?.id ?? 0));
      } catch { /* Keep the last successful page until the next refresh. */ }
    };
    const timer = window.setInterval(refresh, 30000);
    window.addEventListener("focus", refresh);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [query, inbox, loading, detail, isFeed, filter, items[0]?.id]);

  return <div className="im-moment-scroll" ref={scroll}>
    <div className="im-moment-column">
      {view === "feed" && status}
      {detail > 0 && <button className="im-moment-back" onClick={() => setDetail(0)}>
        <ArrowLeft size={16} />{t("im.social.alerts")}</button>}
      {isFeed && (
        <section className="im-feed-toolbar" aria-label={t("im.social.recent")}>
          <div className="im-filter-pills" role="tablist" aria-label={t("im.social.recent")}>
            {FEED_FILTERS.map(f => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={filter === f.id}
                aria-pressed={filter === f.id}
                onClick={() => setFilter(f.id)}
              >
                {t(f.labelKey)}
              </button>
            ))}
          </div>
          <div className="im-toolbar-actions">
            <button
              type="button"
              className="im-toolbar-refresh"
              disabled={loading}
              aria-label={t("im.social.refresh")}
              title={t("im.social.refresh")}
              onClick={() => void load()}
            >
              {newer ? <><ArrowUp size={14} />{t("im.social.newer")}</> : <RefreshCw size={14} />}
            </button>
            <button
              type="button"
              className="im-primary im-feed-cta"
              disabled={muted}
              onClick={() => setEditorMode("session")}
            >
              <Sparkles size={13} aria-hidden="true" />
              {t("im.feed.cta")}
            </button>
          </div>
        </section>
      )}
      {!detail && !isFeed && <div className="im-moment-heading">
        <strong>{t(inbox ? "im.social.alerts" : "im.social.mine")}</strong>
        <div className="im-moment-heading-actions">
          {mine && <>
            <button className="im-primary" disabled={muted} onClick={() => setEditorMode("session")}>
              <PenLine size={13} aria-hidden="true" />{t("im.feed.modeSession")}
            </button>
            <button className="im-secondary" disabled={muted} onClick={() => setEditorMode("brief")}>
              <CalendarDays size={13} aria-hidden="true" />{t("im.feed.modeBrief")}
            </button>
          </>}
          <button disabled={loading} aria-label={t("im.social.refresh")} title={t("im.social.refresh")} onClick={() => void load()}>
            {newer || (inbox && !!momentUnread) ? <><ArrowUp size={14} />{t("im.social.newer")}</> : <RefreshCw size={14} />}
          </button>
        </div>
      </div>}
      {inbox ? alerts.map(a => <button key={a.id} className={"im-notice" + (a.seen ? "" : " fresh")} onClick={() => setDetail(a.root)}>
        <Avatar person={people[a.actor]} />
        <span><strong>{people[a.actor]?.name || a.actor}</strong> {t("im.social." + a.kind)}
          <small>{a.text || t("im.brief.title")}</small></span>
        <Stamp stamp={a.stamp} />
      </button>) : items.map(item => <MomentCard key={item.id} item={item} {...actions}
        update={(next) => {
          setItems(old => next ? old.map(m => m.id === next.id ? next : m) : old.filter(m => m.id !== item.id));
        }} />)}
      {error && <button role="alert" onClick={() => void load()}>{t(error)} · {t("account.retry")}</button>}
      {loading ? <p className="im-moment-empty"><span className="im-empty-icon" aria-hidden="true"><RefreshCw size={20} className="spin" /></span>{t("account.loading")}</p> : !error && !items.length && !alerts.length &&
        <div className="im-moment-empty"><span className="im-empty-icon" aria-hidden="true">{inbox ? <Bell size={22} /> : <PenLine size={22} />}</span>
          <p>{t(inbox ? "im.social.emptyAlerts" : mine ? "im.social.emptyMine" : "im.social.empty")}</p></div>}
      {more && <button disabled={loading} className="im-moment-more" onClick={() => void load((inbox ? alerts : items).at(-1)?.id)}>
        {t("im.activity.more")}</button>}
    </div>
    {editorMode && (
      <MomentEditor
        initialMode={editorMode}
        close={() => setEditorMode(null)}
        posted={() => { setEditorMode(null); void load(); }}
      />
    )}
  </div>;
}

function MomentCard({ item, card, sheet, update }: Actions & { item: Moment; update(next?: Moment): void }) {
  const { t } = useTranslation();
  const { uid, admin, people, mutedUntil, serverTime } = useIM();
  const muted = mutedUntil > serverTime;
  const [thread, setThread] = useState<Comment[]>();
  const [more, setMore] = useState(false);
  const [composing, setComposing] = useState(false);
  const [reply, setReply] = useState<Comment>();
  const [text, setText] = useState("");
  const [removing, setRemoving] = useState<Comment>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [peeked, setPeeked] = useState(false);
  const [peeks, setPeeks] = useState(item.peeks ?? 0);
  const attempt = useRef<{ nonce: string; text: string; reply?: number } | undefined>(undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const name = (id: string) => people[id]?.name || id;
  const author = item.sender;

  useEffect(() => {
    setPeeks(item.peeks ?? 0);
  }, [item.peeks]);

  // A refresh can invalidate expanded comments, including previously loaded pages.
  useEffect(() => {
    setThread(undefined);
    setMore(false);
  }, [item.count, item.comments?.[0]?.id]);

  const talk = (to?: Comment) => {
    setComposing(true);
    setReply(to);
    requestAnimationFrame(() => input.current?.focus());
  };
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setError(""); setBusy(true);
    try { await action(); }
    catch (e) { setError(errorKey(e)); }
    finally { setBusy(false); }
  };
  const refresh = async () => {
    const page = await fetchPage(uid, "momentFeed", { id: item.id });
    update(page.items[0]);
  };
  const loadThread = async (before?: number) => {
    const page = await fetchPage(uid, "momentComments", { id: item.id, before });
    setThread(old => before ? [...old ?? [], ...page.items] : page.items);
    setMore(page.more);
  };
  const react = (kind: ReactionKind) => run(async () => {
    const active = item.reaction === kind;
    await imCall(uid, "momentLike", { id: item.id, enable: !active, kind });
    await refresh();
  });
  const recordPeek = async () => {
    if (peeked) return;
    setPeeked(true);
    try {
      const res = await imCall<{ peeks: number }>(uid, "momentPeek", { id: item.id });
      if (typeof res?.peeks === "number") setPeeks(res.peeks);
    } catch {
      // Keep expanded card readable even if counter request fails.
    }
  };
  const send = () => run(async () => {
    if (!text.trim()) return;
    if (attempt.current?.text !== text || attempt.current.reply !== reply?.id) {
      attempt.current = { nonce: crypto.randomUUID(), text, reply: reply?.id };
    }
    await imCall(uid, "momentComment", { id: item.id, ...attempt.current });
    attempt.current = undefined;
    setText(""); setComposing(false); setReply(undefined);
    await refresh();
  });
  const remove = () => run(async () => {
    if (!removing) return;
    await imCall(uid, "momentDelete", { id: removing.id });
    setRemoving(undefined);
    if (removing.id === item.id) { update(); return; }
    if (reply?.id === removing.id) setReply(undefined);
    setThread(undefined);
    await refresh();
  });
  const controls = (post: Comment) => <>
    {post.sender !== uid && <button title={t("im.social.report")} aria-label={t("im.social.report")}
      onClick={() => sheet({ kind: "report", id: post.id })}><Flag size={14} /></button>}
    {(post.sender === uid || admin) && <button title={t("im.social.remove")} aria-label={t("im.social.remove")}
      onClick={() => setRemoving(post)}><Trash2 size={14} /></button>}
  </>;

  const isFast = Boolean(item.seconds && item.seconds <= 600);
  const badgeKey = item.kind ? POST_KIND_BADGE_KEY[item.kind] : "";

  return <article className="im-moment" data-kind={item.kind || undefined}>
    <div className="im-moment-author">
      <button type="button" className="im-moment-author-btn" onClick={() => card(author)}>
        <Avatar person={people[author]} />
        <span className="im-moment-author-meta">
          <span className="im-moment-author-line">
            <strong>{name(author)}</strong>
            {badgeKey && <span className="im-moment-badge" data-kind={item.kind}>{t(badgeKey)}</span>}
          </span>
          <Stamp stamp={item.stamp} />
        </span>
      </button>
      <div className="im-moment-hover-tools">{controls(item)}</div>
    </div>
    <div className="im-moment-body">
      {item.text && <p className="im-text">{item.text}</p>}
      {item.picture && <Photo uid={uid} id={item.id} />}
      {item.session && (
        <SessionCard
          session={item.session}
          peeks={peeks}
          onPeek={() => void recordPeek()}
        />
      )}
      {item.brief && (
        <BriefCard
          brief={item.brief}
          peeks={peeks}
          onPeek={() => void recordPeek()}
        />
      )}
      {!item.session && !item.brief && (item.agent || !!item.seconds) && <div className="im-moment-meta">
        {item.agent && <span className="im-meta-agent"><bdi>{item.agent}</bdi></span>}
        {!!item.seconds && (
          <small className={"im-meta-speed" + (isFast ? " is-fast" : "")}>
            {isFast ? <Zap size={12} aria-hidden="true" /> : <Clock3 size={12} aria-hidden="true" />}
            {formatDuration(item.seconds * 1000)}
          </small>
        )}
      </div>}
      <div className="im-moment-actions">
        <div className="im-react-group" role="group" aria-label={t("im.social.likeButton")}>
          {REACTIONS.map(({ kind, emoji }) => {
            const active = item.reaction === kind;
            const cnt = item.reactions?.[kind] ?? 0;
            return (
              <button
                key={kind}
                type="button"
                className="im-react-btn"
                data-reaction={kind}
                data-has-count={cnt > 0 ? "true" : undefined}
                disabled={busy || (muted && !active)}
                aria-pressed={active}
                onClick={() => void react(kind)}
              >
                <span aria-hidden="true">{emoji}</span>
                <span>{t("im.react." + kind)}</span>
                {cnt > 0 && <span className="im-react-count">{cnt}</span>}
              </button>
            );
          })}
        </div>
        <button className="im-comment-btn" onClick={() => talk()} disabled={muted} aria-label={t("im.social.commentButton")}>
          <MessageCircle size={15} />{item.count || t("im.social.commentButton")}
        </button>
      </div>
      {item.count > 0 && <div className="im-comments">
        {(!thread ? item.count > 2 : more) && <button disabled={busy} onClick={() => run(() => loadThread(thread?.at(-1)?.id))}>
          {t(thread ? "im.activity.more" : "im.social.more", { count: item.count })}</button>}
        {[...(thread ?? item.comments ?? [])].reverse().map(c => <div key={c.id} className="im-comment">
          <div><button className="im-comment-name" onClick={() => card(c.sender)}>{name(c.sender)}</button>
            {c.replyTo && <> {t("im.social.respond")} <button className="im-comment-name" onClick={() => card(c.replyTo!)}>{name(c.replyTo)}</button></>}
            <span className="im-text">{c.text}</span></div>
          <button disabled={muted} onClick={() => talk(c)}>{t("im.social.respond")}</button>
          {controls(c)}
        </div>)}
      </div>}
      {composing && <div className="im-reply">
        <textarea ref={input} rows={2} maxLength={1000} disabled={busy} value={text} onChange={e => setText(e.target.value)}
          placeholder={reply ? t("im.social.replyTo", { name: name(reply.sender) }) : t("im.social.commentHint")}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing && !e.shiftKey && !muted) { e.preventDefault(); void send(); }
          }} />
        <button disabled={busy} aria-label={t("common.close")} onClick={() => { setComposing(false); setReply(undefined); }}><X size={16} /></button>
        <button disabled={!text.trim() || busy || muted} className="im-primary" onClick={send}><Send size={14} />{t("im.send")}</button>
      </div>}
      {error && <small role="alert">{t(error)}</small>}
    </div>
    {removing && <Modal open title={t("im.social.remove")} footer={null} onCancel={() => setRemoving(undefined)} width={390}>
      <div className="im-dialog">
        <p>{t(removing.id === item.id ? "im.social.confirmPost" : "im.social.confirmComment")}</p>
        {error && <small role="alert">{t(error)}</small>}
        <div className="im-actions"><button onClick={() => setRemoving(undefined)}>{t("common.cancel")}</button>
          <button className="im-primary" disabled={busy} onClick={remove}>{t("im.social.remove")}</button></div>
      </div></Modal>}
  </article>;
}
