import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { apiError, isErrorResponse, requireApiSession } from "@/lib/api-security";
import { readLimitedJson } from "@/lib/http-body";
import { parseNonNegativeInt } from "@/lib/jobs/http";
import {
  createMemory,
  expireMemories,
  listMemories,
  retrieveMemories,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
} from "@/lib/memory";
import {
  MAX_MEMORY_BODY_BYTES,
  memoryErrorResponse,
  parseMemoryCreateBody,
} from "@/lib/memory-http";

const NO_STORE = { "cache-control": "no-store" };

const KINDS = new Set<MemoryKind>(["preference", "fact", "term", "decision"]);
const STATUSES = new Set<MemoryStatus>([
  "proposed",
  "confirmed",
  "active",
  "superseded",
  "expired",
  "deleted",
]);

function queryError(message: string): Response {
  return apiError(400, "MEMORY_QUERY_INVALID", message);
}

export async function GET(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const url = new URL(request.url);
    const rawScope = url.searchParams.get("scope");
    let scope: MemoryScope | undefined;
    if (rawScope !== null) {
      if (rawScope !== "global" && rawScope !== "project") {
        return queryError("scope должен быть global или project.");
      }
      scope = rawScope;
    }
    const rawProjectId = url.searchParams.get("projectId");
    let projectId: string | undefined;
    if (rawProjectId !== null) {
      const trimmed = rawProjectId.trim();
      if (trimmed.length === 0 || trimmed.length > 200) {
        return queryError("projectId должен быть непустой строкой до 200 символов.");
      }
      projectId = trimmed;
    }
    const db = getAppDb();
    expireMemories(db);
    const rawQuery = url.searchParams.get("q");
    if (rawQuery !== null) {
      if (!scope) return queryError("Для поиска по памяти нужен scope.");
      if (scope === "project" && !projectId) return queryError("Для scope=project нужен projectId.");
      if (rawQuery.length > 1000) return queryError("Поисковый запрос слишком длинный.");
      const limit = parseNonNegativeInt(url.searchParams.get("limit"), 8);
      if (limit === null || limit < 1 || limit > 50) {
        return queryError("limit должен быть целым от 1 до 50.");
      }
      const memories = retrieveMemories(db, {
        scope,
        projectId,
        query: rawQuery,
        limit,
      });
      return NextResponse.json({ memories, mode: "retrieve" }, { headers: NO_STORE });
    }
    const rawStatus = url.searchParams.get("status");
    let status: MemoryStatus | undefined;
    if (rawStatus !== null) {
      if (!STATUSES.has(rawStatus as MemoryStatus)) return queryError("Неизвестный статус памяти.");
      status = rawStatus as MemoryStatus;
    }
    const rawKind = url.searchParams.get("kind");
    let kind: MemoryKind | undefined;
    if (rawKind !== null) {
      if (!KINDS.has(rawKind as MemoryKind)) return queryError("Неизвестный тип памяти.");
      kind = rawKind as MemoryKind;
    }
    const limit = parseNonNegativeInt(url.searchParams.get("limit"), 50);
    if (limit === null || limit < 1 || limit > 200) {
      return queryError("limit должен быть целым от 1 до 200.");
    }
    const offset = parseNonNegativeInt(url.searchParams.get("offset"), 0);
    if (offset === null || offset > 1_000_000) {
      return queryError("offset должен быть неотрицательным целым.");
    }
    const memories = listMemories(db, {
      ...(status ? { status } : {}),
      ...(scope ? { scope } : {}),
      ...(projectId ? { projectId } : {}),
      ...(kind ? { kind } : {}),
      limit,
      offset,
    });
    return NextResponse.json({ memories, mode: "list" }, { headers: NO_STORE });
  } catch (error) {
    return memoryErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readLimitedJson(request, MAX_MEMORY_BODY_BYTES);
  if (!body.ok) return body.response;
  try {
    const input = parseMemoryCreateBody(body.data);
    const result = createMemory(getAppDb(), { ...input, now: Date.now() });
    return NextResponse.json({ memory: result.memory, conflicts: result.conflicts }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return memoryErrorResponse(error);
  }
}
