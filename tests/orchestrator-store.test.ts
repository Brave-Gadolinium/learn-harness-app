import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInitialRun } from '../lib/orchestrator';
import { journalPathForRun, listRunJournals, loadRunJournal, saveRunJournal } from '../lib/orchestrator-store';

test('журнал запуска всегда остаётся внутри корня рабочей области', () => {
  const root = path.resolve('agent-projects');
  const journal = journalPathForRun(root, 'run-1234');
  assert.equal(journal, path.join(root, '.orchestrator', 'runs', 'run-1234.json'));
  assert.ok(journal.startsWith(root + path.sep));
  assert.throws(() => journalPathForRun(root, '../outside'), /Некорректный идентификатор/);
});

test('параллельные сохранения журнала не повреждают JSON и попадают в список', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lh-journal-'));
  try {
    const run = createInitialRun('Задача', 'qwen3:8b');
    await Promise.all(
      Array.from({ length: 10 }, (_, index) => {
        run.updatedAt = new Date(index * 1000).toISOString();
        return saveRunJournal(root, run);
      }),
    );
    const loaded = await loadRunJournal(root, run.id);
    assert.ok(loaded);
    assert.equal(loaded!.id, run.id);
    const runs = await listRunJournals(root);
    assert.equal(runs.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
