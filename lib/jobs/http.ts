import { apiError } from "@/lib/api-security";
import { QueueError } from "@/lib/jobs/queue";

export const MAX_JOB_HTTP_BODY_BYTES = 2048;

/**
 * Читает ограниченное JSON-тело запроса. Возвращает либо data, либо готовый
 * Response с безопасным кодом ошибки (без stack trace и деталей парсера).
 */
export async function readBoundedJson(
  request: Request,
  maxBytes = MAX_JOB_HTTP_BODY_BYTES,
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return { ok: false, response: apiError(413, "PAYLOAD_TOO_LARGE", "Тело запроса слишком велико.") };
  }
  if (!text.trim()) return { ok: true, data: {} };
  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, response: apiError(400, "INVALID_JSON", "Тело запроса должно быть корректным JSON.") };
  }
}

export function queueErrorResponse(error: unknown): Response {
  if (error instanceof QueueError) {
    const notFound = error.code === "JOB_NOT_FOUND";
    const conflict = new Set([
      "IDEMPOTENCY_CONFLICT",
      "CONCURRENT_JOB_UPDATE",
      "ACTION_UNKNOWN_RECONCILIATION_REQUIRED",
      "CANCEL_REQUESTED",
      "FORBIDDEN_JOB_TRANSITION",
    ]);
    const status = notFound ? 404 : conflict.has(error.code) ? 409 : 400;
    return apiError(status, error.code, error.message);
  }
  return apiError(500, "INTERNAL_ERROR", "Внутренняя ошибка очереди заданий.");
}

export function parseNonNegativeInt(value: string | null, fallback: number): number | null {
  if (value === null || value === "") return fallback;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}
