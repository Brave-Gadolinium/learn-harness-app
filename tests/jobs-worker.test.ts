import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openAppDatabase } from "../lib/app-db";
import {
  checkpointStage,
  claimNextJob,
  createJob,
  getJob,
  listJobEvents,
  requestCancel,
  retryFromBlocked,
} from "../lib/jobs/queue";
import { builtinJobHandlers, systemHealthcheckHandler } from "../lib/jobs/builtin-handlers";
import {
  runClaimedJob,
  runWorkerOnce,
  startWorker,
  type JobHandler,
} from "../lib/jobs/worker";

function withDb<T>(fn: (db: ReturnType<typeof openAppDatabase>) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-worker-"));
  const db = openAppDatabase(dir);
  return Promise.resolve()
    .then(() => fn(db))
    .finally(() => {
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("waitFor timeout");
}

test("JOB-001: worker выполняет встроенный healthcheck с checkpoint и завершает run", () =>
  withDb(async (db) => {
    const { job } = createJob(db, {
      kind: "system",
      input: { action: "healthcheck" },
      idempotencyKey: "worker-healthcheck",
    });
    const result = await runWorkerOnce(db, {
      workerId: "worker-test",
      leaseMs: 5000,
      handlers: builtinJobHandlers,
    });
    assert.ok(result);
    assert.equal(result.id, job.id);
    assert.equal(result.status, "completed");
    assert.equal((result.result as { ok: boolean }).ok, true);
    assert.deepEqual(result.checkpoint, { completed: ["validate"] });
    assert.equal(result.stage, "validate");
    const stages = db
      .prepare("SELECT stage_id, status FROM job_stages WHERE run_id = ?")
      .all(job.id) as Array<{ stage_id: string; status: string }>;
    assert.deepEqual(stages, [{ stage_id: "validate", status: "passed" }]);
    assert.equal(listJobEvents(db, job.id).some((event) => event.kind === "done"), true);
    assert.equal(await runWorkerOnce(db, { workerId: "worker-test", handlers: builtinJobHandlers }), null);
  }));

test("JOB-001: ошибка handler приводит к failed, а не к зависшему running", () =>
  withDb(async (db) => {
    createJob(db, {
      kind: "system",
      input: { action: "healthcheck" },
      idempotencyKey: "worker-throw",
    });
    const handler: JobHandler = async () => {
      throw new Error("fixture handler failure");
    };
    const result = await runWorkerOnce(db, {
      workerId: "worker-test",
      handlers: { system: handler },
    });
    assert.ok(result);
    assert.equal(result.status, "failed");
    assert.equal(result.errorCode, "HANDLER_ERROR");
    assert.match(result.errorMessage ?? "", /fixture handler failure/);
    assert.equal(result.finishedAt !== null, true);
  }));

test("JOB-001: handler может вернуть blocked/failed с кодом причины без ложного completed", () =>
  withDb(async (db) => {
    const { job } = createJob(db, {
      kind: "system",
      input: { action: "unknown" },
      idempotencyKey: "worker-blocked",
    });
    const result = await runWorkerOnce(db, {
      workerId: "worker-test",
      handlers: builtinJobHandlers,
    });
    assert.ok(result);
    assert.equal(result.id, job.id);
    assert.equal(result.status, "blocked");
    assert.equal(result.errorCode, "UNSUPPORTED_SYSTEM_ACTION");
  }));

test("JOB-001: запуск без зарегистрированного handler блокируется, а не зависает", () =>
  withDb(async (db) => {
    createJob(db, { kind: "agent", input: { task: "fixture" }, idempotencyKey: "worker-no-handler" });
    const claim = claimNextJob(db, { workerId: "worker-test", kinds: ["agent"], leaseMs: 5000 });
    assert.ok(claim);
    const result = await runClaimedJob(db, claim, { workerId: "worker-test", handlers: {} });
    assert.equal(result.status, "blocked");
    assert.equal(result.errorCode, "UNSUPPORTED_JOB_KIND");
    assert.equal(getJob(db, claim.job.id)?.status, "blocked");
  }));

test("JOB-001: отмена running доходит до handler по heartbeat и фиксируется cancelled", () =>
  withDb(async (db) => {
    const { job } = createJob(db, {
      kind: "system",
      input: { action: "healthcheck" },
      idempotencyKey: "worker-cancel",
    });
    let handlerStarted = false;
    let observedAbort = false;
    const handler: JobHandler = (context) => {
      handlerStarted = true;
      context.progress({ stageId: "long", status: "running", checkpoint: { step: 1 } });
      return new Promise((_resolve, reject) => {
        if (context.signal.aborted) {
          observedAbort = true;
          reject(new Error("aborted"));
          return;
        }
        context.signal.addEventListener(
          "abort",
          () => {
            observedAbort = true;
            reject(new Error("aborted by owner cancel"));
          },
          { once: true },
        );
      });
    };
    const running = runWorkerOnce(db, {
      workerId: "worker-test",
      leaseMs: 1000,
      handlers: { system: handler },
    });
    await waitFor(() => handlerStarted && getJob(db, job.id)?.status === "running");
    const cancel = requestCancel(db, job.id);
    assert.equal(cancel.pending, true);
    assert.equal(cancel.job.status, "running");
    const result = await running;
    assert.ok(result);
    assert.equal(observedAbort, true);
    assert.equal(result.status, "cancelled");
    assert.equal(result.errorCode, "CANCELLED");
    assert.deepEqual(result.checkpoint, { step: 1 });
    assert.equal((await runWorkerOnce(db, { workerId: "worker-test", handlers: { system: handler } })), null);
  }));

test("JOB-001: graceful stop worker переводит задачу в interrupted, её можно явно возобновить", () =>
  withDb(async (db) => {
    const { job } = createJob(db, {
      kind: "system",
      input: { action: "healthcheck" },
      idempotencyKey: "worker-stop",
    });
    let started = false;
    const handler: JobHandler = (context) => {
      started = true;
      return new Promise((_resolve, reject) => {
        context.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      });
    };
    const loop = startWorker(db, {
      workerId: "worker-loop",
      leaseMs: 1500,
      pollMs: 50,
      handlers: { system: handler },
    });
    await waitFor(() => started && getJob(db, job.id)?.status === "running");
    await loop.stop();
    const interrupted = getJob(db, job.id);
    assert.equal(interrupted?.status, "interrupted");
    assert.equal(interrupted?.errorCode, "WORKER_STOPPED");
    const requeued = retryFromBlocked(db, job.id);
    assert.equal(requeued.status, "queued");
  }));

test("JOB-001: цикл worker обрабатывает очередь по приоритету и останавливается", () =>
  withDb(async (db) => {
    const low = createJob(db, {
      kind: "system",
      input: { action: "healthcheck" },
      idempotencyKey: "loop-low",
      priority: 1,
    });
    const high = createJob(db, {
      kind: "system",
      input: { action: "healthcheck" },
      idempotencyKey: "loop-high",
      priority: 10,
    });
    const delayedHandler: JobHandler = async (context) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return systemHealthcheckHandler(context);
    };
    const loop = startWorker(db, {
      workerId: "worker-loop",
      leaseMs: 1500,
      pollMs: 50,
      handlers: { system: delayedHandler },
    });
    await waitFor(
      () => getJob(db, low.job.id)?.status === "completed" && getJob(db, high.job.id)?.status === "completed",
      4000,
    );
    await loop.stop();
    const rows = db
      .prepare("SELECT id, started_at FROM jobs WHERE id IN (?, ?) ORDER BY started_at ASC")
      .all(low.job.id, high.job.id) as Array<{ id: string }>;
    assert.equal(rows[0].id, high.job.id, "более высокий приоритет должен стартовать первым");
    assert.equal(getJob(db, low.job.id)?.status, "completed");
    assert.equal(getJob(db, high.job.id)?.status, "completed");
  }));

test("JOB-001: после simulated crash worker восстанавливает safe job и завершает его", () =>
  withDb(async (db) => {
    const { job } = createJob(db, {
      kind: "system",
      input: { action: "healthcheck" },
      idempotencyKey: "worker-crash",
      safeToReplay: true,
      maxAttempts: 3,
    });
    const stale = claimNextJob(db, { workerId: "dead-worker", leaseMs: 1000, now: 1000 });
    assert.ok(stale);
    // Имитируем падение worker: lease истёк, а новый worker приходит позже.
    const result = await runWorkerOnce(db, {
      workerId: "new-worker",
      leaseMs: 5000,
      handlers: builtinJobHandlers,
      now: () => 5000,
    });
    assert.ok(result);
    assert.equal(result.id, job.id);
    assert.equal(result.attempt, 2);
    assert.equal(result.status, "completed");
    // Старый worker не может дописать checkpoint.
    assert.throws(() =>
      checkpointStage(db, {
        guard: { runId: job.id, workerId: "dead-worker", fenceToken: stale.lease.fenceToken },
        stageId: "late",
        status: "failed",
        now: 6000,
      }),
    );
  }));
