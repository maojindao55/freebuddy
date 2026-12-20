import Database, { type Database as DB } from "better-sqlite3";
import { electronModule } from "../shared/electronModule.js";
import path from "node:path";
import fs from "node:fs";
import {
  installHostIdempotencySchema,
  pruneHostIdempotencyResults
} from "@freebuddy/storage-sqlite";
import { cleanupOrphanHandoffTranscriptSnapshots } from "../shared/handoffTranscript.js";
import { pruneOldLogs, LOG_RETENTION_DAYS } from "../shared/debugLogCore.js";

let dbInstance: DB | null = null;

// `ELECTRON_RUN_AS_NODE` intentionally exposes the Electron package as its
// executable path. Database tests inject their database before this is read,
// so defer the real Electron-only lookup until a persistent database is needed.
function electronAppPath(name: Parameters<NonNullable<ReturnType<typeof electronModule>>["app"]["getPath"]>[0]): string {
  const app = electronModule()?.app;
  if (!app) throw new Error("Electron app APIs are unavailable before database initialization");
  return app.getPath(name);
}

export function setDbForTest(db: DB | null): void {
  dbInstance = db;
}

export function getDb(): DB {
  if (dbInstance) return dbInstance;

  const dir = path.join(electronAppPath("userData"), "freebuddy");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "freebuddy.db");

  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  recoverInterruptedFileCaptures(db);
  // Never resume unattended work after restarting the application.
  recoverMessageQueues(db);
  recoverInterruptedButlerDispatches(db);
  const transcriptRows = db
    .prepare(
      `SELECT transcript_path FROM handoff_briefs WHERE transcript_path IS NOT NULL
       UNION
       SELECT transcript_path FROM conversation_context_snapshots
       WHERE transcript_path IS NOT NULL`
    )
    .all() as Array<{ transcript_path: string }>;
  cleanupOrphanHandoffTranscriptSnapshots(
    dir,
    transcriptRows.map((row) => row.transcript_path)
  );
  try {
    pruneOldLogs(getLogDir(), LOG_RETENTION_DAYS);
  } catch {
    /* best-effort: log cleanup must never block startup */
  }
  dbInstance = db;
  return db;
}

export function getDataDir(): string {
  const dir = path.join(electronAppPath("userData"), "freebuddy");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function recoverMessageQueues(db: DB): void {
  db.transaction(() => {
    db.exec(`UPDATE conversation_queue_state SET paused = 1, reason = 'restart';
      UPDATE conversation_message_queue SET claim_token = NULL;`);
  })();
}

export function recoverInterruptedButlerDispatches(db: DB): number {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE butler_dispatched_tasks
       SET status = 'failed',
           ended_at = COALESCE(ended_at, ?),
           error = COALESCE(error, 'Interrupted by application restart')
       WHERE status = 'running'`
    )
    .run(now);
  return result.changes;
}

export function getLogDir(): string {
  const dir = path.join(getDataDir(), "cli-logs");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** An interrupted turn must never acquire an ending version from today's disk. */
export function recoverInterruptedFileCaptures(db: DB): void {
  db.transaction(() => {
    db.prepare(`UPDATE turn_file_versions SET before_blob = NULL, after_blob = NULL, after_version = NULL, changed = 0 WHERE task_id IN
      (SELECT task_id FROM turn_file_capture_runs WHERE state IN ('preparing', 'running', 'finalizing'))`).run();
    db.prepare(`UPDATE turn_file_capture_runs SET state = 'incomplete', complete = 0, reason = 'interrupted'
      WHERE state IN ('preparing', 'running', 'finalizing')`).run();
  })();
}

export function migrate(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cli_executor_overrides (
      id TEXT PRIMARY KEY,
      base_adapter TEXT,
      label TEXT,
      binary TEXT,
      extra_args TEXT,
      env TEXT,
      install_hint TEXT,
      docs_url TEXT,
      enabled INTEGER DEFAULT 1,
      codex_byok TEXT,
      claude_byok TEXT,
      deepseek_byok TEXT,
      skill_ids TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL,
      version TEXT NOT NULL,
      source TEXT NOT NULL,
      root_path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      trusted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      market_provider TEXT,
      market_skill_id TEXT,
      market_slug TEXT,
      market_version TEXT,
      market_url TEXT,
      market_content_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_skills_source_name
      ON skills(source, name);

    CREATE TABLE IF NOT EXISTS cli_runtimes (
      adapter TEXT PRIMARY KEY,
      installed INTEGER NOT NULL DEFAULT 0,
      binary_path TEXT,
      version TEXT,
      latest_version TEXT,
      update_status TEXT,
      last_update_check_at TEXT,
      last_update_error TEXT,
      last_check_at TEXT,
      last_run_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cli_tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      adapter TEXT NOT NULL,
      status TEXT NOT NULL,
      cwd TEXT,
      prompt TEXT NOT NULL,
      prompt_summary TEXT,
      session_id TEXT,
      tool_session_id TEXT,
      pid INTEGER,
      exit_code INTEGER,
      error_message TEXT,
      log_path TEXT,
      started_at TEXT,
      ended_at TEXT,
      owner_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cli_tasks_agent ON cli_tasks(agent_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_cli_tasks_status ON cli_tasks(status);
    CREATE INDEX IF NOT EXISTS idx_cli_tasks_tool_session
      ON cli_tasks(adapter, tool_session_id);

    -- tokscale reports absolute usage by the native agent session. Keep the
    -- FreeBuddy ownership link separate from usage snapshots so rescans never
    -- double-count a session that is resumed by multiple cli_tasks.
    CREATE TABLE IF NOT EXISTS agent_usage_sessions (
      client TEXT NOT NULL,
      session_key TEXT NOT NULL,
      tool_session_id TEXT NOT NULL,
      adapter TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      first_task_id TEXT NOT NULL,
      last_task_id TEXT NOT NULL,
      ambiguous INTEGER NOT NULL DEFAULT 0,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY(client, session_key)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_usage_sessions_agent
      ON agent_usage_sessions(agent_id, last_seen_at DESC);

    CREATE TABLE IF NOT EXISTS agent_usage_snapshots (
      client TEXT NOT NULL,
      session_key TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      provider_id TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      first_observed_at TEXT NOT NULL,
      scanned_at TEXT NOT NULL,
      PRIMARY KEY(client, session_key, model_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_usage_snapshots_scanned
      ON agent_usage_snapshots(scanned_at DESC);

    -- Filtered tokscale reports remain absolute within their requested range.
    -- Keep one replaceable cache per range so switching dashboard periods does
    -- not corrupt the all-time session snapshots above.
    CREATE TABLE IF NOT EXISTS agent_usage_period_snapshots (
      usage_period TEXT NOT NULL,
      client TEXT NOT NULL,
      session_key TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      provider_id TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      scanned_at TEXT NOT NULL,
      PRIMARY KEY(usage_period, client, session_key, model_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_usage_period_snapshots_scanned
      ON agent_usage_period_snapshots(usage_period, scanned_at DESC);

    -- Daily totals power the overall trend independently of Agent attribution.
    -- Keep the client dimension so disconnecting Cursor can remove its share.
    CREATE TABLE IF NOT EXISTS agent_usage_daily_snapshots (
      usage_period TEXT NOT NULL,
      usage_date TEXT NOT NULL,
      client TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      scanned_at TEXT NOT NULL,
      PRIMARY KEY(usage_period, usage_date, client)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_usage_daily_snapshots_date
      ON agent_usage_daily_snapshots(usage_period, usage_date);

    CREATE TABLE IF NOT EXISTS agent_usage_hourly_snapshots (
      usage_hour TEXT PRIMARY KEY,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      scanned_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_usage_scan_state (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_usage_period_scan_state (
      usage_period TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cli_tool_sessions (
      key TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      adapter TEXT NOT NULL,
      session_id TEXT NOT NULL,
      title TEXT,
      owner_id TEXT,
      account_id TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cli_agent_accounts (
      id TEXT PRIMARY KEY,
      adapter TEXT NOT NULL,
      label TEXT NOT NULL,
      account_identity TEXT,
      auth_method TEXT,
      storage_mode TEXT NOT NULL,
      credential_encrypted TEXT,
      profile_dir TEXT,
      is_active INTEGER NOT NULL DEFAULT 0,
      quota_snapshot TEXT,
      quota_updated_at TEXT,
      last_used_at TEXT,
      last_synced_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cli_agent_accounts_adapter
      ON cli_agent_accounts(adapter, is_active DESC, updated_at DESC);
    UPDATE cli_agent_accounts
       SET label = substr(label, 1, length(label) - 13)
     WHERE label LIKE '% (auto-saved)' AND length(label) > 13;

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      adapter TEXT NOT NULL,
      cwd TEXT,
      approval_mode TEXT,
      config_option_overrides TEXT,
      skill_snapshot TEXT,
      title_source TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_message_at TEXT,
      source_conversation_id TEXT,
      source_agent_id TEXT,
      source_agent_name TEXT,
      source_adapter TEXT,
      source_brief_id TEXT,
      owner_id TEXT,
      project_id TEXT,
      kind TEXT NOT NULL DEFAULT 'default',
      metadata TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      pinned_at TEXT,
      todo INTEGER NOT NULL DEFAULT 0,
      todo_at TEXT,
      sort_position INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_conversations_updated
      ON conversations(archived, updated_at DESC);

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      folders TEXT NOT NULL,
      primary_path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL,
      content TEXT NOT NULL,
      attachments TEXT,
      skill_snapshot TEXT,
      task_id TEXT,
      agent_id TEXT,
      agent_name TEXT,
      adapter TEXT,
      role_label TEXT,
      workflow_run_id TEXT,
      workflow_step_row_id TEXT,
      author_username TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv_time
      ON conversation_messages(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_messages_conv_role_time
      ON conversation_messages(conversation_id, role, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_conv_task_time
      ON conversation_messages(conversation_id, created_at DESC)
      WHERE role = 'assistant' AND task_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_messages_task_conv
      ON conversation_messages(task_id, conversation_id)
      WHERE task_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS conversation_queue_state (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
      paused INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS conversation_message_queue (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      attachments TEXT NOT NULL DEFAULT '[]',
      user_message_id TEXT NOT NULL UNIQUE,
      assistant_message_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      claim_token TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_message_queue_conversation
      ON conversation_message_queue(conversation_id, sequence);
    CREATE TABLE IF NOT EXISTS conversation_queue_receipts (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      payload_hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS file_edit_blobs (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      blob_key TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      entry_index INTEGER NOT NULL,
      path TEXT NOT NULL,
      action TEXT NOT NULL,
      partial INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      counts TEXT,
      payload BLOB NOT NULL,
      FOREIGN KEY(conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_file_edits_task
      ON file_edit_blobs(conversation_id, task_id, active, status, sequence);
    CREATE INDEX IF NOT EXISTS idx_file_edits_tool
      ON file_edit_blobs(conversation_id, task_id, tool_call_id, active);

    CREATE TABLE IF NOT EXISTS turn_file_capture_runs (
      task_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      owner_key TEXT NOT NULL,
      roots TEXT NOT NULL,
      state TEXT NOT NULL,
      complete INTEGER NOT NULL DEFAULT 0,
      overlapping INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER NOT NULL,
      sealed_at INTEGER,
      reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_turn_capture_conversation ON turn_file_capture_runs(conversation_id);
    CREATE TABLE IF NOT EXISTS file_version_blobs (
      blob_key TEXT PRIMARY KEY,
      owner_key TEXT NOT NULL,
      payload BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turn_file_versions (
      task_id TEXT NOT NULL REFERENCES turn_file_capture_runs(task_id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      identity TEXT NOT NULL,
      before_version TEXT NOT NULL,
      after_version TEXT,
      before_blob TEXT REFERENCES file_version_blobs(blob_key),
      after_blob TEXT REFERENCES file_version_blobs(blob_key),
      changed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(task_id, identity)
    );
    CREATE INDEX IF NOT EXISTS idx_turn_versions_before_blob ON turn_file_versions(before_blob);
    CREATE INDEX IF NOT EXISTS idx_turn_versions_after_blob ON turn_file_versions(after_blob);
    CREATE TRIGGER IF NOT EXISTS turn_versions_gc_delete AFTER DELETE ON turn_file_versions BEGIN
      DELETE FROM file_version_blobs WHERE blob_key IN (OLD.before_blob, OLD.after_blob)
        AND NOT EXISTS (SELECT 1 FROM turn_file_versions WHERE before_blob = blob_key OR after_blob = blob_key);
    END;
    CREATE TRIGGER IF NOT EXISTS turn_versions_gc_update AFTER UPDATE OF before_blob, after_blob ON turn_file_versions BEGIN
      DELETE FROM file_version_blobs WHERE blob_key IN (OLD.before_blob, OLD.after_blob)
        AND NOT EXISTS (SELECT 1 FROM turn_file_versions WHERE before_blob = blob_key OR after_blob = blob_key);
    END;

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS feed_sources (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      url TEXT NOT NULL UNIQUE,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_fetched_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS feed_items (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      title TEXT NOT NULL,
      link TEXT NOT NULL,
      summary TEXT,
      author TEXT,
      published_at TEXT,
      raw_id TEXT,
      read_at TEXT,
      interpreted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(source_id) REFERENCES feed_sources(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_feed_items_latest
      ON feed_items(COALESCE(published_at, created_at) DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_feed_items_source_link
      ON feed_items(source_id, link);

    CREATE TABLE IF NOT EXISTS info_card_snapshots (
      card_id TEXT PRIMARY KEY,
      source_url TEXT,
      payload_json TEXT NOT NULL DEFAULT '[]',
      fetched_at TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workflow_runs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      name TEXT NOT NULL,
      goal TEXT NOT NULL,
      status TEXT NOT NULL,
      cwd TEXT,
      template TEXT,
      loop_index INTEGER NOT NULL DEFAULT 0,
      max_loops INTEGER NOT NULL DEFAULT 1,
      plan_json TEXT NOT NULL,
      summary TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      ended_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_conversation
      ON workflow_runs(conversation_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS workflow_steps (
      id TEXT PRIMARY KEY,
      workflow_run_id TEXT NOT NULL,
      phase_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      title TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      adapter TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      prompt TEXT NOT NULL,
      depends_on TEXT,
      target_paths TEXT,
      summary TEXT,
      result_json TEXT,
      cli_task_id TEXT,
      tool_session_id TEXT,
      started_at TEXT,
      ended_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(workflow_run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_steps_run
      ON workflow_steps(workflow_run_id, phase_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_steps_task
      ON workflow_steps(cli_task_id);

    CREATE TABLE IF NOT EXISTS workflow_teams (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      icon TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL,
      roles_json TEXT NOT NULL,
      template_json TEXT NOT NULL,
      policy_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      time_local TEXT NOT NULL,
      schedule_type TEXT NOT NULL DEFAULT 'daily',
      schedule_date TEXT,
      weekdays TEXT,
      month_day INTEGER,
      cwd TEXT,
      execution_mode TEXT NOT NULL DEFAULT 'new_conversation',
      config_option_overrides TEXT,
      target_kind TEXT NOT NULL DEFAULT 'new_conversation',
      target_conversation_id TEXT,
      trigger_kind TEXT NOT NULL DEFAULT 'schedule',
      fire_at_ms INTEGER,
      cleanup_after_run INTEGER NOT NULL DEFAULT 0,
      attachments TEXT,
      payload_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      next_run_at TEXT,
      last_run_at TEXT,
      last_status TEXT,
      last_error TEXT,
      last_conversation_id TEXT,
      last_workflow_run_id TEXT,
      owner_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
      ON scheduled_tasks(enabled, next_run_at);

    CREATE TABLE IF NOT EXISTS scheduled_task_runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      conversation_id TEXT,
      workflow_run_id TEXT,
      error TEXT,
      FOREIGN KEY(task_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task
      ON scheduled_task_runs(task_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS handoff_briefs (
      id                       TEXT PRIMARY KEY,
      source_conversation_id   TEXT NOT NULL,
      target_conversation_id   TEXT NOT NULL,
      source_agent_id          TEXT NOT NULL,
      source_agent_name        TEXT NOT NULL,
      source_adapter           TEXT NOT NULL,
      brief_json               TEXT NOT NULL,
      source_message_count     INTEGER NOT NULL,
      source_last_message_id   TEXT,
      transcript_path          TEXT,
      transcript_message_count INTEGER,
      transcript_byte_size     INTEGER,
      transcript_truncated     INTEGER NOT NULL DEFAULT 0,
      created_at               TEXT NOT NULL,
      FOREIGN KEY(target_conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_handoff_briefs_target
      ON handoff_briefs(target_conversation_id);
    CREATE INDEX IF NOT EXISTS idx_handoff_briefs_source
      ON handoff_briefs(source_conversation_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS conversation_context_snapshots (
      id                       TEXT PRIMARY KEY,
      source_conversation_id   TEXT NOT NULL,
      source_agent_id          TEXT NOT NULL,
      source_agent_name        TEXT NOT NULL,
      source_adapter           TEXT NOT NULL,
      source_title             TEXT NOT NULL,
      source_cwd               TEXT,
      brief_json               TEXT NOT NULL,
      source_message_count     INTEGER NOT NULL,
      source_last_message_id   TEXT,
      transcript_path          TEXT,
      transcript_message_count INTEGER,
      transcript_byte_size     INTEGER,
      transcript_truncated     INTEGER NOT NULL DEFAULT 0,
      created_at               TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_context_snapshots_source
      ON conversation_context_snapshots(source_conversation_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS conversation_context_refs (
      id                     TEXT PRIMARY KEY,
      target_conversation_id TEXT NOT NULL,
      snapshot_id            TEXT NOT NULL,
      reference_type         TEXT NOT NULL CHECK(reference_type IN ('transfer', 'share')),
      created_at             TEXT NOT NULL,
      FOREIGN KEY(target_conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY(snapshot_id) REFERENCES conversation_context_snapshots(id) ON DELETE CASCADE,
      UNIQUE(target_conversation_id, snapshot_id)
    );
    CREATE INDEX IF NOT EXISTS idx_context_refs_target
      ON conversation_context_refs(target_conversation_id, created_at);

    CREATE TABLE IF NOT EXISTS conversation_share_tokens (
      token_hash  TEXT PRIMARY KEY,
      snapshot_id TEXT NOT NULL,
      expires_at  TEXT,
      revoked_at  TEXT,
      created_at  TEXT NOT NULL,
      FOREIGN KEY(snapshot_id) REFERENCES conversation_context_snapshots(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_context_share_snapshot
      ON conversation_share_tokens(snapshot_id);

    CREATE TABLE IF NOT EXISTS remote_users (
      id           TEXT PRIMARY KEY,
      username     TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_owner     INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      disabled     INTEGER NOT NULL DEFAULT 0,
      strict_isolation INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS remote_user_roots (
      user_id    TEXT NOT NULL,
      root_path  TEXT NOT NULL,
      PRIMARY KEY (user_id, root_path)
    );

    CREATE TABLE IF NOT EXISTS remote_workspaces (
      id             TEXT PRIMARY KEY,
      owner_id       TEXT NOT NULL,
      source_path    TEXT NOT NULL,
      workspace_path TEXT NOT NULL UNIQUE,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      UNIQUE (owner_id, source_path)
    );
    CREATE INDEX IF NOT EXISTS idx_remote_workspaces_owner
      ON remote_workspaces(owner_id, created_at);

    CREATE TABLE IF NOT EXISTS remote_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS remote_audit_log (
      id         TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      event      TEXT NOT NULL,
      actor_id   TEXT,
      actor_name TEXT,
      target_id  TEXT,
      target_name TEXT,
      ip         TEXT,
      detail     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_remote_audit_created
      ON remote_audit_log(created_at DESC);
  `);

  const fileEditCols = db.prepare("PRAGMA table_info(file_edit_blobs)").all() as Array<{ name: string }>;
  if (!fileEditCols.some((c) => c.name === "counts")) {
    db.exec("ALTER TABLE file_edit_blobs ADD COLUMN counts TEXT");
  }

  const remoteUserCols = db
    .prepare("PRAGMA table_info(remote_users)")
    .all() as Array<{ name: string }>;
  if (!remoteUserCols.some((c) => c.name === "disabled")) {
    db.exec(
      "ALTER TABLE remote_users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0"
    );
  }
  if (!remoteUserCols.some((c) => c.name === "strict_isolation")) {
    db.exec(
      "ALTER TABLE remote_users ADD COLUMN strict_isolation INTEGER NOT NULL DEFAULT 0"
    );
  }

  const remoteSessionCols = db
    .prepare("PRAGMA table_info(remote_sessions)")
    .all() as Array<{ name: string }>;
  if (!remoteSessionCols.some((c) => c.name === "ip")) {
    db.exec("ALTER TABLE remote_sessions ADD COLUMN ip TEXT");
  }
  if (!remoteSessionCols.some((c) => c.name === "user_agent")) {
    db.exec("ALTER TABLE remote_sessions ADD COLUMN user_agent TEXT");
  }
  if (!remoteSessionCols.some((c) => c.name === "last_seen_at")) {
    db.exec("ALTER TABLE remote_sessions ADD COLUMN last_seen_at INTEGER");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_remote_sessions_user ON remote_sessions(user_id)"
  );

  const handoffColumns = db
    .prepare("PRAGMA table_info(handoff_briefs)")
    .all() as Array<{ name: string }>;
  if (!handoffColumns.some((column) => column.name === "transcript_path")) {
    db.exec("ALTER TABLE handoff_briefs ADD COLUMN transcript_path TEXT");
  }
  if (!handoffColumns.some((column) => column.name === "transcript_message_count")) {
    db.exec("ALTER TABLE handoff_briefs ADD COLUMN transcript_message_count INTEGER");
  }
  if (!handoffColumns.some((column) => column.name === "transcript_byte_size")) {
    db.exec("ALTER TABLE handoff_briefs ADD COLUMN transcript_byte_size INTEGER");
  }
  if (!handoffColumns.some((column) => column.name === "transcript_truncated")) {
    db.exec(
      "ALTER TABLE handoff_briefs ADD COLUMN transcript_truncated INTEGER NOT NULL DEFAULT 0"
    );
  }

  // Early handoff builds tied the snapshot to both conversations. That made
  // deleting the source destroy context that the target had not consumed yet.
  // Handoff briefs belong to the target; source_conversation_id is retained as
  // immutable provenance rather than as a foreign key.
  const handoffForeignKeys = db
    .prepare("PRAGMA foreign_key_list(handoff_briefs)")
    .all() as Array<{ from: string }>;
  if (handoffForeignKeys.some((key) => key.from === "source_conversation_id")) {
    db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS handoff_briefs_next;
        CREATE TABLE handoff_briefs_next (
          id                       TEXT PRIMARY KEY,
          source_conversation_id   TEXT NOT NULL,
          target_conversation_id   TEXT NOT NULL,
          source_agent_id          TEXT NOT NULL,
          source_agent_name        TEXT NOT NULL,
          source_adapter           TEXT NOT NULL,
          brief_json               TEXT NOT NULL,
          source_message_count     INTEGER NOT NULL,
          source_last_message_id   TEXT,
          transcript_path          TEXT,
          transcript_message_count INTEGER,
          transcript_byte_size     INTEGER,
          transcript_truncated     INTEGER NOT NULL DEFAULT 0,
          created_at               TEXT NOT NULL,
          FOREIGN KEY(target_conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        );
        INSERT INTO handoff_briefs_next
          (id, source_conversation_id, target_conversation_id,
           source_agent_id, source_agent_name, source_adapter,
           brief_json, source_message_count, source_last_message_id,
           transcript_path, transcript_message_count, transcript_byte_size,
           transcript_truncated, created_at)
        SELECT id, source_conversation_id, target_conversation_id,
               source_agent_id, source_agent_name, source_adapter,
               brief_json, source_message_count, source_last_message_id,
               transcript_path, transcript_message_count, transcript_byte_size,
               transcript_truncated, created_at
        FROM handoff_briefs;
        DROP TABLE handoff_briefs;
        ALTER TABLE handoff_briefs_next RENAME TO handoff_briefs;
        CREATE INDEX idx_handoff_briefs_target
          ON handoff_briefs(target_conversation_id);
        CREATE INDEX idx_handoff_briefs_source
          ON handoff_briefs(source_conversation_id, created_at DESC);
      `);
    })();
  }

  const skillCols = db
    .prepare("PRAGMA table_info(skills)")
    .all() as Array<{ name: string }>;
  const skillColumnNames = new Set(skillCols.map((column) => column.name));
  const skillMarketColumns: Array<[string, string]> = [
    ["market_provider", "TEXT"],
    ["market_skill_id", "TEXT"],
    ["market_slug", "TEXT"],
    ["market_version", "TEXT"],
    ["market_url", "TEXT"],
    ["market_content_hash", "TEXT"]
  ];
  for (const [name, type] of skillMarketColumns) {
    if (!skillColumnNames.has(name)) {
      db.exec(`ALTER TABLE skills ADD COLUMN ${name} ${type}`);
    }
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_market_identity
      ON skills(market_provider, market_skill_id)
      WHERE market_provider IS NOT NULL AND market_skill_id IS NOT NULL
  `);

  const overrideCols = db
    .prepare("PRAGMA table_info(cli_executor_overrides)")
    .all() as Array<{ name: string }>;
  if (!overrideCols.some((c) => c.name === "icon")) {
    db.exec("ALTER TABLE cli_executor_overrides ADD COLUMN icon TEXT");
  }
  if (!overrideCols.some((c) => c.name === "codex_byok")) {
    db.exec("ALTER TABLE cli_executor_overrides ADD COLUMN codex_byok TEXT");
  }
  if (!overrideCols.some((c) => c.name === "claude_byok")) {
    db.exec("ALTER TABLE cli_executor_overrides ADD COLUMN claude_byok TEXT");
  }
  if (!overrideCols.some((c) => c.name === "deepseek_byok")) {
    db.exec("ALTER TABLE cli_executor_overrides ADD COLUMN deepseek_byok TEXT");
  }
  if (!overrideCols.some((c) => c.name === "pi_byok")) {
    db.exec("ALTER TABLE cli_executor_overrides ADD COLUMN pi_byok TEXT");
  }
  if (!overrideCols.some((c) => c.name === "skill_ids")) {
    db.exec("ALTER TABLE cli_executor_overrides ADD COLUMN skill_ids TEXT");
  }

  const runtimeCols = db
    .prepare("PRAGMA table_info(cli_runtimes)")
    .all() as Array<{ name: string }>;
  if (!runtimeCols.some((c) => c.name === "latest_version")) {
    db.exec("ALTER TABLE cli_runtimes ADD COLUMN latest_version TEXT");
  }
  if (!runtimeCols.some((c) => c.name === "update_status")) {
    db.exec("ALTER TABLE cli_runtimes ADD COLUMN update_status TEXT");
  }
  if (!runtimeCols.some((c) => c.name === "last_update_check_at")) {
    db.exec("ALTER TABLE cli_runtimes ADD COLUMN last_update_check_at TEXT");
  }
  if (!runtimeCols.some((c) => c.name === "last_update_error")) {
    db.exec("ALTER TABLE cli_runtimes ADD COLUMN last_update_error TEXT");
  }

  const taskCols = db
    .prepare("PRAGMA table_info(cli_tasks)")
    .all() as Array<{ name: string }>;
  if (!taskCols.some((c) => c.name === "owner_id")) {
    db.exec("ALTER TABLE cli_tasks ADD COLUMN owner_id TEXT");
  }

  const toolSessionCols = db
    .prepare("PRAGMA table_info(cli_tool_sessions)")
    .all() as Array<{ name: string }>;
  if (!toolSessionCols.some((c) => c.name === "owner_id")) {
    db.exec("ALTER TABLE cli_tool_sessions ADD COLUMN owner_id TEXT");
  }
  if (!toolSessionCols.some((c) => c.name === "account_id")) {
    db.exec("ALTER TABLE cli_tool_sessions ADD COLUMN account_id TEXT");
  }

  const messageCols = db
    .prepare("PRAGMA table_info(conversation_messages)")
    .all() as Array<{ name: string }>;
  if (!messageCols.some((c) => c.name === "attachments")) {
    db.exec("ALTER TABLE conversation_messages ADD COLUMN attachments TEXT");
  }
  if (!messageCols.some((c) => c.name === "skill_snapshot")) {
    db.exec("ALTER TABLE conversation_messages ADD COLUMN skill_snapshot TEXT");
  }
  if (!messageCols.some((c) => c.name === "agent_id")) {
    db.exec("ALTER TABLE conversation_messages ADD COLUMN agent_id TEXT");
  }
  if (!messageCols.some((c) => c.name === "agent_name")) {
    db.exec("ALTER TABLE conversation_messages ADD COLUMN agent_name TEXT");
  }
  if (!messageCols.some((c) => c.name === "adapter")) {
    db.exec("ALTER TABLE conversation_messages ADD COLUMN adapter TEXT");
  }
  if (!messageCols.some((c) => c.name === "role_label")) {
    db.exec("ALTER TABLE conversation_messages ADD COLUMN role_label TEXT");
  }
  if (!messageCols.some((c) => c.name === "workflow_run_id")) {
    db.exec(
      "ALTER TABLE conversation_messages ADD COLUMN workflow_run_id TEXT"
    );
  }
  if (!messageCols.some((c) => c.name === "workflow_step_row_id")) {
    db.exec(
      "ALTER TABLE conversation_messages ADD COLUMN workflow_step_row_id TEXT"
    );
  }
  if (!messageCols.some((c) => c.name === "author_username")) {
    db.exec("ALTER TABLE conversation_messages ADD COLUMN author_username TEXT");
  }

  const conversationCols = db
    .prepare("PRAGMA table_info(conversations)")
    .all() as Array<{ name: string }>;
  const queueStateCols = db.prepare("PRAGMA table_info(conversation_queue_state)").all() as Array<{ name: string }>;
  if (!queueStateCols.some(column => column.name === "error")) db.exec("ALTER TABLE conversation_queue_state ADD COLUMN error TEXT");
  if (!conversationCols.some((c) => c.name === "approval_mode")) {
    db.exec("ALTER TABLE conversations ADD COLUMN approval_mode TEXT");
  }
  if (!conversationCols.some((c) => c.name === "config_option_overrides")) {
    db.exec("ALTER TABLE conversations ADD COLUMN config_option_overrides TEXT");
  }
  if (!conversationCols.some((c) => c.name === "title_source")) {
    db.exec("ALTER TABLE conversations ADD COLUMN title_source TEXT");
  }
  if (!conversationCols.some((c) => c.name === "skill_snapshot")) {
    db.exec("ALTER TABLE conversations ADD COLUMN skill_snapshot TEXT");
  }
  if (!conversationCols.some((c) => c.name === "source_conversation_id")) {
    db.exec("ALTER TABLE conversations ADD COLUMN source_conversation_id TEXT");
  }
  if (!conversationCols.some((c) => c.name === "source_agent_id")) {
    db.exec("ALTER TABLE conversations ADD COLUMN source_agent_id TEXT");
  }
  if (!conversationCols.some((c) => c.name === "source_agent_name")) {
    db.exec("ALTER TABLE conversations ADD COLUMN source_agent_name TEXT");
  }
  if (!conversationCols.some((c) => c.name === "source_adapter")) {
    db.exec("ALTER TABLE conversations ADD COLUMN source_adapter TEXT");
  }
  if (!conversationCols.some((c) => c.name === "source_brief_id")) {
    db.exec("ALTER TABLE conversations ADD COLUMN source_brief_id TEXT");
  }
  if (!conversationCols.some((c) => c.name === "owner_id")) {
    db.exec("ALTER TABLE conversations ADD COLUMN owner_id TEXT");
  }
  if (!conversationCols.some((c) => c.name === "project_id")) {
    db.exec("ALTER TABLE conversations ADD COLUMN project_id TEXT");
  }
  if (!conversationCols.some((c) => c.name === "kind")) {
    db.exec("ALTER TABLE conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'default'");
  }
  if (!conversationCols.some((c) => c.name === "metadata")) {
    db.exec("ALTER TABLE conversations ADD COLUMN metadata TEXT");
  }
  if (!conversationCols.some((c) => c.name === "pinned")) {
    db.exec("ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
  }
  if (!conversationCols.some((c) => c.name === "pinned_at")) {
    db.exec("ALTER TABLE conversations ADD COLUMN pinned_at TEXT");
  }
  if (!conversationCols.some((c) => c.name === "todo")) {
    db.exec("ALTER TABLE conversations ADD COLUMN todo INTEGER NOT NULL DEFAULT 0");
  }
  if (!conversationCols.some((c) => c.name === "todo_at")) {
    db.exec("ALTER TABLE conversations ADD COLUMN todo_at TEXT");
  }
  if (!conversationCols.some((c) => c.name === "sort_position")) {
    db.exec("ALTER TABLE conversations ADD COLUMN sort_position INTEGER");
  }

  const scheduledTaskOwnerCols = db
    .prepare("PRAGMA table_info(scheduled_tasks)")
    .all() as Array<{ name: string }>;
  if (!scheduledTaskOwnerCols.some((c) => c.name === "owner_id")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN owner_id TEXT");
  }

  const workflowRunCols = db
    .prepare("PRAGMA table_info(workflow_runs)")
    .all() as Array<{ name: string }>;
  if (!workflowRunCols.some((c) => c.name === "team_id")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN team_id TEXT");
  }
  if (!workflowRunCols.some((c) => c.name === "team_snapshot_json")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN team_snapshot_json TEXT");
  }
  if (!workflowRunCols.some((c) => c.name === "plan_version")) {
    db.exec(
      "ALTER TABLE workflow_runs ADD COLUMN plan_version INTEGER NOT NULL DEFAULT 1"
    );
  }
  if (!workflowRunCols.some((c) => c.name === "kind")) {
    db.exec(
      "ALTER TABLE workflow_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'workflow'"
    );
  }
  if (!workflowRunCols.some((c) => c.name === "runtime_version")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN runtime_version TEXT");
  }
  if (!workflowRunCols.some((c) => c.name === "runtime_api_version")) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN runtime_api_version TEXT");
  }

  // Older team chats were created as default conversations. Their run records
  // remain authoritative even after completion; preserve explicit special kinds.
  db.exec(`UPDATE conversations SET kind = CASE WHEN EXISTS (
      SELECT 1 FROM workflow_runs WHERE conversation_id = conversations.id AND kind = 'delegation'
    ) THEN 'delegation' ELSE 'workflow' END
    WHERE COALESCE(kind, 'default') IN ('', 'default') AND EXISTS (
      SELECT 1 FROM workflow_runs WHERE conversation_id = conversations.id
    )`);

  const workflowStepCols = db
    .prepare("PRAGMA table_info(workflow_steps)")
    .all() as Array<{ name: string }>;
  if (!workflowStepCols.some((c) => c.name === "tool_session_id")) {
    db.exec("ALTER TABLE workflow_steps ADD COLUMN tool_session_id TEXT");
  }

  const workflowTeamCols = db
    .prepare("PRAGMA table_info(workflow_teams)")
    .all() as Array<{ name: string }>;
  if (!workflowTeamCols.some((c) => c.name === "kind")) {
    db.exec(
      "ALTER TABLE workflow_teams ADD COLUMN kind TEXT NOT NULL DEFAULT 'workflow'"
    );
  }
  if (!workflowTeamCols.some((c) => c.name === "delegation_meta_json")) {
    db.exec(
      "ALTER TABLE workflow_teams ADD COLUMN delegation_meta_json TEXT"
    );
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS delegation_events (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      parent_event_id TEXT,
      role_id TEXT,
      agent_id TEXT,
      agent_name TEXT,
      role_label TEXT,
      task_text TEXT,
      depth INTEGER NOT NULL,
      status TEXT NOT NULL,
      result_summary TEXT,
      result_json TEXT,
      can_write INTEGER NOT NULL DEFAULT 0,
      accepted_at TEXT,
      started_at TEXT,
      ended_at TEXT,
      verdict TEXT,
      verdict_summary TEXT,
      FOREIGN KEY(run_id) REFERENCES workflow_runs(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_delegation_events_run
      ON delegation_events(run_id);
  `);

  const delegationEventCols = db
    .prepare("PRAGMA table_info(delegation_events)")
    .all() as Array<{ name: string }>;
  if (!delegationEventCols.some((c) => c.name === "role_id")) {
    db.exec("ALTER TABLE delegation_events ADD COLUMN role_id TEXT");
  }
  if (!delegationEventCols.some((c) => c.name === "verdict")) {
    db.exec("ALTER TABLE delegation_events ADD COLUMN verdict TEXT");
  }
  if (!delegationEventCols.some((c) => c.name === "verdict_summary")) {
    db.exec("ALTER TABLE delegation_events ADD COLUMN verdict_summary TEXT");
  }
  if (!delegationEventCols.some((c) => c.name === "result_json")) {
    db.exec("ALTER TABLE delegation_events ADD COLUMN result_json TEXT");
  }
  if (!delegationEventCols.some((c) => c.name === "accepted_at")) {
    db.exec("ALTER TABLE delegation_events ADD COLUMN accepted_at TEXT");
    db.exec("UPDATE delegation_events SET accepted_at = started_at WHERE accepted_at IS NULL");
  }

  const scheduledTaskCols = db
    .prepare("PRAGMA table_info(scheduled_tasks)")
    .all() as Array<{ name: string }>;
  if (!scheduledTaskCols.some((c) => c.name === "schedule_type")) {
    db.exec(
      "ALTER TABLE scheduled_tasks ADD COLUMN schedule_type TEXT NOT NULL DEFAULT 'daily'"
    );
  }
  if (!scheduledTaskCols.some((c) => c.name === "schedule_date")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN schedule_date TEXT");
  }
  if (!scheduledTaskCols.some((c) => c.name === "weekdays")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN weekdays TEXT");
  }
  if (!scheduledTaskCols.some((c) => c.name === "month_day")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN month_day INTEGER");
  }
  if (!scheduledTaskCols.some((c) => c.name === "cwd")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN cwd TEXT");
  }
  if (!scheduledTaskCols.some((c) => c.name === "execution_mode")) {
    db.exec(
      "ALTER TABLE scheduled_tasks ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'new_conversation'"
    );
  }
  const hasLegacyUrl = scheduledTaskCols.some((c) => c.name === "url");
  const hasLegacyTimeZone = scheduledTaskCols.some((c) => c.name === "time_zone");
  if (hasLegacyUrl || hasLegacyTimeZone) {
    db.transaction(() => {
      if (hasLegacyUrl) {
        db.exec(`
          UPDATE scheduled_tasks
          SET prompt = prompt || '\n\nSource: ' || url
          WHERE TRIM(COALESCE(url, '')) <> ''
        `);
      }
      db.exec(`
        DROP TABLE IF EXISTS scheduled_tasks_next;
        CREATE TABLE scheduled_tasks_next (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          prompt TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          time_local TEXT NOT NULL,
          schedule_type TEXT NOT NULL DEFAULT 'daily',
          schedule_date TEXT,
          weekdays TEXT,
          month_day INTEGER,
          cwd TEXT,
          execution_mode TEXT NOT NULL DEFAULT 'new_conversation',
          config_option_overrides TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          next_run_at TEXT,
          last_run_at TEXT,
          last_status TEXT,
          last_error TEXT,
          last_conversation_id TEXT,
          last_workflow_run_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO scheduled_tasks_next
          (id, title, prompt, agent_id, time_local, schedule_type,
           schedule_date, weekdays, month_day, cwd, execution_mode,
           config_option_overrides, enabled, next_run_at,
           last_run_at, last_status, last_error, last_conversation_id,
           last_workflow_run_id, created_at, updated_at)
        SELECT id, title, prompt, agent_id, time_local, schedule_type,
               schedule_date, weekdays, month_day, cwd, execution_mode,
               NULL, enabled, next_run_at,
               last_run_at, last_status, last_error, last_conversation_id,
               last_workflow_run_id, created_at, updated_at
        FROM scheduled_tasks;
        DROP TABLE scheduled_tasks;
        ALTER TABLE scheduled_tasks_next RENAME TO scheduled_tasks;
        CREATE INDEX idx_scheduled_tasks_due
          ON scheduled_tasks(enabled, next_run_at);
      `);
    })();
  }
  const currentScheduledTaskCols = db
    .prepare("PRAGMA table_info(scheduled_tasks)")
    .all() as Array<{ name: string }>;
  if (!currentScheduledTaskCols.some((c) => c.name === "config_option_overrides")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN config_option_overrides TEXT");
  }
  if (!currentScheduledTaskCols.some((c) => c.name === "target_kind")) {
    db.exec(
      "ALTER TABLE scheduled_tasks ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'new_conversation'"
    );
  }
  if (!currentScheduledTaskCols.some((c) => c.name === "target_conversation_id")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN target_conversation_id TEXT");
  }
  if (!currentScheduledTaskCols.some((c) => c.name === "trigger_kind")) {
    db.exec(
      "ALTER TABLE scheduled_tasks ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'schedule'"
    );
  }
  if (!currentScheduledTaskCols.some((c) => c.name === "fire_at_ms")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN fire_at_ms INTEGER");
  }
  if (!currentScheduledTaskCols.some((c) => c.name === "cleanup_after_run")) {
    db.exec(
      "ALTER TABLE scheduled_tasks ADD COLUMN cleanup_after_run INTEGER NOT NULL DEFAULT 0"
    );
  }
  if (!currentScheduledTaskCols.some((c) => c.name === "attachments")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN attachments TEXT");
  }
  if (!currentScheduledTaskCols.some((c) => c.name === "payload_json")) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN payload_json TEXT");
  }
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_target_conv ON scheduled_tasks(target_conversation_id)"
  );

  // ---- 服务商 / Provider（模型 API 渠道，中转站/BYOK）----
  db.exec(`
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      preset_id TEXT,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'openai-chat',
      protocols TEXT,
      base_url TEXT NOT NULL,
      anthropic_base_url TEXT,
      env_key TEXT,
      api_key_encrypted TEXT,
      api_key_preview TEXT,
      models TEXT,
      context_window INTEGER,
      icon TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      position INTEGER NOT NULL DEFAULT 100,
      wire_api TEXT,
      notes TEXT,
      last_health TEXT,
      last_latency_ms INTEGER,
      last_error TEXT,
      last_checked_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_providers_preset ON providers(preset_id);
    CREATE INDEX IF NOT EXISTS idx_providers_enabled ON providers(enabled, position);
  `);
  const currentProviderCols = db
    .prepare("PRAGMA table_info(providers)")
    .all() as Array<{ name: string }>;
  if (!currentProviderCols.some((c) => c.name === "anthropic_base_url")) {
    db.exec("ALTER TABLE providers ADD COLUMN anthropic_base_url TEXT");
  }
  // 老 freebie-* override 迁移：只建服务商架子（不含 Key，由用户重新填），避免 Key 明文搬运
  try {
    const hasOverrides = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='cli_executor_overrides'`)
      .get();
    if (hasOverrides) {
      const rows = db
        .prepare(`SELECT id, label, base_adapter, codex_byok, claude_byok, deepseek_byok FROM cli_executor_overrides WHERE id LIKE 'freebie-%'`)
        .all() as Array<{
        id: string; label: string | null; base_adapter: string | null;
        codex_byok: string | null; claude_byok: string | null; deepseek_byok: string | null;
      }>;
      const now = new Date().toISOString();
      for (const r of rows) {
        const m = /^freebie-(.+)-([0-9a-z]{6})$/.exec(r.id);
        const presetId = m ? m[1] : undefined;
        const byokRaw = r.codex_byok || r.claude_byok || r.deepseek_byok;
        let baseUrl = "";
        let envKey: string | null = null;
        let models = "[]";
        let providerName: string | null = null;
        let wireApi: string | null = null;
        let contextWindow: number | null = null;
        let icon: string | null = null;
        try {
          const b = byokRaw ? (JSON.parse(byokRaw) as Record<string, unknown>) : null;
          if (b) {
            if (typeof b.baseUrl === "string") baseUrl = b.baseUrl;
            if (typeof b.envKey === "string") envKey = b.envKey;
            if (typeof b.providerName === "string") providerName = b.providerName;
            if (typeof b.providerId === "string" && !presetId) void 0;
            if (typeof b.wireApi === "string") wireApi = b.wireApi;
            if (typeof b.contextWindow === "number") contextWindow = b.contextWindow;
            if (Array.isArray(b.models)) models = JSON.stringify(b.models);
          }
        } catch { /* ignore */ }
        if (!baseUrl) continue;
        const exists = db.prepare(`SELECT id FROM providers WHERE id = ?`).get(r.id) as { id: string } | undefined;
        if (exists) continue;
        const dup = presetId
          ? (db.prepare(`SELECT id FROM providers WHERE preset_id = ? AND base_url = ? LIMIT 1`).get(presetId, baseUrl) as { id: string } | undefined)
          : undefined;
        if (dup) continue;
        const baseAdapter = r.base_adapter || "codex-acp";
        const protocol = baseAdapter === "claude-agent-acp" ? "anthropic" : baseAdapter === "dsh-acp" ? "deepseek" : "openai-chat";
        db.prepare(
          `INSERT INTO providers (id, preset_id, name, protocol, base_url, env_key, models, context_window, icon, enabled, position, wire_api, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 100, ?, ?)`,
        ).run(
          r.id, presetId ?? null, r.label || providerName || presetId || r.id,
          protocol, baseUrl, envKey, models, contextWindow, icon, wireApi, now,
        );
      }
    }
  } catch { /* 迁移失败不阻塞启动 */ }

  // providers.base_adapter was dropped: a provider is described by its wire
  // protocol, and the set of agents that can use it is derived at read time.
  // Databases created by an earlier build still carry the column (NOT NULL
  // DEFAULT), and SQLite has supported DROP COLUMN since 3.35.
  try {
    const providerCols = db
      .prepare("PRAGMA table_info(providers)")
      .all() as Array<{ name: string }>;
    if (providerCols.some((c) => c.name === "base_adapter")) {
      db.exec("ALTER TABLE providers DROP COLUMN base_adapter");
    }
  } catch { /* 老 SQLite 不支持 DROP COLUMN 时保留该列，读取侧已不再依赖它 */ }

  // ---- User MCP Servers ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      command TEXT NOT NULL,
      transport TEXT NOT NULL DEFAULT 'stdio',
      url TEXT,
      headers TEXT NOT NULL DEFAULT '[]',
      auth_type TEXT NOT NULL DEFAULT 'headers',
      oauth_client_id TEXT,
      oauth_scope TEXT,
      oauth_state_encrypted TEXT,
      oauth_revision INTEGER NOT NULL DEFAULT 0,
      args TEXT NOT NULL DEFAULT '[]',
      env TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_check_status TEXT,
      last_check_code TEXT,
      last_check_error TEXT,
      last_check_tools TEXT,
      last_checked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_mcp_servers_enabled ON user_mcp_servers(enabled);
  `);

  // Existing command-based configurations remain stdio servers after upgrade.
  const mcpColumns = new Set(
    (db.prepare("PRAGMA table_info(user_mcp_servers)").all() as Array<{ name: string }>)
      .map((column) => column.name)
  );
  if (!mcpColumns.has("transport")) {
    db.exec("ALTER TABLE user_mcp_servers ADD COLUMN transport TEXT NOT NULL DEFAULT 'stdio'");
  }
  if (!mcpColumns.has("url")) {
    db.exec("ALTER TABLE user_mcp_servers ADD COLUMN url TEXT");
  }
  if (!mcpColumns.has("headers")) {
    db.exec("ALTER TABLE user_mcp_servers ADD COLUMN headers TEXT NOT NULL DEFAULT '[]'");
  }
  for (const [name, definition] of [
    ["last_check_code", "TEXT"],
    ["auth_type", "TEXT NOT NULL DEFAULT 'headers'"],
    ["oauth_client_id", "TEXT"],
    ["oauth_scope", "TEXT"],
    ["oauth_state_encrypted", "TEXT"],
    ["oauth_revision", "INTEGER NOT NULL DEFAULT 0"]
  ]) {
    if (!mcpColumns.has(name)) {
      db.exec(`ALTER TABLE user_mcp_servers ADD COLUMN ${name} ${definition}`);
    }
  }

  // ---- ButlerBuddy Async Conversation Digest ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_digest_state (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
      overall_summary TEXT,
      source TEXT NOT NULL DEFAULT 'rule',
      status TEXT NOT NULL DEFAULT 'idle',
      last_message_id TEXT,
      last_message_seq INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_topics (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      source TEXT NOT NULL DEFAULT 'rule',
      start_message_id TEXT NOT NULL,
      end_message_id TEXT NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 1,
      keywords_json TEXT NOT NULL DEFAULT '[]',
      files_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_topics_conv
      ON conversation_topics(conversation_id, sort_order ASC);
    CREATE INDEX IF NOT EXISTS idx_conversation_topics_updated
      ON conversation_topics(updated_at DESC);
  `);

  // ---- Speech (ASR / TTS) Providers ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS speech_provider_connections (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      credential_mode TEXT NOT NULL DEFAULT 'custom',
      linked_provider_id TEXT REFERENCES providers(id) ON DELETE CASCADE,
      api_key_encrypted TEXT,
      api_key_preview TEXT,
      base_url TEXT,
      dashscope_endpoint_preset TEXT,
      volc_auth_mode TEXT,
      volc_app_id TEXT,
      volc_access_token_encrypted TEXT,
      volc_access_token_preview TEXT,
      volc_asr_resource_id TEXT,
      volc_tts_resource_id TEXT,
      asr_mode TEXT,
      tts_mode TEXT,
      asr_model TEXT,
      tts_model TEXT,
      tts_voice TEXT,
      tts_format TEXT,
      tts_sample_rate INTEGER,
      last_health TEXT,
      last_latency_ms INTEGER,
      last_error TEXT,
      last_checked_at TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  const speechColumns = db.pragma("table_info(speech_provider_connections)") as Array<{ name: string }>;
  for (const name of ["asr_mode", "tts_mode"]) {
    if (!speechColumns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE speech_provider_connections ADD COLUMN ${name} TEXT`);
    }
  }

  // ---- Daily Work Brief (cross-conversation day rollup) ----
  // owner_id '' = local desktop owner (SQLite UNIQUE treats NULLs as distinct).
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_work_briefs (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL DEFAULT '',
      local_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      source TEXT NOT NULL DEFAULT 'rule',
      headline TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      items_json TEXT NOT NULL DEFAULT '[]',
      conversation_count INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      metrics_json TEXT NOT NULL DEFAULT '{}',
      warning TEXT,
      warning_detail TEXT,
      error TEXT,
      notified_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(owner_id, local_date)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_work_briefs_date
      ON daily_work_briefs(local_date DESC);
  `);
  const briefColumns = new Set(
    (db.prepare("PRAGMA table_info(daily_work_briefs)").all() as Array<{ name: string }>)
      .map((column) => column.name)
  );
  for (const [name, definition] of [
    ["metrics_json", "TEXT NOT NULL DEFAULT '{}'"],
    ["warning", "TEXT"],
    ["warning_detail", "TEXT"]
  ]) {
    if (!briefColumns.has(name)) {
      db.exec(`ALTER TABLE daily_work_briefs ADD COLUMN ${name} ${definition}`);
    }
  }

  // ---- ButlerBuddy 2.0 (Persistent Memory & Proactive Inbox) ----
  db.exec(`
    CREATE TABLE IF NOT EXISTS butler_memories (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL DEFAULT 'fact',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      source_conversation_id TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      owner_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_butler_memories_owner_updated
      ON butler_memories(owner_id, enabled, pinned DESC, updated_at DESC);

    CREATE TABLE IF NOT EXISTS butler_inbox_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail TEXT,
      proposed_action_json TEXT,
      source_kind TEXT NOT NULL DEFAULT 'butler',
      source_task_id TEXT,
      conversation_id TEXT,
      reply_conversation_id TEXT,
      reply_message_id TEXT,
      dispatch_id TEXT,
      read_at TEXT,
      resolved_at TEXT,
      resolution_note TEXT,
      owner_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_butler_inbox_owner_status
      ON butler_inbox_items(owner_id, status, created_at DESC);

    CREATE TABLE IF NOT EXISTS butler_dispatched_tasks (
      dispatch_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      assistant_message_id TEXT NOT NULL,
      title TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      project_id TEXT,
      project_name TEXT,
      mode TEXT NOT NULL DEFAULT 'write',
      workspace_mode TEXT NOT NULL DEFAULT 'local',
      cwd TEXT,
      source_cwd TEXT,
      branch TEXT,
      git_root TEXT,
      worktree_root TEXT,
      base_commit TEXT,
      worktree_status TEXT,
      report_to_inbox TEXT NOT NULL DEFAULT 'always',
      reply_conversation_id TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      started_at TEXT NOT NULL,
      ended_at TEXT,
      error TEXT,
      inbox_item_id TEXT,
      owner_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_butler_dispatched_owner_started
      ON butler_dispatched_tasks(owner_id, status, started_at DESC);
  `);

  const butlerInboxCols = new Set(
    (
      db.prepare("PRAGMA table_info(butler_inbox_items)").all() as Array<{
        name: string;
      }>
    ).map((col) => col.name)
  );
  if (!butlerInboxCols.has("reply_conversation_id")) {
    db.exec("ALTER TABLE butler_inbox_items ADD COLUMN reply_conversation_id TEXT");
  }
  if (!butlerInboxCols.has("reply_message_id")) {
    db.exec("ALTER TABLE butler_inbox_items ADD COLUMN reply_message_id TEXT");
  }
  if (!butlerInboxCols.has("dispatch_id")) {
    db.exec("ALTER TABLE butler_inbox_items ADD COLUMN dispatch_id TEXT");
  }

  installHostIdempotencySchema(db);
  pruneHostIdempotencyResults({
    db,
    owner: { ownerUserId: null, isAdmin: true }
  });
}
