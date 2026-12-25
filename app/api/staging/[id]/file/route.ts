import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { isErrorResponse, requireApiSession } from "@/lib/api-security";
import {
  decodeStagingFileContent,
  parseStagingFileQuery,
  stagingErrorResponse,
} from "@/lib/staging-http";
import {
  StagingError,
  getStagingSession,
  readStagingFile,
  validateStagingPath,
} from "@/lib/workspace/staging";

type RouteContext = { params: Promise<{ id: string }> };
const NO_STORE = { "cache-control": "no-store" };

/**
 * Читает только staging-копию, не рабочую область. Двоичные данные
 * возвращаются без content (binary:true), чтобы UI не перезаписал их текстом.
 */
export async function GET(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const { id } = await context.params;
    const url = new URL(request.url);
    const requestedPath = parseStagingFileQuery(url.searchParams.get("path"));
    const db = getAppDb();
    const session = getStagingSession(db, id);
    if (!session) throw new StagingError("STAGING_NOT_FOUND", "Сессия staging не найдена.");
    if (session.status !== "open") {
      throw new StagingError("STAGING_NOT_OPEN", "Чтение файлов доступно только для открытой staging-сессии.");
    }
    const path = validateStagingPath(requestedPath);
    const bytes = readStagingFile(db, { stagingId: id, path });
    const decoded = decodeStagingFileContent(bytes);
    return NextResponse.json({ path, ...decoded }, { headers: NO_STORE });
  } catch (error) {
    return stagingErrorResponse(error);
  }
}
