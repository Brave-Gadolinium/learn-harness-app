import { allowedRoots } from '@/lib/agent-security';
import { listRunJournals } from '@/lib/orchestrator-store';
import { isErrorResponse, requireApiSession } from '@/lib/api-security';

export async function GET(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const runs = await listRunJournals(allowedRoots()[0]);
    return Response.json(
      {
        runs: runs.map((run) => ({
          id: run.id,
          task: run.task.slice(0, 500),
          status: run.status,
          currentStage: run.currentStage,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
          chatId: run.chatId ?? null,
          stages: run.stages.map((stage) => ({
            id: stage.id,
            label: stage.label,
            description: stage.description,
            status: stage.status,
            model: stage.model,
            durationMs: stage.durationMs,
            output: stage.summary?.slice(0, 4000) ?? null,
            error: stage.error ?? null,
          })),
        })),
      },
      { headers: { 'cache-control': 'no-store' } },
    );
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : 'Не удалось прочитать журналы запусков' },
      { status: 500 },
    );
  }
}
