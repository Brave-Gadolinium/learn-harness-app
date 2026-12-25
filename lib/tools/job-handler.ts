import { z } from "zod";
import { ApprovalError, getApproval, type ApprovalRecord } from "@/lib/approvals";
import { RUNNER_EXECUTABLES } from "@/lib/execution/wsl-sandbox";
import type { JobContext, JobHandler, JobHandlerOutcome } from "@/lib/jobs/worker";
import { StagingError, requestStagingApplyApproval } from "@/lib/workspace/staging";
import {
  executeToolCall,
  type SandboxRunner,
  type ToolExecutionResult,
} from "@/lib/tools/registry";

/**
 * Worker-handler исполнения уже одобренных действий реестра инструментов.
 *
 * Задание — только ссылки: action, stagingId и approvalId. Никакие sessionId,
 * runId, toolId, команды, cwd или timeout из тела задания не принимаются.
 * Доверенный источник полномочий — сохранённое в БД approval-согласование:
 * его sessionId/runId/toolCallId/toolId/action/args уже связаны bindingHash.
 * executeToolCall и consumeApproval повторно проверяют точное действие,
 * аргументы, payload, scope, срок, сессию и активность run.
 *
 * Job kind остаётся "agent": новый CHECK для kind не требуется, а handler
 * зарегистрирован в builtinJobHandlers и обслуживает только этот узкий вход.
 */

const STAGING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/;
const APPROVAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;
const ALLOWED_ACTIONS = ["workspace.apply", "sandbox.execute"] as const;
type ApprovedToolAction = (typeof ALLOWED_ACTIONS)[number];

const prepareApplyInputSchema = z
  .object({
    action: z.literal("workspace.prepare_apply"),
    stagingId: z.string().regex(STAGING_ID_RE),
    // Добавляет только доверенный серверный маршрут /api/jobs после проверки сессии.
    sessionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/),
  })
  .strict();

const jobInputSchema = z
  .object({
    action: z.enum(ALLOWED_ACTIONS),
    stagingId: z.string().regex(STAGING_ID_RE),
    approvalId: z.string().regex(APPROVAL_ID_RE),
  })
  .strict();

const storedSandboxCommandSchema = z
  .object({
    executable: z.string().refine((value) => (RUNNER_EXECUTABLES as readonly string[]).includes(value)),
    args: z.array(z.string().max(4000)).max(64),
    cwd: z.string().min(1).max(200),
    timeoutMs: z.number().int().min(100).max(60_000),
  })
  .strict();

type ActionSpec = {
  registryToolId: "workspace.apply" | "sandbox.execute";
  approvalToolId: string;
  approvalAction: string;
  policy: "apply" | "sandbox";
};

function actionSpec(action: ApprovedToolAction): ActionSpec {
  if (action === "workspace.apply") {
    return {
      registryToolId: "workspace.apply",
      approvalToolId: "workspace.apply_staging",
      approvalAction: "file.apply_patch",
      policy: "apply",
    };
  }
  return {
    registryToolId: "sandbox.execute",
    approvalToolId: "sandbox.execute",
    approvalAction: "command.run",
    policy: "sandbox",
  };
}

function blocked(errorCode: string, errorMessage: string, result?: unknown): JobHandlerOutcome {
  return {
    status: "blocked",
    errorCode,
    errorMessage: errorMessage.slice(0, 300),
    ...(result === undefined ? {} : { result }),
  };
}

export type ApprovedToolHandlerOptions = {
  /** Только для тестов/встраивания: замена реального изолированного runner. */
  runner?: SandboxRunner;
  now?: () => number;
};

function buildCallArguments(
  action: ApprovedToolAction,
  approval: ApprovalRecord,
): { ok: true; value: unknown } | { ok: false } {
  if (action === "workspace.apply") {
    return {
      ok: true,
      value: { approvalId: approval.id, approvalCallId: approval.toolCallId },
    };
  }
  const command = storedSandboxCommandSchema.safeParse(approval.args);
  if (!command.success) return { ok: false };
  return {
    ok: true,
    value: {
      executable: command.data.executable,
      args: command.data.args,
      cwd: command.data.cwd,
      timeoutMs: command.data.timeoutMs,
      approvalId: approval.id,
      approvalCallId: approval.toolCallId,
    },
  };
}

export function createApprovedToolHandler(options: ApprovedToolHandlerOptions = {}): JobHandler {
  return async (context: JobContext) => {
    const prepareInput = prepareApplyInputSchema.safeParse(context.job.input);
    if (prepareInput.success) {
      const { stagingId, sessionId } = prepareInput.data;
      if (context.signal.aborted) {
        return {
          status: context.isCancelRequested() ? "cancelled" : "interrupted",
          errorCode: context.isCancelRequested() ? "CANCELLED" : "WORKER_STOPPED",
        };
      }
      context.progress({
        stageId: "prepare-approval",
        status: "running",
        output: { action: "workspace.prepare_apply", stagingId },
      });
      try {
        const approval = requestStagingApplyApproval(context.db, {
          stagingId,
          sessionId,
          runId: context.job.id,
        });
        const result = {
          schemaVersion: 1,
          kind: "approved-tool-preparation",
          jobId: context.job.id,
          action: "workspace.prepare_apply" as const,
          stagingId,
          approvalId: approval.id,
          approvalCallId: approval.toolCallId,
          status: "pending" as const,
        };
        context.progress({
          stageId: "prepare-approval",
          status: "passed",
          output: { action: "workspace.prepare_apply", stagingId, approvalId: approval.id },
          checkpoint: {
            action: "workspace.prepare_apply",
            stagingId,
            approvalId: approval.id,
          },
        });
        // Одобрение запрашивается у владельца; само задание не применяет diff
        // и завершается ожиданием, чтобы worker не повторял выдачу approval.
        return { status: "waiting_approval", result };
      } catch (error) {
        let errorCode = "TOOL_PREPARE_APPROVAL_FAILED";
        let errorMessage = "Не удалось подготовить согласование на применение staging.";
        if (error instanceof StagingError || error instanceof ApprovalError) {
          errorCode = error.code;
          errorMessage = error.message;
        }
        context.progress({
          stageId: "prepare-approval",
          status: "failed",
          output: { action: "workspace.prepare_apply", stagingId, errorCode },
          checkpoint: { action: "workspace.prepare_apply", stagingId, errorCode },
        });
        return blocked(errorCode, errorMessage);
      }
    }

    const parsedInput = jobInputSchema.safeParse(context.job.input);
    if (!parsedInput.success) {
      return blocked(
        "TOOL_JOB_INPUT_INVALID",
        "Задание инструмента принимает только action (workspace.apply|sandbox.execute), stagingId и approvalId.",
      );
    }
    const input = parsedInput.data;
    const spec = actionSpec(input.action);

    if (context.signal.aborted) {
      return {
        status: context.isCancelRequested() ? "cancelled" : "interrupted",
        errorCode: context.isCancelRequested() ? "CANCELLED" : "WORKER_STOPPED",
      };
    }

    let approval: ApprovalRecord | null;
    try {
      approval = getApproval(context.db, input.approvalId);
    } catch {
      return blocked(
        "TOOL_APPROVAL_INTEGRITY_INVALID",
        "Сохранённое согласование повреждено и не может быть исполнено.",
      );
    }
    if (!approval) {
      return blocked("TOOL_APPROVAL_NOT_FOUND", "Согласование не найдено.");
    }
    if (approval.status !== "approved") {
      return blocked(
        "TOOL_APPROVAL_NOT_READY",
        `Согласование не разрешено к исполнению (статус ${approval.status}).`,
      );
    }
    if (approval.toolId !== spec.approvalToolId || approval.action !== spec.approvalAction) {
      return blocked(
        "TOOL_APPROVAL_MISMATCH",
        "Согласование относится к другому инструменту или действию.",
      );
    }
    const callArguments = buildCallArguments(input.action, approval);
    if (!callArguments.ok) {
      return blocked(
        "TOOL_APPROVAL_ARGS_INVALID",
        "Сохранённые аргументы согласования не соответствуют формату инструмента.",
      );
    }

    context.progress({
      stageId: "approved-tool",
      status: "running",
      output: {
        action: input.action,
        stagingId: input.stagingId,
        approvalId: approval.id,
        approvalCallId: approval.toolCallId,
      },
      checkpoint: {
        action: input.action,
        stagingId: input.stagingId,
        approvalId: approval.id,
      },
    });

    const toolResult: ToolExecutionResult = await executeToolCall(
      context.db,
      {
        sessionId: approval.sessionId,
        runId: approval.runId,
        stagingId: input.stagingId,
        policy: spec.policy,
      },
      {
        id: approval.toolCallId,
        toolId: spec.registryToolId,
        arguments: callArguments.value,
      },
      {
        signal: context.signal,
        ...(options.runner ? { runner: options.runner } : {}),
        ...(options.now ? { now: options.now() } : {}),
      },
    );

    if (toolResult.status !== "ok") {
      const errorCode =
        toolResult.status === "needs_approval"
          ? "TOOL_UNEXPECTED_APPROVAL"
          : toolResult.error?.code ?? "TOOL_EXECUTION_FAILED";
      const errorMessage =
        toolResult.status === "needs_approval"
          ? "Инструмент неожиданно запросил новое согласование вместо исполнения одобренного."
          : toolResult.error?.message ?? "Не удалось выполнить инструмент.";
      const result = {
        schemaVersion: 1,
        kind: "approved-tool-execution",
        jobId: context.job.id,
        action: input.action,
        approvalId: approval.id,
        approvalCallId: approval.toolCallId,
        stagingId: input.stagingId,
        status: toolResult.status,
        ...(toolResult.error ? { error: toolResult.error } : {}),
      };
      context.progress({
        stageId: "approved-tool",
        status: "failed",
        output: { action: input.action, status: toolResult.status, errorCode },
        checkpoint: { action: input.action, approvalId: approval.id, errorCode },
      });
      return blocked(errorCode, errorMessage, result);
    }

    const baseResult = {
      schemaVersion: 1,
      kind: "approved-tool-execution",
      jobId: context.job.id,
      action: input.action,
      approvalId: approval.id,
      approvalCallId: approval.toolCallId,
      stagingId: input.stagingId,
      status: "ok",
      output: toolResult.output,
    };

    // Для sandbox.execute результат runner сам сообщает о завершении команды.
    // Ненулевой exit code — failed, timeout/неизвестный исход — blocked;
    // completed означает только реально успешное действие либо exit code 0.
    const sandboxOutput =
      input.action === "sandbox.execute"
        ? (toolResult.output as { result?: { status?: string; exitCode?: number | null; error?: string } } | undefined)
        : undefined;
    const runnerResult = sandboxOutput?.result;
    let outcome: JobHandlerOutcome;
    if (runnerResult && runnerResult.status === "exited" && runnerResult.exitCode === 0) {
      outcome = { status: "completed", result: baseResult };
    } else if (runnerResult && runnerResult.status === "exited") {
      outcome = {
        status: "failed",
        errorCode: "TOOL_COMMAND_FAILED",
        errorMessage: `Одобренная команда завершилась с exit code ${runnerResult.exitCode ?? "unknown"}.`,
        result: baseResult,
      };
    } else if (runnerResult && runnerResult.status === "timeout") {
      outcome = blocked("TOOL_COMMAND_TIMEOUT", "Одобренная команда не завершилась до таймаута.", baseResult);
    } else if (runnerResult && runnerResult.status === "cancelled") {
      outcome = context.isCancelRequested()
        ? {
            status: "cancelled",
            errorCode: "CANCELLED",
            errorMessage: "Выполнение задания отменено.",
            result: baseResult,
          }
        : blocked("TOOL_COMMAND_CANCELLED", "Одобренная команда была отменена runner'ом.", baseResult);
    } else if (runnerResult && runnerResult.status === "error") {
      outcome = {
        status: "failed",
        errorCode: "TOOL_COMMAND_ERROR",
        errorMessage:
          runnerResult.error?.slice(0, 300) || "Изолированный runner не смог выполнить одобренную команду.",
        result: baseResult,
      };
    } else if (input.action === "workspace.apply") {
      outcome = { status: "completed", result: baseResult };
    } else {
      outcome = blocked(
        "TOOL_COMMAND_RESULT_INVALID",
        "Runner вернул результат неизвестного формата для одобренной команды.",
        baseResult,
      );
    }

    context.progress({
      stageId: "approved-tool",
      status:
        outcome.status === "completed"
          ? "passed"
          : outcome.status === "failed"
            ? "failed"
            : outcome.status === "cancelled"
              ? "cancelled"
              : "unknown",
      output: {
        action: input.action,
        approvalId: approval.id,
        outcome: outcome.status,
        ...(runnerResult ? { runnerStatus: runnerResult.status, exitCode: runnerResult.exitCode ?? null } : {}),
      },
      checkpoint: {
        action: input.action,
        stagingId: input.stagingId,
        approvalId: approval.id,
        outcome: outcome.status,
      },
    });
    return outcome;
  };
}

export const approvedToolHandler: JobHandler = createApprovedToolHandler();
