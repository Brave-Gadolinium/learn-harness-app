import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { isErrorResponse, requireApiSession } from "@/lib/api-security";
import { readLimitedJson } from "@/lib/http-body";
import {
  MAX_STAGING_ROLLBACK_BODY_BYTES,
  parseStagingRollbackBody,
  stagingErrorResponse,
} from "@/lib/staging-http";
import {
  StagingError,
  getWorkspaceApply,
  rollbackWorkspaceApply,
} from "@/lib/workspace/staging";

type RouteContext = { params: Promise<{ id: string }> };
const NO_STORE = { "cache-control": "no-store" };

/**
 * Компенсирующий откат ранее разрешённого применения. Нового разрешения не
 * требует, но связан с сессией-владельцем и отказывает, если рабочая область
 * уже изменилась после применения. Ограничение конкурентности и проверка
 * состояния выполняются внутри rollbackWorkspaceApply под BEGIN IMMEDIATE.
 */
export async function POST(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readLimitedJson(request, MAX_STAGING_ROLLBACK_BODY_BYTES);
  if (!body.ok) return body.response;
  try {
    const { id } = await context.params;
    const db = getAppDb();
    const input = parseStagingRollbackBody(body.data);
    const apply = getWorkspaceApply(db, input.applyId);
    if (!apply || apply.stagingId !== id) {
      throw new StagingError("STAGING_NOT_FOUND", "Применение staging не найдено для этой сессии.");
    }
    const rolledBack = rollbackWorkspaceApply(db, { applyId: input.applyId, sessionId: auth.sessionId });
    return NextResponse.json({ apply: rolledBack }, { headers: NO_STORE });
  } catch (error) {
    return stagingErrorResponse(error);
  }
}
