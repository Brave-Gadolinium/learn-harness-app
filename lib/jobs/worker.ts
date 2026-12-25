import { randomUUID } from "node:crypto";
import os from "node:os";
import type { AppDatabase } from "../app-db";
import {
  checkpointStage,
  claimNextJob,
  finishRunningJob,
  getJob,
  heartbeatLease,
  type ClaimResult,
  type JobKind,
  type JobRecord,
  type LeaseGuard,
} from "./queue";
import type { JobStatus, StageStatus } from "../run-state";

/**
 * Worker исполняет задания вне HTTP-процесса. Handler получает только
 * контролируемый контекст; он не может выбрать другой runId/fence token.
 */

export type JobHandlerOutcome = {
  status: Exclude<JobStatus, "queued" | "running">;
  result?: unknown;
  errorCode?: string | null;
  errorMessage?: string | null;
};

export type JobContext = {
  job: JobRecord;
  /** Доверенное соединение worker с БД приложения; handler не получает HTTP-доступ. */
  db: AppDatabase;
  signal: AbortSignal;
  isCancelRequested: () => boolean;
  progress: (input: {
    stageId: string;
    status: StageStatus;
    output?: unknown;
    checkpoint?: unknown;
  }) => JobRecord;
};

export type JobHandler = (context: JobContext) => Promise<JobHandlerOutcome>;
export type JobHandlerRegistry = Partial<Record<JobKind, JobHandler>>;

export class JobCancelledError extends Error {
  constructor() {
    super("JOB_CANCELLED");
    this.name = "JobCancelledError";
  }
}

class LeaseLostError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "LeaseLostError";
  }
}

class WorkerStoppedError extends Error {
  constructor() {
    super("WORKER_STOPPED");
    this.name = "WorkerStoppedError";
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function sanitizeError(error: unknown): { code: string; message: string } {
  if (error instanceof Error) {
    // Не сохраняем stack и потенциальные секреты из произвольных сообщений.
    const name = error.name && /^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(error.name) ? error.name : "HANDLER_ERROR";
    return { code: `HANDLER_${name.toUpperCase()}`, message: error.message.slice(0, 300) || name };
  }
  return { code: "HANDLER_ERROR", message: "Неизвестная ошибка обработчика задания." };
}

export type RunClaimedJobOptions = {
  workerId: string;
  leaseMs?: number;
  handlers: JobHandlerRegistry;
  signal?: AbortSignal;
  now?: () => number;
};

/**
 * Исполняет уже claimed задание, поддерживая lease heartbeat и отмену.
 * Возвращает актуальную запись задания (в т.ч. если lease потерян и запись
 * уже принадлежит/восстановлена другим worker).
 */
export async function runClaimedJob(
  db: AppDatabase,
  claim: ClaimResult,
  options: RunClaimedJobOptions,
): Promise<JobRecord> {
  const runId = claim.job.id;
  const leaseMs = options.leaseMs ?? 30_000;
  const guard: LeaseGuard = {
    runId,
    workerId: options.workerId,
    fenceToken: claim.lease.fenceToken,
  };
  const handler = options.handlers[claim.job.kind];
  if (!handler) {
    return finishRunningJob(db, {
      guard,
      to: "blocked",
      errorCode: "UNSUPPORTED_JOB_KIND",
      errorMessage: `Для типа задания ${claim.job.kind} нет зарегистрированного обработчика.`,
      now: options.now?.() ?? Date.now(),
    });
  }
  const controller = new AbortController();
  let cancelRequested = false;
  let leaseLostCode: string | null = null;
  let externalStop = false;
  const onExternalAbort = () => {
    externalStop = true;
    if (!controller.signal.aborted) controller.abort(new WorkerStoppedError());
  };
  if (options.signal?.aborted) onExternalAbort();
  else options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const heartbeat = () => {
    if (controller.signal.aborted) return;
    try {
      const beat = heartbeatLease(db, guard, { leaseMs, now: options.now?.() ?? Date.now() });
      if (beat.cancelRequested && !controller.signal.aborted) {
        cancelRequested = true;
        controller.abort(new JobCancelledError());
      }
    } catch (error) {
      leaseLostCode = error instanceof Error ? error.message : "LEASE_LOST";
      if (!controller.signal.aborted) controller.abort(new LeaseLostError(leaseLostCode));
    }
  };
  const intervalMs = Math.max(50, Math.min(5_000, Math.floor(leaseMs / 3)));
  const heartbeatTimer = setInterval(heartbeat, intervalMs);
  heartbeatTimer.unref?.();

  const context: JobContext = {
    job: claim.job,
    db,
    signal: controller.signal,
    isCancelRequested: () => cancelRequested,
    progress: (input) => {
      if (controller.signal.aborted) {
        if (cancelRequested) throw new JobCancelledError();
        if (leaseLostCode) throw new LeaseLostError(leaseLostCode);
        throw new WorkerStoppedError();
      }
      return checkpointStage(db, {
        guard,
        stageId: input.stageId,
        status: input.status,
        output: input.output,
        checkpoint: input.checkpoint,
        now: options.now?.() ?? Date.now(),
      });
    },
  };

  try {
    const outcome = await handler(context);
    if (controller.signal.aborted) {
      // Handler мог вернуть успех уже после сигнала отмены/остановки.
      // Если это остановка/отмена, успех не перекрывает запрошенную остановку,
      // кроме случая, когда эффект точно не выполнялся — его подтверждает только
      // handler, вернувший completed без ошибок. Completed остаётся честным:
      // задание действительно завершено, а флаг отмены был запоздалым.
      if (externalStop || leaseLostCode) throw controller.signal.reason;
      if (cancelRequested && outcome.status !== "completed") throw new JobCancelledError();
    }
    if (!outcome || typeof outcome.status !== "string") {
      return finishRunningJob(db, {
        guard,
        to: "failed",
        errorCode: "INVALID_HANDLER_OUTCOME",
        errorMessage: "Обработчик вернул недопустимый результат.",
        now: options.now?.() ?? Date.now(),
      });
    }
    const result =
      outcome.result === undefined
        ? undefined
        : JSON.parse(JSON.stringify(outcome.result)) as unknown;
    return finishRunningJob(db, {
      guard,
      to: outcome.status,
      result,
      errorCode: outcome.errorCode ?? null,
      errorMessage: outcome.errorMessage ?? null,
      now: options.now?.() ?? Date.now(),
    });
  } catch (error) {
    if (leaseLostCode) {
      return getJob(db, runId) ?? claim.job;
    }
    if (cancelRequested && !externalStop) {
      try {
        return finishRunningJob(db, {
          guard,
          to: "cancelled",
          errorCode: "CANCELLED",
          errorMessage: "Worker подтвердил остановку после запроса отмены.",
          now: options.now?.() ?? Date.now(),
        });
      } catch {
        // Lease мог истечь между сигналом и записью финального статуса.
        return getJob(db, runId) ?? claim.job;
      }
    }
    if (externalStop) {
      try {
        return finishRunningJob(db, {
          guard,
          to: "interrupted",
          errorCode: "WORKER_STOPPED",
          errorMessage: "Worker остановлен; задание требует безопасного возобновления.",
          now: options.now?.() ?? Date.now(),
        });
      } catch {
        return getJob(db, runId) ?? claim.job;
      }
    }
    const info = sanitizeError(error);
    try {
      return finishRunningJob(db, {
        guard,
        to: "failed",
        errorCode: info.code,
        errorMessage: info.message,
        now: options.now?.() ?? Date.now(),
      });
    } catch {
      return getJob(db, runId) ?? claim.job;
    }
  } finally {
    clearInterval(heartbeatTimer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

export type WorkerTickOptions = RunClaimedJobOptions & {
  kinds?: JobKind[];
  now?: () => number;
};

/**
 * Один шаг worker: забрать задание (если есть) и выполнить его.
 * Возвращает null, если очередь пуста.
 */
export async function runWorkerOnce(
  db: AppDatabase,
  options: WorkerTickOptions,
): Promise<JobRecord | null> {
  const now = options.now?.() ?? Date.now();
  const kinds = options.kinds ?? (Object.keys(options.handlers) as JobKind[]);
  if (kinds.length === 0) return null;
  const claim = claimNextJob(db, {
    workerId: options.workerId,
    kinds,
    leaseMs: options.leaseMs ?? 30_000,
    now,
  });
  if (!claim) return null;
  return runClaimedJob(db, claim, options);
}

export function defaultWorkerId(): string {
  return `${os.hostname().replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48)}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

export type WorkerLoop = {
  stop: () => Promise<void>;
  done: Promise<void>;
};

/**
 * Длинный цикл worker для отдельного процесса. stop() перестаёт брать новые
 * задания, прерывает текущее (interrupted WORKER_STOPPED) и дожидается выхода.
 */
export function startWorker(
  db: AppDatabase,
  options: WorkerTickOptions & { pollMs?: number; workerId: string },
): WorkerLoop {
  const controller = new AbortController();
  const pollMs = Math.max(50, Math.min(5_000, options.pollMs ?? 500));
  const done = (async () => {
    while (!controller.signal.aborted) {
      try {
        const result = await runWorkerOnce(db, {
          ...options,
          signal: controller.signal,
        });
        if (!result) await wait(pollMs, controller.signal).catch(() => undefined);
      } catch (error) {
        // Ошибки целостности/БД не должны крутить бесконечный busy-loop.
        if (process.env.NODE_ENV !== "test") {
          console.error("[worker] tick failed:", error instanceof Error ? error.message : "unknown");
        }
        await wait(Math.max(500, pollMs * 2), controller.signal).catch(() => undefined);
      }
    }
  })();
  return {
    stop: async () => {
      controller.abort();
      await done;
    },
    done,
  };
}
