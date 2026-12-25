import { randomUUID } from "node:crypto";
import type { AppDatabase } from "./app-db";
import { writeAudit } from "./auth";

export type MemoryScope = "global" | "project";
export type MemoryKind = "preference" | "fact" | "term" | "decision";
export type MemoryStatus =
  | "proposed"
  | "confirmed"
  | "active"
  | "superseded"
  | "expired"
  | "deleted";
export type MemorySensitivity = "normal" | "sensitive";

export type MemoryErrorCode =
  | "MEMORY_INVALID_INPUT"
  | "MEMORY_SENSITIVE_REQUIRES_EXPLICIT"
  | "MEMORY_NOT_FOUND"
  | "MEMORY_VERSION_CONFLICT"
  | "MEMORY_STATE_INVALID"
  | "MEMORY_EXPIRED"
  | "MEMORY_CONFLICT_UNRESOLVED"
  | "MEMORY_SUPERSEDE_INVALID";

export class MemoryError extends Error {
  readonly code: MemoryErrorCode;

  constructor(code: MemoryErrorCode) {
    super(code);
    this.name = "MemoryError";
    this.code = code;
  }
}

export type MemoryRecord = {
  id: string;
  scope: MemoryScope;
  projectId: string | null;
  kind: MemoryKind;
  subject: string;
  value: string;
  sourceId: string;
  sourceMessageId: string | null;
  status: MemoryStatus;
  sensitivity: MemorySensitivity;
  version: number;
  createdAt: number;
  updatedAt: number;
  lastConfirmedAt: number | null;
  expiresAt: number | null;
  supersededBy: string | null;
};

export type MemoryConflict = {
  memory: MemoryRecord;
  reason: "duplicate_value" | "different_value";
};

type MemoryRow = {
  id: string;
  scope: string;
  project_id: string | null;
  kind: string;
  subject: string;
  value: string;
  source_id: string;
  source_message_id: string | null;
  status: string;
  sensitivity: string;
  version: number;
  created_at: number;
  updated_at: number;
  last_confirmed_at: number | null;
  expires_at: number | null;
  superseded_by: string | null;
};

export type CreateMemoryInput = {
  scope: MemoryScope;
  projectId?: string | null;
  kind: MemoryKind;
  subject: string;
  value: string;
  sourceId: string;
  sourceMessageId?: string | null;
  sensitivity?: MemorySensitivity;
  /** Явное действие владельца «запомни». Без него факт создаётся только как proposed. */
  explicit?: boolean;
  expiresAt?: number | null;
  now?: number;
};

export type ListMemoriesFilter = {
  status?: MemoryStatus;
  scope?: MemoryScope;
  projectId?: string;
  kind?: MemoryKind;
  limit?: number;
  offset?: number;
};

export type RetrieveMemoriesOptions = {
  scope: MemoryScope;
  projectId?: string | null;
  query?: string;
  now?: number;
  limit?: number;
};

const KINDS = new Set<MemoryKind>(["preference", "fact", "term", "decision"]);
const STATUSES = new Set<MemoryStatus>([
  "proposed",
  "confirmed",
  "active",
  "superseded",
  "expired",
  "deleted",
]);
const SUBJECT_RE = /^[\p{L}\p{N}][\p{L}\p{N}_.:-]{0,199}$/u;

function invalid(): never {
  throw new MemoryError("MEMORY_INVALID_INPUT");
}

function normalizeNow(value: number | undefined): number {
  if (value === undefined) return Date.now();
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalid();
  return Math.floor(value);
}

function normalizeSubject(raw: unknown): string {
  if (typeof raw !== "string") invalid();
  const subject = raw.trim().toLowerCase();
  if (!SUBJECT_RE.test(subject)) invalid();
  return subject;
}

function normalizeValue(raw: unknown): string {
  if (typeof raw !== "string") invalid();
  const value = raw.replace(/\s+/g, " ").trim();
  if (value.length < 1 || value.length > 8000) invalid();
  return value;
}

function normalizeSourceId(raw: unknown): string {
  if (typeof raw !== "string") invalid();
  const sourceId = raw.trim();
  if (sourceId.length < 1 || sourceId.length > 500) invalid();
  return sourceId;
}

function normalizeSourceMessageId(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") invalid();
  const value = raw.trim();
  if (value.length < 1 || value.length > 500) invalid();
  return value;
}

function normalizeScope(scope: unknown): MemoryScope {
  if (scope !== "global" && scope !== "project") invalid();
  return scope;
}

function normalizeProjectId(scope: MemoryScope, raw: unknown): string | null {
  if (scope === "global") {
    if (raw !== undefined && raw !== null && raw !== "" && (typeof raw !== "string" || raw.trim() !== "")) {
      invalid();
    }
    return null;
  }
  if (typeof raw !== "string") invalid();
  const projectId = raw.trim();
  if (projectId.length < 1 || projectId.length > 200) invalid();
  return projectId;
}

function normalizeKind(kind: unknown): MemoryKind {
  if (typeof kind !== "string" || !KINDS.has(kind as MemoryKind)) invalid();
  return kind as MemoryKind;
}

function normalizeSensitivity(value: unknown): MemorySensitivity {
  if (value === undefined || value === null) return "normal";
  if (value !== "normal" && value !== "sensitive") invalid();
  return value;
}

function mapRow(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    projectId: row.project_id,
    kind: row.kind as MemoryKind,
    subject: row.subject,
    value: row.value,
    sourceId: row.source_id,
    sourceMessageId: row.source_message_id,
    status: row.status as MemoryStatus,
    sensitivity: row.sensitivity as MemorySensitivity,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastConfirmedAt: row.last_confirmed_at,
    expiresAt: row.expires_at,
    supersededBy: row.superseded_by,
  };
}

function getRow(db: AppDatabase, id: string): MemoryRow | undefined {
  return db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as MemoryRow | undefined;
}

function isExpired(row: MemoryRow, now: number): boolean {
  return row.expires_at !== null && row.expires_at <= now;
}

function conflictRows(
  db: AppDatabase,
  params: {
    scope: MemoryScope;
    projectId: string | null;
    kind: MemoryKind;
    subject: string;
    excludeId?: string;
    now: number;
  },
): MemoryRow[] {
  return db
    .prepare(
      `SELECT * FROM memories
       WHERE scope = ? AND COALESCE(project_id, '') = COALESCE(?, '')
         AND kind = ? AND subject = ? AND id != ?
         AND status IN ('active', 'confirmed')
         AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY updated_at DESC, id ASC`,
    )
    .all(
      params.scope,
      params.projectId,
      params.kind,
      params.subject,
      params.excludeId ?? "",
      params.now,
    ) as MemoryRow[];
}

function parseLimit(raw: number | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!Number.isFinite(raw)) invalid();
  return Math.min(max, Math.max(1, Math.floor(raw)));
}

/**
 * Предлагает или явно сохраняет факт. Автоматическое сохранение чувствительных
 * данных запрещено. Активный конфликт не перезаписывается: запись остаётся
 * proposed до confirmMemory с явным указанием вытесняемых версий.
 */
export function createMemory(
  db: AppDatabase,
  input: CreateMemoryInput,
): { memory: MemoryRecord; conflicts: MemoryConflict[] } {
  const scope = normalizeScope(input.scope);
  const projectId = normalizeProjectId(scope, input.projectId);
  const kind = normalizeKind(input.kind);
  const subject = normalizeSubject(input.subject);
  const value = normalizeValue(input.value);
  const sourceId = normalizeSourceId(input.sourceId);
  const sourceMessageId = normalizeSourceMessageId(input.sourceMessageId);
  const sensitivity = normalizeSensitivity(input.sensitivity);
  const explicit = input.explicit === true;
  const now = normalizeNow(input.now);

  if (sensitivity === "sensitive" && !explicit) {
    throw new MemoryError("MEMORY_SENSITIVE_REQUIRES_EXPLICIT");
  }

  let expiresAt: number | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    if (typeof input.expiresAt !== "number" || !Number.isFinite(input.expiresAt) || input.expiresAt <= now) {
      invalid();
    }
    expiresAt = Math.floor(input.expiresAt);
  }

  const apply = db.transaction(() => {
    const conflicts = conflictRows(db, { scope, projectId, kind, subject, now }).map((row) => ({
      memory: mapRow(row),
      reason: (row.value === value ? "duplicate_value" : "different_value") as MemoryConflict["reason"],
    }));
    const status: MemoryStatus = explicit && conflicts.length === 0 ? "active" : "proposed";
    const id = randomUUID();
    const lastConfirmedAt = status === "active" ? now : null;

    db.prepare(
      `INSERT INTO memories (
         id, scope, project_id, kind, subject, value, source_id, source_message_id,
         status, sensitivity, version, created_at, updated_at, last_confirmed_at,
         expires_at, superseded_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL)`,
    ).run(
      id,
      scope,
      projectId,
      kind,
      subject,
      value,
      sourceId,
      sourceMessageId,
      status,
      sensitivity,
      now,
      now,
      lastConfirmedAt,
      expiresAt,
    );

    writeAudit(db, {
      action: "memory.create",
      target: id,
      result: "success",
      at: now,
      details: { scope, kind, status, sensitivity, explicit, conflicts: conflicts.length },
    });

    return { memory: mapRow(getRow(db, id) as MemoryRow), conflicts };
  });

  return apply();
}

export type ConfirmMemoryInput = {
  id: string;
  expectedVersion: number;
  /** Активные/подтверждённые записи того же subject, которые эта версия заменяет. */
  supersedeConflictIds?: string[];
  now?: number;
};

/**
 * Подтверждает proposed/confirmed запись и переводит её в active.
 * Все активные конфликты того же scope/project/kind/subject должны быть явно
 * перечислены в supersedeConflictIds; иначе подтверждение отклоняется.
 */
export function confirmMemory(db: AppDatabase, input: ConfirmMemoryInput): MemoryRecord {
  if (typeof input.id !== "string" || input.id.length === 0) invalid();
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) invalid();
  const now = normalizeNow(input.now);
  const supersedeIds = Array.from(new Set(input.supersedeConflictIds ?? []));
  for (const id of supersedeIds) {
    if (typeof id !== "string" || id.length === 0) invalid();
  }

  const apply = db.transaction(() => {
    const row = getRow(db, input.id);
    if (!row) throw new MemoryError("MEMORY_NOT_FOUND");
    if (row.version !== input.expectedVersion) throw new MemoryError("MEMORY_VERSION_CONFLICT");
    if (row.status !== "proposed" && row.status !== "confirmed") {
      throw new MemoryError("MEMORY_STATE_INVALID");
    }
    if (isExpired(row, now)) throw new MemoryError("MEMORY_EXPIRED");

    const conflicts = conflictRows(db, {
      scope: row.scope as MemoryScope,
      projectId: row.project_id,
      kind: row.kind as MemoryKind,
      subject: row.subject,
      excludeId: row.id,
      now,
    }).map((item) => item.id);

    for (const supersedeId of supersedeIds) {
      if (!conflicts.includes(supersedeId)) throw new MemoryError("MEMORY_SUPERSEDE_INVALID");
    }
    for (const conflictId of conflicts) {
      if (!supersedeIds.includes(conflictId)) throw new MemoryError("MEMORY_CONFLICT_UNRESOLVED");
    }
    for (const supersedeId of supersedeIds) {
      const current = getRow(db, supersedeId) as MemoryRow;
      db.prepare(
        `UPDATE memories
         SET status = 'superseded', superseded_by = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND version = ?`,
      ).run(row.id, now, supersedeId, current.version);
    }

    const changed = db
      .prepare(
        `UPDATE memories
         SET status = 'active', last_confirmed_at = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND version = ?`,
      )
      .run(now, now, row.id, input.expectedVersion);
    if (changed.changes !== 1) throw new MemoryError("MEMORY_VERSION_CONFLICT");

    writeAudit(db, {
      action: "memory.confirm",
      target: row.id,
      result: "success",
      at: now,
      details: { scope: row.scope, kind: row.kind, superseded: supersedeIds.length },
    });

    return mapRow(getRow(db, row.id) as MemoryRow);
  });

  return apply();
}

export function rejectMemory(
  db: AppDatabase,
  input: { id: string; expectedVersion: number; now?: number },
): MemoryRecord {
  if (typeof input.id !== "string" || input.id.length === 0) invalid();
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) invalid();
  const now = normalizeNow(input.now);

  const apply = db.transaction(() => {
    const row = getRow(db, input.id);
    if (!row) throw new MemoryError("MEMORY_NOT_FOUND");
    if (row.version !== input.expectedVersion) throw new MemoryError("MEMORY_VERSION_CONFLICT");
    if (row.status !== "proposed" && row.status !== "confirmed") {
      throw new MemoryError("MEMORY_STATE_INVALID");
    }
    db.prepare(
      `UPDATE memories
       SET status = 'deleted', updated_at = ?, version = version + 1
       WHERE id = ? AND version = ?`,
    ).run(now, row.id, input.expectedVersion);

    writeAudit(db, {
      action: "memory.reject",
      target: row.id,
      result: "success",
      at: now,
      details: { scope: row.scope, kind: row.kind },
    });

    return mapRow(getRow(db, row.id) as MemoryRow);
  });

  return apply();
}

export function forgetMemory(db: AppDatabase, id: string): boolean {
  if (typeof id !== "string" || id.length === 0) invalid();
  const apply = db.transaction(() => {
    const row = getRow(db, id);
    if (!row) return false;
    db.prepare("UPDATE memories SET superseded_by = NULL WHERE superseded_by = ?").run(id);
    db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    writeAudit(db, {
      action: "memory.forget",
      target: id,
      result: "success",
      details: { scope: row.scope, kind: row.kind },
    });
    return true;
  });
  return apply();
}

/** Возвращает запись памяти по id без изменения состояния. */
export function getMemory(db: AppDatabase, id: string): MemoryRecord | null {
  if (typeof id !== "string" || id.length === 0) invalid();
  const row = getRow(db, id);
  return row ? mapRow(row) : null;
}

export function expireMemories(db: AppDatabase, nowValue?: number): number {
  const now = normalizeNow(nowValue);
  const changed = db
    .prepare(
      `UPDATE memories
       SET status = 'expired', updated_at = ?, version = version + 1
       WHERE status IN ('proposed', 'confirmed', 'active')
         AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .run(now, now);
  if (changed.changes > 0) {
    writeAudit(db, {
      action: "memory.expire",
      target: null,
      result: "success",
      at: now,
      details: { count: changed.changes },
    });
  }
  return changed.changes;
}

export function listMemories(db: AppDatabase, filter: ListMemoriesFilter = {}): MemoryRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.status !== undefined) {
    if (!STATUSES.has(filter.status)) invalid();
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.scope !== undefined) {
    const scope = normalizeScope(filter.scope);
    clauses.push("scope = ?");
    params.push(scope);
  }
  if (filter.projectId !== undefined) {
    if (typeof filter.projectId !== "string" || filter.projectId.trim().length === 0) invalid();
    clauses.push("project_id = ?");
    params.push(filter.projectId.trim());
  }
  if (filter.kind !== undefined) {
    clauses.push("kind = ?");
    params.push(normalizeKind(filter.kind));
  }
  const limit = parseLimit(filter.limit, 50, 200);
  let offset = 0;
  if (filter.offset !== undefined) {
    if (!Number.isFinite(filter.offset) || filter.offset < 0) invalid();
    offset = Math.floor(filter.offset);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as MemoryRow[];
  return rows.map(mapRow);
}

/**
 * Извлекает только активные, не истёкшие и подтверждённые факты.
 * Для project scope допустимы глобальные предпочтения + факты этого проекта;
 * чужие проекты и proposed/expired/deleted записи не попадают в контекст.
 */
export function retrieveMemories(db: AppDatabase, options: RetrieveMemoriesOptions): MemoryRecord[] {
  const scope = normalizeScope(options.scope);
  const projectId = normalizeProjectId(scope, options.projectId);
  const now = normalizeNow(options.now);
  const limit = parseLimit(options.limit, 8, 50);

  const rows =
    scope === "project"
      ? (db
          .prepare(
            `SELECT * FROM memories
             WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
               AND (scope = 'global' OR (scope = 'project' AND project_id = ?))`,
          )
          .all(now, projectId) as MemoryRow[])
      : (db
          .prepare(
            `SELECT * FROM memories
             WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)
               AND scope = 'global'`,
          )
          .all(now) as MemoryRow[]);

  const query = typeof options.query === "string" ? options.query.toLowerCase() : "";
  const terms = Array.from(new Set(query.match(/[\p{L}\p{N}_-]+/gu) ?? [])).filter(
    (term) => term.length >= 2,
  );

  let ranked: Array<{ row: MemoryRow; score: number }>;
  if (terms.length > 0) {
    ranked = rows
      .map((row) => {
        const subject = row.subject.toLowerCase();
        const value = row.value.toLowerCase();
        let score = 0;
        for (const term of terms) {
          if (subject.includes(term)) score += 3;
          let cursor = 0;
          for (let count = 0; count < 5; count += 1) {
            const at = value.indexOf(term, cursor);
            if (at === -1) break;
            score += 1;
            cursor = at + term.length;
          }
        }
        return { row, score };
      })
      .filter((item) => item.score > 0);
  } else {
    ranked = rows.map((row) => ({ row, score: 0 }));
  }

  ranked.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    const leftConfirmed = left.row.last_confirmed_at ?? 0;
    const rightConfirmed = right.row.last_confirmed_at ?? 0;
    if (rightConfirmed !== leftConfirmed) return rightConfirmed - leftConfirmed;
    if (right.row.updated_at !== left.row.updated_at) return right.row.updated_at - left.row.updated_at;
    return left.row.id.localeCompare(right.row.id);
  });

  return ranked.slice(0, limit).map((item) => mapRow(item.row));
}
