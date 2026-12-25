import { clearSessionCookieHeader, isErrorResponse, requireApiSession } from "@/lib/api-security";
import { revokeAllSessions, writeAudit } from "@/lib/auth";
import { isSecureRequest } from "@/lib/auth-http";
import { getAppDb } from "@/lib/app-db";

export async function POST(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const db = getAppDb();
  const revoked = revokeAllSessions(db, auth.ownerId);
  writeAudit(db, { actor: "owner", action: "auth.logout_all", result: "success", target: String(auth.ownerId) });
  return Response.json(
    { ok: true, revoked },
    { headers: { "set-cookie": clearSessionCookieHeader(isSecureRequest(request)), "cache-control": "no-store" } },
  );
}
