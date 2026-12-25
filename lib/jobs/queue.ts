import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../app-db";
import { canonicalJson, sha256Hex } from "../canonical-json";
import {
  JOB_STATUSES,
  STAGE_STATUSES,
  assertJobTransition,
  canTransitionJobStatus,
  isJobStatus,
  isTerminalJobStatus,
  type JobStatus,
  type StageStatus,
} from "../run-state";

/**
 * JOB-01: долговечная SQLite-очередь.
 *
 * Инварианты:
 *  - claim и все изменения статуса выполняются в IMMEDIATE-транзакции;
 *  - каждый claim увеличивает attempt и выдаёт fencing token = attempt;
 *  - heartbeat/checkpoint/переход принимают только актуальный lease;
 *  - запоздавший worker со старым fence token получает LEASE_INVALID;
 *  - expired lease переводится в queued только для safe_to_replay и пока
 *    не исчерпан max_attempts; иначе blocked/failed без слепого повтора;
 *  - running->cancelled возможен лишь после requestCancel и подтверждения
 *    остановки самим worker; из очереди/ожиданий отмена немедленная.
 */

export const JOB_KINDS = [
  "chat",
  "agent",
  "orchestrator",
  "database",
  "knowledge",
  "evaluation",
  "system",
] as const;

export type JobKind = (typeof JOB_KINDS)[number];

export type JobRecord = {
  id: string;
  kind: JobKind;
  status: JobStatus;
  stage: string | null;
  priority: number;
  attempt: number;
  maxAttempts: number;
  version: number;
  idempotencyKey: string;
  requestHash: string;
  input: unknown;
  checkpoint: unknown | null;
  cancelRequestedAt: number | null;
  safeToReplay: boolean;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  parentRunId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  result: unknown | null;
};

export type LeaseGuard = {
  runId: string;
  workerId: string;
  fenceToken: number;
};

export type ClaimResult = {
  job: JobRecord;
  lease: { workerId: string; fenceToken: number; expiresAt: number };
};

export type JobEvent = {
  schemaVersion: 1;
  runId: string;
  eventId: number;
  timestamp: number;
  kind: "queued" | "status" | "stage" | "done";
  stageId?: string;
  attempt?: number;
  payload: Record<string, unknown>;
};

export class QueueError extends Error {
  constructor(
    public readonly code: string,
    message: string = code,
  ) {
    super(message);
    this.name = "QueueError";
  }
}

type JobRow = {
  id: string;
  kind: string;
  status: string;
  stage: string | null;
  priority: number;
  attempt: number;
  max_attempts: number;
  version: number;
  idempotency_key: string;
  request_hash: string;
  input_json: string;
  checkpoint_json: string | null;
  cancel_requested_at: number | null;
  safe_to_replay: number;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
  parent_run_id: string | null;
  error_code: string | null;
  error_message: string | null;
  result_json: string | null;
};

const MAX_EVENT_PAYLOAD_BYTES = 32 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_CHECKPOINT_BYTES = 256 * 1024;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const STAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const WORKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isJobKind(value: unknown): value is JobKind {
  return typeof value === "string" && (JOB_KINDS as readonly string[]).includes(value);
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new QueueError("QUEUE_CORRUPTED_JSON", "Сохранённый JSON задания повреждён.");
  }
}

function mapJob(row: JobRow): JobRecord {
  if (!isJobStatus(row.status) || !isJobKind(row.kind)) {
    throw new QueueError("QUEUE_CORRUPTED_ROW", "Недопустимый статус или тип задания в БД.");
  }
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    stage: row.stage,
    priority: row.priority,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    version: row.version,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    input: parseJson(row.input_json),
    checkpoint: parseJson(row.checkpoint_json),
    cancelRequestedAt: row.cancel_requested_at,
    safeToReplay: row.safe_to_replay === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    parentRunId: row.parent_run_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    result: parseJson(row.result_json),
  };
}

function serializeBounded(value: unknown, maxBytes: number, code: string): string {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw new QueueError(code, "Значение не сериализуется в JSON.");
  }
  if (typeof text !== "string") throw new QueueError(code, "Значение не сериализуется в JSON.");
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw new QueueError(code, "Превышен допустимый размер JSON.");
  return text;
}

function getJobRow(db: AppDatabase, runId: string): JobRow | undefined {
  return db.prepare("SELECT * FROM jobs WHERE id = ?").get(runId) as JobRow | undefined;
}

function requireJobRow(db: AppDatabase, runId: string): JobRow {
  const row = getJobRow(db, runId);
  if (!row) throw new QueueError("JOB_NOT_FOUND");
  return row;
}

function appendEvent(
  db: AppDatabase,
  runId: string,
  kind: JobEvent["kind"],
  payload: Record<string, unknown>,
  options: { now: number; stageId?: string | null; attempt?: number | null },
): number {
  const payloadJson = serializeBounded(payload, MAX_EVENT_PAYLOAD_BYTES, "EVENT_PAYLOAD_TOO_LARGE");
  const next = db
    .prepare("SELECT COALESCE(MAX(event_id), 0) + 1 AS next FROM job_events WHERE run_id = ?")
    .get(runId) as { next: number };
  db.prepare(
    `INSERT INTO job_events (run_id, event_id, ts, kind, stage_id, attempt, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    runId,
    next.next,
    options.now,
    kind,
    options.stageId ?? null,
    options.attempt ?? null,
    payloadJson,
  );
  return next.next;
}

function validateIdempotencyKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length < 1 || key.length > 200 || key.includes("\0")) {
    throw new QueueError("IDEMPOTENCY_KEY_INVALID");
  }
}

export type CreateJobInput = {
  id?: string;
  kind: JobKind;
  input: unknown;
  idempotencyKey: string;
  priority?: number;
  maxAttempts?: number;
  budget?: unknown;
  safeToReplay?: boolean;
  parentRunId?: string | null;
  now?: number;
};

/**
 * Создаёт задание или возвращает существующее с тем же idempotencyKey.
 * Тот же ключ с другим kind/input — IDEMPOTENCY_CONFLICT, а не тихая замена.
 */
export function createJob(
  db: AppDatabase,
  input: CreateJobInput,
): { job: JobRecord; created: boolean } {
  validateIdempotencyKey(input.idempotencyKey);
  if (!isJobKind(input.kind)) throw new QueueError("JOB_KIND_INVALID");
  const priority = input.priority ?? 0;
  if (!Number.isInteger(priority) || priority < -1000 || priority > 1000) {
    throw new QueueError("JOB_PRIORITY_INVALID");
  }
  const maxAttempts = input.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    throw new QueueError("JOB_MAX_ATTEMPTS_INVALID");
  }
  const id = input.id ?? `run_${randomUUID()}`;
  if (!RUN_ID_RE.test(id)) throw new QueueError("RUN_ID_INVALID");
  const inputJson = serializeBounded(input.input, MAX_INPUT_BYTES, "JOB_INPUT_TOO_LARGE");
  const requestHash = sha256Hex(canonicalJson({ kind: input.kind, input: input.input }));
  const now = input.now ?? Date.now();
  const tx = db.transaction(() => {
    const existing = db
      .prepare("SELECT * FROM jobs WHERE idempotency_key = ?")
      .get(input.idempotencyKey) as JobRow | undefined;
    if (existing) {
      if (existing.request_hash !== requestHash || existing.kind !== input.kind) {
        throw new QueueError(
          "IDEMPOTENCY_CONFLICT",
          "Ключ идемпотентности уже использован для другого запроса.",
        );
      }
      return { job: mapJob(existing), created: false };
    }
    if (getJobRow(db, id)) throw new QueueError("RUN_ID_CONFLICT");
    if (input.parentRunId) {
      if (!getJobRow(db, input.parentRunId)) throw new QueueError("PARENT_RUN_NOT_FOUND");
    }
    db.prepare(
      `INSERT INTO jobs
       (id, kind, status, stage, priority, attempt, max_attempts, version,
        idempotency_key, request_hash, input_json, checkpoint_json,
        cancel_requested_at, safe_to_replay, created_at, updated_at, started_at,
        finished_at, parent_run_id, error_code, error_message, result_json)
       VALUES (?, ?, 'queued', NULL, ?, 0, ?, 1, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL)`,
    ).run(
      id,
      input.kind,
      priority,
      maxAttempts,
      input.idempotencyKey,
      requestHash,
      inputJson,
      input.safeToReplay ? 1 : 0,
      now,
      now,
      input.parentRunId ?? null,
    );
    appendEvent(db, id, "queued", { kind: input.kind }, { now });
    return { job: mapJob(requireJobRow(db, id)), created: true };
  });
  return tx.immediate();
}

export function getJob(db: AppDatabase, runId: string): JobRecord | null {
  const row = getJobRow(db, runId);
  return row ? mapJob(row) : null;
}

export function listJobs(
  db: AppDatabase,
  options: { status?: JobStatus; kind?: JobKind; limit?: number } = {},
): JobRecord[] {
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options.status) {
    if (!isJobStatus(options.status)) throw new QueueError("JOB_STATUS_INVALID");
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.kind) {
    if (!isJobKind(options.kind)) throw new QueueError("JOB_KIND_INVALID");
    clauses.push("kind = ?");
    params.push(options.kind);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...params, limit) as JobRow[];
  return rows.map(mapJob);
}

export function listJobEvents(
  db: AppDatabase,
  runId: string,
  options: { afterEventId?: number; limit?: number } = {},
): JobEvent[] {
  requireJobRow(db, runId);
  const after = Math.max(0, Math.floor(options.afterEventId ?? 0));
  const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 200)));
  const rows = db
    .prepare(
      `SELECT * FROM job_events WHERE run_id = ? AND event_id > ? ORDER BY event_id ASC LIMIT ?`,
    )
    .all(runId, after, limit) as Array<{
    run_id: string;
    event_id: number;
    ts: number;
    kind: string;
    stage_id: string | null;
    attempt: number | null;
    payload_json: string;
  }>;
  return rows.map((row) => ({
    schemaVersion: 1,
    runId: row.run_id,
    eventId: row.event_id,
    timestamp: row.ts,
    kind: row.kind as JobEvent["kind"],
    ...(row.stage_id ? { stageId: row.stage_id } : {}),
    ...(row.attempt !== null ? { attempt: row.attempt } : {}),
    payload: parseJson(row.payload_json) as Record<string, unknown>,
  }));
}

function assertGuardShape(guard: LeaseGuard): void {
  if (!guard || !RUN_ID_RE.test(guard.runId) || !WORKER_ID_RE.test(guard.workerId)) {
    throw new QueueError("LEASE_GUARD_INVALID");
  }
  if (!Number.isInteger(guard.fenceToken) || guard.fenceToken < 1) {
    throw new QueueError("LEASE_GUARD_INVALID");
  }
}

type HeldLease = {
  job: JobRow;
  lease: { worker_id: string; fence_token: number; expires_at: number; status: string };
};

function requireActiveLease(db: AppDatabase, guard: LeaseGuard, now: number): HeldLease {
  assertGuardShape(guard);
  const job = requireJobRow(db, guard.runId);
  if (job.status !== "running") throw new QueueError("LEASE_INVALID");
  const lease = db
    .prepare(
      `SELECT worker_id, fence_token, expires_at, status FROM job_leases
       WHERE run_id = ? AND worker_id = ? AND fence_token = ? AND status = 'active'`,
    )
    .get(guard.runId, guard.workerId, guard.fenceToken) as HeldLease["lease"] | undefined;
  if (!lease) throw new QueueError("LEASE_INVALID");
  if (lease.expires_at <= now) throw new QueueError("LEASE_EXPIRED");
  return { job, lease };
}

function releaseLease(db: AppDatabase, guard: LeaseGuard, status: "released" | "expired"): void {
  db.prepare(
    `UPDATE job_leases SET status = ? WHERE run_id = ? AND worker_id = ? AND fence_token = ? AND status = 'active'`,
  ).run(status, guard.runId, guard.workerId, guard.fenceToken);
}

/**
 * Освобождает истёкшие lease. Вызывается claimNextJob и worker tick.
 * Возвращает только фактические действия, чтобы UI/журнал могли их показать.
 */
export function recoverExpiredLeases(
  db: AppDatabase,
  options: { now?: number; workerId?: string } = {},
): Array<{ runId: string; action: "requeued" | "blocked" | "failed" }> {
  const now = options.now ?? Date.now();
  const tx = db.transaction(() => {
    const expired = db
      .prepare(
        `SELECT j.*, l.worker_id AS lease_worker, l.fence_token AS lease_token, l.expires_at AS lease_expires
         FROM jobs j JOIN job_leases l ON l.run_id = j.id
         WHERE j.status = 'running' AND l.status = 'active' AND l.expires_at <= ?
         ORDER BY l.expires_at ASC`,
      )
      .all(now) as Array<
      JobRow & { lease_worker: string; lease_token: number; lease_expires: number }
    >;
    const actions: Array<{ runId: string; action: "requeued" | "blocked" | "failed" }> = [];
    for (const row of expired) {
      const oldGuard: LeaseGuard = {
        runId: row.id,
        workerId: row.lease_worker,
        fenceToken: row.lease_token,
      };
      const finish = (to: JobStatus, errorCode: string, errorMessage: string) => {
        assertJobTransition(row.status as JobStatus, to);
        const updated = db
          .prepare(
            `UPDATE jobs SET status = ?, version = version + 1, updated_at = ?,
               finished_at = ?, error_code = ?, error_message = ?
             WHERE id = ? AND status = 'running' AND version = ?`,
          )
          .run(
            to,
            now,
            isTerminalJobStatus(to) ? now : null,
            errorCode,
            errorMessage,
            row.id,
            row.version,
          );
        if (updated.changes !== 1) throw new QueueError("CONCURRENT_JOB_UPDATE");
        releaseLease(db, oldGuard, "expired");
        appendEvent(
          db,
          row.id,
          "status",
          { status: to, reason: errorCode },
          { now, attempt: row.attempt },
        );
        if (isTerminalJobStatus(to)) {
          appendEvent(
            db,
            row.id,
            "done",
            { status: to, summary: null, reason: errorCode },
            { now, attempt: row.attempt },
          );
        }
      };

      if (row.cancel_requested_at !== null) {
        finish(
          "blocked",
          "ACTION_UNKNOWN",
          "Отмена запрошена, но worker не подтвердил остановку; требуется сверка.",
        );
        db.prepare("UPDATE job_leases SET action_unknown = 1 WHERE run_id = ?").run(row.id);
        actions.push({ runId: row.id, action: "blocked" });
        continue;
      }
      if (row.safe_to_replay !== 1) {
        finish(
          "blocked",
          "ACTION_UNKNOWN",
          "Lease истёк у действия с необратимым или неизвестным эффектом; слепой повтор запрещён.",
        );
        db.prepare("UPDATE job_leases SET action_unknown = 1 WHERE run_id = ?").run(row.id);
        actions.push({ runId: row.id, action: "blocked" });
        continue;
      }
      if (row.attempt >= row.max_attempts) {
        finish("failed", "RETRY_EXHAUSTED", "Исчерпан лимит попыток после истечения lease.");
        actions.push({ runId: row.id, action: "failed" });
        continue;
      }
      // running -> interrupted (фиксируем причину) -> queued (безопасное возобновление).
      finish("interrupted", "LEASE_EXPIRED", "Lease истёк; этап будет повторён с checkpoint.");
      assertJobTransition("interrupted", "queued");
      const requeued = db
        .prepare(
          `UPDATE jobs SET status = 'queued', version = version + 1, updated_at = ?,
             finished_at = NULL, error_code = NULL, error_message = NULL
           WHERE id = ? AND status = 'interrupted' AND version = ?`,
        )
        .run(now, row.id, row.version + 1);
      if (requeued.changes !== 1) throw new QueueError("CONCURRENT_JOB_UPDATE");
      appendEvent(
        db,
        row.id,
        "status",
        { status: "queued", reason: "SAFE_RESUME" },
        { now, attempt: row.attempt },
      );
      actions.push({ runId: row.id, action: "requeued" });
    }
    return actions;
  });
  return tx.immediate();
}

export type ClaimOptions = {
  workerId: string;
  kinds?: JobKind[];
  leaseMs?: number;
  now?: number;
};

/**
 * Атомарно забирает следующее queued-задание. Конкурентные worker'ы получают
 * разные задания либо null; одно и то же задание не выдаётся дважды.
 */
export function claimNextJob(db: AppDatabase, options: ClaimOptions): ClaimResult | null {
  if (!options || !WORKER_ID_RE.test(options.workerId)) throw new QueueError("WORKER_ID_INVALID");
  const leaseMs = options.leaseMs ?? 30_000;
  if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 10 * 60_000) {
    throw new QueueError("LEASE_MS_INVALID");
  }
  const now = options.now ?? Date.now();
  const kinds = options.kinds ? [...new Set(options.kinds)] : null;
  if (kinds && (kinds.length === 0 || kinds.some((kind) => !isJobKind(kind)))) {
    throw new QueueError("JOB_KIND_INVALID");
  }
  recoverExpiredLeases(db, { now, workerId: options.workerId });
  const tx = db.transaction(() => {
    const kindClause = kinds ? `AND kind IN (${kinds.map(() => "?").join(",")})` : "";
    const row = db
      .prepare(
        `SELECT * FROM jobs WHERE status = 'queued' ${kindClause}
         ORDER BY priority DESC, created_at ASC, rowid ASC LIMIT 1`,
      )
      .get(...(kinds ?? [])) as JobRow | undefined;
    if (!row) return null;
    if (row.cancel_requested_at !== null) return null;
    const nextAttempt = row.attempt + 1;
    const expiresAt = now + leaseMs;
    const updated = db
      .prepare(
        `UPDATE jobs SET status = 'running', attempt = ?, version = version + 1,
           updated_at = ?, started_at = COALESCE(started_at, ?),
           finished_at = NULL, error_code = NULL, error_message = NULL
         WHERE id = ? AND status = 'queued' AND version = ?`,
      )
      .run(nextAttempt, now, now, row.id, row.version);
    if (updated.changes !== 1) return null;
    db.prepare(
      `INSERT INTO job_leases (run_id, worker_id, fence_token, heartbeat_at, expires_at, status, action_unknown)
       VALUES (?, ?, ?, ?, ?, 'active', 0)
       ON CONFLICT(run_id) DO UPDATE SET
         worker_id = excluded.worker_id, fence_token = excluded.fence_token,
         heartbeat_at = excluded.heartbeat_at, expires_at = excluded.expires_at,
         status = 'active', action_unknown = 0`,
    ).run(row.id, options.workerId, nextAttempt, now, expiresAt);
    appendEvent(
      db,
      row.id,
      "status",
      { status: "running", attempt: nextAttempt },
      { now, attempt: nextAttempt },
    );
    return {
      job: mapJob(requireJobRow(db, row.id)),
      lease: { workerId: options.workerId, fenceToken: nextAttempt, expiresAt },
    };
  });
  return tx.immediate();
}

export function heartbeatLease(
  db: AppDatabase,
  guard: LeaseGuard,
  options: { leaseMs?: number; now?: number } = {},
): { cancelRequested: boolean; expiresAt: number } {
  assertGuardShape(guard);
  const leaseMs = options.leaseMs ?? 30_000;
  if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 10 * 60_000) {
    throw new QueueError("LEASE_MS_INVALID");
  }
  const now = options.now ?? Date.now();
  const tx = db.transaction(() => {
    const held = requireActiveLease(db, guard, now);
    const expiresAt = now + leaseMs;
    const updated = db
      .prepare(
        `UPDATE job_leases SET heartbeat_at = ?, expires_at = ?
         WHERE run_id = ? AND worker_id = ? AND fence_token = ? AND status = 'active'`,
      )
      .run(now, expiresAt, guard.runId, guard.workerId, guard.fenceToken);
    if (updated.changes !== 1) throw new QueueError("LEASE_INVALID");
    return { cancelRequested: held.job.cancel_requested_at !== null, expiresAt };
  });
  return tx.immediate();
}

export type StageCheckpointInput = {
  guard: LeaseGuard;
  stageId: string;
  status: StageStatus;
  output?: unknown;
  checkpoint?: unknown;
  now?: number;
};

/**
 * Фиксирует этап и (опционально) checkpoint завершённых шагов до перехода.
 * Повторный вызов того же этапа в рамках attempt обновляет его запись.
 */
export function checkpointStage(db: AppDatabase, input: StageCheckpointInput): JobRecord {
  const { guard } = input;
  assertGuardShape(guard);
  if (!STAGE_ID_RE.test(input.stageId)) throw new QueueError("STAGE_ID_INVALID");
  if (!(STAGE_STATUSES as readonly string[]).includes(input.status)) {
    throw new QueueError("STAGE_STATUS_INVALID");
  }
  const outputJson =
    input.output === undefined
      ? null
      : serializeBounded(input.output, MAX_RESULT_BYTES, "STAGE_OUTPUT_TOO_LARGE");
  const checkpointJson =
    input.checkpoint === undefined
      ? undefined
      : serializeBounded(input.checkpoint, MAX_CHECKPOINT_BYTES, "CHECKPOINT_TOO_LARGE");
  const now = input.now ?? Date.now();
  const tx = db.transaction(() => {
    const held = requireActiveLease(db, guard, now);
    const finishedAt =
      input.status === "pending" || input.status === "running" ? null : now;
    db.prepare(
      `INSERT INTO job_stages (run_id, stage_id, attempt, status, started_at, finished_at, output_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, stage_id, attempt) DO UPDATE SET
         status = excluded.status,
         started_at = COALESCE(job_stages.started_at, excluded.started_at),
         finished_at = excluded.finished_at,
         output_json = COALESCE(excluded.output_json, job_stages.output_json),
         updated_at = excluded.updated_at`,
    ).run(
      guard.runId,
      input.stageId,
      guard.fenceToken,
      input.status,
      input.status === "pending" ? null : now,
      finishedAt,
      outputJson,
      now,
    );
    const updated = db
      .prepare(
        `UPDATE jobs SET stage = ?, checkpoint_json = COALESCE(?, checkpoint_json),
           version = version + 1, updated_at = ?
         WHERE id = ? AND status = 'running' AND version = ?`,
      )
      .run(input.stageId, checkpointJson ?? null, now, guard.runId, held.job.version);
    if (updated.changes !== 1) throw new QueueError("CONCURRENT_JOB_UPDATE");
    appendEvent(
      db,
      guard.runId,
      "stage",
      { stageId: input.stageId, status: input.status, hasOutput: outputJson !== null },
      { now, stageId: input.stageId, attempt: guard.fenceToken },
    );
    return mapJob(requireJobRow(db, guard.runId));
  });
  return tx.immediate();
}

export type FinishJobInput = {
  guard: LeaseGuard;
  to: Exclude<JobStatus, "queued" | "running">;
  result?: unknown;
  errorCode?: string | null;
  errorMessage?: string | null;
  now?: number;
};

/**
 * Переводит running-задание в допустимый статус, освобождая lease.
 * Для cancelled обязателен предварительный requestCancel; это гарантирует,
 * что отмена была запрошена, а worker подтвердил остановку действием.
 */
export function finishRunningJob(db: AppDatabase, input: FinishJobInput): JobRecord {
  const { guard } = input;
  assertGuardShape(guard);
  const now = input.now ?? Date.now();
  const resultJson =
    input.result === undefined
      ? null
      : serializeBounded(input.result, MAX_RESULT_BYTES, "JOB_RESULT_TOO_LARGE");
  const errorCode = input.errorCode ? String(input.errorCode).slice(0, 80) : null;
  const errorMessage = input.errorMessage ? String(input.errorMessage).slice(0, 500) : null;
  const tx = db.transaction(() => {
    const held = requireActiveLease(db, guard, now);
    const current = held.job.status as JobStatus;
    if (current !== "running") throw new QueueError("LEASE_INVALID");
    const to = input.to;
    if (!isJobStatus(to)) {
      throw new QueueError("FORBIDDEN_JOB_TRANSITION");
    }
    if (!canTransitionJobStatus(current, to)) throw new QueueError("FORBIDDEN_JOB_TRANSITION");
    if (to === "cancelled" && held.job.cancel_requested_at === null) {
      throw new QueueError("CANCEL_NOT_REQUESTED");
    }
    const updated = db
      .prepare(
        `UPDATE jobs SET status = ?, version = version + 1, updated_at = ?,
           finished_at = ?, error_code = ?, error_message = ?,
           result_json = COALESCE(?, result_json)
         WHERE id = ? AND status = 'running' AND version = ?`,
      )
      .run(
        to,
        now,
        isTerminalJobStatus(to) ? now : null,
        errorCode,
        errorMessage,
        resultJson,
        guard.runId,
        held.job.version,
      );
    if (updated.changes !== 1) throw new QueueError("CONCURRENT_JOB_UPDATE");
    releaseLease(db, guard, "released");
    appendEvent(
      db,
      guard.runId,
      "status",
      {
        status: to,
        ...(errorCode ? { reason: errorCode } : {}),
      },
      { now, attempt: guard.fenceToken },
    );
    if (isTerminalJobStatus(to)) {
      appendEvent(
        db,
        guard.runId,
        "done",
        {
          status: to,
          summary: resultJson !== null ? { resultStored: true } : null,
          ...(errorCode ? { reason: errorCode } : {}),
        },
        { now, attempt: guard.fenceToken },
      );
    }
    return mapJob(requireJobRow(db, guard.runId));
  });
  return tx.immediate();
}

export type CancelResult = {
  job: JobRecord;
  pending: boolean;
  alreadyTerminal: boolean;
};

/**
 * Запрос отмены. Для queued/ожиданий/paused/interrupted/blocked отмена
 * фиксируется сразу; для running только ставится флаг, а статус остаётся
 * running до подтверждения остановки worker'ом (finishRunningJob -> cancelled).
 */
export function requestCancel(
  db: AppDatabase,
  runId: string,
  options: { now?: number; actor?: string } = {},
): CancelResult {
  if (!RUN_ID_RE.test(runId)) throw new QueueError("RUN_ID_INVALID");
  const now = options.now ?? Date.now();
  const tx = db.transaction(() => {
    const row = requireJobRow(db, runId);
    const current = row.status as JobStatus;
    if (isTerminalJobStatus(current)) {
      return { job: mapJob(row), pending: false, alreadyTerminal: true };
    }
    if (current === "running") {
      if (row.cancel_requested_at === null) {
        db.prepare(
          `UPDATE jobs SET cancel_requested_at = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND status = 'running' AND version = ?`,
        ).run(now, now, runId, row.version);
        appendEvent(
          db,
          runId,
          "status",
          { status: "running", cancelRequested: true },
          { now, attempt: row.attempt },
        );
      }
      return {
        job: mapJob(requireJobRow(db, runId)),
        pending: true,
        alreadyTerminal: false,
      };
    }
    assertJobTransition(current, "cancelled");
    const updated = db
      .prepare(
        `UPDATE jobs SET status = 'cancelled', cancel_requested_at = COALESCE(cancel_requested_at, ?),
           finished_at = ?, version = version + 1, updated_at = ?, error_code = 'CANCELLED',
           error_message = NULL
         WHERE id = ? AND status = ? AND version = ?`,
      )
      .run(now, now, now, runId, current, row.version);
    if (updated.changes !== 1) throw new QueueError("CONCURRENT_JOB_UPDATE");
    db.prepare("UPDATE job_leases SET status = 'released' WHERE run_id = ? AND status = 'active'").run(runId);
    appendEvent(db, runId, "status", { status: "cancelled", reason: "CANCELLED_BY_OWNER" }, { now, attempt: row.attempt });
    appendEvent(db, runId, "done", { status: "cancelled", summary: null, reason: "CANCELLED" }, { now, attempt: row.attempt });
    return { job: mapJob(requireJobRow(db, runId)), pending: false, alreadyTerminal: false };
  });
  return tx.immediate();
}

export function retryFromBlocked(
  db: AppDatabase,
  runId: string,
  options: { now?: number; maxAttempts?: number } = {},
): JobRecord {
  const now = options.now ?? Date.now();
  const tx = db.transaction(() => {
    const row = requireJobRow(db, runId);
    const current = row.status as JobStatus;
    if (current !== "blocked" && current !== "interrupted") {
      throw new QueueError("FORBIDDEN_JOB_TRANSITION");
    }
    if (row.cancel_requested_at !== null) throw new QueueError("CANCEL_REQUESTED");
    const lease = db.prepare("SELECT action_unknown FROM job_leases WHERE run_id = ?").get(runId) as
      | { action_unknown: number }
      | undefined;
    if (lease?.action_unknown === 1) {
      throw new QueueError("ACTION_UNKNOWN_RECONCILIATION_REQUIRED");
    }
    const maxAttempts = options.maxAttempts ?? row.max_attempts;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      throw new QueueError("JOB_MAX_ATTEMPTS_INVALID");
    }
    const newMax = Math.max(maxAttempts, row.max_attempts);
    const updated = db
      .prepare(
        `UPDATE jobs SET status = 'queued', max_attempts = ?, version = version + 1,
           updated_at = ?, finished_at = NULL, error_code = NULL, error_message = NULL
         WHERE id = ? AND status = ? AND version = ?`,
      )
      .run(newMax, now, runId, current, row.version);
    if (updated.changes !== 1) throw new QueueError("CONCURRENT_JOB_UPDATE");
    appendEvent(db, runId, "status", { status: "queued", reason: "EXPLICIT_RETRY" }, { now, attempt: row.attempt });
    return mapJob(requireJobRow(db, runId));
  });
  return tx.immediate();
}

export function isKnownJobStatus(value: unknown): value is JobStatus {
  return isJobStatus(value);
}

export { JOB_STATUSES };
