import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { OrchestrationRun } from './orchestrator';

export function journalPathForRun(workspaceRoot: string, runId: string) {
  if (!/^[a-zA-Z0-9_-]{8,120}$/.test(runId)) throw new Error('Некорректный идентификатор запуска');
  return path.join(path.resolve(workspaceRoot), '.orchestrator', 'runs', `${runId}.json`);
}

export async function saveRunJournal(workspaceRoot: string, run: OrchestrationRun) {
  const target = journalPathForRun(workspaceRoot, run.id);
  // Снимок делаем сразу, чтобы более поздние изменения run не попали в чужую очередь записи.
  const snapshot = `${JSON.stringify(run, null, 2)}\n`;
  return withJournalLock(target, async () => {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, snapshot, 'utf8');
    await fs.rename(temporary, target);
    return target;
  });
}

const journalQueues = new Map<string, Promise<void>>();

/** Сериализует записи одного и того же журнала внутри процесса. */
export function withJournalLock<T>(target: string, task: () => Promise<T>): Promise<T> {
  const previous = journalQueues.get(target) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const tail = run.then(() => undefined, () => undefined);
  journalQueues.set(target, tail);
  return run.finally(() => {
    if (journalQueues.get(target) === tail) journalQueues.delete(target);
  });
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

/** Все читаемые журналы запусков, от новых к старым. */
export async function listRunJournals(workspaceRoot: string): Promise<OrchestrationRun[]> {
  const directory = path.dirname(journalPathForRun(workspaceRoot, 'placeholder'));
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const runs: OrchestrationRun[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = await fs.readFile(path.join(directory, name), 'utf8');
      const run = JSON.parse(raw) as OrchestrationRun;
      if (run && typeof run.id === 'string' && Array.isArray(run.stages)) runs.push(run);
    } catch {
      // Битый или недописанный журнал не должен ломать список запусков.
    }
  }
  return runs.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}
