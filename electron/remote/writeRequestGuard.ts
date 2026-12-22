import { createHash } from "node:crypto";
import type { Database as SqliteDatabase } from "better-sqlite3";
import {
  HOST_IDEMPOTENCY_PRUNE_INTERVAL_MS,
  pruneHostIdempotencyResults
} from "@freebuddy/storage-sqlite";
import {
  parseRemoteFrame,
  REMOTE_ID_RE as ID_RE,
  type RemoteErrorCode,
  type RpcRequestFrame
} from "@freebuddy/protocol/remote";
import { isTurnWriteMethod, validateTurnWriteParams } from "./turnWriteParams.js";

const RESERVE_SQL = `INSERT INTO host_idempotency_keys (key, result_json, created_at)
  VALUES (?, 'null', ?) ON CONFLICT(key) DO NOTHING`;
const REMOTE_KEY_NAMESPACE = "remote-write:v1:";
const lastPrunedAt = new WeakMap<SqliteDatabase, number>();

export interface RemoteWriteGuardOptions {
  database: SqliteDatabase | (() => SqliteDatabase);
  hostId: string;
  /** Identity bound to the already authenticated admin connection; never read from the RPC frame. */
  authenticatedAdminId: string;
  now?: () => number;
}

export type RemoteWriteGuardError = {
  code: RemoteErrorCode;
  message: string;
  retryable: false;
};

export type RemoteWriteGuardResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RemoteWriteGuardError };

type WriteAction<T> =
  | { persistReceipt?: false; run: (request: RpcRequestFrame) => Promise<T> | T }
  | { persistReceipt: true; run: (request: RpcRequestFrame, db: SqliteDatabase) => T };

function fail<T>(code: RemoteErrorCode, message: string): RemoteWriteGuardResult<T> {
  return { ok: false, error: { code, message, retryable: false } };
}

function tupleKey(adminId: string, hostId: string, method: string, idempotencyKey: string): string {
  const tuple = JSON.stringify([adminId, hostId, method, idempotencyKey]);
  return REMOTE_KEY_NAMESPACE + createHash("sha256").update(tuple, "utf8").digest("hex");
}

function timestampNanoseconds(value: string): bigint | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!match) return null;
  const secondMs = Date.parse(`${match[1]}Z`);
  if (!Number.isFinite(secondMs) || new Date(secondMs).toISOString().slice(0, 19) !== match[1]) return null;

  const fractionNs = BigInt((match[2] ?? "").padEnd(9, "0"));
  return BigInt(secondMs) * 1_000_000n + fractionNs;
}

/**
 * Main-process admission and durable at-most-once reservation, independent of transport.
 * Validate turn write parameters before reserving. The callback must enforce local resource
 * authorization and return an acknowledgement without waiting for a background run to complete.
 */
export function createRemoteWriteGuard({
  database, hostId, authenticatedAdminId, now = Date.now
}: RemoteWriteGuardOptions) {
  async function execute<T>(
      rawRequest: unknown,
      action: WriteAction<T>
    ): Promise<RemoteWriteGuardResult<T>> {
      let parsed;
      try {
        parsed = parseRemoteFrame(rawRequest);
      } catch {
        // Treat hostile non-JSON objects or parser coercion errors as a fixed v1 rejection.
        return fail("invalid_request", "Write request is invalid");
      }
      if (!parsed.ok) {
        if (parsed.error.code === "method_not_allowed") return fail("method_not_allowed", "Method is not in the v1 registry");
        if (parsed.error.code === "unsupported_version") return fail("unsupported_version", "Unsupported protocol version");
        return fail("invalid_request", "Write request is invalid");
      }
      if (parsed.value.type !== "rpc.request") return fail("invalid_request", "Expected a v1 RPC request");

      const request = parsed.value;
      if (typeof hostId !== "string" || !ID_RE.test(hostId) ||
          typeof authenticatedAdminId !== "string" || !authenticatedAdminId) {
        return fail("forbidden", "Authenticated write scope is unavailable");
      }
      if (request.hostId !== hostId) return fail("forbidden", "Request is not bound to this host");

      const method = request.payload.method;
      if (!isTurnWriteMethod(method)) {
        return fail("method_not_allowed", "This guard only accepts turn write methods");
      }
      // The shared parser validates the key's pattern after converting it to a string.
      if (!request.expiresAt || typeof request.idempotencyKey !== "string") {
        return fail("invalid_request", "Write request requires expiresAt and idempotencyKey");
      }

      const expiresAt = timestampNanoseconds(request.expiresAt);
      if (expiresAt === null) return fail("invalid_request", "Write request expiresAt is invalid");
      const nowMs = now();
      if (!Number.isSafeInteger(nowMs)) return fail("internal_error", "Write guard clock is unavailable");
      if (expiresAt <= BigInt(nowMs) * 1_000_000n) return fail("request_expired", "Write request has expired");

      try {
        if (!validateTurnWriteParams(method, request.payload.params)) {
          return fail("invalid_request", "Parameters do not match protocol/remote/v1");
        }
      } catch (error) {
        console.error(`[remote] write request validation unavailable for ${method}:`, error);
        return fail("internal_error", "Write request validation is unavailable");
      }

      const scopedKey = tupleKey(authenticatedAdminId, hostId, method, request.idempotencyKey);
      // Use the request deadline as the age of this receipt for the shared table's 24-hour
      // cleanup. This honors long v1 deadlines without retaining every receipt indefinitely.
      const retentionAnchor = new Date(Number(expiresAt / 1_000_000n)).toISOString();
      let db: SqliteDatabase;
      try {
        db = typeof database === "function" ? database() : database;
        // A caller-owned transaction could later roll back a reservation after the callback
        // has run. Reject that context; otherwise commit our immediate transaction before entry.
        if (db.inTransaction) return fail("internal_error", "Write guard storage is unavailable");
        if (nowMs - (lastPrunedAt.get(db) ?? -Infinity) >= HOST_IDEMPOTENCY_PRUNE_INTERVAL_MS) {
          pruneHostIdempotencyResults({
            db,
            owner: { ownerUserId: null, isAdmin: false },
            nowIso: () => new Date(nowMs).toISOString()
          });
          lastPrunedAt.set(db, nowMs);
        }
        if (action.persistReceipt) {
          // The synchronous local write and its acknowledgement commit together. A lost
          // response can be recovered even after a restart, and a rollback leaves no receipt.
          return db.transaction((): RemoteWriteGuardResult<T> => {
            const transactionTime = now();
            if (!Number.isSafeInteger(transactionTime)) return fail("internal_error", "Write guard clock is unavailable");
            if (expiresAt <= BigInt(transactionTime) * 1_000_000n) return fail("request_expired", "Write request has expired");
            const receipt = db.prepare("SELECT result_json FROM host_idempotency_keys WHERE key = ?")
              .get(scopedKey) as { result_json: string } | undefined;
            if (receipt) return { ok: true, value: JSON.parse(receipt.result_json) as T };
            const result = action.run(request, db);
            db.prepare("INSERT INTO host_idempotency_keys (key, result_json, created_at) VALUES (?, ?, ?)")
              .run(scopedKey, JSON.stringify(result), retentionAnchor);
            return { ok: true, value: result };
          }).immediate();
        }
        // There is no outer transaction. SQLite commits this single statement before returning.
        if (db.prepare(RESERVE_SQL).run(scopedKey, retentionAnchor).changes !== 1) {
          return fail("duplicate_request", "Write already reserved for this idempotency key");
        }
      } catch {
        return fail("internal_error", "Write guard storage is unavailable");
      }

      // A SQLite write can wait on a lock. If the deadline passed during that wait, this
      // callback never ran, so allow a later valid frame to reuse the same key.
      const committedAtMs = now();
      if (!Number.isSafeInteger(committedAtMs)) return fail("internal_error", "Write guard clock is unavailable");
      if (expiresAt <= BigInt(committedAtMs) * 1_000_000n) {
        try {
          db.prepare("DELETE FROM host_idempotency_keys WHERE key = ? AND created_at = ?")
            .run(scopedKey, retentionAnchor);
        } catch {
          // Keep the conservative receipt if storage cannot remove it.
        }
        return fail("request_expired", "Write request has expired");
      }

      try {
        return { ok: true, value: await action.run(request) };
      } catch {
        // Keep the durable reservation: retrying an action with an unknown outcome is unsafe.
        return fail("internal_error", "Write action did not complete");
      }
  }

  return {
    execute<T>(request: unknown, run: (request: RpcRequestFrame) => Promise<T> | T) {
      return execute<T>(request, { run });
    },
    executeWithReceipt<T>(request: unknown, run: (request: RpcRequestFrame, db: SqliteDatabase) => T) {
      return execute<T>(request, { persistReceipt: true, run });
    }
  };
}
