import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, Bot, ChevronRight, PencilLine, Plus, Radio, Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { errorKey, imCall, useIM, type Activity, type Person } from "@/store/imStore";
import { AgentAvatar } from "../CLI/AgentAvatar";
import { Avatar } from "./Avatar";
import { AgentIdentityChip, inferAgentAdapter } from "./agentMeta";

type Cursor = { updated: number; uid: string };
type AgentCount = { agent: string; count: number };
interface Page {
  activities: Activity[];
  people: Record<string, Person>;
  serverTime: number;
  next?: Cursor;
  latest: string;
  total: number;
  agents?: AgentCount[];
}

// Keep polling bounded by the viewport. Scrolling through many pages must not
// add every publication and avatar to every subsequent chat sync.
function useVisibleActivities(root: React.RefObject<HTMLDivElement | null>, rows: Activity[]) {
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const visible = new Set<string>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.member!;
        if (entry.isIntersecting) visible.add(id);
        else visible.delete(id);
      }
      useIM.setState({ activityWatch: Array.from(visible).slice(0, 64) });
    }, { root: el, rootMargin: "240px 0px" });
    el.querySelectorAll("[data-member]").forEach(node => observer.observe(node));
    return () => {
      observer.disconnect();
      useIM.setState({ activityWatch: [] });
    };
  }, [root, rows]);
}

export function ActivityList({ onEdit, onCard }: { onEdit(): void; onCard(id: string): void }) {
  const { t, i18n } = useTranslation();
  const { uid, people, activities, activityTotal, activityAgents, activityChecked, blocked, serverTime } = useIM();
  const [query, setQuery] = useState("");
  const [agent, setAgent] = useState<string>();
  const [rows, setRows] = useState<Activity[]>([]);
  const [summary, setSummary] = useState<Pick<Page, "agents" | "total" | "latest" | "serverTime">>();
  const [next, setNext] = useState<Cursor>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const request = useRef(0);
  const profiles = useRef<Record<string, Person>>({});
  const paged = activityTotal !== undefined;
  const updated = paged && summary && serverTime >= summary.serverTime &&
    (activityTotal !== summary.total || (activities[0]?.nonce ?? "") !== summary.latest);
  useVisibleActivities(scroll, rows);
  useEffect(() => {
    useIM.setState({ activityBoardOpen: true });
    return () => useIM.setState({ activityBoardOpen: false });
  }, []);

  const load = useCallback(async (cursor?: Cursor) => {
    const id = ++request.current;
    setBusy(true);
    setError("");
    try {
      const page = await imCall<Page>(uid, "activityFeed", {
        search: query.trim(), activityAgent: agent, activityCursor: cursor
      });
      if (id !== request.current) return;
      const offset = Date.now() - page.serverTime;
      const batch = page.activities.map(a => ({ ...a, updated: a.updated + offset, expires: a.expires + offset }));
      if (!cursor) {
        profiles.current = {};
        setSummary({ agents: page.agents ?? [], total: page.total, latest: page.latest, serverTime: page.serverTime });
        if (scroll.current) scroll.current.scrollTop = 0;
      }
      Object.assign(profiles.current, page.people);
      setRows(previous => {
        if (!cursor) return batch;
        const seen = new Set(previous.map(a => a.uid));
        return [...previous, ...batch.filter(a => !seen.has(a.uid))];
      });
      setNext(page.next);
    } catch (e) {
      if (id === request.current) setError(errorKey(e));
    } finally {
      if (id === request.current) setBusy(false);
    }
  }, [uid, query, agent]);

  useEffect(() => {
    if (!paged) return;
    setBusy(true);
    setNext(undefined);
    setRows([]);
    const timer = window.setTimeout(() => void load(), query ? 260 : 0);
    return () => { request.current++; window.clearTimeout(timer); };
  }, [paged, load]);

  // Do not prepend or reorder posts while reading. Still honor withdrawals,
  // expiry, blocking and renewals for rows checked by the most recent sync.
  useEffect(() => {
    if (!paged || !summary || serverTime < summary.serverTime) return;
    const checked = new Set(activityChecked);
    const live = new Map(activities.map(a => [a.uid, a]));
    setRows(previous => {
      let changed = false;
      const result: Activity[] = [];
      for (const a of previous) {
        const current = live.get(a.uid);
        if (blocked.includes(a.uid) || (checked.has(a.uid) && current?.nonce !== a.nonce)) {
          changed = true;
        } else if (current?.nonce === a.nonce && (current.expires > a.expires + 1000 || current.text !== a.text)) {
          changed = true;
          result.push(current);
        } else result.push(a);
      }
      return changed ? result : previous;
    });
  }, [activities, serverTime, activityChecked, blocked, paged, summary]);

  const showCard = (a: Activity, person: Person) => {
    // A card opened from a later page may be outside the lobby's sample.
    useIM.setState(s => ({
      people: { ...s.people, [a.uid]: person },
      activities: s.activities.some(other => other.uid === a.uid) ? s.activities : [...s.activities, a]
    }));
    onCard(a.uid);
  };

  const now = Date.now();
  const list = (paged ? rows : activities).filter(a => a.expires > now && !blocked.includes(a.uid));
  const liveCount = activityTotal ?? activities.length;
  const mine = activities.some(a => a.uid === uid);
  const liveStats = summary && serverTime >= summary.serverTime && (activityAgents || activityTotal === 0);
  const stats = liveStats ? activityAgents ?? [] : summary?.agents ?? [];
  const statsTotal = liveStats ? activityTotal ?? 0 : summary?.total ?? liveCount;
  const pills: AgentCount[] = [...stats];
  if (agent !== undefined && !pills.some(s => s.agent === agent)) {
    pills.push({ agent, count: 0 });
  }
  const relative = new Intl.RelativeTimeFormat(i18n.language, { numeric: "always" });
  const elapsed = (stamp: number) => {
    const mins = Math.floor((now - stamp) / 60000);
    if (mins < 1) return t("im.activity.now");
    return mins < 60 ? relative.format(-mins, "minute") : relative.format(-Math.floor(mins / 60), "hour");
  };

  return (
    <div className="im-moment-scroll" ref={scroll}>
      <div className="im-moment-column im-live-page">
        <header className="im-live-header">
          <div className="im-live-header-title">
            <span className={"im-peek-dot" + (liveCount > 0 ? "" : " is-idle")} aria-hidden="true" />
            <h2>{t("im.peek.title")}</h2>
            <span className="im-live-header-sub">{t("im.activity.sharing", { count: liveCount })}</span>
          </div>
          <button type="button" className="im-primary im-feed-cta" onClick={onEdit}>
            {mine ? <PencilLine size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}
            {t(mine ? "im.activity.edit" : "im.activity.publish")}
          </button>
        </header>

        {paged && (liveCount > 0 || query || agent !== undefined) && (
          <div className="im-live-toolbar">
            <div className="im-live-agent-pills" role="group" aria-label={t("im.activity.distribution")}>
              <button
                type="button"
                className="im-live-agent-pill"
                aria-pressed={agent === undefined}
                onClick={() => setAgent(undefined)}
              >
                <span>{t("im.feed.filterAll")}</span>
                <span className="im-live-pill-count">{statsTotal}</span>
              </button>
              {pills.map(stat => (
                <button
                  key={stat.agent || "__undisclosed"}
                  type="button"
                  className="im-live-agent-pill"
                  aria-pressed={agent === stat.agent}
                  onClick={() => setAgent(agent === stat.agent ? undefined : stat.agent)}
                >
                  {stat.agent && (
                    <AgentAvatar
                      adapter={inferAgentAdapter(stat.agent)}
                      className="im-live-pill-icon"
                      fallback={<Bot size={11} aria-hidden="true" />}
                    />
                  )}
                  <bdi>{stat.agent || t("im.activity.undisclosed")}</bdi>
                  <span className="im-live-pill-count">{stat.count}</span>
                </button>
              ))}
            </div>
            <div className="im-live-search">
              <label>
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={query}
                  maxLength={24}
                  placeholder={t("im.activity.search")}
                  aria-label={t("im.activity.search")}
                  onChange={e => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    className="im-live-search-clear"
                    aria-label={t("im.activity.clearSearch")}
                    onClick={() => setQuery("")}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                )}
              </label>
            </div>
          </div>
        )}

        {updated && (
          <div className="im-live-refresh-wrap">
            <button type="button" className="im-live-refresh" disabled={busy} onClick={() => void load()}>
              <ArrowUp size={13} aria-hidden="true" />
              {t("im.activity.refresh")}
            </button>
          </div>
        )}

        {list.length > 0 && (
          <div className="im-live-grid" aria-busy={paged && busy}>
            {list.map(a => {
              const person = activityChecked.includes(a.uid) ? people[a.uid] : profiles.current[a.uid] ?? people[a.uid];
              if (!person) return null;
              const name = person.name || a.uid;
              const isMine = a.uid === uid;
              return (
                <div className="im-live-card-wrap" key={a.uid} data-member={a.uid}>
                  <button
                    type="button"
                    className={"im-live-card" + (isMine ? " is-mine" : "")}
                    onClick={() => showCard(a, person)}
                  >
                    <span className="im-live-card-head">
                      <Avatar person={person} />
                      <span className="im-live-card-meta">
                        <span className="im-live-card-name-row">
                          <strong>{name}</strong>
                          {isMine && <span className="im-live-you-tag">{t("im.activity.you")}</span>}
                        </span>
                        <time>{elapsed(a.updated)}</time>
                      </span>
                      {a.agent && <AgentIdentityChip agent={a.agent} compact />}
                    </span>
                    <span className="im-live-card-text">
                      {a.text || t(a.agent ? "im.activity.using" : "im.social.working", { agent: a.agent })}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {paged && busy && !list.length ? (
          <div className="im-moment-empty">
            <span className="im-empty-icon"><Radio size={20} aria-hidden="true" /></span>
            <p role="status">{t("account.loading")}</p>
          </div>
        ) : error ? (
          <div className="im-moment-empty">
            <p role="alert">{t(error)}</p>
            <button type="button" className="im-secondary" onClick={() => void load(next)}>
              {t("account.retry")}
            </button>
          </div>
        ) : next ? (
          <button type="button" className="im-moment-more" disabled={busy} onClick={() => void load(next)}>
            {t("im.activity.more")}
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        ) : !list.length && (
          <div className="im-moment-empty">
            <span className="im-empty-icon"><Radio size={20} aria-hidden="true" /></span>
            <p role="status">{t(query || agent !== undefined ? "im.activity.noMatches" : "im.activity.empty")}</p>
            {!query && agent === undefined && (
              <button type="button" className="im-primary im-feed-cta" onClick={onEdit}>
                <Plus size={13} aria-hidden="true" />
                {t("im.activity.publish")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
