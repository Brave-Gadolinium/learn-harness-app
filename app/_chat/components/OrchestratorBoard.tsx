import { AlertTriangle, CheckCircle2, CircleDot, Workflow } from 'lucide-react';
import { formatDuration, runStatusLabel } from '../format';
import type { OrchestrationStage, RunSummary } from '../types';

type OrchestratorBoardProps = {
  stages: OrchestrationStage[];
  currentStage: string;
  runId: string | null;
  streaming: boolean;
  onRetry: (stageId: string) => void;
  runs: RunSummary[];
  runsLoading: boolean;
  onRefreshRuns: () => void;
  onOpenRun: (runId: string) => void;
};

function formatWhen(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('ru-RU');
}

export default function OrchestratorBoard({
  stages,
  currentStage,
  runId,
  streaming,
  onRetry,
  runs,
  runsLoading,
  onRefreshRuns,
  onOpenRun,
}: OrchestratorBoardProps) {
  return (
    <section className="orchestrator-board">
      <div className="orchestrator-board-head">
        <div>
          <span className="eyebrow">PRODUCTION PIPELINE</span>
          <h2>Кто сейчас работает</h2>
        </div>
        <div className="orchestrator-live">
          <CircleDot size={15} />
          {currentStage ? `Этап: ${currentStage}` : 'Готов к запуску'}
        </div>
      </div>
      <div className="orchestrator-stages">
        {stages.map((stage, index) => (
          <div className={`orchestration-stage ${stage.status} ${currentStage === stage.id ? 'current' : ''}`} key={stage.id}>
            <div className="stage-index">
              {stage.status === 'done' ? <CheckCircle2 size={16} /> : stage.status === 'error' ? <AlertTriangle size={16} /> : index + 1}
            </div>
            <div className="stage-body">
              <b>{stage.label}</b>
              <span>{stage.description}</span>
              {stage.model && (
                <small>
                  {stage.model}
                  {stage.durationMs ? ` · ${formatDuration(stage.durationMs)}` : ''}
                </small>
              )}
              {stage.output && (
                <details className="stage-output">
                  <summary>Ответ этапа</summary>
                  <pre>{stage.output}</pre>
                </details>
              )}
              {runId && !streaming && stage.status === 'done' && stage.id !== 'analyst' && (
                <button className="stage-retry-button" onClick={() => onRetry(stage.id)}>
                  Повторить этап
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      <div className="orchestrator-note">
        <Workflow size={15} /> Модели загружаются последовательно. Журнал запуска сохраняется в <code>.orchestrator/runs/</code>.
      </div>
      <div className="run-history">
        <div className="run-history-head">
          <b>Журналы запусков</b>
          <button type="button" className="stage-retry-button" onClick={onRefreshRuns} disabled={runsLoading}>
            {runsLoading ? 'Загрузка…' : 'Обновить список'}
          </button>
        </div>
        {runs.length === 0 ? (
          <span className="run-history-empty">Сохранённых запусков пока нет.</span>
        ) : (
          <ul className="run-history-list">
            {runs.slice(0, 8).map((run) => (
              <li key={run.id} className={run.id === runId ? 'active' : undefined}>
                <div className="run-history-text">
                  <b>{run.task.replace(/\s+/g, ' ').slice(0, 100)}</b>
                  <small>
                    {runStatusLabel(run.status)}
                    {run.currentStage ? ` · ${run.currentStage}` : ''} · {formatWhen(run.updatedAt)}
                  </small>
                </div>
                <button type="button" className="stage-retry-button" onClick={() => onOpenRun(run.id)}>
                  Открыть
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
