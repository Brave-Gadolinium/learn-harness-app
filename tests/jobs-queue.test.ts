import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openAppDatabase } from "../lib/app-db";
import {
  QueueError,
  checkpointStage,
  claimNextJob,
  createJob,
  finishRunningJob,
  getJob,
  heartbeatLease,
  listJobEvents,
  listJobs,
  recoverExpiredLeases,
  requestCancel,
  retryFromBlocked,
  type LeaseGuard,
} from "../lib/jobs/queue";

function withDb<T>(fn: (db: ReturnType<typeof openAppDatabase>) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-queue-"));
  const db = openAppDatabase(dir);
  try {
    return fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function expectQueueError(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof QueueError && error.code === code);
}

test("JOB-001: idempotent create, duplicate POST does not create second job", () => {
  withDb((db) => {
    const first = createJob(db, {
      kind: "system",
      input: { task: "probe", nested: { b: 2, a: 1 } },
      idempotencyKey: "idem-1",
      now: 1000,
    });
    assert.equal(first.created, true);
    assert.equal(first.job.status, "queued");
    assert.equal(first.job.attempt, 0);
    const second = createJob(db, {
      kind: "system",
      input: { nested: { a: 1, b: 2 }, task: "probe" },
      idempotencyKey: "idem-1",
      now: 2000,
    });
    assert.equal(second.created, false);
    assert.equal(second.job.id, first.job.id);
    assert.equal(listJobs(db).length, 1);
    assert.deepEqual(listJobEvents(db, first.job.id).map((event) => event.kind), ["queued"]);

    expectQueueError(
      () =>
        createJob(db, {
          kind: "system",
          input: { task: "different" },
          idempotencyKey: "idem-1",
        }),
      "IDEMPOTENCY_CONFLICT",
    );
  });
});

test("JOB-001: atomic claim leases job once and records monotonic events", () => {
  withDb((db) => {
    const { job } = createJob(db, { kind: "system", input: { n: 1 }, idempotencyKey: "claim-1", now: 1000 });
    const claimed = claimNextJob(db, { workerId: "worker-a", leaseMs: 5000, now: 1100 });
    assert.ok(claimed);
    assert.equal(claimed.job.id, job.id);
    assert.equal(claimed.job.status, "running");
    assert.equal(claimed.job.attempt, 1);
    assert.equal(claimed.lease.fenceToken, 1);
    const second = claimNextJob(db, { workerId: "worker-b", leaseMs: 5000, now: 1100 });
    assert.equal(second, null);

    const events = listJobEvents(db, job.id);
    assert.deepEqual(events.map((event) => event.eventId), [1, 2]);
    assert.deepEqual(events.map((event) => event.kind), ["queued", "status"]);
    assert.equal(events[1].payload.status, "running");
  });
});

test("JOB-001: expired safe lease is requeued; stale worker is fenced out", () => {
  withDb((db) => {
    const { job } = createJob(db, {
      kind: "knowledge",
      input: { source: "fixture" },
      idempotencyKey: "lease-safe",
      safeToReplay: true,
      maxAttempts: 3,
      now: 1000,
    });
    const first = claimNextJob(db, { workerId: "worker-a", leaseMs: 1000, now: 2000 });
    assert.ok(first);
    const staleGuard: LeaseGuard = {
      runId: job.id,
      workerId: "worker-a",
      fenceToken: first.lease.fenceToken,
    };
    // Lease ещё действителен до 3000: heartbeat продлевает его.
    const beat = heartbeatLease(db, staleGuard, { leaseMs: 5000, now: 2500 });
    assert.equal(beat.cancelRequested, false);
    assert.equal(beat.expiresAt, 7500);
    // heartbeat после истечения отклоняется.
    expectQueueError(
      () => heartbeatLease(db, staleGuard, { leaseMs: 5000, now: 8000 }),
      "LEASE_EXPIRED",
    );

    const actions = recoverExpiredLeases(db, { now: 8000, workerId: "worker-b" });
    assert.deepEqual(actions, [{ runId: job.id, action: "requeued" }]);
    const requeued = getJob(db, job.id);
    assert.equal(requeued?.status, "queued");
    assert.equal(requeued?.attempt, 1);

    // Запоздавшие записи старого worker отклоняются fencing token.
    expectQueueError(
      () => heartbeatLease(db, staleGuard, { leaseMs: 5000, now: 8100 }),
      "LEASE_INVALID",
    );
    expectQueueError(
      () => checkpointStage(db, { guard: staleGuard, stageId: "s1", status: "running", now: 8100 }),
      "LEASE_INVALID",
    );
    expectQueueError(
      () => finishRunningJob(db, { guard: staleGuard, to: "completed", now: 8100 }),
      "LEASE_INVALID",
    );

    const second = claimNextJob(db, { workerId: "worker-b", leaseMs: 5000, now: 8200 });
    assert.ok(second);
    assert.equal(second.job.attempt, 2);
    assert.equal(second.lease.fenceToken, 2);
    const freshGuard: LeaseGuard = {
      runId: job.id,
      workerId: "worker-b",
      fenceToken: second.lease.fenceToken,
    };
    const done = finishRunningJob(db, { guard: freshGuard, to: "completed", result: { ok: true }, now: 8300 });
    assert.equal(done.status, "completed");
    assert.deepEqual(done.result, { ok: true });
    const events = listJobEvents(db, job.id);
    assert.deepEqual(
      events.map((event) => event.eventId),
      events.map((_, index) => index + 1),
    );
    assert.deepEqual(events.map((event) => event.kind), [
      "queued",
      "status",
      "status",
      "status",
      "status",
      "status",
      "done",
    ]);
    // Запоздалые события не перезаписывают терминальный статус.
    assert.equal(getJob(db, job.id)?.status, "completed");
    expectQueueError(
      () => finishRunningJob(db, { guard: freshGuard, to: "failed", now: 9000 }),
      "LEASE_INVALID",
    );
  });
});

test("JOB-001: expired unsafe lease becomes blocked ACTION_UNKNOWN and is not retried blindly", () => {
  withDb((db) => {
    const { job } = createJob(db, {
      kind: "agent",
      input: { action: "write" },
      idempotencyKey: "lease-unsafe",
      safeToReplay: false,
      now: 1000,
    });
    const claimed = claimNextJob(db, { workerId: "worker-a", leaseMs: 1000, now: 2000 });
    assert.ok(claimed);
    const actions = recoverExpiredLeases(db, { now: 5000 });
    assert.deepEqual(actions, [{ runId: job.id, action: "blocked" }]);
    const blocked = getJob(db, job.id);
    assert.equal(blocked?.status, "blocked");
    assert.equal(blocked?.errorCode, "ACTION_UNKNOWN");
    assert.equal(claimNextJob(db, { workerId: "worker-b", now: 6000 }), null);
    expectQueueError(() => retryFromBlocked(db, job.id, { now: 7000 }), "ACTION_UNKNOWN_RECONCILIATION_REQUIRED");
    const lease = db.prepare("SELECT status, action_unknown FROM job_leases WHERE run_id = ?").get(job.id) as {
      status: string;
      action_unknown: number;
    };
    assert.equal(lease.status, "expired");
    assert.equal(lease.action_unknown, 1);
  });
});

test("JOB-001: expired lease exhausts max attempts and fails without false completed", () => {
  withDb((db) => {
    const { job } = createJob(db, {
      kind: "knowledge",
      input: { source: "fixture2" },
      idempotencyKey: "lease-retries",
      safeToReplay: true,
      maxAttempts: 2,
      now: 1000,
    });
    const first = claimNextJob(db, { workerId: "worker-a", leaseMs: 1000, now: 2000 });
    assert.ok(first);
    assert.deepEqual(recoverExpiredLeases(db, { now: 4000 }), [{ runId: job.id, action: "requeued" }]);
    const second = claimNextJob(db, { workerId: "worker-b", leaseMs: 1000, now: 4200 });
    assert.ok(second);
    assert.equal(second.job.attempt, 2);
    assert.deepEqual(recoverExpiredLeases(db, { now: 6000 }), [{ runId: job.id, action: "failed" }]);
    const failed = getJob(db, job.id);
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.errorCode, "RETRY_EXHAUSTED");
    assert.equal(claimNextJob(db, { workerId: "worker-c", now: 7000 }), null);
    const done = listJobEvents(db, job.id).filter((event) => event.kind === "done");
    assert.equal(done.length, 1);
    assert.equal(done[0].payload.status, "failed");
  });
});

test("JOB-001: cancel queued is immediate, cancel running is pending until worker confirms", () => {
  withDb((db) => {
    const queued = createJob(db, { kind: "system", input: { n: "queued" }, idempotencyKey: "cancel-queued" });
    const immediate = requestCancel(db, queued.job.id, { now: 1000 });
    assert.equal(immediate.pending, false);
    assert.equal(immediate.job.status, "cancelled");
    assert.equal(claimNextJob(db, { workerId: "worker-a", now: 2000 }), null);
    // Повторная отмена терминальной задачи не меняет историю.
    const again = requestCancel(db, queued.job.id, { now: 2500 });
    assert.equal(again.alreadyTerminal, true);
    assert.equal(again.job.status, "cancelled");

    const runningJob = createJob(db, { kind: "system", input: { n: "running" }, idempotencyKey: "cancel-running", now: 3000 });
    const claimed = claimNextJob(db, { workerId: "worker-a", leaseMs: 10_000, now: 3100 });
    assert.ok(claimed);
    const guard: LeaseGuard = { runId: runningJob.job.id, workerId: "worker-a", fenceToken: claimed.lease.fenceToken };
    // Без запроса отмены нельзя объявить cancelled.
    expectQueueError(
      () => finishRunningJob(db, { guard, to: "cancelled", now: 3200 }),
      "CANCEL_NOT_REQUESTED",
    );
    const pending = requestCancel(db, runningJob.job.id, { now: 3300 });
    assert.equal(pending.pending, true);
    assert.equal(pending.job.status, "running");
    assert.equal(pending.job.cancelRequestedAt, 3300);
    const beat = heartbeatLease(db, guard, { leaseMs: 10_000, now: 3400 });
    assert.equal(beat.cancelRequested, true);
    // Worker остановил выполнение и только теперь фиксирует cancelled.
    const cancelled = finishRunningJob(db, {
      guard,
      to: "cancelled",
      errorCode: "CANCELLED",
      errorMessage: "Остановлено worker по запросу владельца.",
      now: 3500,
    });
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.finishedAt, 3500);
    assert.equal(getJob(db, runningJob.job.id)?.status, "cancelled");
    const doneEvents = listJobEvents(db, runningJob.job.id).filter((event) => event.kind === "done");
    assert.equal(doneEvents.length, 1);
    assert.equal(doneEvents[0].payload.status, "cancelled");
  });
});

test("JOB-001: checkpoints persist stages and completed steps before transition", () => {
  withDb((db) => {
    const { job } = createJob(db, {
      kind: "evaluation",
      input: { suite: "fixture" },
      idempotencyKey: "checkpoint-1",
      now: 1000,
    });
    const claimed = claimNextJob(db, { workerId: "worker-a", leaseMs: 10_000, now: 2000 });
    assert.ok(claimed);
    const guard: LeaseGuard = { runId: job.id, workerId: "worker-a", fenceToken: claimed.lease.fenceToken };
    checkpointStage(db, {
      guard,
      stageId: "prepare",
      status: "running",
      checkpoint: { step: 1 },
      now: 2100,
    });
    const passed = checkpointStage(db, {
      guard,
      stageId: "prepare",
      status: "passed",
      output: { prepared: true },
      checkpoint: { step: 1, done: ["prepare"] },
      now: 2200,
    });
    assert.equal(passed.stage, "prepare");
    assert.deepEqual(passed.checkpoint, { step: 1, done: ["prepare"] });
    // Повторное обновление того же этапа/попытки не плодит строки.
    checkpointStage(db, {
      guard,
      stageId: "verify",
      status: "running",
      checkpoint: { step: 2, done: ["prepare"] },
      now: 2300,
    });
    checkpointStage(db, {
      guard,
      stageId: "verify",
      status: "failed",
      output: { exitCode: 1, evidenceRef: "artifact:check-1" },
      now: 2400,
    });
    const stages = db
      .prepare("SELECT stage_id, attempt, status, output_json FROM job_stages WHERE run_id = ? ORDER BY id")
      .all(job.id) as Array<{ stage_id: string; attempt: number; status: string; output_json: string | null }>;
    assert.deepEqual(
      stages.map((stage) => [stage.stage_id, stage.attempt, stage.status]),
      [
        ["prepare", 1, "passed"],
        ["verify", 1, "failed"],
      ],
    );
    assert.deepEqual(JSON.parse(stages[0].output_json ?? "null"), { prepared: true });
    assert.deepEqual(JSON.parse(stages[1].output_json ?? "null"), {
      exitCode: 1,
      evidenceRef: "artifact:check-1",
    });

    // running -> queued напрямую запрещён (нужен interrupted).
    expectQueueError(
      // @ts-expect-error проверяем runtime-запрет перехода
      () => finishRunningJob(db, { guard, to: "queued", now: 2500 }),
      "FORBIDDEN_JOB_TRANSITION",
    );
    // После перехода в blocked lease освобождён, но checkpoint и stage сохранены.
    const blocked = finishRunningJob(db, {
      guard,
      to: "blocked",
      errorCode: "CHECK_FAILED",
      errorMessage: "Обязательная проверка завершилась с exitCode 1.",
      now: 2500,
    });
    assert.equal(blocked.status, "blocked");
    assert.deepEqual(blocked.checkpoint, { step: 2, done: ["prepare"] });
    const checkpointEvents = listJobEvents(db, job.id).filter((event) => event.kind === "stage");
    assert.equal(checkpointEvents.length, 4);
    assert.equal(checkpointEvents[0].stageId, "prepare");
    assert.equal(checkpointEvents[0].payload.status, "running");
    // blocked можно явно вернуть в очередь (без action_unknown), сохраняя историю попыток.
    const requeued = retryFromBlocked(db, job.id, { now: 2600 });
    assert.equal(requeued.status, "queued");
    assert.equal(requeued.checkpoint && typeof requeued.checkpoint, "object");
    const next = claimNextJob(db, { workerId: "worker-b", leaseMs: 10_000, now: 2700 });
    assert.ok(next);
    assert.equal(next.job.attempt, 2);
  });
});

test("JOB-001: oversized result/event payload and invalid inputs are rejected", () => {
  withDb((db) => {
    expectQueueError(
      () => createJob(db, { kind: "system", input: { big: "x".repeat(300_000) }, idempotencyKey: "too-big" }),
      "JOB_INPUT_TOO_LARGE",
    );
    expectQueueError(
      () => createJob(db, { kind: "system", input: {}, idempotencyKey: "" }),
      "IDEMPOTENCY_KEY_INVALID",
    );
    expectQueueError(
      () => createJob(db, { kind: "system", input: {}, idempotencyKey: "bad-parent", parentRunId: "run_missing" }),
      "PARENT_RUN_NOT_FOUND",
    );
    const parent = createJob(db, { kind: "system", input: {}, idempotencyKey: "parent" });
    const child = createJob(db, {
      kind: "system",
      input: {},
      idempotencyKey: "child",
      parentRunId: parent.job.id,
    });
    assert.equal(child.job.parentRunId, parent.job.id);
    const claimed = claimNextJob(db, { workerId: "worker-a", now: 1000 });
    assert.ok(claimed);
    const guard: LeaseGuard = { runId: claimed.job.id, workerId: "worker-a", fenceToken: claimed.lease.fenceToken };
    expectQueueError(
      () =>
        checkpointStage(db, {
          guard,
          stageId: "huge",
          status: "running",
          output: { text: "x".repeat(300_000) },
          now: 1100,
        }),
      "STAGE_OUTPUT_TOO_LARGE",
    );
    expectQueueError(
      () => checkpointStage(db, { guard, stageId: "../bad", status: "running", now: 1100 }),
      "STAGE_ID_INVALID",
    );
    expectQueueError(
      () => finishRunningJob(db, { guard, to: "failed", result: { text: "x".repeat(300_000) }, now: 1200 }),
      "JOB_RESULT_TOO_LARGE",
    );
  });
});

test("JOB-001: list filtering and idempotency key uniqueness in schema", () => {
  withDb((db) => {
    createJob(db, { kind: "system", input: { a: 1 }, idempotencyKey: "list-1", now: 10 });
    createJob(db, { kind: "knowledge", input: { a: 2 }, idempotencyKey: "list-2", now: 20 });
    createJob(db, { kind: "knowledge", input: { a: 3 }, idempotencyKey: "list-3", now: 30 });
    assert.equal(listJobs(db).length, 3);
    assert.equal(listJobs(db, { kind: "knowledge" }).length, 2);
    assert.equal(listJobs(db, { status: "queued" }).length, 3);
    assert.equal(listJobs(db, { status: "running" }).length, 0);
    // Прямой дубль idempotency_key в обход приложения блокируется UNIQUE в SQLite.
    assert.throws(() =>
      db
        .prepare(
          `INSERT INTO jobs (id, kind, status, priority, attempt, max_attempts, version, idempotency_key, request_hash, input_json, created_at, updated_at)
           VALUES ('run_dup', 'system', 'queued', 0, 0, 3, 1, 'list-1', 'h', '{}', 1, 1)`,
        )
        .run(),
    );
  });
});
