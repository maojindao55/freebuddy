import { randomBytes } from "node:crypto";
import { MAX_FRAME_BYTES, REMOTE_PROTOCOL_VERSION, type EventFrame, type RemoteEventName } from "@freebuddy/protocol/remote";

export interface RemoteEventInput { name: RemoteEventName; data: Record<string, unknown>; }

/** Local-only bounded replay state. Payloads are never written to Relay or disk. */
export class EventRingBuffer {
  private entries: Array<EventFrame> = [];
  private nextSeq = 0;
  constructor(private readonly hostId: string, private readonly maxEntries = 2048, private readonly maxAgeMs = 600_000, private readonly now: () => number = Date.now) {}
  publish(input: RemoteEventInput): EventFrame[] {
    const candidate = {
      v: REMOTE_PROTOCOL_VERSION,
      type: "event" as const,
      id: `msg_${randomBytes(12).toString("base64url")}`,
      hostId: this.hostId,
      sentAt: new Date(this.now()).toISOString(),
      seq: this.nextSeq,
      payload: { name: input.name, data: input.data }
    } as unknown as EventFrame;
    // Enforce the protocol's 256 KiB frame limit on the serialized envelope;
    // chunk-level 32 KiB bounds are enforced by stream projection before publish.
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > MAX_FRAME_BYTES) return [];
    this.nextSeq += 1;
    this.entries.push(candidate);
    this.prune();
    return [candidate];
  }
  resume(afterSeq: number): EventFrame[] | null {
    this.prune();
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return null;
    // A client cursor from a future host epoch cannot be replayed safely.
    if (afterSeq >= this.nextSeq) return null;
    if (this.entries.length === 0) return afterSeq === this.nextSeq - 1 ? [] : null;
    if (afterSeq < this.entries[0].seq - 1) return null;
    return this.entries.filter(entry => entry.seq > afterSeq);
  }
  baseSeq(): number { this.prune(); return this.nextSeq; }
  private prune(): void { const cutoff = this.now() - this.maxAgeMs; while (this.entries.length > this.maxEntries || (this.entries[0] && Date.parse(this.entries[0].sentAt) < cutoff)) this.entries.shift(); }
}
