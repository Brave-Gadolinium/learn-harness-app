import { getAppDb } from "@/lib/app-db";
import { apiError, isErrorResponse, readCookie, requireApiSession } from "@/lib/api-security";
import { SESSION_COOKIE, validateSessionToken } from "@/lib/auth";
import { getJob, listJobEvents, type JobEvent } from "@/lib/jobs/queue";
import { isTerminalJobStatus } from "@/lib/run-state";
import { parseNonNegativeInt } from "@/lib/jobs/http";

type RouteContext = { params: Promise<{ id: string }> };

const POLL_MS = 250;
const HEARTBEAT_MS = 2000;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function sseJobEvent(event: JobEvent): string {
  return `id: ${event.eventId}\nevent: job\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * SSE только доставляет прогресс. Итог хранится в SQLite и доступен через
 * GET /api/jobs/:id. При отзыве сессии или истечении срока поток закрывается;
 * Last-Event-ID (или ?after=) продолжает последовательность без дублей.
 */
export async function GET(request: Request, context: RouteContext) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const { id } = await context.params;
  const url = new URL(request.url);
  const lastHeader = request.headers.get("last-event-id");
  const afterParam = lastHeader !== null ? lastHeader : url.searchParams.get("after");
  const after = parseNonNegativeInt(afterParam, 0);
  if (after === null) return apiError(400, "JOB_QUERY_INVALID", "Last-Event-ID должен быть неотрицательным целым числом.");
  const db = getAppDb();
  if (!getJob(db, id)) return apiError(404, "JOB_NOT_FOUND", "Задание не найдено.");

  const encoder = new TextEncoder();
  let stopped = false;
  let closed = false;
  const closeSafely = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (closed) return;
    closed = true;
    try {
      controller.close();
    } catch {
      // Клиент уже закрыл поток.
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let cursor = after;
      let lastBeat = 0;
      const enqueue = (text: string) => {
        if (stopped || closed) return false;
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          stopped = true;
          return false;
        }
      };
      enqueue("retry: 2000\n\n");
      try {
        while (!stopped && !request.signal.aborted) {
          const currentDb = getAppDb();
          const token = readCookie(request, SESSION_COOKIE);
          const session = token ? validateSessionToken(currentDb, token) : null;
          if (!session) {
            stopped = true;
            break;
          }
          const events = listJobEvents(currentDb, id, { afterEventId: cursor, limit: 200 });
          for (const event of events) {
            if (!enqueue(sseJobEvent(event))) break;
            cursor = event.eventId;
          }
          if (stopped) break;
          if (events.length === 200) continue;
          const job = getJob(currentDb, id);
          if (!job || isTerminalJobStatus(job.status)) break;
          if (Date.now() - lastBeat >= HEARTBEAT_MS) {
            if (!enqueue(": heartbeat\n\n")) break;
            lastBeat = Date.now();
          }
          await wait(POLL_MS, request.signal);
        }
      } catch {
        // Ошибка закрытого потока или БД не должна ронять HTTP-процесс.
      } finally {
        closeSafely(controller);
      }
    },
    cancel() {
      stopped = true;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
