import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { rotateApprovalEpoch } from "./approval-epoch";
import { ensureAuditChain } from "./audit-chain";

export type AppDatabase = Database.Database;

type Migration = {
  version: number;
  name: string;
  sql: string;
};

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "core_chat_history",
    sql: `
      CREATE TABLE IF NOT EXISTS chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id INTEGER NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
        content TEXT NOT NULL,
        model TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS messages_chat_time ON messages(chat_id, created_at, id);
    `,
  },
  {
    version: 2,
    name: "owner_sessions_audit",
    sql: `
      CREATE TABLE IF NOT EXISTS owner (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        owner_id INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        idle_expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        user_agent TEXT,
        ip TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
      CREATE TABLE IF NOT EXISTS auth_throttle (
        key TEXT PRIMARY KEY,
        failures INTEGER NOT NULL,
        window_started_at INTEGER NOT NULL,
        locked_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        result TEXT NOT NULL,
        request_id TEXT,
        details_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
      CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action, at);
    `,
  },
  {
    version: 3,
    name: "durable_jobs_queue",
    sql: `
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('chat', 'agent', 'orchestrator', 'database', 'knowledge', 'evaluation', 'system')),
        status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'needs_input', 'waiting_approval', 'paused', 'interrupted', 'blocked', 'failed', 'cancelled', 'completed')),
        stage TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        attempt INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3 CHECK(max_attempts BETWEEN 1 AND 20),
        version INTEGER NOT NULL DEFAULT 1,
        idempotency_key TEXT NOT NULL UNIQUE,
        request_hash TEXT NOT NULL,
        input_json TEXT NOT NULL,
        checkpoint_json TEXT,
        cancel_requested_at INTEGER,
        safe_to_replay INTEGER NOT NULL DEFAULT 0 CHECK(safe_to_replay IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER,
        parent_run_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
        error_code TEXT,
        error_message TEXT,
        result_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_claim ON jobs(status, priority DESC, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);
      CREATE TABLE IF NOT EXISTS job_leases (
        run_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
        worker_id TEXT NOT NULL,
        fence_token INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'released', 'expired')),
        action_unknown INTEGER NOT NULL DEFAULT 0 CHECK(action_unknown IN (0, 1))
      );
      CREATE INDEX IF NOT EXISTS idx_job_leases_expiry ON job_leases(status, expires_at);
      CREATE TABLE IF NOT EXISTS job_stages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        stage_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'running', 'passed', 'failed', 'skipped_not_applicable', 'cancelled', 'unknown')),
        started_at INTEGER,
        finished_at INTEGER,
        output_json TEXT,
        updated_at INTEGER NOT NULL,
        UNIQUE(run_id, stage_id, attempt)
      );
      CREATE INDEX IF NOT EXISTS idx_job_stages_run ON job_stages(run_id, attempt);
      CREATE TABLE IF NOT EXISTS job_events (
        run_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        event_id INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        stage_id TEXT,
        attempt INTEGER,
        payload_json TEXT NOT NULL,
        PRIMARY KEY(run_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS idx_job_events_ts ON job_events(run_id, ts);
    `,
  },
  {
    version: 4,
    name: "approval_epoch_and_bindings",
    sql: `
      CREATE TABLE IF NOT EXISTS approval_epoch (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        epoch TEXT NOT NULL,
        started_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        stage_id TEXT,
        tool_call_id TEXT NOT NULL,
        tool_id TEXT NOT NULL,
        tool_version TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('file.delete', 'file.move', 'file.apply_patch', 'command.run', 'git.commit', 'dependency.install', 'data.export')),
        args_json TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        scope_hash TEXT NOT NULL,
        consequences_json TEXT NOT NULL,
        affected_json TEXT NOT NULL,
        binding_hash TEXT NOT NULL,
        server_epoch TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'denied', 'expired', 'revoked', 'consumed')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER,
        resolved_by TEXT,
        consumed_at INTEGER,
        consumed_by TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        UNIQUE(run_id, tool_call_id, tool_id, tool_version, args_hash, payload_hash, scope_hash, server_epoch)
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_status_expiry ON approvals(status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_approvals_run ON approvals(run_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_approvals_session ON approvals(session_id, created_at);
    `,
  },
  {
    version: 5,
    name: "managed_memories",
    sql: `
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('global', 'project')),
        project_id TEXT,
        kind TEXT NOT NULL CHECK(kind IN ('preference', 'fact', 'term', 'decision')),
        subject TEXT NOT NULL,
        value TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_message_id TEXT,
        status TEXT NOT NULL CHECK(status IN ('proposed', 'confirmed', 'active', 'superseded', 'expired', 'deleted')),
        sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK(sensitivity IN ('normal', 'sensitive')),
        version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_confirmed_at INTEGER,
        expires_at INTEGER,
        superseded_by TEXT,
        CHECK ((scope = 'global' AND project_id IS NULL) OR (scope = 'project' AND project_id IS NOT NULL)),
        CHECK (length(subject) BETWEEN 1 AND 200),
        CHECK (length(value) BETWEEN 1 AND 8000),
        CHECK (status != 'active' OR last_confirmed_at IS NOT NULL)
      );
      CREATE INDEX IF NOT EXISTS idx_memories_scope_status ON memories(scope, project_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_memories_subject ON memories(scope, project_id, kind, subject, status);
    `,
  },
  {
    version: 6,
    name: "knowledge_fts5_index",
    sql: `
      CREATE TABLE IF NOT EXISTS knowledge_sources (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('global', 'project')),
        project_id TEXT,
        display_name TEXT NOT NULL CHECK(length(display_name) BETWEEN 1 AND 300),
        local_path TEXT NOT NULL CHECK(length(local_path) BETWEEN 1 AND 2048),
        sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK(sensitivity IN ('normal', 'sensitive')),
        status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('ready', 'stale', 'deleted')),
        active_version INTEGER NOT NULL DEFAULT 0 CHECK(active_version >= 0),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK ((scope = 'global' AND project_id IS NULL) OR (scope = 'project' AND project_id IS NOT NULL)),
        UNIQUE(scope, project_id, local_path)
      );
      CREATE TABLE IF NOT EXISTS knowledge_index_versions (
        source_id TEXT NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
        version INTEGER NOT NULL CHECK(version >= 1),
        content_hash TEXT NOT NULL CHECK(length(content_hash) = 64),
        parser_version TEXT NOT NULL,
        embedding_model TEXT,
        embedding_digest TEXT,
        embedding_dim INTEGER,
        status TEXT NOT NULL CHECK(status IN ('building', 'ready', 'failed', 'superseded')),
        chunk_count INTEGER NOT NULL DEFAULT 0 CHECK(chunk_count >= 0),
        created_at INTEGER NOT NULL,
        completed_at INTEGER,
        PRIMARY KEY(source_id, version)
      );
      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL CHECK(chunk_index >= 0),
        locator_json TEXT NOT NULL,
        content TEXT NOT NULL CHECK(length(content) >= 1),
        content_hash TEXT NOT NULL CHECK(length(content_hash) = 64),
        sensitivity TEXT NOT NULL CHECK(sensitivity IN ('normal', 'sensitive')),
        created_at INTEGER NOT NULL,
        UNIQUE(source_id, version, chunk_index),
        FOREIGN KEY(source_id, version) REFERENCES knowledge_index_versions(source_id, version) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_source_version ON knowledge_chunks(source_id, version, chunk_index);
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(
        content,
        content='knowledge_chunks',
        content_rowid='rowid',
        tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER IF NOT EXISTS knowledge_chunks_ai AFTER INSERT ON knowledge_chunks BEGIN
        INSERT INTO knowledge_chunks_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_chunks_ad AFTER DELETE ON knowledge_chunks BEGIN
        INSERT INTO knowledge_chunks_fts(knowledge_chunks_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_chunks_au AFTER UPDATE ON knowledge_chunks BEGIN
        INSERT INTO knowledge_chunks_fts(knowledge_chunks_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
        INSERT INTO knowledge_chunks_fts(rowid, content) VALUES (new.rowid, new.content);
      END;
      CREATE INDEX IF NOT EXISTS idx_knowledge_sources_scope ON knowledge_sources(scope, project_id, status);
      CREATE INDEX IF NOT EXISTS idx_knowledge_versions_status ON knowledge_index_versions(source_id, status);
    `,
  },
  {
    version: 7,
    name: "workspace_staging_and_apply",
    sql: `
      CREATE TABLE IF NOT EXISTS workspace_staging_sessions (
        id TEXT PRIMARY KEY,
        workspace_root TEXT NOT NULL,
        baseline_manifest_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('open', 'applied', 'discarded')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        applied_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_staging_status ON workspace_staging_sessions(status, updated_at);
      CREATE TABLE IF NOT EXISTS workspace_applies (
        id TEXT PRIMARY KEY,
        staging_id TEXT NOT NULL REFERENCES workspace_staging_sessions(id) ON DELETE RESTRICT,
        approval_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        entries_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('applied', 'rolled_back')),
        created_at INTEGER NOT NULL,
        rolled_back_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_applies_staging ON workspace_applies(staging_id, created_at);
    `,
  },
  {
    version: 8,
    name: "knowledge_chunk_embeddings",
    sql: `
      CREATE TABLE IF NOT EXISTS knowledge_chunk_embeddings (
        chunk_id TEXT PRIMARY KEY REFERENCES knowledge_chunks(id) ON DELETE CASCADE,
        model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 200),
        dims INTEGER NOT NULL CHECK(dims > 0),
        vector_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_chunk_embeddings_model ON knowledge_chunk_embeddings(model, dims);
    `,
  },
  {
    version: 9,
    name: "audit_log_hash_chain",
    sql: `
      ALTER TABLE audit_log ADD COLUMN prev_hash TEXT;
      ALTER TABLE audit_log ADD COLUMN entry_hash TEXT;
      CREATE INDEX IF NOT EXISTS idx_audit_entry_hash ON audit_log(entry_hash);
      CREATE TABLE IF NOT EXISTS audit_chain_head (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_id INTEGER NOT NULL CHECK (last_id >= 0),
        last_hash TEXT NOT NULL CHECK (length(last_hash) = 64),
        updated_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO audit_chain_head (id, last_id, last_hash, updated_at)
      VALUES (1, 0, '0000000000000000000000000000000000000000000000000000000000000000', 0);
    `,
  },
  {
    version: 10,
    name: "audit_chain_hmac_algorithm",
    sql: `
      ALTER TABLE audit_log ADD COLUMN hash_alg TEXT NOT NULL DEFAULT 'sha256'
        CHECK(hash_alg IN ('sha256', 'hmac-sha256'));
      ALTER TABLE audit_chain_head ADD COLUMN hash_alg TEXT NOT NULL DEFAULT 'sha256'
        CHECK(hash_alg IN ('sha256', 'hmac-sha256'));
    `,
  },
];

export function resolveAppDataDir(dataDir?: string): string {
  const fromEnv = process.env.APP_DATA_DIR?.trim();
  const chosen = dataDir?.trim() || fromEnv || path.join(process.cwd(), "data");
  return path.resolve(chosen);
}

export function getAppDbPath(dataDir?: string): string {
  return path.join(resolveAppDataDir(dataDir), "local-assistant.sqlite");
}

/**
 * Открывает БД приложения и применяет только ещё не выполненные миграции.
 * Каждая миграция выполняется в транзакции; при ошибке откатывается полностью.
 * Существующие chats/messages не пересоздаются и не очищаются.
 */
export function openAppDatabase(dataDir?: string): AppDatabase {
  const dir = resolveAppDataDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "local-assistant.sqlite");
  const db = new Database(file);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");

    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    const appliedRows = db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all() as Array<{ version: number }>;
    const applied = new Set(appliedRows.map((row) => row.version));
    const currentUserVersion = db.pragma("user_version", { simple: true }) as number;

    if (applied.size === 0 && currentUserVersion > 0) {
      // База помечена версией, но история миграций отсутствует: не угадываем схему.
      throw new Error(
        `SCHEMA_MIGRATION_STATE_UNKNOWN:user_version=${currentUserVersion}, schema_migrations empty`,
      );
    }

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      const apply = db.transaction(() => {
        db.exec(migration.sql);
        if (migration.version === 9) ensureAuditChain(db);
        db.prepare(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
        ).run(migration.version, migration.name, new Date().toISOString());
        db.pragma(`user_version = ${migration.version}`);
      });
      apply();
    }

    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Исходная ошибка миграции важнее ошибки закрытия.
    }
    throw error;
  }
}

type GlobalDbStore = {
  db?: AppDatabase;
  file?: string;
  approvalEpochDb?: AppDatabase;
};

const globalStore = globalThis as typeof globalThis & {
  __localAiAppDb?: GlobalDbStore;
};

function store(): GlobalDbStore {
  if (!globalStore.__localAiAppDb) globalStore.__localAiAppDb = {};
  return globalStore.__localAiAppDb;
}

export function getAppDb(): AppDatabase {
  const file = getAppDbPath();
  const current = store();
  let db: AppDatabase;
  if (current.db && current.file === file && current.db.open) {
    db = current.db;
  } else {
    if (current.db && current.db.open) {
      try {
        current.db.close();
      } catch {
        // Старое соединение dev hot-reload может быть уже закрыто.
      }
    }
    db = openAppDatabase();
    current.db = db;
    current.file = file;
  }
  if (current.approvalEpochDb !== db) {
    current.approvalEpochDb = db;
    rotateApprovalEpoch(db);
  }
  return db;
}

export function closeAppDb(): void {
  const current = store();
  if (current.db?.open) current.db.close();
  current.db = undefined;
  current.file = undefined;
  current.approvalEpochDb = undefined;
}
