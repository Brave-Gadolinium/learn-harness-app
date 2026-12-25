import { NextResponse } from "next/server";
import { z } from "zod";
import { getAppDb } from "@/lib/app-db";
import { isErrorResponse, requireApiSession } from "@/lib/api-security";
import {
  expireStaleApprovals,
  getApprovalForSession,
  resolveApproval,
} from "@/lib/approvals";
import {
  APPROVAL_BINDING_HASH_PATTERN,
  approvalErrorResponse,
} from "@/lib/approvals-http";
import { readBoundedJson } from "@/lib/jobs/http";

type RouteContext = { params: Promise<{ id: string }> };

const NO_STORE = { "cache-control": "no-store" };

const resolveBodySchema = z
  .object({
    decision: z.enum(["allow", "deny"]),
    version: z.number().int().positive(),
    bindingHash: z.string().regex(APPROVAL_BINDING_HASH_PATTERN),
  })
  .strict();

export async function GET(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const db = getAppDb();
    expireStaleApprovals(db);
    const { id } = await context.params;
    const approval = getApprovalForSession(db, id, auth.sessionId);
    if (!approval) {
      return NextResponse.json(
        {
          error: "Согласование не найдено.",
          code: "APPROVAL_NOT_FOUND",
          requestId: crypto.randomUUID(),
          retryable: false,
        },
        { status: 404, headers: NO_STORE },
      );
    }
    return NextResponse.json({ approval }, { headers: NO_STORE });
  } catch (error) {
    return approvalErrorResponse(error);
  }
}

/**
 * Только решение владельца allow/deny. Создание согласования и его погашение
 * доступны лишь доверенному серверному коду, не браузеру и не модели.
 */
export async function PATCH(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readBoundedJson(request, 4096);
  if (!body.ok) return body.response;
  const parsed = resolveBodySchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Ожидается decision (allow/deny), version и bindingHash.",
        code: "APPROVAL_REQUEST_INVALID",
        requestId: crypto.randomUUID(),
        retryable: false,
      },
      { status: 422, headers: NO_STORE },
    );
  }
  try {
    const db = getAppDb();
    const { id } = await context.params;
    const approval = resolveApproval(db, {
      approvalId: id,
      sessionId: auth.sessionId,
      decision: parsed.data.decision,
      expectedVersion: parsed.data.version,
      expectedBindingHash: parsed.data.bindingHash,
    });
    return NextResponse.json({ approval }, { headers: NO_STORE });
  } catch (error) {
    return approvalErrorResponse(error);
  }
}
