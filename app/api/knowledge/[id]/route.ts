import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { apiError, isErrorResponse, requireApiSession } from "@/lib/api-security";
import { hasOnlyKeys, isPlainObject, readLimitedJson } from "@/lib/http-body";
import {
  deleteKnowledgeSource,
  getKnowledgeSource,
  markKnowledgeSourceStale,
} from "@/lib/knowledge";
import { knowledgeErrorResponse } from "@/lib/knowledge-http";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { "cache-control": "no-store" };

export async function GET(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const { id } = await context.params;
    const source = getKnowledgeSource(getAppDb(), id);
    if (!source) return apiError(404, "KNOWLEDGE_NOT_FOUND", "Источник знаний не найден.");
    return NextResponse.json({ source }, { headers: NO_STORE });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readLimitedJson(request, 16_000);
  if (!body.ok) return body.response;
  if (
    !isPlainObject(body.data) ||
    !hasOnlyKeys(body.data, ["action"]) ||
    body.data.action !== "mark_stale"
  ) {
    return apiError(422, "KNOWLEDGE_REQUEST_INVALID", "Доступно только действие mark_stale.");
  }
  try {
    const { id } = await context.params;
    const db = getAppDb();
    const updated = markKnowledgeSourceStale(db, id);
    const source = getKnowledgeSource(db, id);
    if (!source) return apiError(404, "KNOWLEDGE_NOT_FOUND", "Источник знаний не найден.");
    return NextResponse.json({ updated, source }, { headers: NO_STORE });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const { id } = await context.params;
    const deleted = deleteKnowledgeSource(getAppDb(), id);
    if (!deleted) return apiError(404, "KNOWLEDGE_NOT_FOUND", "Источник знаний не найден.");
    return NextResponse.json({ deleted: true, sourceId: id }, { headers: NO_STORE });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}
