import { allowedRoots } from '@/lib/agent-security';
import { listRunJournals } from '@/lib/orchestrator-store';

export async function GET() {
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
