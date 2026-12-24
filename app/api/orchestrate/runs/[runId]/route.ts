import { z } from 'zod';
import { allowedRoots } from '@/lib/agent-security';
import { loadRunJournal } from '@/lib/orchestrator-store';

const idSchema = z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/);

export async function GET(_request: Request, context: { params: Promise<{ runId: string }> }) {
  const { runId } = await context.params;
  if (!idSchema.safeParse(runId).success) return Response.json({ error: 'Некорректный id запуска' }, { status: 400 });
  const run = await loadRunJournal(allowedRoots()[0], runId);
  if (!run) return Response.json({ error: 'Запуск не найден' }, { status: 404 });
  return Response.json({ run }, { headers: { 'cache-control': 'no-store' } });
}
