import { randomUUID } from "node:crypto";
import { getAppDb } from "./app-db";
import {
  CSRF_HEADER,
  SESSION_COOKIE,
  validateSessionToken,
  verifyCsrfToken,
  type AuthContext,
} from "./auth";
import { validateRequestOrigin } from "./request-security";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Читает только один cookie из заголовка запроса; значения токенов — base64url. */
export function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim() || null;
    }
  }
  return null;
}

/** Единый формат ошибок API: без stack trace, SQL, путей и секретов. */
export function apiError(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  return Response.json(
    {
      error: message,
      code,
      requestId: randomUUID(),
      retryable: false,
      ...extra,
    },
    { status, headers: { "cache-control": "no-store" } },
  );
}

export function originErrorResponse(reason: string): Response {
  const codeByReason: Record<string, string> = {
    HOST_NOT_ALLOWED: "HOST_NOT_ALLOWED",
    ORIGIN_NOT_ALLOWED: "ORIGIN_NOT_ALLOWED",
    ORIGIN_MISSING: "ORIGIN_MISSING",
    CROSS_SITE_REQUEST: "CROSS_SITE_REQUEST",
    CLIENT_HEADER_MISSING: "CLIENT_HEADER_MISSING",
  };
  return apiError(
    403,
    codeByReason[reason] ?? "REQUEST_REJECTED",
    "Запрос отклонён проверкой источника (Host/Origin/CSRF).",
  );
}

/** Проверяет Host/Origin для публичных auth-эндпоинтов без cookie-сессии. */
export function validateAuthRequest(
  request: Request,
  options: { requireOrigin?: boolean; requireClientHeader?: boolean } = {},
): Response | null {
  const result = validateRequestOrigin(request, options);
  if (!result.ok) return originErrorResponse(result.reason);
  return null;
}

/**
 * Защита всех приватных API. Для изменяющих методов обязательны:
 * совпадающий Origin и одноразовый для сессии CSRF-заголовок.
 * Возвращает AuthContext либо готовый Response ошибки.
 */
export async function requireApiSession(request: Request): Promise<AuthContext | Response> {
  const method = request.method.toUpperCase();
  const mutating = !SAFE_METHODS.has(method);
  const originCheck = validateRequestOrigin(request, { requireOrigin: mutating });
  if (!originCheck.ok) return originErrorResponse(originCheck.reason);

  const token = readCookie(request, SESSION_COOKIE);
  if (!token) {
    return apiError(401, "UNAUTHENTICATED", "Требуется вход владельца.");
  }

  const ctx = validateSessionToken(getAppDb(), token);
  if (!ctx) {
    return apiError(401, "SESSION_INVALID", "Сессия недействительна или истекла. Войдите снова.");
  }

  if (mutating && !verifyCsrfToken(ctx, request.headers.get(CSRF_HEADER))) {
    return apiError(403, "CSRF_FAILED", "Неверный или отсутствующий CSRF-токен.");
  }

  return ctx;
}

export function isErrorResponse(value: unknown): value is Response {
  return value instanceof Response;
}

export function sessionCookieHeader(token: string, maxAgeSeconds: number, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${Math.max(1, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookieHeader(secure: boolean): string {
  const parts = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=0"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
