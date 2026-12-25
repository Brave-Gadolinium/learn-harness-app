import type { AuthContext, IssuedSession } from "./auth";
import { getRuntimeCapabilities } from "./feature-flags";
import { apiError, sessionCookieHeader } from "./api-security";

export const MAX_AUTH_BODY_BYTES = 16 * 1024;

/** Читает JSON-тело auth-запроса с жёстким лимитом размера. */
export async function readAuthJson(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_AUTH_BODY_BYTES) {
    return { ok: false, response: apiError(413, "PAYLOAD_TOO_LARGE", "Слишком большой запрос.") };
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: apiError(400, "INVALID_BODY", "Некорректное тело запроса.") };
  }
  if (text.length > MAX_AUTH_BODY_BYTES) {
    return { ok: false, response: apiError(413, "PAYLOAD_TOO_LARGE", "Слишком большой запрос.") };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, response: apiError(400, "INVALID_JSON", "Ожидается JSON-объект.") };
  }
}

export function isSecureRequest(request: Request): boolean {
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function sessionCookieFor(request: Request, issued: IssuedSession): string {
  const maxAge = Math.floor((issued.session.expiresAt - Date.now()) / 1000);
  return sessionCookieHeader(issued.token, maxAge, isSecureRequest(request));
}

export function capabilitiesPublic() {
  const caps = getRuntimeCapabilities();
  return {
    releaseStage: caps.releaseStage,
    authRequired: caps.authRequired,
    developerMode: caps.developerMode,
    orchestratorExecution: caps.orchestratorExecution,
    databaseReadOnly: caps.databaseReadOnly,
    lanAccess: caps.lanAccess,
  };
}

export function authContextPublic(ctx: AuthContext) {
  return {
    owner: { id: ctx.ownerId, name: ctx.ownerName },
    csrfToken: ctx.csrfToken,
    expiresAt: ctx.expiresAt,
    idleExpiresAt: ctx.idleExpiresAt,
  };
}
