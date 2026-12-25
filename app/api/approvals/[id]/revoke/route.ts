import { NextResponse } from "next/server";
import { z } from "zod";
import { getAppDb } from "@/lib/app-db";
import { apiError, isErrorResponse, requireApiSession } from "@/lib/api-security";
import { revokeApprovalByOwner } from "@/lib/approvals";
import {
  APPROVAL_BINDING_HASH_PATTERN,
  approvalErrorResponse,
} from "@/lib/approvals-http";
import { readBoundedJson } from "@/lib/jobs/http";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { "cache-control": "no-store" };

const revokeBodySchema = z
  .object({
    version: z.number().int().positive(),
    bindingHash: z.string().regex(APPROVAL_BINDING_HASH_PATTERN),
  })
  .strict();

/**
 * Отзыв владельцем ожидающего или уже разрешённого согласования.
 *
 * Маршрут не создаёт approval, не исполняет операцию и не меняет аргументы:
 * он лишь атомарно переводит своё pending/approved в revoked с проверкой
 * version и bindingHash. Если исполнитель уже погасил разрешение, отзыв
 * возвращает 409 APPROVAL_ALREADY_CONSUMED и ничего не перезаписывает.
 */
export async function POST(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readBoundedJson(request, 4096);
  if (!body.ok) return body.response;
  const parsed = revokeBodySchema.safeParse(body.data);
  if (!parsed.success) {
    return apiError(
      422,
      "APPROVAL_REQUEST_INVALID",
      "Ожидается version и bindingHash для отзыва согласования.",
    );
  }
  try {
    const db = getAppDb();
    const { id } = await context.params;
    const approval = revokeApprovalByOwner(db, {
      approvalId: id,
      sessionId: auth.sessionId,
      expectedVersion: parsed.data.version,
      expectedBindingHash: parsed.data.bindingHash,
    });
    return NextResponse.json({ approval }, { headers: NO_STORE });
  } catch (error) {
    return approvalErrorResponse(error);
  }
}
