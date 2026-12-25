import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { allowedRoots } from "./agent-security";
import { apiError } from "./api-security";
import { STAGING_LIMITS, StagingError } from "./workspace/staging";

/** JSON-обёртка может быть длиннее содержимого из-за экранирования. */
export const MAX_STAGING_CREATE_BODY_BYTES = 8 * 1024;
export const MAX_STAGING_PATCH_BODY_BYTES = STAGING_LIMITS.maxWriteBytes * 4 + 16 * 1024;
export const MAX_STAGING_ROLLBACK_BODY_BYTES = 4 * 1024;

const createBodySchema = z
  .object({
    workspaceRoot: z.string().min(1).max(2048).optional(),
  })
  .strict();

const patchBodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("write_file"),
      path: z.string().min(1).max(500),
      content: z.string(),
    })
    .strict(),
  z
    .object({
      action: z.literal("delete_file"),
      path: z.string().min(1).max(500),
    })
    .strict(),
  z.object({ action: z.literal("discard") }).strict(),
]);

const rollbackBodySchema = z
  .object({
    applyId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/),
  })
  .strict();

export type StagingCreateBody = z.infer<typeof createBodySchema>;
export type StagingPatchBody = z.infer<typeof patchBodySchema>;
export type StagingRollbackBody = z.infer<typeof rollbackBodySchema>;

export function parseStagingCreateBody(value: unknown): StagingCreateBody {
  const parsed = createBodySchema.safeParse(value);
  if (!parsed.success) {
    throw new StagingError(
      "STAGING_INPUT_INVALID",
      "Допустимо только тело {workspaceRoot?}; путь необязателен и должен быть строкой.",
    );
  }
  return parsed.data;
}

export function parseStagingPatchBody(value: unknown): StagingPatchBody {
  const parsed = patchBodySchema.safeParse(value);
  if (!parsed.success) {
    throw new StagingError(
      "STAGING_INPUT_INVALID",
      "Допустимы действия write_file, delete_file и discard с обязательными для них полями.",
    );
  }
  return parsed.data;
}

export function parseStagingRollbackBody(value: unknown): StagingRollbackBody {
  const parsed = rollbackBodySchema.safeParse(value);
  if (!parsed.success) {
    throw new StagingError(
      "STAGING_INPUT_INVALID",
      "Допустимо только тело {applyId} с идентификатором применения.",
    );
  }
  return parsed.data;
}

/** Проверяет только форму query-параметра; путь дополнительно канонизируется staging-слоем. */
export function parseStagingFileQuery(value: string | null): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 500) {
    throw new StagingError(
      "STAGING_INPUT_INVALID",
      "Требуется query-параметр path длиной от 1 до 500 символов.",
    );
  }
  return value;
}

export type StagingFileContent = {
  exists: boolean;
  size: number | null;
  content: string | null;
  binary: boolean;
};

/**
 * Текст staging-файла для панели. Не-UTF-8 и файлы с NUL не отдаются как
 * content: редактор не должен случайно перезаписать двоичные данные.
 */
export function decodeStagingFileContent(bytes: Uint8Array | null): StagingFileContent {
  if (bytes === null) {
    return { exists: false, size: null, content: null, binary: false };
  }
  if (bytes.includes(0)) {
    return { exists: true, size: bytes.byteLength, content: null, binary: true };
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { exists: true, size: bytes.byteLength, content, binary: false };
  } catch {
    return { exists: true, size: bytes.byteLength, content: null, binary: true };
  }
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * HTTP-клиент не выбирает произвольный каталог хоста: рабочая область должна
 * входить в AGENT_WORKSPACE_ROOTS (по умолчанию — каталог запуска приложения).
 */
export function resolveAllowedStagingWorkspaceRoot(requested?: string): string {
  const roots: string[] = [];
  for (const root of allowedRoots()) {
    try {
      roots.push(fs.realpathSync.native(root));
    } catch {
      // Несуществующий настроенный корень не разрешает доступ к соседним путям.
    }
  }
  if (roots.length === 0) {
    throw new StagingError("STAGING_INPUT_INVALID", "Разрешённая рабочая область не настроена или не существует.");
  }
  const raw = requested ?? roots[0];
  let candidate: string;
  try {
    candidate = fs.realpathSync.native(path.resolve(raw));
  } catch {
    throw new StagingError("STAGING_INPUT_INVALID", "Рабочая область не найдена.");
  }
  if (!roots.some((root) => isInsideRoot(root, candidate))) {
    throw new StagingError(
      "STAGING_WORKSPACE_NOT_ALLOWED",
      "Рабочая область находится вне разрешённых каталогов (AGENT_WORKSPACE_ROOTS).",
    );
  }
  return candidate;
}

const STATUS_BY_CODE: Record<string, number> = {
  STAGING_NOT_FOUND: 404,
  STAGING_NOT_OPEN: 409,
  STAGING_NO_CHANGES: 409,
  WORKSPACE_LOCK_BUSY: 409,
  WORKSPACE_ROLLBACK_CONFLICT: 409,
  STAGING_SESSION_MISMATCH: 403,
  STAGING_WORKSPACE_NOT_ALLOWED: 403,
  STAGING_INPUT_INVALID: 422,
  STAGING_PATH_INVALID: 422,
  STAGING_PATH_EXCLUDED: 422,
  STAGING_FILE_TOO_LARGE: 413,
  STAGING_LIMIT_EXCEEDED: 413,
};

export function stagingErrorResponse(error: unknown): Response {
  if (error instanceof StagingError) {
    return apiError(STATUS_BY_CODE[error.code] ?? 500, error.code, error.message);
  }
  return apiError(500, "STAGING_INTERNAL_ERROR", "Внутренняя ошибка обработки staging.");
}
