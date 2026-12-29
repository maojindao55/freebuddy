import type { ConnectionState, ConnectionStore } from "../stores/connectionStore";
import type { HostStore } from "../stores/hostStore";
import type { RunStore, RunStoreState } from "../stores/runStore";

/** The phone can stay connected to Relay throughout a desktop restart. Only a
 * new snapshot or host status confirms recovery, not a local project/run update. */
export function subscribeHostUpdates(store: HostStore, onChange: (freshOnline: boolean) => void): () => void {
  let previous = store.getState();
  return store.subscribe(next => {
    const prev = previous;
    previous = next;
    onChange(next.host?.online === true && (
      next.agents !== prev.agents || !prev.host?.online || next.host.serverTime !== prev.host.serverTime
    ));
  });
}

/** Ignore cursor-only updates on every frame. Diagnostics also signal pairing recovery. */
export function subscribeConnectionStatus(store: ConnectionStore, onChange: () => void): () => void {
  let previous = store.getState();
  const keys = (Object.keys(previous) as (keyof ConnectionState)[]).filter((key) => key !== "resumeFrom");
  return store.subscribe((next) => {
    const prev = previous;
    previous = next;
    if (keys.some((key) => prev[key] !== next[key])) onChange();
  });
}

/** Home, Conversations and Butler use run metadata and decisions, never the streamed output. */
function sameRunSummaries(prev: RunStoreState, next: RunStoreState): boolean {
  if (prev.decisionsById !== next.decisionsById || prev.runOrder.length !== next.runOrder.length) {
    return false;
  }
  for (const id of next.runOrder) {
    const a = prev.runsById[id];
    const b = next.runsById[id];
    if (!a || !b || a.status !== b.status || a.conversationId !== b.conversationId || a.agentId !== b.agentId) {
      return false;
    }
  }
  // Interleaved streams reorder runs. Only a change of the latest agent within a
  // conversation can change a row when the metadata itself is unchanged.
  if (next.runOrder.every((id, index) => id === prev.runOrder[index])) return true;
  const agents = latestRunAgents(next);
  for (const [id, agent] of latestRunAgents(prev)) {
    if (agents.get(id) !== agent) return false;
  }
  return true;
}

export function latestRunAgents(runs?: RunStoreState): Map<string, string> {
  const agents = new Map<string, string>();
  if (!runs) return agents;
  for (const id of runs.runOrder) {
    const run = runs.runsById[id];
    if (run?.agentId && !agents.has(run.conversationId)) {
      agents.set(run.conversationId, run.agentId);
    }
  }
  return agents;
}

export function subscribeRunSummaries(store: RunStore, render: () => void): () => void {
  let previous = store.getState();
  return store.subscribe((next) => {
    const prev = previous;
    previous = next;
    if (!sameRunSummaries(prev, next)) render();
  });
}
