import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { apiError, isErrorResponse, requireApiSession } from "@/lib/api-security";
import { readLimitedJson } from "@/lib/http-body";
import {
  confirmMemory,
  expireMemories,
  forgetMemory,
  getMemory,
  rejectMemory,
} from "@/lib/memory";
import { memoryErrorResponse, parseMemoryActionBody } from "@/lib/memory-http";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { "cache-control": "no-store" };

export async function GET(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const { id } = await context.params;
    const db = getAppDb();
    expireMemories(db);
    const memory = getMemory(db, id);
    if (!memory) return apiError(404, "MEMORY_NOT_FOUND", "Запись памяти не найдена.");
    return NextResponse.json({ memory }, { headers: NO_STORE });
  } catch (error) {
    return memoryErrorResponse(error);
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readLimitedJson(request, 16_000);
  if (!body.ok) return body.response;
  try {
    const action = parseMemoryActionBody(body.data);
    const { id } = await context.params;
    const db = getAppDb();
    expireMemories(db);
    const memory =
      action.action === "confirm"
        ? confirmMemory(db, {
            id,
            expectedVersion: action.expectedVersion,
            supersedeConflictIds: action.supersedeConflictIds,
            now: Date.now(),
          })
        : rejectMemory(db, { id, expectedVersion: action.expectedVersion, now: Date.now() });
    return NextResponse.json({ memory }, { headers: NO_STORE });
  } catch (error) {
    return memoryErrorResponse(error);
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const { id } = await context.params;
    const deleted = forgetMemory(getAppDb(), id);
    if (!deleted) return apiError(404, "MEMORY_NOT_FOUND", "Запись памяти не найдена.");
    return NextResponse.json({ deleted: true, memoryId: id }, { headers: NO_STORE });
  } catch (error) {
    return memoryErrorResponse(error);
  }
}
