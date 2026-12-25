import { z } from 'zod';
import { allowedRoots } from '@/lib/agent-security';
import { loadRunJournal } from '@/lib/orchestrator-store';
import { isErrorResponse, requireApiSession } from '@/lib/api-security';

const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/);

export async function GET(request: Request, context: { params: Promise<{ runId: string }> }) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const { runId } = await context.params;
  if (!idSchema.safeParse(runId).success) return Response.json({ error: 'Некорректный id запуска' }, { status: 400 });
  const run = await loadRunJournal(allowedRoots()[0], runId);
  if (!run) return Response.json({ error: 'Запуск не найден' }, { status: 404 });
  return Response.json({ run }, { headers: { 'cache-control': 'no-store' } });
}
