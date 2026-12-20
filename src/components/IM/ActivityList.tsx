import { useCallback, useEffect, useRef, useState } from "react";
import { Drawer } from "antd";
import { ArrowUp, ChevronRight, MessagesSquare, Radio, Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { errorKey, imCall, openRoom, useIM, type Activity, type Person } from "@/store/imStore";
import { Avatar } from "./Avatar";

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

function AgentStats({ counts, total, agent, choose }: {
  counts: AgentCount[]; total: number; agent?: string; choose(agent?: string): void;
}) {
  const { t } = useTranslation();
  const top = counts.slice(0, 3);
  const rest = total - top.reduce((sum, stat) => sum + stat.count, 0);
  return <section className="im-agent-stats" aria-label={t("im.activity.distribution")}>
    <div><strong>{t("im.activity.distribution")}</strong><small>{t("im.activity.visibleOnly")}</small></div>
    {top.map(stat => <button key={stat.agent} aria-pressed={agent === stat.agent}
      onClick={() => choose(agent === stat.agent ? undefined : stat.agent)}>
      <bdi>{stat.agent || t("im.activity.undisclosed")}</bdi>
      <span><i style={{ width: (100 * stat.count / total) + "%" }} /></span>
      <strong>{stat.count}</strong>
    </button>)}
    {rest > 0 && <div className="im-other-agents">
      <span>{t("im.activity.other")}</span>
      <span><i style={{ width: (100 * rest / total) + "%" }} /></span>
      <strong>{rest}</strong>
    </div>}
  </section>;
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

export function ActivityList({ close, onCard }: { close(): void; onCard(id: string): void }) {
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
        } else if (current?.nonce === a.nonce && current.expires > a.expires + 1000) {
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
  const liveStats = summary && serverTime >= summary.serverTime && (activityAgents || activityTotal === 0);
  const stats = liveStats ? activityAgents ?? [] : summary?.agents ?? [];
  const relative = new Intl.RelativeTimeFormat(i18n.language, { numeric: "always" });
  const elapsed = (stamp: number) => {
    const mins = Math.floor((now - stamp) / 60000);
    if (mins < 1) return t("im.activity.now");
    return mins < 60 ? relative.format(-mins, "minute") : relative.format(-Math.floor(mins / 60), "hour");
  };

  return <Drawer open placement="right" size="min(448px, 100vw)" onClose={close} rootClassName="im-board"
    closable={false} styles={{ body: { padding: 0, display: "flex" }, header: { padding: "15px 20px" } }}
    title={<div className="im-board-title"><Radio size={18} />{t("im.activity.board")}
      <span>{t("im.activity.sharing", { count: activityTotal ?? activities.length })}</span>
      <button aria-label={t("im.activity.close")} onClick={close}><X size={17} /></button>
    </div>}>
    <div className="im-dialog im-board-body">
      {paged && <>
        {summary && !!stats.length && <AgentStats counts={stats} total={liveStats ? activityTotal ?? 0 : summary.total} agent={agent} choose={setAgent} />}
        <div className="im-board-tools">
          <label><Search size={15} />
            <input type="search" value={query} maxLength={24} placeholder={t("im.activity.search")}
              aria-label={t("im.activity.search")} onChange={e => setQuery(e.target.value)} />
          </label>
          <select value={agent === undefined ? "*" : "=" + agent} aria-label={t("im.activity.agent")}
            onChange={e => setAgent(e.target.value === "*" ? undefined : e.target.value.slice(1))}>
            <option value="*">{t("im.activity.all")}</option>
            {[...new Set([...stats.map(stat => stat.agent), ...(agent === undefined ? [] : [agent])])].map(name =>
              <option key={name} value={"=" + name}>{name || t("im.activity.undisclosed")}</option>)}
          </select>
        </div>
      </>}
      <div className="im-board-window">
        {updated && <button className="im-board-refresh" disabled={busy} onClick={() => load()}>
          <ArrowUp size={13} />{t("im.activity.refresh")}
        </button>}
        <div className="im-board-results" ref={scroll} aria-busy={paged && busy}>
          {list.map(a => {
            const person = activityChecked.includes(a.uid) ? people[a.uid] : profiles.current[a.uid] ?? people[a.uid];
            if (!person) return null;
            const name = person.name || a.uid;
            return <div className="im-activity-member" key={a.uid} data-member={a.uid}>
              <button className="im-row" onClick={() => showCard(a, person)}>
                <Avatar person={person} />
                <span className="im-expand">
                  <span className="im-activity-person"><strong>{name}</strong>
                    {a.agent && <bdi>{a.agent}</bdi>}
                  </span>
                  <span className="im-text">{a.text || t("im.activity.using", { agent: a.agent })}</span>
                  <small>{elapsed(a.updated)}</small>
                </span>
              </button>
              {a.uid !== uid && <button className="im-board-dm" title={t("im.dm")} aria-label={t("im.dm") + " · " + name}
                onClick={() => { close(); openRoom(a.uid); }}><MessagesSquare size={16} /></button>}
            </div>;
          })}
          {paged && busy ? <small role="status">{t("account.loading")}</small>
            : error ? <button onClick={() => load(next)}>{t(error)} · {t("account.retry")}</button>
            : next ? <button className="im-board-more" onClick={() => load(next)}>{t("im.activity.more")}<ChevronRight size={14} /></button>
            : !list.length && <small role="status">{t(query || agent !== undefined ? "im.activity.noMatches" : "im.activity.empty")}</small>}
        </div>
      </div>
    </div>
  </Drawer>;
}
