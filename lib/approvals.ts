import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { canonicalJson, sha256Hex } from "./canonical-json";
import { currentApprovalEpoch } from "./approval-epoch";
import type { AppDatabase } from "./app-db";
import { appendAuditEntry } from "./audit-chain";

export const APPROVAL_ACTIONS = [
  "file.delete",
  "file.move",
  "file.apply_patch",
  "command.run",
  "git.commit",
  "dependency.install",
  "data.export",
] as const;

export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "denied",
  "expired",
  "revoked",
  "consumed",
] as const;

export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000;
export const MAX_APPROVAL_TTL_MS = 15 * 60 * 1000;
export const MIN_APPROVAL_TTL_MS = 1000;
const MAX_ARGS_CHARS = 32 * 1024;
const MAX_SCOPE_CHARS = 32 * 1024;
const MAX_PAYLOAD_BYTES = 20 * 1024 * 1024;

const INACTIVE_RUN_STATUSES = new Set(["blocked", "failed", "cancelled", "completed"]);

export class ApprovalError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApprovalError";
  }
}

export type ApprovalRecord = {
  id: string;
  runId: string;
  sessionId: string;
  stageId: string | null;
  toolCallId: string;
  toolId: string;
  toolVersion: string;
  action: ApprovalAction;
  args: unknown;
  argsHash: string;
  payloadHash: string;
  scope: unknown;
  scopeHash: string;
  consequences: string[];
  affected: string[];
  bindingHash: string;
  serverEpoch: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
  resolvedBy: string | null;
  consumedAt: number | null;
  consumedBy: string | null;
  version: number;
};

export type ApprovalRequestInput = {
  runId: string;
  sessionId: string;
  stageId?: string | null;
  toolCallId: string;
  toolId: string;
  toolVersion: string;
  action: ApprovalAction;
  args: unknown;
  payload: string | Uint8Array;
  scope: unknown;
  consequences: string[];
  affected?: string[];
  ttlMs?: number;
  now?: number;
  epoch?: string;
};

export type ResolveApprovalInput = {
  approvalId: string;
  sessionId: string;
  decision: "allow" | "deny";
  expectedVersion?: number;
  expectedBindingHash?: string;
  now?: number;
  epoch?: string;
};

export type RevokeApprovalInput = {
  approvalId: string;
  sessionId: string;
  expectedVersion?: number;
  expectedBindingHash?: string;
  now?: number;
};

export type ConsumeApprovalInput = {
  approvalId: string;
  sessionId: string;
  runId: string;
  toolCallId: string;
  toolId: string;
  toolVersion: string;
  action: ApprovalAction;
  args: unknown;
  payload: string | Uint8Array;
  scope: unknown;
  now?: number;
  epoch?: string;
};

type ApprovalRow = {
  id: string;
  run_id: string;
  session_id: string;
  stage_id: string | null;
  tool_call_id: string;
  tool_id: string;
  tool_version: string;
  action: ApprovalAction;
  args_json: string;
  args_hash: string;
  payload_hash: string;
  scope_json: string;
  scope_hash: string;
  consequences_json: string;
  affected_json: string;
  binding_hash: string;
  server_epoch: string;
  status: ApprovalStatus;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
  resolved_by: string | null;
  consumed_at: number | null;
  consumed_by: string | null;
  version: number;
};

const identifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const hashSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const actionSchema = z.enum(APPROVAL_ACTIONS);
const payloadSchema = z.union([
  z.string().max(MAX_PAYLOAD_BYTES),
  z
    .instanceof(Uint8Array)
    .refine((value) => value.byteLength <= MAX_PAYLOAD_BYTES, "payload too large"),
]);

const requestSchema = z
  .object({
    runId: identifierSchema,
    sessionId: identifierSchema,
    stageId: identifierSchema.nullable().optional(),
    toolCallId: identifierSchema,
    toolId: identifierSchema,
    toolVersion: z.string().trim().min(1).max(40),
    action: actionSchema,
    args: z.unknown(),
    payload: payloadSchema,
    scope: z.unknown(),
    consequences: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
    affected: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
    ttlMs: z
      .number()
      .int()
      .min(MIN_APPROVAL_TTL_MS)
      .max(MAX_APPROVAL_TTL_MS)
      .optional(),
    now: z.number().int().nonnegative().optional(),
    epoch: identifierSchema.optional(),
  })
  .strict();

const resolveSchema = z
  .object({
    approvalId: identifierSchema,
    sessionId: identifierSchema,
    decision: z.enum(["allow", "deny"]),
    expectedVersion: z.number().int().positive().optional(),
    expectedBindingHash: hashSchema.optional(),
    now: z.number().int().nonnegative().optional(),
    epoch: identifierSchema.optional(),
  })
  .strict();

const revokeSchema = z
  .object({
    approvalId: identifierSchema,
    sessionId: identifierSchema,
    expectedVersion: z.number().int().positive().optional(),
    expectedBindingHash: hashSchema.optional(),
    now: z.number().int().nonnegative().optional(),
  })
  .strict();

const consumeSchema = z
  .object({
    approvalId: identifierSchema,
    sessionId: identifierSchema,
    runId: identifierSchema,
    toolCallId: identifierSchema,
    toolId: identifierSchema,
    toolVersion: z.string().trim().min(1).max(40),
    action: actionSchema,
    args: z.unknown(),
    payload: payloadSchema,
    scope: z.unknown(),
    now: z.number().int().nonnegative().optional(),
    epoch: identifierSchema.optional(),
  })
  .strict();

function inputError(): ApprovalError {
  return new ApprovalError("APPROVAL_INPUT_INVALID", "Некорректные параметры согласования.");
}

function integrityError(): ApprovalError {
  return new ApprovalError(
    "APPROVAL_INTEGRITY_FAILED",
    "Согласование повреждено или изменено; требуется новое подтверждение.",
  );
}

function digest(domain: string, text: string): string {
  return `sha256:${sha256Hex(`${domain}\u0000${text}`)}`;
}

function canonicalBounded(value: unknown, maxChars: number): string {
  let text: string;
  try {
    text = canonicalJson(value);
  } catch {
    throw inputError();
  }
  if (text.length > maxChars) throw inputError();
  return text;
}

/** Хеш канонических аргументов (ключи объектов отсортированы, undefined запрещён). */
export function hashApprovalArgs(args: unknown): string {
  return digest("approval-args", canonicalBounded(args, MAX_ARGS_CHARS));
}

export function hashApprovalPayload(payload: string | Uint8Array): string {
  if (typeof payload === "string") {
    if (Buffer.byteLength(payload, "utf8") > MAX_PAYLOAD_BYTES) throw inputError();
    return `sha256:${createHash("sha256").update(payload, "utf8").digest("hex")}`;
  }
  if (payload instanceof Uint8Array) {
    if (payload.byteLength > MAX_PAYLOAD_BYTES) throw inputError();
    return `sha256:${createHash("sha256").update(payload).digest("hex")}`;
  }
  throw inputError();
}

type ApprovalBindingMaterial = Pick<
  ApprovalRecord,
  | "id"
  | "runId"
  | "sessionId"
  | "stageId"
  | "toolCallId"
  | "toolId"
  | "toolVersion"
  | "action"
  | "argsHash"
  | "payloadHash"
  | "scopeHash"
  | "consequences"
  | "affected"
  | "serverEpoch"
  | "expiresAt"
>;

/**
 * Связывает подтверждение с точным действием, аргументами, полезной нагрузкой,
 * областью, сроком и эпохой сервера. Изменение любого поля делает его недействительным.
 */
export function approvalBindingHash(material: ApprovalBindingMaterial): string {
  return digest(
    "approval-binding",
    canonicalBounded(
      {
        id: material.id,
        runId: material.runId,
        sessionId: material.sessionId,
        stageId: material.stageId,
        toolCallId: material.toolCallId,
        toolId: material.toolId,
        toolVersion: material.toolVersion,
        action: material.action,
        argsHash: material.argsHash,
        payloadHash: material.payloadHash,
        scopeHash: material.scopeHash,
        consequences: material.consequences,
        affected: material.affected,
        serverEpoch: material.serverEpoch,
        expiresAt: material.expiresAt,
      },
      MAX_SCOPE_CHARS * 2,
    ),
  );
}

function parseStoredJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw integrityError();
  }
}

function rowToRecord(row: ApprovalRow): ApprovalRecord {
  const args = parseStoredJson(row.args_json);
  const scope = parseStoredJson(row.scope_json);
  const consequences = parseStoredJson(row.consequences_json);
  const affected = parseStoredJson(row.affected_json);
  if (
    typeof row.args_hash !== "string" ||
    typeof row.scope_hash !== "string" ||
    typeof row.payload_hash !== "string"
  ) {
    throw integrityError();
  }
  let argsHash: string;
  let scopeHash: string;
  try {
    argsHash = digest("approval-args", canonicalJson(args));
    scopeHash = digest("approval-scope", canonicalJson(scope));
  } catch {
    throw integrityError();
  }
  if (argsHash !== row.args_hash || scopeHash !== row.scope_hash) throw integrityError();
  if (!Array.isArray(consequences) || !consequences.every((v) => typeof v === "string")) {
    throw integrityError();
  }
  if (!Array.isArray(affected) || !affected.every((v) => typeof v === "string")) {
    throw integrityError();
  }
  const payloadHashOk = /^sha256:[a-f0-9]{64}$/.test(row.payload_hash);
  if (!payloadHashOk) throw integrityError();

  const record: ApprovalRecord = {
    id: row.id,
    runId: row.run_id,
    sessionId: row.session_id,
    stageId: row.stage_id,
    toolCallId: row.tool_call_id,
    toolId: row.tool_id,
    toolVersion: row.tool_version,
    action: row.action,
    args,
    argsHash: row.args_hash,
    payloadHash: row.payload_hash,
    scope,
    scopeHash: row.scope_hash,
    consequences,
    affected,
    bindingHash: row.binding_hash,
    serverEpoch: row.server_epoch,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    consumedAt: row.consumed_at,
    consumedBy: row.consumed_by,
    version: row.version,
  };
  if (approvalBindingHash(record) !== row.binding_hash) throw integrityError();
  return record;
}

function selectRow(db: AppDatabase, id: string): ApprovalRow | undefined {
  return db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow | undefined;
}

function isSessionActive(db: AppDatabase, sessionId: string, now: number): boolean {
  const row = db
    .prepare("SELECT revoked_at, expires_at, idle_expires_at FROM sessions WHERE id = ?")
    .get(sessionId) as
    | { revoked_at: number | null; expires_at: number; idle_expires_at: number }
    | undefined;
  return (
    !!row &&
    row.revoked_at === null &&
    now < row.expires_at &&
    now < row.idle_expires_at
  );
}

function isRunActive(db: AppDatabase, runId: string): boolean {
  const row = db.prepare("SELECT status FROM jobs WHERE id = ?").get(runId) as
    | { status: string }
    | undefined;
  return !!row && !INACTIVE_RUN_STATUSES.has(row.status);
}

function invalidateOpen(
  db: AppDatabase,
  id: string,
  status: "expired" | "revoked",
  reason: string,
  now: number,
): void {
  db.prepare(
    `UPDATE approvals
       SET status = ?, resolved_at = COALESCE(resolved_at, ?),
           resolved_by = COALESCE(resolved_by, ?), version = version + 1
     WHERE id = ? AND status IN ('pending', 'approved')`,
  ).run(status, now, reason, id);
}

function writeApprovalAudit(
  db: AppDatabase,
  now: number,
  actor: string,
  action: string,
  target: string,
  result: "success" | "failure" | "denied",
  details?: Record<string, unknown>,
): void {
  appendAuditEntry(db, {
    at: now,
    actor,
    action,
    target,
    result,
    requestId: null,
    detailsJson: details ? JSON.stringify(details) : null,
  });
}

function statusError(status: ApprovalStatus): ApprovalError {
  switch (status) {
    case "pending":
      return new ApprovalError("APPROVAL_NOT_APPROVED", "Согласование ещё не подтверждено владельцем.");
    case "approved":
      return new ApprovalError("APPROVAL_NOT_CONSUMED", "Согласование ожидает использования.");
    case "denied":
      return new ApprovalError("APPROVAL_DENIED", "Владелец отклонил действие.");
    case "expired":
      return new ApprovalError("APPROVAL_EXPIRED", "Срок действия согласования истёк.");
    case "revoked":
      return new ApprovalError("APPROVAL_REVOKED", "Согласование отозвано.");
    case "consumed":
      return new ApprovalError("APPROVAL_ALREADY_CONSUMED", "Согласование уже было использовано.");
  }
}

type Outcome<T> = { ok: true; record: T } | { ok: false; error: ApprovalError };

/**
 * Создаёт ожидающее согласование. Вызывается только доверенным серверным кодом
 * (реестром инструментов/воркером); HTTP-маршрут создания намеренно отсутствует.
 */
export function requestApproval(db: AppDatabase, input: ApprovalRequestInput): ApprovalRecord {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw inputError();
  const data = parsed.data;
  const now = data.now ?? Date.now();
  const epoch = data.epoch ?? currentApprovalEpoch(db, now);
  const argsJson = canonicalBounded(data.args, MAX_ARGS_CHARS);
  const scopeJson = canonicalBounded(data.scope, MAX_SCOPE_CHARS);
  const argsHash = digest("approval-args", argsJson);
  const scopeHash = digest("approval-scope", scopeJson);
  const payloadHash = hashApprovalPayload(data.payload);
  const ttlMs = data.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  const expiresAt = now + ttlMs;
  const affected = data.affected ?? [];
  const consequences = data.consequences;
  const id = `apr_${randomUUID()}`;
  const bindingHash = approvalBindingHash({
    id,
    runId: data.runId,
    sessionId: data.sessionId,
    stageId: data.stageId ?? null,
    toolCallId: data.toolCallId,
    toolId: data.toolId,
    toolVersion: data.toolVersion,
    action: data.action,
    argsHash,
    payloadHash,
    scopeHash,
    consequences,
    affected,
    serverEpoch: epoch,
    expiresAt,
  });

  const tx = db.transaction((): Outcome<ApprovalRecord> => {
    if (!isSessionActive(db, data.sessionId, now)) {
      return {
        ok: false,
        error: new ApprovalError(
          "APPROVAL_SESSION_REVOKED",
          "Нельзя запросить подтверждение для неактивной сессии.",
        ),
      };
    }
    if (!isRunActive(db, data.runId)) {
      return {
        ok: false,
        error: new ApprovalError(
          "APPROVAL_RUN_INACTIVE",
          "Нельзя запросить подтверждение для неактивного или завершённого запуска.",
        ),
      };
    }
    try {
      db.prepare(
        `INSERT INTO approvals (
         id, run_id, session_id, stage_id, tool_call_id, tool_id, tool_version, action,
         args_json, args_hash, payload_hash, scope_json, scope_hash, consequences_json,
         affected_json, binding_hash, server_epoch, status, created_at, expires_at, version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 1)`,
      ).run(
        id,
        data.runId,
        data.sessionId,
        data.stageId ?? null,
        data.toolCallId,
        data.toolId,
        data.toolVersion,
        data.action,
        argsJson,
        argsHash,
        payloadHash,
        scopeJson,
        scopeHash,
        JSON.stringify(consequences),
        JSON.stringify(affected),
        bindingHash,
        epoch,
        now,
        expiresAt,
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE|CONSTRAINT/i.test(error.message)) {
        return {
          ok: false,
          error: new ApprovalError(
            "APPROVAL_ALREADY_EXISTS",
            "Для этого вызова уже существует согласование с теми же параметрами.",
          ),
        };
      }
      throw error;
    }
    writeApprovalAudit(db, now, `session:${data.sessionId}`, "approval.requested", id, "success", {
      runId: data.runId,
      toolCallId: data.toolCallId,
      toolId: data.toolId,
      toolVersion: data.toolVersion,
      action: data.action,
      expiresAt,
    });
    return { ok: true, record: rowToRecord(selectRow(db, id)!) };
  });
  const outcome = tx.immediate();
  if (!outcome.ok) throw outcome.error;
  return outcome.record;
}

/**
 * Решение владельца (allow/deny). Привязано к сессии-инициатору, версии и
 * bindingHash. Отклонение и истечение срока — штатные результаты, не ошибка.
 */
export function resolveApproval(db: AppDatabase, input: ResolveApprovalInput): ApprovalRecord {
  const parsed = resolveSchema.safeParse(input);
  if (!parsed.success) throw inputError();
  const data = parsed.data;
  const now = data.now ?? Date.now();
  const epoch = data.epoch ?? currentApprovalEpoch(db, now);
  const tx = db.transaction((): Outcome<ApprovalRecord> => {
    const row = selectRow(db, data.approvalId);
    if (!row) {
      return { ok: false, error: new ApprovalError("APPROVAL_NOT_FOUND", "Согласование не найдено.") };
    }
    if (row.session_id !== data.sessionId) {
      return {
        ok: false,
        error: new ApprovalError(
          "APPROVAL_SESSION_MISMATCH",
          "Согласование привязано к другой сессии.",
        ),
      };
    }
    let record: ApprovalRecord;
    try {
      record = rowToRecord(row);
    } catch (error) {
      invalidateOpen(db, row.id, "revoked", "system:integrity", now);
      return {
        ok: false,
        error: error instanceof ApprovalError ? error : integrityError(),
      };
    }
    if (record.status === "pending" || record.status === "approved") {
      if (now >= record.expiresAt) {
        invalidateOpen(db, row.id, "expired", "system:expiry", now);
        return { ok: false, error: statusError("expired") };
      }
      if (record.serverEpoch !== epoch) {
        invalidateOpen(db, row.id, "revoked", "system:epoch_mismatch", now);
        return {
          ok: false,
          error: new ApprovalError(
            "APPROVAL_EPOCH_MISMATCH",
            "Согласование выдано до перезапуска сервера и недействительно.",
          ),
        };
      }
      if (!isSessionActive(db, record.sessionId, now)) {
        invalidateOpen(db, row.id, "revoked", "system:session_revoked", now);
        return {
          ok: false,
          error: new ApprovalError(
            "APPROVAL_SESSION_REVOKED",
            "Сессия, запросившая согласование, неактивна.",
          ),
        };
      }
      if (!isRunActive(db, record.runId)) {
        invalidateOpen(db, row.id, "revoked", "system:run_inactive", now);
        return {
          ok: false,
          error: new ApprovalError(
            "APPROVAL_RUN_INACTIVE",
            "Запуск, запросивший согласование, уже неактивен.",
          ),
        };
      }
    }
    if (record.status !== "pending") return { ok: false, error: statusError(record.status) };
    if (now >= record.expiresAt) {
      invalidateOpen(db, row.id, "expired", "system:expiry", now);
      return { ok: false, error: statusError("expired") };
    }
    if (data.expectedVersion !== undefined && data.expectedVersion !== record.version) {
      return {
        ok: false,
        error: new ApprovalError(
          "CONCURRENT_APPROVAL_UPDATE",
          "Согласование уже изменилось; обновите экран подтверждения.",
        ),
      };
    }
    if (
      data.expectedBindingHash !== undefined &&
      data.expectedBindingHash !== record.bindingHash
    ) {
      return {
        ok: false,
        error: new ApprovalError(
          "APPROVAL_BINDING_MISMATCH",
          "Подтверждаемое действие не совпадает с показанным владельцу.",
        ),
      };
    }
    const nextStatus: ApprovalStatus = data.decision === "allow" ? "approved" : "denied";
    const info = db
      .prepare(
        `UPDATE approvals
            SET status = ?, resolved_at = ?, resolved_by = ?, version = version + 1
          WHERE id = ? AND status = 'pending' AND version = ?`,
      )
      .run(nextStatus, now, `session:${data.sessionId}`, row.id, record.version);
    if (info.changes !== 1) {
      return {
        ok: false,
        error: new ApprovalError(
          "CONCURRENT_APPROVAL_UPDATE",
          "Согласование уже изменилось; обновите экран подтверждения.",
        ),
      };
    }
    writeApprovalAudit(
      db,
      now,
      `session:${data.sessionId}`,
      data.decision === "allow" ? "approval.allowed" : "approval.denied",
      row.id,
      data.decision === "allow" ? "success" : "denied",
      { runId: record.runId, toolCallId: record.toolCallId, action: record.action },
    );
    return { ok: true, record: rowToRecord(selectRow(db, row.id)!) };
  });
  const outcome = tx.immediate();
  if (!outcome.ok) throw outcome.error;
  return outcome.record;
}

/**
 * Атомарно погашает подтверждение ровно один раз. Перед погашением заново
 * проверяются сессия, запуск, эпоха сервера, срок, статус и полная привязка.
 */
export function consumeApproval(db: AppDatabase, input: ConsumeApprovalInput): ApprovalRecord {
  const parsed = consumeSchema.safeParse(input);
  if (!parsed.success) throw inputError();
  const data = parsed.data;
  const now = data.now ?? Date.now();
  const epoch = data.epoch ?? currentApprovalEpoch(db, now);
  let argsHash: string;
  let scopeHash: string;
  let payloadHash: string;
  try {
    argsHash = digest("approval-args", canonicalBounded(data.args, MAX_ARGS_CHARS));
    scopeHash = digest("approval-scope", canonicalBounded(data.scope, MAX_SCOPE_CHARS));
    payloadHash = hashApprovalPayload(data.payload);
  } catch (error) {
    throw error instanceof ApprovalError ? error : inputError();
  }

  const tx = db.transaction((): Outcome<ApprovalRecord> => {
    const row = selectRow(db, data.approvalId);
    if (!row) {
      return { ok: false, error: new ApprovalError("APPROVAL_NOT_FOUND", "Согласование не найдено.") };
    }
    if (row.session_id !== data.sessionId) {
      return {
        ok: false,
        error: new ApprovalError(
          "APPROVAL_SESSION_MISMATCH",
          "Согласование привязано к другой сессии.",
        ),
      };
    }
    let record: ApprovalRecord;
    try {
      record = rowToRecord(row);
    } catch (error) {
      invalidateOpen(db, row.id, "revoked", "system:integrity", now);
      return { ok: false, error: error instanceof ApprovalError ? error : integrityError() };
    }
    if (record.status === "pending" || record.status === "approved") {
      if (now >= record.expiresAt) {
        invalidateOpen(db, row.id, "expired", "system:expiry", now);
        return { ok: false, error: statusError("expired") };
      }
      if (record.serverEpoch !== epoch) {
        invalidateOpen(db, row.id, "revoked", "system:epoch_mismatch", now);
        return {
          ok: false,
          error: new ApprovalError(
            "APPROVAL_EPOCH_MISMATCH",
            "Согласование выдано до перезапуска сервера и недействительно.",
          ),
        };
      }
      if (!isSessionActive(db, record.sessionId, now)) {
        invalidateOpen(db, row.id, "revoked", "system:session_revoked", now);
        return {
          ok: false,
          error: new ApprovalError(
            "APPROVAL_SESSION_REVOKED",
            "Сессия, запросившая согласование, неактивна.",
          ),
        };
      }
      if (!isRunActive(db, record.runId)) {
        invalidateOpen(db, row.id, "revoked", "system:run_inactive", now);
        return {
          ok: false,
          error: new ApprovalError(
            "APPROVAL_RUN_INACTIVE",
            "Запуск, запросивший согласование, уже неактивен.",
          ),
        };
      }
    }
    if (record.status !== "approved") return { ok: false, error: statusError(record.status) };
    const mismatches = [
      record.runId !== data.runId,
      record.toolCallId !== data.toolCallId,
      record.toolId !== data.toolId,
      record.toolVersion !== data.toolVersion,
      record.action !== data.action,
      record.argsHash !== argsHash,
      record.payloadHash !== payloadHash,
      record.scopeHash !== scopeHash,
    ];
    if (mismatches.some(Boolean)) {
      return {
        ok: false,
        error: new ApprovalError(
          "APPROVAL_BINDING_MISMATCH",
          "Действие не совпадает с подтверждёнными параметрами.",
        ),
      };
    }
    const info = db
      .prepare(
        `UPDATE approvals
            SET status = 'consumed', consumed_at = ?, consumed_by = ?, version = version + 1
          WHERE id = ? AND status = 'approved' AND version = ? AND server_epoch = ?`,
      )
      .run(now, `session:${data.sessionId}`, row.id, record.version, epoch);
    if (info.changes !== 1) {
      const latest = selectRow(db, row.id);
      if (latest?.status === "consumed") return { ok: false, error: statusError("consumed") };
      return {
        ok: false,
        error: new ApprovalError(
          "CONCURRENT_APPROVAL_UPDATE",
          "Согласование уже изменилось; обновите экран подтверждения.",
        ),
      };
    }
    writeApprovalAudit(
      db,
      now,
      `session:${data.sessionId}`,
      "approval.consumed",
      row.id,
      "success",
      { runId: record.runId, toolCallId: record.toolCallId, action: record.action },
    );
    return { ok: true, record: rowToRecord(selectRow(db, row.id)!) };
  });
  const outcome = tx.immediate();
  if (!outcome.ok) throw outcome.error;
  return outcome.record;
}

/**
 * Отзыв согласования владельцем через HTTP/UI.
 *
 * В отличие от системного revokeApproval, привязан к сессии-владельцу,
 * проверяет ожидаемые version и bindingHash и пишет аудит от имени сессии.
 * Отозвать можно только pending/approved; consumed/denied/expired/revoked
 * терминальны и не перезаписываются. IMMEDIATE-транзакция сериализует отзыв
 * с consumeApproval: либо исполнитель уже погасил разрешение (тогда отзыв
 * получает APPROVAL_ALREADY_CONSUMED), либо отзыв побеждает, и последующий
 * consumeApproval отклоняется с APPROVAL_REVOKED.
 */
export function revokeApprovalByOwner(db: AppDatabase, input: RevokeApprovalInput): ApprovalRecord {
  const parsed = revokeSchema.safeParse(input);
  if (!parsed.success) throw inputError();
  const data = parsed.data;
  const now = data.now ?? Date.now();
  const tx = db.transaction((): Outcome<ApprovalRecord> => {
    const row = selectRow(db, data.approvalId);
    if (!row) {
      return { ok: false, error: new ApprovalError("APPROVAL_NOT_FOUND", "Согласование не найдено.") };
    }
    if (row.session_id !== data.sessionId) {
      return {
        ok: false,
        error: new ApprovalError(
          "APPROVAL_SESSION_MISMATCH",
          "Согласование привязано к другой сессии.",
        ),
      };
    }
    let record: ApprovalRecord;
    try {
      record = rowToRecord(row);
    } catch (error) {
      invalidateOpen(db, row.id, "revoked", "system:integrity", now);
      return {
        ok: false,
        error: error instanceof ApprovalError ? error : integrityError(),
      };
    }
    if (record.status !== "pending" && record.status !== "approved") {
      return { ok: false, error: statusError(record.status) };
    }
    if (now >= record.expiresAt) {
      invalidateOpen(db, row.id, "expired", "system:expiry", now);
      return { ok: false, error: statusError("expired") };
    }
    if (data.expectedVersion !== undefined && data.expectedVersion !== record.version) {
      return {
        ok: false,
        error: new ApprovalError(
          "CONCURRENT_APPROVAL_UPDATE",
          "Согласование уже изменилось; обновите экран подтверждения.",
        ),
      };
    }
    if (
      data.expectedBindingHash !== undefined &&
      data.expectedBindingHash !== record.bindingHash
    ) {
      return {
        ok: false,
        error: new ApprovalError(
          "APPROVAL_BINDING_MISMATCH",
          "Отзываемое действие не совпадает с показанным владельцу.",
        ),
      };
    }
    const actor = `session:${data.sessionId}`;
    const info = db
      .prepare(
        `UPDATE approvals
            SET status = 'revoked', resolved_at = ?, resolved_by = ?, version = version + 1
          WHERE id = ? AND status IN ('pending', 'approved') AND version = ?`,
      )
      .run(now, actor, row.id, record.version);
    if (info.changes !== 1) {
      return {
        ok: false,
        error: new ApprovalError(
          "CONCURRENT_APPROVAL_UPDATE",
          "Согласование уже изменилось; обновите экран подтверждения.",
        ),
      };
    }
    writeApprovalAudit(db, now, actor, "approval.revoked", row.id, "denied", {
      runId: record.runId,
      toolCallId: record.toolCallId,
      action: record.action,
      reason: "owner:revoked",
    });
    return { ok: true, record: rowToRecord(selectRow(db, row.id)!) };
  });
  const outcome = tx.immediate();
  if (!outcome.ok) throw outcome.error;
  return outcome.record;
}

/** Отзывает pending/approved. Терминальные статусы (в т.ч. consumed) не перезаписываются. */
export function revokeApproval(
  db: AppDatabase,
  approvalId: string,
  options: { reason: string; now?: number } = { reason: "system:revoked" },
): ApprovalRecord {
  const parsedId = identifierSchema.safeParse(approvalId);
  if (!parsedId.success) throw inputError();
  const now = options.now ?? Date.now();
  const tx = db.transaction((): Outcome<ApprovalRecord> => {
    const row = selectRow(db, parsedId.data);
    if (!row) {
      return { ok: false, error: new ApprovalError("APPROVAL_NOT_FOUND", "Согласование не найдено.") };
    }
    try {
      rowToRecord(row);
    } catch (error) {
      invalidateOpen(db, row.id, "revoked", "system:integrity", now);
      return { ok: false, error: error instanceof ApprovalError ? error : integrityError() };
    }
    if (row.status === "pending" || row.status === "approved") {
      db.prepare(
        `UPDATE approvals
            SET status = 'revoked', resolved_at = ?, resolved_by = ?, version = version + 1
          WHERE id = ? AND status IN ('pending', 'approved')`,
      ).run(now, options.reason.slice(0, 200), row.id);
      writeApprovalAudit(db, now, "system:approval", "approval.revoked", row.id, "denied", {
        runId: row.run_id,
        toolCallId: row.tool_call_id,
        reason: options.reason.slice(0, 200),
      });
    }
    return { ok: true, record: rowToRecord(selectRow(db, row.id)!) };
  });
  const outcome = tx.immediate();
  if (!outcome.ok) throw outcome.error;
  return outcome.record;
}

export function revokeApprovalsForRun(
  db: AppDatabase,
  runId: string,
  reason = "system:run_inactive",
  now: number = Date.now(),
): number {
  const info = db
    .prepare(
      `UPDATE approvals
          SET status = 'revoked', resolved_at = ?, resolved_by = ?, version = version + 1
        WHERE run_id = ? AND status IN ('pending', 'approved')`,
    )
    .run(now, reason.slice(0, 200), runId);
  return info.changes;
}

export function revokeApprovalsForSession(
  db: AppDatabase,
  sessionId: string,
  reason = "system:session_revoked",
  now: number = Date.now(),
): number {
  const info = db
    .prepare(
      `UPDATE approvals
          SET status = 'revoked', resolved_at = ?, resolved_by = ?, version = version + 1
        WHERE session_id = ? AND status IN ('pending', 'approved')`,
    )
    .run(now, reason.slice(0, 200), sessionId);
  return info.changes;
}

export function expireStaleApprovals(db: AppDatabase, now: number = Date.now()): number {
  const info = db
    .prepare(
      `UPDATE approvals
          SET status = 'expired', resolved_at = COALESCE(resolved_at, ?),
              resolved_by = COALESCE(resolved_by, 'system:expiry'), version = version + 1
        WHERE status IN ('pending', 'approved') AND expires_at <= ?`,
    )
    .run(now, now);
  return info.changes;
}

export function getApprovalForSession(
  db: AppDatabase,
  approvalId: string,
  sessionId: string,
): ApprovalRecord | null {
  const parsedId = identifierSchema.safeParse(approvalId);
  const parsedSession = identifierSchema.safeParse(sessionId);
  if (!parsedId.success || !parsedSession.success) return null;
  const row = selectRow(db, parsedId.data);
  if (!row || row.session_id !== parsedSession.data) return null;
  return rowToRecord(row);
}

/**
 * Внутреннее чтение согласования для доверенных серверных handler'ов.
 * Не используется HTTP-маршрутами: они обязаны проверять сессию владельца
 * через getApprovalForSession. Полномочия на исполнение всё равно повторно
 * проверяет consumeApproval при привязке к конкретному действию.
 */
export function getApproval(db: AppDatabase, approvalId: string): ApprovalRecord | null {
  const parsedId = identifierSchema.safeParse(approvalId);
  if (!parsedId.success) return null;
  const row = selectRow(db, parsedId.data);
  return row ? rowToRecord(row) : null;
}

export function listApprovals(
  db: AppDatabase,
  filter: {
    sessionId: string;
    runId?: string;
    status?: ApprovalStatus | "all";
    limit?: number;
  },
): ApprovalRecord[] {
  const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)));
  const where = ["session_id = ?"];
  const params: Array<string | number> = [filter.sessionId];
  if (filter.runId) {
    where.push("run_id = ?");
    params.push(filter.runId);
  }
  if (filter.status && filter.status !== "all") {
    where.push("status = ?");
    params.push(filter.status);
  }
  params.push(limit);
  const rows = db
    .prepare(
      `SELECT * FROM approvals WHERE ${where.join(" AND ")}
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(...params) as ApprovalRow[];
  return rows.map(rowToRecord);
}
