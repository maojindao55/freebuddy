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
export interface Activity {
  uid: string;
  nonce: string;
  text: string;
  agent: string;
  linked: boolean;
  updated: number;
  expires: number;
}
export interface LocalRun {
  conversationId: string;
  messageId: string;
}
export type BriefItemKind = "done" | "progress" | "blocked";
export interface BriefItem {
  kind?: BriefItemKind;
  title: string;
  agent?: string;
}
export interface BriefAgent {
  name: string;
  adapter?: string;
  runs: number;
}
export interface BriefShare {
  date: string;
  headline: string;
  summary?: string;
  source?: "llm" | "rule";
  runs?: number;
  conversations?: number;
  files?: number;
  tokens?: number;
  agents?: BriefAgent[];
  items: BriefItem[];
}
export type SessionTopicStatus = "done" | "open" | "blocked" | "abandoned";
export interface SessionTopic {
  title: string;
  status?: SessionTopicStatus;
  turns?: number;
}
export interface SessionShare {
  title: string;
  agent?: string;
  adapter?: string;
  model?: string;
  seconds?: number;
  tokens?: number;
  turns?: number;
  files?: number;
  source?: "llm" | "rule";
  topics: SessionTopic[];
}
export type MomentKind = "session" | "brief";
export type ReactionKind = "fire" | "peek" | "lol";
export type SocialView = "feed" | "live" | "mine" | "alerts";
export type SharingMode = "off" | "status" | "agent" | "title";
interface Snapshot {
  momentUnread?: number;
  momentLatest?: number;
  activities: Activity[];
  activityTotal?: number;
  activityAgents?: { agent: string; count: number }[];
  serverTime: number;
  joined: boolean;
  admin: boolean;
  mutedUntil: number;
  people: Record<string, Person>;
  blocked: string[];
}
interface IMState extends Snapshot {
  socialView: SocialView;
  sharing: SharingMode;
  momentSeen: number;
  uid: string;
  active: boolean;
  ready: boolean;
  error: string;
  pending: boolean;
  activityEnabled: boolean;
  activityBoardOpen: boolean;
  activityWatch: string[];
  activityChecked: string[];
  tracked?: LocalRun & { nonce: string; automatic?: boolean; text?: string; titleUnsupported?: boolean };
}

const empty: IMState = {
  socialView: "feed", sharing: "off", momentUnread: undefined, momentLatest: 0, momentSeen: 0,
  activities: [], activityTotal: undefined, activityWatch: [], activityChecked: [], activityBoardOpen: false, activityAgents: undefined,
  serverTime: 0, activityEnabled: false, tracked: undefined,
  uid: "", active: false, ready: false, joined: false, admin: false,
  mutedUntil: 0, people: {}, blocked: [], error: "", pending: false
};
export const useIM = create<IMState>(() => empty);
const { getState, setState } = useIM;
let revision = 0;

export function errorKey(e: unknown) {
  const code = e instanceof Error ? e.message : "";
  return "im." + (["unauthorized", "muted", "invalid", "rate", "missing", "denied", "badImage", "imageQuota", "storageFull"].includes(code)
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

// Changing accounts invalidates any older in-flight sync.
export async function syncIM(mode: "refresh" | "join" | "reset" = "refresh") {
  const prev = getState();
  if (!prev.uid) return;
  const request = ++revision;
  const watch = prev.active && prev.activityTotal !== undefined ? prev.activityWatch : [];
  setState({ pending: true });
  try {
    const snap = await imCall<Snapshot>(prev.uid, mode === "join" ? "join" : "sync", {
      active: prev.active || undefined,
      activityPulse: prev.tracked?.nonce,
      activityWatch: watch.length ? watch : undefined,
      activityStats: prev.active && prev.activityBoardOpen && prev.activityTotal !== undefined ? true : undefined,
      avatars: Object.fromEntries(Object.values(prev.people).filter(p => p.avatar).slice(-400).map(p => [p.uid, p.version]))
    });
    if (request !== revision) return;
    if (!snap.joined) {
      setState({ ...empty, uid: prev.uid, active: prev.active, ready: true, sharing: prev.sharing, momentSeen: prev.momentSeen, momentUnread: snap.momentUnread });
      return;
    }
    const changedBlocks = snap.blocked.join() !== prev.blocked.join() || mode === "reset";
    const people = prev.active && !changedBlocks ? { ...getState().people } : {} as Record<string, Person>;
    for (const person of Object.values(snap.people)) {
      const old = prev.people[person.uid];
      if (!person.avatar && old?.version === person.version) person.avatar = old.avatar;
      people[person.uid] = person;
    }
    // Never merge withdrawn activity into the profile cache. The server clock
    // determines the remaining lifetime, even if the desktop clock is skewed.
    const offset = Date.now() - snap.serverTime;
    const activities = (snap.activities ?? []).map(a => ({ ...a, expires: a.expires + offset, updated: a.updated + offset }));
    const tracked = activities.some(a => a.uid === prev.uid && a.linked && a.nonce === prev.tracked?.nonce)
      ? prev.tracked : undefined;
    setState({
      ...snap, momentUnread: snap.momentUnread, momentLatest: snap.momentLatest ?? 0, activities, tracked, activityEnabled: Array.isArray(snap.activities),
      activityTotal: snap.activityTotal, activityAgents: snap.activityAgents, activityChecked: watch,
      ready: true, pending: false, error: "", people
    });
  } catch (e) {
    if (request !== revision) return;
    setState({ pending: false, error: errorKey(e) });
  }
}

export async function publishActivity(uid: string, text: string, agent: string, minutes: number, run?: LocalRun) {
  const nonce = crypto.randomUUID();
  // Never forward the local run, task title, conversation or workspace to IM.
  await imCall(uid, "activity", { enable: true, text: text.trim(), agent: agent.trim(), minutes: run ? 0 : minutes, nonce });
  setState({ tracked: run ? { conversationId: run.conversationId, messageId: run.messageId, nonce } : undefined });
  await syncIM();
}

export async function endActivity(uid: string, nonce: string) {
  if (getState().uid !== uid) return;
  // Stop renewing immediately. If the request fails, the short lease still expires.
  if (getState().tracked?.nonce === nonce) {
    revision++;
    setState({ tracked: undefined, pending: false });
  }
  await imCall(uid, "activity", { enable: false, nonce });
  setState(s => ({ activities: s.activities.filter(a => a.uid !== uid || a.nonce !== nonce) }));
  await syncIM();
}

export function selectSocialView(socialView: SocialView) {
  setState({ socialView });
}

const sharingKey = (uid: string) => "im.statusSharing." + uid;
const momentSeenKey = (uid: string) => "im.momentSeen." + uid;

function readMomentSeen(uid: string): number {
  try {
    const raw = uid ? Number(localStorage.getItem(momentSeenKey(uid))) : 0;
    return Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
  } catch { return 0; }
}

export function markMomentsSeen(uid: string, id: number) {
  if (!uid || !Number.isSafeInteger(id) || id <= 0) return;
  const state = getState();
  const next = Math.max(state.uid === uid ? state.momentSeen : readMomentSeen(uid), id);
  try { localStorage.setItem(momentSeenKey(uid), String(next)); } catch { /* In-memory only. */ }
  if (state.uid === uid && next !== state.momentSeen) setState({ momentSeen: next });
}

function sharingMode(uid: string): SharingMode {
  try {
    const saved = uid && localStorage.getItem(sharingKey(uid));
    if (saved === "status" || saved === "agent" || saved === "title") return saved;
  } catch { /* Default to private if storage is unavailable. */ }
  return "off";
}

export function setSharingMode(uid: string, sharing: SharingMode) {
  if (!uid || getState().uid !== uid) return;
  try { localStorage.setItem(sharingKey(uid), sharing); } catch { /* In-memory only. */ }
  const tracked = getState().tracked;
  setState({ sharing });
  if (tracked?.automatic) void endActivity(uid, tracked.nonce).catch(() => {});
}

// Automatic status never serializes the local run IDs, paths or messages.
// Title text is only sent when the user explicitly opts into "title" mode.
// A late response cannot revive an ended run, undo an opt-out or replace a manual status.
export async function startAutoStatus(uid: string, run: LocalRun, agent: string, stillRunning: () => boolean, text = "") {
  const state = getState();
  const { sharing } = state;
  if (!uid || state.uid !== uid || sharing === "off" || !state.joined || state.momentUnread === undefined ||
    state.tracked || state.activities.some(a => a.uid === uid) || !stillRunning()) return;
  const nonce = crypto.randomUUID();
  const publishedAgent = sharing === "agent" || sharing === "title" ? agent : "";
  let publishedText = sharing === "title" ? text.trim() : "";
  let titleUnsupported = false;
  const send = (nextText: string) => imCall(uid, "activity", {
    enable: true,
    automatic: true,
    nonce,
    minutes: 0,
    agent: publishedAgent,
    ...(nextText ? { text: nextText } : {})
  });
  try {
    await send(publishedText);
  } catch (e) {
    if (publishedText && e instanceof Error && e.message === "invalid") {
      publishedText = "";
      titleUnsupported = true;
      await send("");
    } else {
      throw e;
    }
  }
  const current = getState();
  if (current.uid !== uid) return;
  if (current.sharing !== sharing || current.tracked || !stillRunning()) {
    await endActivity(uid, nonce);
    return;
  }
  setState({
    tracked: {
      conversationId: run.conversationId,
      messageId: run.messageId,
      nonce,
      automatic: true,
      text: publishedText,
      ...(titleUnsupported ? { titleUnsupported: true } : {})
    }
  });
  await syncIM();
}

export async function updateAutoStatus(uid: string, run: LocalRun, text: string, stillRunning: () => boolean) {
  const state = getState();
  const { tracked, sharing } = state;
  if (!uid || state.uid !== uid || sharing !== "title" || !tracked?.automatic || tracked.titleUnsupported ||
    tracked.conversationId !== run.conversationId || tracked.messageId !== run.messageId || !stillRunning()) return;
  const nextText = text.trim();
  if (nextText === (tracked.text ?? "")) return;
  const nonce = tracked.nonce;
  await imCall(uid, "activity", {
    enable: true,
    automatic: true,
    update: true,
    nonce,
    minutes: 0,
    text: nextText
  });
  const current = getState();
  if (current.uid !== uid || current.sharing !== "title" || current.tracked?.nonce !== nonce || !stillRunning()) return;
  setState(s => ({
    tracked: s.tracked?.nonce === nonce ? { ...s.tracked, text: nextText } : s.tracked,
    activities: s.activities.map(a => a.uid === uid && a.nonce === nonce ? { ...a, text: nextText } : a)
  }));
  await syncIM();
}

export function useIMSync(enabled: boolean, active: boolean) {
  const uid = useAccountStore(s => enabled ? s.session?.uid ?? "" : "");
  const nextExpiry = useIM(s => s.activities.reduce((min, a) => Math.min(min, a.expires), Infinity));
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(() => {
      const now = Date.now();
      setState(s => ({ activities: s.activities.filter(a => a.expires > now) }));
    }, Math.max(0, nextExpiry - Date.now()) + 20);
    return () => window.clearTimeout(timer);
  }, [nextExpiry]);
  useEffect(() => {
    if (getState().uid !== uid) setState({ ...empty, uid, sharing: sharingMode(uid), momentSeen: readMomentSeen(uid) });
    setState({ active, pending: false, ...(!active && { socialView: "feed" as const }) });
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
}
