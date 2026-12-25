import { apiError } from "./api-security";
import { hasOnlyKeys, isPlainObject } from "./http-body";
import { MemoryError, type CreateMemoryInput, type MemoryKind, type MemoryScope, type MemorySensitivity } from "./memory";

export const MAX_MEMORY_BODY_BYTES = 64_000;

const MESSAGES: Record<string, string> = {
  MEMORY_INVALID_INPUT: "Некорректные параметры памяти.",
  MEMORY_SENSITIVE_REQUIRES_EXPLICIT: "Чувствительный факт сохраняется только явным действием владельца.",
  MEMORY_NOT_FOUND: "Запись памяти не найдена.",
  MEMORY_VERSION_CONFLICT: "Версия записи изменилась; обновите данные и повторите.",
  MEMORY_STATE_INVALID: "Операция недопустима для текущего состояния записи.",
  MEMORY_EXPIRED: "Срок действия записи истёк.",
  MEMORY_CONFLICT_UNRESOLVED: "Обнаружен конфликт активных фактов; укажите вытесняемые записи.",
  MEMORY_SUPERSEDE_INVALID: "Список вытесняемых записей содержит недопустимую запись.",
};

export function memoryErrorResponse(error: unknown): Response {
  if (error instanceof MemoryError) {
    const status =
      error.code === "MEMORY_NOT_FOUND"
        ? 404
        : error.code === "MEMORY_VERSION_CONFLICT" ||
            error.code === "MEMORY_STATE_INVALID" ||
            error.code === "MEMORY_EXPIRED" ||
            error.code === "MEMORY_CONFLICT_UNRESOLVED"
          ? 409
          : 400;
    return apiError(status, error.code, MESSAGES[error.code] ?? "Ошибка обработки памяти.");
  }
  return apiError(500, "INTERNAL_ERROR", "Внутренняя ошибка обработки памяти.");
}

const CREATE_KEYS = [
  "scope",
  "projectId",
  "kind",
  "subject",
  "value",
  "sourceId",
  "sourceMessageId",
  "sensitivity",
  "explicit",
  "expiresAt",
];

function invalid(): never {
  throw new MemoryError("MEMORY_INVALID_INPUT");
}

export function parseMemoryCreateBody(value: unknown): CreateMemoryInput {
  if (!isPlainObject(value) || !hasOnlyKeys(value, CREATE_KEYS)) invalid();
  if (
    typeof value.scope !== "string" ||
    typeof value.kind !== "string" ||
    typeof value.subject !== "string" ||
    typeof value.value !== "string" ||
    typeof value.sourceId !== "string"
  ) {
    invalid();
  }
  if (value.value.length > 8000) invalid();
  if (value.projectId !== undefined && value.projectId !== null && typeof value.projectId !== "string") invalid();
  if (
    value.sourceMessageId !== undefined &&
    value.sourceMessageId !== null &&
    typeof value.sourceMessageId !== "string"
  ) {
    invalid();
  }
  if (
    value.sensitivity !== undefined &&
    value.sensitivity !== "normal" &&
    value.sensitivity !== "sensitive"
  ) {
    invalid();
  }
  if (value.explicit !== undefined && typeof value.explicit !== "boolean") invalid();
  if (
    value.expiresAt !== undefined &&
    value.expiresAt !== null &&
    (typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt))
  ) {
    invalid();
  }
  return {
    scope: value.scope as MemoryScope,
    projectId: value.projectId as string | null | undefined,
    kind: value.kind as MemoryKind,
    subject: value.subject,
    value: value.value,
    sourceId: value.sourceId,
    sourceMessageId: value.sourceMessageId as string | null | undefined,
    sensitivity: value.sensitivity as MemorySensitivity | undefined,
    explicit: value.explicit as boolean | undefined,
    expiresAt: value.expiresAt as number | null | undefined,
  };
}

export type MemoryAction = "confirm" | "reject";

export function parseMemoryActionBody(value: unknown): {
  action: MemoryAction;
  expectedVersion: number;
  supersedeConflictIds?: string[];
} {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ["action", "expectedVersion", "supersedeConflictIds"])) {
    invalid();
  }
  if (value.action !== "confirm" && value.action !== "reject") invalid();
  if (!Number.isInteger(value.expectedVersion) || (value.expectedVersion as number) < 1) invalid();
  if (value.supersedeConflictIds !== undefined) {
    if (
      !Array.isArray(value.supersedeConflictIds) ||
      value.supersedeConflictIds.length > 100 ||
      !value.supersedeConflictIds.every((item) => typeof item === "string" && item.length > 0)
    ) {
      invalid();
    }
  }
  return {
    action: value.action,
    expectedVersion: value.expectedVersion as number,
    supersedeConflictIds:
      value.action === "confirm"
        ? (value.supersedeConflictIds as string[] | undefined)
        : undefined,
  };
}
