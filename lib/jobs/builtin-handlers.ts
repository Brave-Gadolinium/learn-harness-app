import type { JobHandler, JobHandlerRegistry } from "./worker";
import { qualityEvaluationHandler } from "../quality/evaluation-handler";
import { approvedToolHandler } from "../tools/job-handler";

export const systemHealthcheckHandler: JobHandler = async (context) => {
  const input = context.job.input;
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    (input as Record<string, unknown>).action !== "healthcheck"
  ) {
    return {
      status: "blocked",
      errorCode: "UNSUPPORTED_SYSTEM_ACTION",
      errorMessage: "Для системных заданий разрешено только действие healthcheck.",
    };
  }
  if (context.signal.aborted) {
    return {
      status: context.isCancelRequested() ? "cancelled" : "interrupted",
      errorCode: context.isCancelRequested() ? "CANCELLED" : "WORKER_STOPPED",
    };
  }
  context.progress({
    stageId: "validate",
    status: "passed",
    output: { ok: true, checkedAt: new Date().toISOString() },
    checkpoint: { completed: ["validate"] },
  });
  return {
    status: "completed",
    result: { ok: true, worker: "builtin-system-healthcheck", checkedAt: new Date().toISOString() },
  };
};

/**
 * Встроенные обработчики worker. Каждый новый handler должен быть явно
 * зарегистрирован здесь; API не может передать имя произвольной функции.
 */
export const builtinJobHandlers: JobHandlerRegistry = {
  system: systemHealthcheckHandler,
  evaluation: qualityEvaluationHandler,
  agent: approvedToolHandler,
};
