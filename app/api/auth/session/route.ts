import { readCookie, validateAuthRequest } from "@/lib/api-security";
import { authContextPublic, capabilitiesPublic } from "@/lib/auth-http";
import { SESSION_COOKIE, isOwnerInitialized, validateSessionToken } from "@/lib/auth";
import { getAppDb } from "@/lib/app-db";

/** Публичный auth-эндпоинт: сообщает только статус входа и CSRF для действующей сессии. */
export async function GET(request: Request) {
  const rejected = validateAuthRequest(request);
  if (rejected) return rejected;

  const db = getAppDb();
  const initialized = isOwnerInitialized(db);
  const token = readCookie(request, SESSION_COOKIE);
  const ctx = token ? validateSessionToken(db, token) : null;

  if (!ctx) {
    return Response.json(
      { initialized, authenticated: false, capabilities: capabilitiesPublic() },
      { headers: { "cache-control": "no-store" } },
    );
  }
  return Response.json(
    { initialized: true, authenticated: true, ...authContextPublic(ctx), capabilities: capabilitiesPublic() },
    { headers: { "cache-control": "no-store" } },
  );
}
