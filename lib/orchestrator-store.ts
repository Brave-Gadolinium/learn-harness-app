import fs from 'node:fs/promises';
import path from 'node:path';
import type { OrchestrationRun } from './orchestrator';

export function journalPathForRun(workspaceRoot: string, runId: string) {
  if (!/^[a-zA-Z0-9_-]{8,120}$/.test(runId)) throw new Error('Некорректный идентификатор запуска');
  return path.join(path.resolve(workspaceRoot), '.orchestrator', 'runs', `${runId}.json`);
}

export async function saveRunJournal(workspaceRoot: string, run: OrchestrationRun) {
  const target = journalPathForRun(workspaceRoot, run.id);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(run, null, 2)}\n`, 'utf8');
  await fs.rename(temporary, target);
  return target;
}

export async function loadRunJournal(workspaceRoot: string, runId: string): Promise<OrchestrationRun | null> {
  try {
    const raw = await fs.readFile(journalPathForRun(workspaceRoot, runId), 'utf8');
    return JSON.parse(raw) as OrchestrationRun;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
