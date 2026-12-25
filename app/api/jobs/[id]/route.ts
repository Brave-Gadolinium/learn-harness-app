import { NextResponse } from "next/server";
import { z } from "zod";
import { getAppDb } from "@/lib/app-db";
import { isErrorResponse, requireApiSession } from "@/lib/api-security";
import { getJob, listJobEvents, requestCancel, retryFromBlocked } from "@/lib/jobs/queue";
import { parseNonNegativeInt, queueErrorResponse, readBoundedJson } from "@/lib/jobs/http";

type RouteContext = { params: Promise<{ id: string }> };

const patchJobSchema = z
  .object({
    action: z.enum(["cancel", "retry"]),
    maxAttempts: z.number().int().min(1).max(20).optional(),
  })
  .strict()
  .refine((value) => value.action === "retry" || value.maxAttempts === undefined, {
    message: "maxAttempts допустим только для retry.",
  });

export async function GET(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const { id } = await context.params;
    const url = new URL(request.url);
    const after = parseNonNegativeInt(url.searchParams.get("after"), 0);
    const limit = parseNonNegativeInt(url.searchParams.get("limit"), 100);
    if (after === null || limit === null || limit < 1 || limit > 500) {
      return NextResponse.json(
        { error: "after/limit должны быть корректными неотрицательными числами.", code: "JOB_QUERY_INVALID", requestId: crypto.randomUUID(), retryable: false },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }
    const db = getAppDb();
    const job = getJob(db, id);
    if (!job) return NextResponse.json(
      { error: "Задание не найдено.", code: "JOB_NOT_FOUND", requestId: crypto.randomUUID(), retryable: false },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
    const events = listJobEvents(db, id, { afterEventId: after, limit });
    return NextResponse.json({ job, events }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return queueErrorResponse(error);
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readBoundedJson(request);
  if (!body.ok) return body.response;
  const parsed = patchJobSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Допустимы действия cancel и retry (maxAttempts 1..20 только для retry).", code: "JOB_ACTION_INVALID", requestId: crypto.randomUUID(), retryable: false },
      { status: 422, headers: { "cache-control": "no-store" } },
    );
  }
  try {
    const { id } = await context.params;
    const db = getAppDb();
    if (parsed.data.action === "cancel") {
      const result = requestCancel(db, id, { actor: `session:${auth.sessionId}` });
      return NextResponse.json(result, { headers: { "cache-control": "no-store" } });
    }
    const job = retryFromBlocked(db, id, parsed.data.maxAttempts ? { maxAttempts: parsed.data.maxAttempts } : {});
    return NextResponse.json({ job }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return queueErrorResponse(error);
  }
}
