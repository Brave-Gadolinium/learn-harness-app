import { z } from "zod";
import { randomUUID } from "node:crypto";
import { apiError, validateAuthRequest } from "@/lib/api-security";
import { authContextPublic, capabilitiesPublic, readAuthJson, sessionCookieFor } from "@/lib/auth-http";
import {
  authenticateOwner,
  clearLoginFailures,
  createSession,
  getLoginThrottle,
  isOwnerInitialized,
  registerLoginFailure,
  writeAudit,
} from "@/lib/auth";
import { getAppDb } from "@/lib/app-db";

const loginSchema = z.object({ password: z.string().min(1).max(200) });

export async function POST(request: Request) {
  const rejected = validateAuthRequest(request, { requireOrigin: true, requireClientHeader: true });
  if (rejected) return rejected;

  const body = await readAuthJson(request);
  if (!body.ok) return body.response;
  const parsed = loginSchema.safeParse(body.value);
  if (!parsed.success) return apiError(422, "VALIDATION_FAILED", "Введите пароль.");

  const db = getAppDb();
  if (!isOwnerInitialized(db)) {
    return apiError(409, "SETUP_REQUIRED", "Локальный владелец ещё не настроен.");
  }

  const throttle = getLoginThrottle(db);
  if (!throttle.allowed) {
    writeAudit(db, { action: "auth.login", result: "denied", details: { reason: "throttled" } });
    return Response.json(
      {
        error: "Слишком много попыток входа. Повторите позже.",
        code: "LOGIN_LOCKED",
        retryable: true,
        retryAfterSeconds: throttle.retryAfterSeconds,
        requestId: randomUUID(),
      },
      { status: 429, headers: { "retry-after": String(throttle.retryAfterSeconds), "cache-control": "no-store" } },
    );
  }

  const owner = authenticateOwner(db, parsed.data.password);
  if (!owner) {
    const next = registerLoginFailure(db);
    writeAudit(db, { action: "auth.login", result: "failure", details: { failures: next.failures } });
    if (!next.allowed) {
      return Response.json(
        {
          error: "Слишком много попыток входа. Повторите позже.",
          code: "LOGIN_LOCKED",
          retryable: true,
          retryAfterSeconds: next.retryAfterSeconds,
          requestId: randomUUID(),
        },
        { status: 429, headers: { "retry-after": String(next.retryAfterSeconds), "cache-control": "no-store" } },
      );
    }
    return apiError(401, "INVALID_CREDENTIALS", "Неверный пароль.");
  }

  clearLoginFailures(db);
  const issued = createSession(db, owner, { userAgent: request.headers.get("user-agent") });
  writeAudit(db, { actor: "owner", action: "auth.login", result: "success", target: String(owner.id) });
  const ctx = {
    sessionId: issued.session.sessionId,
    ownerId: owner.id,
    ownerName: owner.name,
    csrfToken: issued.csrfToken,
    expiresAt: issued.session.expiresAt,
    idleExpiresAt: issued.session.idleExpiresAt,
  };

  return Response.json(
    {
      ok: true,
      initialized: true,
      authenticated: true,
      ...authContextPublic(ctx),
      capabilities: capabilitiesPublic(),
    },
    { headers: { "set-cookie": sessionCookieFor(request, issued), "cache-control": "no-store" } },
  );
}
