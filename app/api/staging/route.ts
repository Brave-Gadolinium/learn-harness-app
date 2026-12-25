import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { isErrorResponse, requireApiSession } from "@/lib/api-security";
import { readLimitedJson } from "@/lib/http-body";
import { parseNonNegativeInt } from "@/lib/jobs/http";
import {
  MAX_STAGING_CREATE_BODY_BYTES,
  parseStagingCreateBody,
  resolveAllowedStagingWorkspaceRoot,
  stagingErrorResponse,
} from "@/lib/staging-http";
import { createStagingSession, listStagingSessions } from "@/lib/workspace/staging";

const NO_STORE = { "cache-control": "no-store" };

export async function GET(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const url = new URL(request.url);
    const limit = parseNonNegativeInt(url.searchParams.get("limit"), 50);
    if (limit === null || limit < 1 || limit > 200) {
      return NextResponse.json(
        {
          error: "limit должен быть целым числом от 1 до 200.",
          code: "STAGING_QUERY_INVALID",
          requestId: crypto.randomUUID(),
          retryable: false,
        },
        { status: 400, headers: NO_STORE },
      );
    }
    const sessions = listStagingSessions(getAppDb(), limit);
    return NextResponse.json({ sessions }, { headers: NO_STORE });
  } catch (error) {
    return stagingErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readLimitedJson(request, MAX_STAGING_CREATE_BODY_BYTES);
  if (!body.ok) return body.response;
  try {
    const parsed = parseStagingCreateBody(body.data);
    const workspaceRoot = resolveAllowedStagingWorkspaceRoot(parsed.workspaceRoot);
    const session = createStagingSession(getAppDb(), { workspaceRoot });
    return NextResponse.json({ session }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return stagingErrorResponse(error);
  }
}
