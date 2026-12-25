/**
 * ORC-03/ORC-04: строгий детерминированный gate завершения legacy-оркестратора.
 *
 * Свободный текст модели, статус этапа или наличие финального ответа сами по
 * себе не делают запуск завершённым. Для `completed` нужны:
 *  - все этапы плана в статусе `done`;
 *  - у тестировщика хотя бы одна фактическая проверка и все проверки успешны
 *    (exitCode === 0, без таймаута);
 *  - у ревьюера явный последний `VERDICT: PASS`;
 *  - у релиз-менеджера непустой итоговый отчёт.
 *
 * Оркестратор выполнения при этом остаётся отключённым feature-flag до
 * появления изолированного runtime и утверждённого профиля проверок.
 */
import {
  ORCHESTRATION_STAGES,
  parseReviewVerdict,
  type OrchestrationRole,
  type OrchestrationRun,
} from './orchestrator';

export type OrchestrationGateDecision = {
  status: 'completed' | 'blocked';
  reasons: string[];
  blockingStage: OrchestrationRole | null;
};

export type OrchestrationCompletionInput = Pick<OrchestrationRun, 'stages' | 'artifacts'>;

/**
 * Возвращает `completed` только при полном наборе подтверждённых фактов.
 * Иначе — `blocked` с причинами и этапом, который нужно повторить/исправить.
 */
export function evaluateOrchestrationCompletion(
  run: OrchestrationCompletionInput,
): OrchestrationGateDecision {
  const reasons: string[] = [];
  let blockingStage: OrchestrationRole | null = null;
  const block = (stage: OrchestrationRole, reason: string) => {
    if (!blockingStage) blockingStage = stage;
    reasons.push(reason);
  };

  for (const required of ORCHESTRATION_STAGES) {
    const stage = run.stages.find((item) => item.id === required.id);
    if (!stage) {
      block(required.id, `Отсутствует этап «${required.label}».`);
      continue;
    }
    if (stage.status !== 'done') {
      block(required.id, `Этап «${required.label}» не завершён (статус ${stage.status}).`);
    }
  }

  const tester = run.stages.find((stage) => stage.id === 'tester');
  if (tester && tester.status === 'done') {
    const checks = Array.isArray(tester.checks) ? tester.checks : [];
    if (checks.length === 0) {
      block('tester', 'Тестировщик не подтвердил ни одной фактической проверки.');
    }
    for (const check of checks) {
      const command = check.command.trim() || 'без команды';
      if (check.timedOut) {
        block('tester', `Проверка «${command}» превысила лимит времени.`);
      } else if (check.exitCode !== 0) {
        block('tester', `Проверка «${command}» завершилась с кодом ${check.exitCode ?? 'null'}.`);
      }
    }
  }

  const reviewer = run.stages.find((stage) => stage.id === 'reviewer');
  if (reviewer && reviewer.status === 'done') {
    const rawVerdictText = (reviewer.summary ?? '').trim() || (run.artifacts.reviewer ?? '').trim();
    const verdict = parseReviewVerdict(rawVerdictText);
    if (verdict === 'fix_required') {
      block('reviewer', 'Ревьюер вернул VERDICT: FIX_REQUIRED.');
    } else if (verdict !== 'pass') {
      block('reviewer', 'Ревьюер не подтвердил PASS (вердикт отсутствует или неизвестен).');
    }
  }

  const release = run.stages.find((stage) => stage.id === 'release');
  if (release && release.status === 'done' && !(release.summary ?? '').trim()) {
    block('release', 'Релиз-менеджер не сформировал итоговый отчёт.');
  }

  if (reasons.length > 0) {
    return { status: 'blocked', reasons, blockingStage };
  }
  return { status: 'completed', reasons: [], blockingStage: null };
}
