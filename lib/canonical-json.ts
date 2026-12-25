import { createHash } from "node:crypto";

/**
 * Каноническая сериализация для хеширования approvals и idempotency.
 * Поддерживаются только JSON-примитивы, массивы и plain-объекты; undefined,
 * NaN/Infinity, функции и символы отклоняются, чтобы не получить коллизию
 * после JSON.stringify.
 */
export class CanonicalJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalJsonError";
  }
}

function canonical(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new CanonicalJsonError("CANONICAL_JSON_NON_FINITE_NUMBER");
    if (Object.is(value, -0)) return "0";
    return JSON.stringify(value);
  }
  if (typeof value !== "object") {
    throw new CanonicalJsonError(`CANONICAL_JSON_UNSUPPORTED_TYPE:${typeof value}`);
  }
  if (seen.has(value)) throw new CanonicalJsonError("CANONICAL_JSON_CYCLE");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonical(item, seen)).join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new CanonicalJsonError("CANONICAL_JSON_NOT_PLAIN_OBJECT");
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const item = record[key];
      if (item === undefined) throw new CanonicalJsonError("CANONICAL_JSON_UNDEFINED_VALUE");
      entries.push(`${JSON.stringify(key)}:${canonical(item, seen)}`);
    }
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  return canonical(value, new Set<object>());
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
