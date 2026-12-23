import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { journalPathForRun } from '../lib/orchestrator-store';

test('журнал запуска всегда остаётся внутри корня рабочей области', () => {
  const root = path.resolve('agent-projects');
  const journal = journalPathForRun(root, 'run-1234');
  assert.equal(journal, path.join(root, '.orchestrator', 'runs', 'run-1234.json'));
  assert.ok(journal.startsWith(root + path.sep));
  assert.throws(() => journalPathForRun(root, '../outside'), /Некорректный идентификатор/);
});
