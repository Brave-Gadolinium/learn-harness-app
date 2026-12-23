import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolveAgentPath, writeAgentFile } from '../lib/agent-security';

test('относительный путь агента разрешается от рабочей области, а не от cwd приложения', async () => {
  const root = path.resolve('..', 'agent-projects');
  const previous = process.env.AGENT_WORKSPACE_ROOTS;
  process.env.AGENT_WORKSPACE_ROOTS = root;
  try {
    assert.equal(await resolveAgentPath('agent-projects/demo/index.js'), path.join(root, 'demo', 'index.js'));
  } finally {
    if (previous === undefined) delete process.env.AGENT_WORKSPACE_ROOTS;
    else process.env.AGENT_WORKSPACE_ROOTS = previous;
  }
});

test('запись не принимает пустой файл как замену каталогу проекта', async () => {
  const root = path.resolve('..', 'agent-projects');
  const previous = process.env.AGENT_WORKSPACE_ROOTS;
  process.env.AGENT_WORKSPACE_ROOTS = root;
  try {
    await assert.rejects(() => writeAgentFile('agent-projects/empty-project', ''), /Содержимое файла не может быть пустым/);
  } finally {
    if (previous === undefined) delete process.env.AGENT_WORKSPACE_ROOTS;
    else process.env.AGENT_WORKSPACE_ROOTS = previous;
  }
});
