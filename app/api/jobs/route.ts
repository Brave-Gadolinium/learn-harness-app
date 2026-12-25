import { NextResponse } from "next/server";
import { z } from "zod";
import { getAppDb } from "@/lib/app-db";
import { isErrorResponse, requireApiSession } from "@/lib/api-security";
import { JOB_KINDS, createJob, listJobs, type JobKind } from "@/lib/jobs/queue";
import { JOB_STATUSES, type JobStatus } from "@/lib/run-state";
import { parseNonNegativeInt, queueErrorResponse, readBoundedJson } from "@/lib/jobs/http";
import { QUALITY_PROFILE_IDS } from "@/lib/quality/profiles";

const systemHealthcheckJobSchema = z
  .object({
    kind: z.literal("system").default("system"),
    input: z.object({ action: z.literal("healthcheck") }).strict(),
  })
  .strict();

const evaluationJobSchema = z
  .object({
    kind: z.literal("evaluation"),
    input: z
      .object({
        action: z.literal("verify-staging"),
        stagingId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/),
        profileId: z.enum(QUALITY_PROFILE_IDS),
      })
      .strict(),
  })
  .strict();

const approvedToolJobSchema = z
  .object({
    kind: z.literal("agent"),
    input: z
      .object({
        action: z.enum(["workspace.apply", "sandbox.execute"]),
        stagingId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/),
        approvalId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/),
      })
      .strict(),
  })
  .strict();

const prepareApplyJobSchema = z
  .object({
    kind: z.literal("agent"),
    input: z
      .object({
        action: z.literal("workspace.prepare_apply"),
        stagingId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/),
      })
      .strict(),
  })
  .strict();

const createJobSchema = z.union([
  systemHealthcheckJobSchema,
  evaluationJobSchema,
  approvedToolJobSchema,
  prepareApplyJobSchema,
]);

/**
 * Публичный API очереди принимает только зарегистрированные запросы:
 * system.healthcheck, evaluation.verify-staging с серверным allowlist профилей
 * и agent.prepare-apply/execute-approved-tool со ссылками на staging. Команды,
 * cwd, sessionId/runId, аргументы инструментов и имена handler'ов из HTTP
 * не принимаются; sessionId для prepare-apply добавляет сам сервер.
 */
export async function GET(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const url = new URL(request.url);
    const statusParam = url.searchParams.get("status");
    const kindParam = url.searchParams.get("kind");
    const limit = parseNonNegativeInt(url.searchParams.get("limit"), 50);
    if (limit === null || limit < 1 || limit > 200) {
      return NextResponse.json(
        { error: "limit должен быть целым числом от 1 до 200.", code: "JOB_QUERY_INVALID", requestId: crypto.randomUUID(), retryable: false },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }
    if (statusParam !== null && !JOB_STATUSES.includes(statusParam as JobStatus)) {
      return NextResponse.json(
        { error: "Неизвестный статус задания.", code: "JOB_STATUS_INVALID", requestId: crypto.randomUUID(), retryable: false },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }
    if (kindParam !== null && !JOB_KINDS.includes(kindParam as JobKind)) {
      return NextResponse.json(
        { error: "Неизвестный тип задания.", code: "JOB_KIND_INVALID", requestId: crypto.randomUUID(), retryable: false },
        { status: 400, headers: { "cache-control": "no-store" } },
      );
    }
    const jobs = listJobs(getAppDb(), {
      limit,
      ...(statusParam ? { status: statusParam as JobStatus } : {}),
      ...(kindParam ? { kind: kindParam as JobKind } : {}),
    });
    return NextResponse.json({ jobs }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return queueErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const idempotencyKey = request.headers.get("idempotency-key")?.trim() ?? "";
  if (!idempotencyKey || idempotencyKey.length > 200) {
    return NextResponse.json(
      { error: "Требуется заголовок Idempotency-Key длиной до 200 символов.", code: "IDEMPOTENCY_KEY_REQUIRED", requestId: crypto.randomUUID(), retryable: false },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  const body = await readBoundedJson(request);
  if (!body.ok) return body.response;
  const parsed = createJobSchema.safeParse(body.data);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "API очереди принимает только system healthcheck, evaluation verify-staging, agent prepare-apply или execute-approved-tool.",
        code: "JOB_REQUEST_INVALID",
        requestId: crypto.randomUUID(),
        retryable: false,
      },
      { status: 422, headers: { "cache-control": "no-store" } },
    );
  }
  try {
    const jobInput =
      parsed.data.input.action === "workspace.prepare_apply"
        ? {
            action: "workspace.prepare_apply" as const,
            stagingId: parsed.data.input.stagingId,
            sessionId: auth.sessionId,
          }
        : parsed.data.input;
    const created = createJob(getAppDb(), {
      kind: parsed.data.kind,
      input: jobInput,
      idempotencyKey,
      priority: 0,
      maxAttempts: parsed.data.kind === "evaluation" ? 2 : 1,
      // Исполнение одобренного действия не повторяется вслепую: approval
      // одноразовый, а lease-восстановление такого job недопустимо.
      safeToReplay: parsed.data.kind !== "agent",
    });
    return NextResponse.json(
      { job: created.job, created: created.created },
      { status: created.created ? 201 : 200, headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return queueErrorResponse(error);
  }
}
