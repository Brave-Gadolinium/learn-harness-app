import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialRun, type OrchestrationRun } from '../lib/orchestrator';
import { evaluateOrchestrationCompletion } from '../lib/orchestrator-gate';
import { runStatusLabel } from '../app/_chat/format';

function completedRun(): OrchestrationRun {
  const run = createInitialRun('Сделать приложение', 'qwen3:8b');
  for (const stage of run.stages) {
    stage.status = 'done';
    stage.summary = 'отчёт этапа';
  }
  run.stages.find((stage) => stage.id === 'tester')!.checks = [{ command: 'npm test', exitCode: 0 }];
  run.stages.find((stage) => stage.id === 'reviewer')!.summary = 'Итог.\nVERDICT: PASS';
  run.artifacts.reviewer = 'Итог.\nVERDICT: PASS';
  run.stages.find((stage) => stage.id === 'release')!.summary = 'Релиз готов: npm start';
  run.artifacts.release = 'Релиз готов: npm start';
  run.status = 'completed';
  return run;
}

test('ORC-GATE-01: completed только при всех done-этапах, успешных проверках, PASS и отчёте релиза', () => {
  const run = completedRun();
  assert.deepEqual(evaluateOrchestrationCompletion(run), { status: 'completed', reasons: [], blockingStage: null });
});

test('ORC-GATE-02: отсутствие фактических проверок или провал/таймаут не дают completed', () => {
  const empty = completedRun();
  delete empty.stages.find((stage) => stage.id === 'tester')!.checks;
  const emptyDecision = evaluateOrchestrationCompletion(empty);
  assert.equal(emptyDecision.status, 'blocked');
  assert.equal(emptyDecision.blockingStage, 'tester');
  assert.match(emptyDecision.reasons.join(' '), /ни одной фактической проверки/);

  const failed = completedRun();
  failed.stages.find((stage) => stage.id === 'tester')!.checks = [
    { command: 'npm test', exitCode: 1 },
    { command: 'npm run build', exitCode: null, timedOut: true },
    { command: 'npm run lint', exitCode: null },
  ];
  const failedDecision = evaluateOrchestrationCompletion(failed);
  assert.equal(failedDecision.status, 'blocked');
  assert.equal(failedDecision.blockingStage, 'tester');
  const reasons = failedDecision.reasons.join(' ');
  assert.match(reasons, /npm test.*кодом 1/);
  assert.match(reasons, /npm run build.*лимит времени/);
  assert.match(reasons, /npm run lint.*кодом null/);
});

test('ORC-GATE-03: FIX_REQUIRED и неизвестный/пустой вердикт ревьюера блокируют завершение', () => {
  const fix = completedRun();
  fix.stages.find((stage) => stage.id === 'reviewer')!.summary = 'Замечания.\nVERDICT: FIX_REQUIRED';
  const fixDecision = evaluateOrchestrationCompletion(fix);
  assert.equal(fixDecision.status, 'blocked');
  assert.equal(fixDecision.blockingStage, 'reviewer');
  assert.match(fixDecision.reasons.join(' '), /FIX_REQUIRED/);

  for (const summary of ['Проверено, замечаний нет', '']) {
    const unknown = completedRun();
    unknown.stages.find((stage) => stage.id === 'reviewer')!.summary = summary;
    unknown.artifacts.reviewer = summary;
    const decision = evaluateOrchestrationCompletion(unknown);
    assert.equal(decision.status, 'blocked');
    assert.equal(decision.blockingStage, 'reviewer');
    assert.match(decision.reasons.join(' '), /не подтвердил PASS/);
  }
});

test('ORC-GATE-04: незавершённый или отсутствующий этап блокирует, даже если остальные done', () => {
  const queued = completedRun();
  const release = queued.stages.find((stage) => stage.id === 'release')!;
  release.status = 'queued';
  release.summary = '';
  const decision = evaluateOrchestrationCompletion(queued);
  assert.equal(decision.status, 'blocked');
  assert.equal(decision.blockingStage, 'release');
  assert.match(decision.reasons.join(' '), /не завершён/);

  const missing = completedRun();
  missing.stages = missing.stages.filter((stage) => stage.id !== 'architect');
  const missingDecision = evaluateOrchestrationCompletion(missing);
  assert.equal(missingDecision.status, 'blocked');
  assert.equal(missingDecision.blockingStage, 'architect');
  assert.match(missingDecision.reasons.join(' '), /Отсутствует этап/);
});

test('ORC-GATE-05: пустой итоговый отчёт релиза блокирует, а статус blocked имеет подпись', () => {
  const run = completedRun();
  run.stages.find((stage) => stage.id === 'release')!.summary = '   ';
  const decision = evaluateOrchestrationCompletion(run);
  assert.equal(decision.status, 'blocked');
  assert.equal(decision.blockingStage, 'release');
  assert.match(decision.reasons.join(' '), /не сформировал итоговый отчёт/);
  assert.equal(runStatusLabel('blocked'), 'заблокирован проверками');
});
