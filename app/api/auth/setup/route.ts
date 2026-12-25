import { z } from "zod";
import { apiError, validateAuthRequest } from "@/lib/api-security";
import { authContextPublic, capabilitiesPublic, readAuthJson, sessionCookieFor } from "@/lib/auth-http";
import {
  createOwner,
  createSession,
  isOwnerInitialized,
  passwordPolicyError,
  writeAudit,
} from "@/lib/auth";
import { getAppDb } from "@/lib/app-db";

const setupSchema = z.object({
  name: z.string().trim().min(1, "Введите имя владельца.").max(80, "Имя слишком длинное."),
  password: z.string().min(1).max(200),
});

/** Первичная настройка владельца: только loopback, без существующего владельца. */
export async function POST(request: Request) {
  const rejected = validateAuthRequest(request, { requireOrigin: true, requireClientHeader: true });
  if (rejected) return rejected;

  const body = await readAuthJson(request);
  if (!body.ok) return body.response;
  const parsed = setupSchema.safeParse(body.value);
  if (!parsed.success) {
    return apiError(422, "VALIDATION_FAILED", parsed.error.issues[0]?.message || "Некорректные данные.");
  }
  const passwordError = passwordPolicyError(parsed.data.password);
  if (passwordError) return apiError(422, "PASSWORD_WEAK", passwordError);

  const db = getAppDb();
  if (isOwnerInitialized(db)) {
    return apiError(409, "ALREADY_INITIALIZED", "Владелец уже настроен. Выполните вход.");
  }

  let owner;
  try {
    owner = createOwner(db, { name: parsed.data.name, password: parsed.data.password });
  } catch (error) {
    if (error instanceof Error && error.message === "OWNER_ALREADY_INITIALIZED") {
      return apiError(409, "ALREADY_INITIALIZED", "Владелец уже настроен. Выполните вход.");
    }
    if (error instanceof Error && error.message.startsWith("PASSWORD_WEAK:")) {
      return apiError(422, "PASSWORD_WEAK", error.message.slice("PASSWORD_WEAK:".length));
    }
    return apiError(500, "SETUP_FAILED", "Не удалось создать локального владельца.");
  }

  const issued = createSession(db, owner, {
    userAgent: request.headers.get("user-agent"),
  });
  writeAudit(db, { actor: "owner", action: "auth.setup", result: "success", target: String(owner.id) });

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
    {
      status: 201,
      headers: {
        "set-cookie": sessionCookieFor(request, issued),
        "cache-control": "no-store",
      },
    },
  );
}
