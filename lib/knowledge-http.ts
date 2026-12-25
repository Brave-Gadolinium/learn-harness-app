import { apiError } from "./api-security";
import { hasOnlyKeys, isPlainObject } from "./http-body";
import { KnowledgeError, type IngestKnowledgeInput } from "./knowledge";

export const MAX_KNOWLEDGE_IMPORT_BYTES = 2_000_000;
export const MAX_KNOWLEDGE_TEXT_CHARS = 1_500_000;

const MESSAGES: Record<string, string> = {
  KNOWLEDGE_INVALID_INPUT: "Некорректные параметры запроса знаний.",
  KNOWLEDGE_EMPTY: "Текст документа пуст.",
  KNOWLEDGE_SENSITIVE_REQUIRES_EXPLICIT: "Чувствительный документ требует явного согласия.",
  KNOWLEDGE_NOT_FOUND: "Источник знаний не найден.",
  KNOWLEDGE_VERSION_CONFLICT: "Версия источника изменилась; обновите данные и повторите.",
  KNOWLEDGE_PATH_CONFLICT: "Этот путь уже занят другим источником.",
  KNOWLEDGE_QUERY_INVALID: "Поисковый запрос должен содержать слова.",
  KNOWLEDGE_UNSUPPORTED_FORMAT: "Формат файла не поддерживается для импорта знаний.",
  KNOWLEDGE_FILE_TOO_LARGE: "Файл или извлечённый из него текст превышает допустимый размер.",
  KNOWLEDGE_PARSE_FAILED: "Не удалось извлечь текст из файла.",
  KNOWLEDGE_EMBEDDING_UNAVAILABLE: "Гибридный поиск знаний недоступен: не настроена модель эмбеддингов.",
  KNOWLEDGE_EMBEDDING_FAILED: "Локальный сервис эмбеддингов недоступен или вернул некорректный ответ.",
};

export function knowledgeErrorResponse(error: unknown): Response {
  if (error instanceof KnowledgeError) {
    const status =
      error.code === "KNOWLEDGE_NOT_FOUND"
        ? 404
        : error.code === "KNOWLEDGE_FILE_TOO_LARGE"
          ? 413
          : error.code === "KNOWLEDGE_EMBEDDING_UNAVAILABLE" ||
              error.code === "KNOWLEDGE_EMBEDDING_FAILED"
            ? 503
          : error.code === "KNOWLEDGE_PARSE_FAILED"
            ? 422
            : error.code === "KNOWLEDGE_UNSUPPORTED_FORMAT"
              ? 415
        : error.code === "KNOWLEDGE_VERSION_CONFLICT" ||
            error.code === "KNOWLEDGE_PATH_CONFLICT" ||
            error.code === "KNOWLEDGE_SENSITIVE_REQUIRES_EXPLICIT"
          ? 409
          : 400;
    return apiError(status, error.code, MESSAGES[error.code] ?? "Ошибка обработки знаний.");
  }
  return apiError(500, "INTERNAL_ERROR", "Внутренняя ошибка обработки знаний.");
}

const IMPORT_KEYS = [
  "sourceId",
  "scope",
  "projectId",
  "displayName",
  "localPath",
  "sensitivity",
  "explicitSensitive",
  "text",
  "expectedVersion",
  "parserVersion",
  "maxChars",
  "overlapChars",
];

function invalid(): never {
  throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "Некорректное тело импорта знаний");
}

/**
 * Строгая валидация JSON-тела импорта. Серверные поля now/sourceId-формат
 * проверяются библиотекой; клиент не может подменить серверное время.
 */
export function parseKnowledgeImportBody(value: unknown): IngestKnowledgeInput {
  if (!isPlainObject(value) || !hasOnlyKeys(value, IMPORT_KEYS)) invalid();
  const v = value;
  if (typeof v.scope !== "string" || typeof v.displayName !== "string" || typeof v.localPath !== "string") {
    invalid();
  }
  if (typeof v.text !== "string") invalid();
  if (v.text.length > MAX_KNOWLEDGE_TEXT_CHARS) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "Текст превышает допустимый размер");
  }
  if (v.sourceId !== undefined && typeof v.sourceId !== "string") invalid();
  if (v.projectId !== undefined && v.projectId !== null && typeof v.projectId !== "string") invalid();
  if (
    v.sensitivity !== undefined &&
    v.sensitivity !== "normal" &&
    v.sensitivity !== "sensitive"
  ) {
    invalid();
  }
  if (v.explicitSensitive !== undefined && typeof v.explicitSensitive !== "boolean") invalid();
  if (
    v.expectedVersion !== undefined &&
    (!Number.isInteger(v.expectedVersion) || (v.expectedVersion as number) < 0)
  ) {
    invalid();
  }
  if (v.parserVersion !== undefined && typeof v.parserVersion !== "string") invalid();
  for (const key of ["maxChars", "overlapChars"] as const) {
    if (v[key] !== undefined && !Number.isInteger(v[key])) invalid();
  }
  return {
    sourceId: v.sourceId as string | undefined,
    scope: v.scope as IngestKnowledgeInput["scope"],
    projectId: v.projectId as string | null | undefined,
    displayName: v.displayName,
    localPath: v.localPath,
    sensitivity: v.sensitivity as IngestKnowledgeInput["sensitivity"],
    explicitSensitive: v.explicitSensitive as boolean | undefined,
    text: v.text,
    expectedVersion: v.expectedVersion as number | undefined,
    parserVersion: v.parserVersion as string | undefined,
    maxChars: v.maxChars as number | undefined,
    overlapChars: v.overlapChars as number | undefined,
  };
}
