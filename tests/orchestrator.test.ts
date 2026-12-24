import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ORCHESTRATION_STAGES,
  chooseModelForRole,
  createInitialRun,
  parseReviewVerdict,
  pendingStageIndex,
  prepareRunForRetry,
  nextStageAfter,
  type OrchestrationRole,
} from '../lib/orchestrator';
import { bootstrapMessages, extractToolCalls, parseToolArguments, requiredToolsForRole, requiresToolsForRole, stagePrompt, stageSystemPrompt, toolNamesForRole } from '../lib/orchestrator-runtime';

test('план оркестратора содержит последовательные production-этапы', () => {
  assert.deepEqual(
    ORCHESTRATION_STAGES.map((stage) => stage.id),
    ['analyst', 'architect', 'developer', 'tester', 'reviewer', 'release'],
  );
  assert.equal(nextStageAfter('analyst'), 'architect');
  assert.equal(nextStageAfter('release'), null);
});

test('роль выбирает установленную модель с безопасным fallback', () => {
  const installed = ['qwen3:8b', 'qwen2.5-coder:7b'];
  assert.equal(chooseModelForRole('developer', installed), 'qwen3:8b');
  assert.equal(chooseModelForRole('reviewer', installed), 'qwen3:8b');
  assert.equal(chooseModelForRole('release', ['unrelated:1b']), null);
});

test('модель подбирается по точному тегу, а не только по базовому имени', () => {
  assert.equal(chooseModelForRole('developer', ['qwen3:4b', 'qwen2.5-coder:7b']), 'qwen2.5-coder:7b');
  assert.equal(chooseModelForRole('developer', ['qwen3:4b']), null);
});

test('pendingStageIndex возвращает текущий незавершённый этап, включая analyst после остановки', () => {
  const run = createInitialRun('Задача', 'qwen3:8b');
  assert.equal(pendingStageIndex(run), 0);

  run.stages[0].status = 'done';
  run.currentStage = 'architect';
  run.stages[1].status = 'waiting';
  assert.equal(pendingStageIndex(run), 1);

  run.stages[0].status = 'error';
  run.currentStage = 'analyst';
  assert.equal(pendingStageIndex(run), 0);
});

test('parseReviewVerdict распознаёт PASS и FIX_REQUIRED в разных форматах', () => {
  assert.equal(parseReviewVerdict('Итог проверки.\nVERDICT: PASS'), 'pass');
  assert.equal(parseReviewVerdict('**VERDICT: FIX_REQUIRED** — есть замечания'), 'fix_required');
  assert.equal(parseReviewVerdict('VERDICT: FIX REQUIRED'), 'fix_required');
  assert.equal(parseReviewVerdict('VERDICT: FIX_REQUIRED\nпотом VERDICT: PASS'), 'pass');
  assert.equal(parseReviewVerdict('Просто текст без вердикта'), 'unknown');
});

test('новый запуск начинается с analyst и содержит всех участников', () => {
  const run = createInitialRun('Сделай приложение для учёта продаж', 'qwen3:8b');
  assert.equal(run.status, 'running');
  assert.equal(run.currentStage, 'analyst');
  assert.equal(run.stages.length, ORCHESTRATION_STAGES.length);
  assert.ok(run.stages.every((stage) => stage.status === 'queued' || stage.id === 'analyst'));
  assert.ok((['analyst', 'architect', 'developer', 'tester', 'reviewer', 'release'] as OrchestrationRole[]).every((role) => run.stages.some((stage) => stage.role === role)));
});

test('промпт этапа передаёт задачу и предыдущие артефакты, а права инструментов различаются', () => {
  const prompt = stagePrompt('developer', 'Сделай каталог товаров', { analyst: 'Нужен web-интерфейс' });
  assert.match(prompt, /Сделай каталог товаров/);
  assert.match(prompt, /Нужен web-интерфейс/);
  assert.ok(toolNamesForRole('developer').includes('write_file'));
  assert.ok(!toolNamesForRole('reviewer').includes('write_file'));
});

test('рабочие роли получают обязательное требование реального tool-use', () => {
  assert.equal(requiresToolsForRole('developer'), true);
  assert.equal(requiresToolsForRole('analyst'), false);
  assert.match(stageSystemPrompt('tester', ['C:\\work']), /ОБЯЗАТЕЛЬНО/);
  assert.match(stageSystemPrompt('analyst', ['C:\\work']), /только текстовый этап/);
});

test('нормализует JSON tool-call из content, который возвращает Qwen coder', () => {
  const calls = extractToolCalls({ role: 'assistant', content: '{"name":"list_files","arguments":{"path":"."}}' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.function?.name, 'list_files');
});

test('распаковывает вложенный content из structured tool-call Qwen3', () => {
  const args = parseToolArguments({ path: 'README.md', content: { content: '# Проект', type: 'string' } });
  assert.equal(args.content, '# Проект');
});

test('рабочий этап не считается выполненным без своего ключевого инструмента', () => {
  assert.deepEqual(requiredToolsForRole('developer'), ['write_file']);
  assert.deepEqual(requiredToolsForRole('tester'), ['run_command']);
  assert.deepEqual(requiredToolsForRole('reviewer'), ['read_file']);
  assert.deepEqual(requiredToolsForRole('architect'), []);
});

test('bootstrap рабочего этапа короткий и требует конкретный инструмент', () => {
  const messages = bootstrapMessages('developer', 'Создай каталог', ['C:\\work'], 'write_file');
  assert.equal(messages.length, 2);
  assert.match(messages[0].content, /write_file/);
  assert.match(messages[1].content, /непустой файл/);
  assert.match(messages[1].content, /Создай каталог/);
});

test('повтор этапа сбрасывает только выбранный этап и следующие артефакты', () => {
  const run = createInitialRun('Сделай приложение', 'qwen3:8b');
  run.status = 'completed';
  run.stages.forEach((stage) => { stage.status = 'done'; stage.summary = 'готово'; });
  run.artifacts = { analyst: 'a', architect: 'b', developer: 'c', tester: 'd', reviewer: 'e', release: 'f' };
  prepareRunForRetry(run, 'tester');
  assert.equal(run.status, 'running');
  assert.equal(run.currentStage, 'tester');
  assert.equal(run.stages.find((stage) => stage.id === 'architect')?.status, 'done');
  assert.equal(run.stages.find((stage) => stage.id === 'tester')?.status, 'queued');
  assert.equal(run.stages.find((stage) => stage.id === 'release')?.status, 'queued');
  assert.deepEqual(run.artifacts, { analyst: 'a', architect: 'b', developer: 'c' });
});
