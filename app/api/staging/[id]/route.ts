import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { isErrorResponse, requireApiSession } from "@/lib/api-security";
import { readLimitedJson } from "@/lib/http-body";
import {
  MAX_STAGING_PATCH_BODY_BYTES,
  parseStagingPatchBody,
  stagingErrorResponse,
} from "@/lib/staging-http";
import {
  StagingError,
  computeStagingDiff,
  deleteStagingFile,
  discardStagingSession,
  getStagingSession,
  listWorkspaceApplies,
  writeStagingFile,
} from "@/lib/workspace/staging";

type RouteContext = { params: Promise<{ id: string }> };
const NO_STORE = { "cache-control": "no-store" };

export async function GET(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const { id } = await context.params;
    const db = getAppDb();
    const session = getStagingSession(db, id);
    if (!session) throw new StagingError("STAGING_NOT_FOUND", "Сессия staging не найдена.");
    const diff = session.status === "open" ? computeStagingDiff(db, id) : null;
    const applies = listWorkspaceApplies(db, id, 20);
    return NextResponse.json({ session, diff, applies }, { headers: NO_STORE });
  } catch (error) {
    return stagingErrorResponse(error);
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readLimitedJson(request, MAX_STAGING_PATCH_BODY_BYTES);
  if (!body.ok) return body.response;
  try {
    const { id } = await context.params;
    const db = getAppDb();
    const input = parseStagingPatchBody(body.data);
    if (input.action === "write_file") {
      const file = writeStagingFile(db, { stagingId: id, path: input.path, content: input.content });
      return NextResponse.json({ file, session: getStagingSession(db, id) }, { headers: NO_STORE });
    }
    if (input.action === "delete_file") {
      const file = deleteStagingFile(db, { stagingId: id, path: input.path });
      return NextResponse.json({ file, session: getStagingSession(db, id) }, { headers: NO_STORE });
    }
    const session = discardStagingSession(db, id);
    return NextResponse.json({ session }, { headers: NO_STORE });
  } catch (error) {
    return stagingErrorResponse(error);
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const { id } = await context.params;
    const session = discardStagingSession(getAppDb(), id);
    return NextResponse.json({ session }, { headers: NO_STORE });
  } catch (error) {
    return stagingErrorResponse(error);
  }
}
