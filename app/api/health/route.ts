import { validateAuthRequest } from "@/lib/api-security";
import { capabilitiesPublic } from "@/lib/auth-http";

/** Санитизированная диагностика без путей, секретов и состояния БД. */
export async function GET(request: Request) {
  const rejected = validateAuthRequest(request);
  if (rejected) return rejected;
  return Response.json(
    { ok: true, service: "local-ai-assistant", capabilities: capabilitiesPublic() },
    { headers: { "cache-control": "no-store" } },
  );
}
