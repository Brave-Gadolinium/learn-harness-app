import { apiError, clearSessionCookieHeader, isErrorResponse, readCookie, requireApiSession } from "@/lib/api-security";
import { SESSION_COOKIE, revokeSessionByToken, writeAudit } from "@/lib/auth";
import { isSecureRequest } from "@/lib/auth-http";
import { getAppDb } from "@/lib/app-db";

export async function POST(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return apiError(401, "UNAUTHENTICATED", "Требуется вход владельца.");
  const db = getAppDb();
  revokeSessionByToken(db, token);
  writeAudit(db, { actor: "owner", action: "auth.logout", result: "success", target: auth.sessionId });
  return Response.json(
    { ok: true },
    { headers: { "set-cookie": clearSessionCookieHeader(isSecureRequest(request)), "cache-control": "no-store" } },
  );
}
