import { apiError } from "./api-security";

export type BoundedJsonResult =
  | { ok: true; data: unknown }
  | { ok: false; response: Response };

/**
 * Читает JSON-тело потоково с жёстким лимитом байт: не накапливает больше
 * maxBytes даже если заголовок Content-Length отсутствует или занижен.
 */
export async function readLimitedJson(
  request: Request,
  maxBytes: number,
): Promise<BoundedJsonResult> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    return {
      ok: false,
      response: apiError(413, "PAYLOAD_TOO_LARGE", "Тело запроса слишком велико."),
    };
  }
  if (!request.body) return { ok: true, data: {} };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          response: apiError(413, "PAYLOAD_TOO_LARGE", "Тело запроса слишком велико."),
        };
      }
      chunks.push(value);
    }
  } catch {
    return {
      ok: false,
      response: apiError(400, "BODY_READ_FAILED", "Не удалось прочитать тело запроса."),
    };
  }
  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(buffer);
  if (!text.trim()) return { ok: true, data: {} };
  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return {
      ok: false,
      response: apiError(400, "INVALID_JSON", "Тело запроса должно быть корректным JSON."),
    };
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  const set = new Set(allowed);
  return Object.keys(value).every((key) => set.has(key));
}
