import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AppDatabase } from "@/lib/app-db";
import { writeAudit } from "@/lib/auth";
import {
  ApprovalError,
  consumeApproval,
  requestApproval,
  type ApprovalAction,
  type ApprovalRecord,
} from "@/lib/approvals";
import { canonicalJson } from "@/lib/canonical-json";
import {
  getRunnerBackendStatus,
  RUNNER_EXECUTABLES,
  runInWslSandbox,
  type RunnerExecutable,
  type SandboxRequest,
  type SandboxResult,
} from "@/lib/execution/wsl-sandbox";
import {
  applyStagingWithApproval,
  computeStagingDiff,
  deleteStagingFile,
  discardStagingSession,
  getStagingSession,
  readStagingFile,
  requestStagingApplyApproval,
  rollbackWorkspaceApply,
  StagingError,
  writeStagingFile,
} from "@/lib/workspace/staging";

/**
 * Реестр инструментов рабочей области и изолированного runner.
 *
 * Это библиотечный контур для будущего исполнителя: HTTP-маршрута,
 * который выдаёт grant или вызывает инструменты от лица модели, пока нет.
 * Полномочия задаёт только сервер через ToolGrant; аргументы модели не могут
 * расширить policy. Все изменения проекта идут через staging и одноразовый
 * approval, а команды — только через подтверждённый WSL2+bubblewrap runner.
 */

export const TOOL_IDS = [
  "workspace.list",
  "workspace.read",
  "workspace.write",
  "workspace.delete",
  "workspace.diff",
  "workspace.request_apply",
  "workspace.apply",
  "workspace.rollback",
  "workspace.discard",
  "sandbox.request_run",
  "sandbox.execute",
] as const;

export type ToolId = (typeof TOOL_IDS)[number];

export const TOOL_POLICIES = {
  readonly: ["workspace.list", "workspace.read", "workspace.diff"],
  staging: [
    "workspace.list",
    "workspace.read",
    "workspace.write",
    "workspace.delete",
    "workspace.diff",
    "workspace.request_apply",
    "workspace.discard",
  ],
  apply: [
    "workspace.list",
    "workspace.read",
    "workspace.write",
    "workspace.delete",
    "workspace.diff",
    "workspace.request_apply",
    "workspace.apply",
    "workspace.rollback",
    "workspace.discard",
  ],
  sandbox: [
    "workspace.list",
    "workspace.read",
    "workspace.diff",
    "sandbox.request_run",
    "sandbox.execute",
  ],
  full: [...TOOL_IDS],
} as const satisfies Record<string, readonly ToolId[]>;

export type ToolPolicyName = keyof typeof TOOL_POLICIES;
export const TOOL_POLICY_NAMES = Object.keys(TOOL_POLICIES) as [ToolPolicyName, ...ToolPolicyName[]];

export type ToolGrant = {
  sessionId: string;
  runId: string;
  stagingId: string;
  policy: ToolPolicyName;
};

export type ToolCall = {
  id: string;
  toolId: string;
  arguments: unknown;
};

export type ToolApprovalSummary = {
  approvalId: string;
  status: ApprovalRecord["status"];
  version: number;
  bindingHash: string;
  action: ApprovalAction;
  expiresAt: number;
  toolCallId: string;
  consequences: string[];
  affected: string[];
};

export type ToolErrorInfo = {
  code: string;
  message: string;
};

export type ToolExecutionResult = {
  status: "ok" | "needs_approval" | "error";
  toolId: string;
  callId: string;
  output?: unknown;
  approval?: ToolApprovalSummary;
  error?: ToolErrorInfo;
};

export type SandboxRunner = (request: SandboxRequest) => Promise<SandboxResult>;

export type ToolExecutionOptions = {
  now?: number;
  signal?: AbortSignal;
  /** Только для тестов/встраивания: замена реального runner. */
  runner?: SandboxRunner;
};

const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/;
const TOOL_IDENTITY_VERSION = "0.1.0";
const SANDBOX_TOOL_ID = "sandbox.execute";
const DEFAULT_SANDBOX_TIMEOUT_MS = 10_000;

class ToolRegistryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ToolRegistryError";
    this.code = code;
  }
}

const grantSchema = z
  .object({
    sessionId: z.string().regex(IDENTIFIER_RE),
    runId: z.string().regex(IDENTIFIER_RE),
    stagingId: z.string().regex(IDENTIFIER_RE),
    policy: z.enum(TOOL_POLICY_NAMES),
  })
  .strict();

const callSchema = z
  .object({
    id: z.string().regex(IDENTIFIER_RE),
    toolId: z.string().max(120),
    arguments: z.unknown(),
  })
  .strict();

const emptyArgs = z.object({}).strict();
const readArgs = z.object({ path: z.string().min(1).max(500) }).strict();
const writeArgs = z
  .object({ path: z.string().min(1).max(500), content: z.string() })
  .strict();
const deleteArgs = z.object({ path: z.string().min(1).max(500) }).strict();
const applyArgs = z
  .object({
    approvalId: z.string().regex(IDENTIFIER_RE),
    approvalCallId: z.string().regex(IDENTIFIER_RE),
  })
  .strict();
const rollbackArgs = z.object({ applyId: z.string().regex(IDENTIFIER_RE) }).strict();
const executableSchema = z
  .string()
  .refine((value) => (RUNNER_EXECUTABLES as readonly string[]).includes(value), "executable not allowed");
const commandPartSchema = z
  .object({
    executable: executableSchema,
    args: z.array(z.string().max(4000)).max(64),
    cwd: z.string().min(1).max(200).optional(),
    timeoutMs: z.number().int().min(100).max(60_000).optional(),
  })
  .strict();
const sandboxExecuteArgs = commandPartSchema
  .extend({
    approvalId: z.string().regex(IDENTIFIER_RE),
    approvalCallId: z.string().regex(IDENTIFIER_RE),
  })
  .strict();

type CommandPart = z.infer<typeof commandPartSchema>;
type NormalizedCommand = {
  executable: RunnerExecutable;
  args: string[];
  cwd: string;
  timeoutMs: number;
};

function inputError(message = "Некорректные аргументы инструмента."): ToolRegistryError {
  return new ToolRegistryError("TOOL_INPUT_INVALID", message);
}

function parseArgs<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw inputError();
  return parsed.data;
}

function normalizeCommand(part: CommandPart): NormalizedCommand {
  const executable = part.executable as RunnerExecutable;
  if (!RUNNER_EXECUTABLES.includes(executable)) throw inputError();
  const cwd = part.cwd ?? ".";
  if (cwd !== ".") {
    if (
      cwd.startsWith("/") ||
      cwd.includes("\\") ||
      cwd.includes("\0") ||
      cwd.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      throw new ToolRegistryError("TOOL_INPUT_INVALID", "cwd должен быть относительным путём внутри staging.");
    }
  }
  return {
    executable,
    args: [...part.args],
    cwd,
    timeoutMs: part.timeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS,
  };
}

function approvalSummary(record: ApprovalRecord): ToolApprovalSummary {
  return {
    approvalId: record.id,
    status: record.status,
    version: record.version,
    bindingHash: record.bindingHash,
    action: record.action,
    expiresAt: record.expiresAt,
    toolCallId: record.toolCallId,
    consequences: record.consequences,
    affected: record.affected,
  };
}

function stagingTreeDir(db: AppDatabase, stagingId: string): string {
  return path.join(path.dirname(db.name), "staging", stagingId, "tree");
}

function assertStagingUsable(db: AppDatabase, grant: ToolGrant): void {
  const session = getStagingSession(db, grant.stagingId);
  if (!session) throw new StagingError("STAGING_NOT_FOUND", "Сессия staging не найдена.");
  if (session.status === "discarded") {
    throw new StagingError("STAGING_NOT_OPEN", "Сессия staging уже удалена.");
  }
}

function sandboxApprovalMaterial(command: NormalizedCommand, grant: ToolGrant) {
  const args = {
    executable: command.executable,
    args: command.args,
    cwd: command.cwd,
    timeoutMs: command.timeoutMs,
  };
  return {
    toolId: SANDBOX_TOOL_ID,
    toolVersion: TOOL_IDENTITY_VERSION,
    action: "command.run" as const,
    args,
    payload: canonicalJson(args),
    scope: { stagingId: grant.stagingId, executable: command.executable },
    consequences: [
      `Команда ${command.executable} будет выполнена в изолированном WSL2+bubblewrap окружении на копии staging ${grant.stagingId}.`,
      "Сеть и файловая система хоста недоступны; изменения внутри песочницы не применяются к проекту.",
      `Таймаут ${command.timeoutMs} мс, число аргументов ${command.args.length}.`,
    ],
  };
}

type HandlerOutput =
  | { status: "ok"; output: unknown }
  | { status: "needs_approval"; output: unknown; approval: ToolApprovalSummary };

async function dispatch(
  db: AppDatabase,
  grant: ToolGrant,
  call: ToolCall,
  toolId: ToolId,
  options: ToolExecutionOptions,
): Promise<HandlerOutput> {
  const now = options.now;
  switch (toolId) {
    case "workspace.list": {
      parseArgs(emptyArgs, call.arguments);
      assertStagingUsable(db, grant);
      const session = getStagingSession(db, grant.stagingId);
      if (!session) throw new StagingError("STAGING_NOT_FOUND", "Сессия staging не найдена.");
      const diff = computeStagingDiff(db, grant.stagingId);
      return {
        status: "ok",
        output: {
          stagingId: grant.stagingId,
          sessionStatus: session.status,
          files: session.baseline.map((entry) => entry.path),
          changes: diff.entries.map((entry) => ({ path: entry.path, change: entry.change })),
        },
      };
    }
    case "workspace.read": {
      const args = parseArgs(readArgs, call.arguments);
      assertStagingUsable(db, grant);
      const buffer = readStagingFile(db, { stagingId: grant.stagingId, path: args.path });
      if (buffer === null) {
        return { status: "ok", output: { stagingId: grant.stagingId, path: args.path, exists: false } };
      }
      const text = buffer.toString("utf8");
      const truncated = text.length > 24_000;
      return {
        status: "ok",
        output: {
          stagingId: grant.stagingId,
          path: args.path,
          exists: true,
          size: buffer.byteLength,
          truncated,
          content: truncated ? text.slice(0, 24_000) : text,
        },
      };
    }
    case "workspace.write": {
      const args = parseArgs(writeArgs, call.arguments);
      assertStagingUsable(db, grant);
      const written = writeStagingFile(db, {
        stagingId: grant.stagingId,
        path: args.path,
        content: args.content,
        now,
      });
      return { status: "ok", output: written };
    }
    case "workspace.delete": {
      const args = parseArgs(deleteArgs, call.arguments);
      assertStagingUsable(db, grant);
      const deleted = deleteStagingFile(db, {
        stagingId: grant.stagingId,
        path: args.path,
        now,
      });
      return { status: "ok", output: deleted };
    }
    case "workspace.diff": {
      parseArgs(emptyArgs, call.arguments);
      assertStagingUsable(db, grant);
      return { status: "ok", output: computeStagingDiff(db, grant.stagingId) };
    }
    case "workspace.request_apply": {
      parseArgs(emptyArgs, call.arguments);
      assertStagingUsable(db, grant);
      const approval = requestStagingApplyApproval(db, {
        stagingId: grant.stagingId,
        sessionId: grant.sessionId,
        runId: grant.runId,
        toolCallId: call.id,
        now,
      });
      const summary = approvalSummary(approval);
      return {
        status: "needs_approval",
        approval: summary,
        output: {
          message: "Требуется явное подтверждение владельца на точный diff.",
          approval: summary,
        },
      };
    }
    case "workspace.apply": {
      const args = parseArgs(applyArgs, call.arguments);
      assertStagingUsable(db, grant);
      const applied = applyStagingWithApproval(db, {
        stagingId: grant.stagingId,
        approvalId: args.approvalId,
        sessionId: grant.sessionId,
        runId: grant.runId,
        toolCallId: args.approvalCallId,
        now,
      });
      return {
        status: "ok",
        output: {
          applyId: applied.id,
          stagingId: applied.stagingId,
          status: applied.status,
          files: applied.entries.map((entry) => entry.path),
        },
      };
    }
    case "workspace.rollback": {
      const args = parseArgs(rollbackArgs, call.arguments);
      const rolledBack = rollbackWorkspaceApply(db, {
        applyId: args.applyId,
        sessionId: grant.sessionId,
        now,
      });
      return {
        status: "ok",
        output: {
          applyId: rolledBack.id,
          stagingId: rolledBack.stagingId,
          status: rolledBack.status,
        },
      };
    }
    case "workspace.discard": {
      parseArgs(emptyArgs, call.arguments);
      assertStagingUsable(db, grant);
      const discarded = discardStagingSession(db, grant.stagingId, now ?? Date.now());
      return { status: "ok", output: { stagingId: discarded.id, status: discarded.status } };
    }
    case "sandbox.request_run": {
      const raw = parseArgs(commandPartSchema, call.arguments);
      assertStagingUsable(db, grant);
      const command = normalizeCommand(raw);
      const material = sandboxApprovalMaterial(command, grant);
      const approval = requestApproval(db, {
        runId: grant.runId,
        sessionId: grant.sessionId,
        toolCallId: call.id,
        toolId: material.toolId,
        toolVersion: material.toolVersion,
        action: material.action,
        args: material.args,
        payload: material.payload,
        scope: material.scope,
        consequences: material.consequences,
        now,
      });
      const summary = approvalSummary(approval);
      return {
        status: "needs_approval",
        approval: summary,
        output: {
          message: "Требуется явное подтверждение владельца на запуск команды в изолированном runner.",
          approval: summary,
          command,
        },
      };
    }
    case "sandbox.execute": {
      const raw = parseArgs(sandboxExecuteArgs, call.arguments);
      assertStagingUsable(db, grant);
      const command = normalizeCommand(raw);
      const treeDir = stagingTreeDir(db, grant.stagingId);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(treeDir);
      } catch {
        throw new ToolRegistryError("TOOL_STAGING_UNAVAILABLE", "Дерево staging недоступно для runner.");
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new ToolRegistryError("TOOL_STAGING_UNAVAILABLE", "Дерево staging недоступно для runner.");
      }
      if (!options.runner) {
        const backend = getRunnerBackendStatus();
        if (!backend.configured || !backend.available) {
          throw new ToolRegistryError(
            "RUNNER_BACKEND_UNAVAILABLE",
            "Изолированный runner не настроен; host fallback запрещён.",
          );
        }
      }
      const material = sandboxApprovalMaterial(command, grant);
      consumeApproval(db, {
        approvalId: raw.approvalId,
        sessionId: grant.sessionId,
        runId: grant.runId,
        toolCallId: raw.approvalCallId,
        toolId: material.toolId,
        toolVersion: material.toolVersion,
        action: material.action,
        args: material.args,
        payload: material.payload,
        scope: material.scope,
        now,
      });
      const runner = options.runner ?? runInWslSandbox;
      const result = await runner({
        workspaceDir: treeDir,
        command: { executable: command.executable, args: command.args },
        // В runner "." означает корень рабочей копии и отклоняется валидатором;
        // каноническое "." хранится в approval/result, а на границе runner опускаем.
        cwd: command.cwd === "." ? undefined : command.cwd,
        timeoutMs: command.timeoutMs,
        signal: options.signal,
      });
      return { status: "ok", output: { stagingId: grant.stagingId, command, result } };
    }
  }
}

function mapError(error: unknown): ToolErrorInfo {
  if (error instanceof ApprovalError || error instanceof StagingError || error instanceof ToolRegistryError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)) {
    return {
      code: error.message,
      message:
        error.message === "RUNNER_BACKEND_UNAVAILABLE"
          ? "Изолированный runner недоступен; host fallback запрещён."
          : "Изолированный runner отклонил запрос.",
    };
  }
  return { code: "TOOL_EXECUTION_FAILED", message: "Не удалось выполнить инструмент." };
}

function auditToolCall(
  db: AppDatabase,
  grant: ToolGrant,
  callId: string,
  toolId: string,
  status: "ok" | "needs_approval" | "error",
  extra: Record<string, unknown>,
  now: number,
): void {
  try {
    writeAudit(db, {
      actor: `session:${grant.sessionId}`,
      action: "tool.call",
      target: grant.runId,
      result: status === "error" ? "failure" : "success",
      at: now,
      details: { callId, toolId, status, ...extra },
    });
  } catch {
    // Аудит не должен превращать уже выполненное действие в повторное.
  }
}

/**
 * Выполняет один вызов инструмента в рамках выданного сервером grant.
 * Возвращает структурированный результат; ошибки Staging/Approval сохраняют
 * свои коды, исключения наружу не выбрасываются (кроме сбоя самой БД).
 */
export async function executeToolCall(
  db: AppDatabase,
  grantInput: ToolGrant,
  callInput: ToolCall,
  options: ToolExecutionOptions = {},
): Promise<ToolExecutionResult> {
  const now = options.now ?? Date.now();
  const grantParsed = grantSchema.safeParse(grantInput);
  if (!grantParsed.success) {
    return {
      status: "error",
      toolId: typeof callInput?.toolId === "string" ? callInput.toolId : "unknown",
      callId: typeof callInput?.id === "string" ? callInput.id : "unknown",
      error: {
        code: "TOOL_GRANT_INVALID",
        message: "Сервер не выдал корректных полномочий на инструмент.",
      },
    };
  }
  const grant = grantParsed.data;
  const callParsed = callSchema.safeParse(callInput);
  if (!callParsed.success) {
    return {
      status: "error",
      toolId: typeof callInput?.toolId === "string" ? callInput.toolId.slice(0, 120) : "unknown",
      callId: typeof callInput?.id === "string" ? callInput.id.slice(0, 120) : "unknown",
      error: { code: "TOOL_CALL_INVALID", message: "Некорректный вызов инструмента." },
    };
  }
  const call = callParsed.data;
  if (!(TOOL_IDS as readonly string[]).includes(call.toolId)) {
    auditToolCall(db, grant, call.id, call.toolId, "error", { errorCode: "TOOL_NOT_FOUND" }, now);
    return {
      status: "error",
      toolId: call.toolId,
      callId: call.id,
      error: { code: "TOOL_NOT_FOUND", message: "Такого инструмента нет в реестре." },
    };
  }
  const toolId = call.toolId as ToolId;
  const allowed = (TOOL_POLICIES[grant.policy] as readonly ToolId[]).includes(toolId);
  if (!allowed) {
    auditToolCall(db, grant, call.id, toolId, "error", { errorCode: "TOOL_FORBIDDEN" }, now);
    return {
      status: "error",
      toolId,
      callId: call.id,
      error: { code: "TOOL_FORBIDDEN", message: "Инструмент запрещён серверной политикой для этого вызова." },
    };
  }
  try {
    const result = await dispatch(db, grant, call, toolId, options);
    if (result.status === "needs_approval") {
      auditToolCall(
        db,
        grant,
        call.id,
        toolId,
        "needs_approval",
        { approvalId: result.approval.approvalId, action: result.approval.action },
        now,
      );
      return {
        status: "needs_approval",
        toolId,
        callId: call.id,
        output: result.output,
        approval: result.approval,
      };
    }
    auditToolCall(db, grant, call.id, toolId, "ok", {}, now);
    return { status: "ok", toolId, callId: call.id, output: result.output };
  } catch (error) {
    const mapped = mapError(error);
    auditToolCall(db, grant, call.id, toolId, "error", { errorCode: mapped.code }, now);
    return { status: "error", toolId, callId: call.id, error: mapped };
  }
}

export { ToolRegistryError };
