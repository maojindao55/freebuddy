import { useEffect } from "react";
import { create } from "zustand";
import { useAccountStore } from "./accountStore";

export interface Person {
  uid: string;
  name: string;
  avatar?: string;
  version: string;
  online: boolean;
  muted: boolean;
  bio: string;
  agents: string[];
}
export interface Excerpt {
  title: string;
  agent: string;
  turns: { role: "user" | "assistant"; text: string }[];
}
export interface Preview {
  id: number;
  sender: string;
  text: string;
  picture: boolean;
  title?: string;
}
export interface Post extends Preview {
  stamp: number;
  share?: Excerpt;
  quote?: Preview;
}
interface Room {
  peer: string;
  stamp: number;
  unread: number;
  latest: Preview;
}
interface Snapshot {
  joined: boolean;
  admin: boolean;
  mutedUntil: number;
  online: number;
  rooms: Room[];
  people: Record<string, Person>;
  messages: Post[];
  more: boolean;
  directory: string[];
  blocked: string[];
}
interface IMState extends Snapshot {
  uid: string;
  room: string;
  active: boolean;
  ready: boolean;
  loaded: boolean;
  search: string;
  error: string;
  pending: boolean;
  drafts: Record<string, string>;
}

const empty: IMState = {
  uid: "", room: "lobby", active: false, ready: false, loaded: false, joined: false, admin: false,
  mutedUntil: 0, online: 0, rooms: [], people: {}, messages: [], directory: [], blocked: [],
  search: "", error: "", more: false, pending: false, drafts: {}
};
export const useIM = create<IMState>(() => empty);
const { getState, setState } = useIM;
let revision = 0;

export function errorKey(e: unknown) {
  const code = e instanceof Error ? e.message : "";
  return "im." + (["unauthorized", "blocked", "muted", "invalid", "rate", "missing", "denied", "badImage"].includes(code)
    ? code : "unavailable");
}

export async function imCall<T = unknown>(uid: string, action: string, data: object = {}): Promise<T> {
  if (!uid || getState().uid !== uid) throw new Error("unauthorized");
  const result = await window.freebuddy?.account.im(action, { ...data, uid });
  if (getState().uid !== uid) throw new Error("unauthorized");
  if (!result || typeof result !== "object") throw new Error("unavailable");
  if ("error" in result) {
    if (result.error === "unauthorized") void useAccountStore.getState().refresh();
    throw new Error(String(result.error));
  }
  return result as T;
}

// Changing accounts, rooms or direction invalidates any older in-flight page.
// Server cursors are message IDs, so concurrent sends never shift a page.
export async function syncIM(mode: "refresh" | "join" | "older" | "reset" = "refresh") {
  const prev = getState();
  if (!prev.uid) return;
  const request = ++revision;
  const first = mode === "reset" || !prev.loaded;
  const before = mode === "older" ? prev.messages[0]?.id : undefined;
  const after = !first && !before && prev.active ? prev.messages.at(-1)?.id : undefined;
  setState({ pending: true });
  try {
    const snap = await imCall<Snapshot>(prev.uid, mode === "join" ? "join" : "sync", {
      room: prev.active ? prev.room : undefined, search: prev.search, before, after,
      avatars: Object.fromEntries(Object.values(prev.people).filter(p => p.avatar).slice(-400).map(p => [p.uid, p.version]))
    });
    if (request !== revision) return;
    if (!snap.joined) {
      setState({ ...empty, uid: prev.uid, active: prev.active, ready: true });
      return;
    }
    const people = prev.active && !first ? { ...prev.people } : {} as Record<string, Person>;
    for (const person of Object.values(snap.people)) {
      const old = prev.people[person.uid];
      if (!person.avatar && old?.version === person.version) person.avatar = old.avatar;
      people[person.uid] = person;
    }
    const changedBlocks = snap.blocked.join() !== prev.blocked.join();
    const messages = before ? [...snap.messages, ...prev.messages] : after ? [...prev.messages, ...snap.messages] : snap.messages;
    setState({
      ...snap, ready: true, pending: false, error: "", people,
      loaded: prev.active, more: after ? prev.more : snap.more,
      messages: changedBlocks ? messages.filter(m => !snap.blocked.includes(m.sender))
        .map(m => m.quote && snap.blocked.includes(m.quote.sender) ? { ...m, quote: undefined } : m) : messages
    });
    if (changedBlocks && !first && prev.active) void syncIM("reset");
    else if (after && snap.more) void syncIM();
  } catch (e) {
    if (request !== revision) return;
    if (prev.room !== "lobby" && e instanceof Error && ["blocked", "missing"].includes(e.message)) {
      openRoom("lobby");
      return;
    }
    setState({ pending: false, error: errorKey(e) });
  }
}

// Keep unfinished text in memory only. An account change clears the store.
export function saveIMDraft(uid: string, room: string, text: string) {
  if (getState().uid !== uid) return;
  const drafts = { ...getState().drafts };
  if (text) drafts[room] = text;
  else delete drafts[room];
  setState({ drafts });
}

export function openRoom(room: string) {
  setState({ room, search: "", loaded: false, messages: [], more: false });
  void syncIM();
}

export function searchIM(search: string) {
  setState({ search, directory: [] });
  void syncIM();
}

export function useIMSync(enabled: boolean, active: boolean) {
  const uid = useAccountStore(s => enabled ? s.session?.uid ?? "" : "");
  const unread = useIM(s => s.uid === uid ? s.rooms.reduce((sum, r) => sum + r.unread, 0) : 0);
  useEffect(() => {
    if (getState().uid !== uid) setState({ ...empty, uid });
    setState({ active, search: "", pending: false });
    if (!uid) return;
    void syncIM();
    const refresh = () => {
      const s = getState();
      if (!s.pending && (active || s.joined || !s.ready)) void syncIM();
    };
    const timer = window.setInterval(refresh, active ? 3000 : 18000);
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      revision++;
      window.clearInterval(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [uid, active]);
  return unread;
}
