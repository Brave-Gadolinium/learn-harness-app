import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { isErrorResponse, requireApiSession } from "@/lib/api-security";
import {
  APPROVAL_STATUSES,
  expireStaleApprovals,
  listApprovals,
  type ApprovalStatus,
} from "@/lib/approvals";
import { approvalErrorResponse } from "@/lib/approvals-http";
import { parseNonNegativeInt } from "@/lib/jobs/http";

const NO_STORE = { "cache-control": "no-store" };

export async function GET(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const url = new URL(request.url);
    const rawStatus = url.searchParams.get("status");
    let status: ApprovalStatus | "all" | undefined;
    if (rawStatus && rawStatus !== "all") {
      if (!APPROVAL_STATUSES.includes(rawStatus as ApprovalStatus)) {
        return NextResponse.json(
          {
            error: "Неизвестный статус согласования.",
            code: "APPROVAL_QUERY_INVALID",
            requestId: crypto.randomUUID(),
            retryable: false,
          },
          { status: 400, headers: NO_STORE },
        );
      }
      status = rawStatus as ApprovalStatus;
    }
    const limit = parseNonNegativeInt(url.searchParams.get("limit"), 50);
    if (limit === null || limit < 1 || limit > 200) {
      return NextResponse.json(
        {
          error: "limit должен быть целым числом от 1 до 200.",
          code: "APPROVAL_QUERY_INVALID",
          requestId: crypto.randomUUID(),
          retryable: false,
        },
        { status: 400, headers: NO_STORE },
      );
    }
    const runIdRaw = url.searchParams.get("runId");
    const runId = runIdRaw ? runIdRaw.trim() : undefined;
    if (runId !== undefined && (!runId || runId.length > 120)) {
      return NextResponse.json(
        {
          error: "runId должен быть непустой строкой до 120 символов.",
          code: "APPROVAL_QUERY_INVALID",
          requestId: crypto.randomUUID(),
          retryable: false,
        },
        { status: 400, headers: NO_STORE },
      );
    }
    const db = getAppDb();
    expireStaleApprovals(db);
    const approvals = listApprovals(db, {
      sessionId: auth.sessionId,
      runId,
      status,
      limit,
    });
    return NextResponse.json({ approvals }, { headers: NO_STORE });
  } catch (error) {
    return approvalErrorResponse(error);
  }
}
