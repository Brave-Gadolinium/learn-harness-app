import { Settings2 } from 'lucide-react';
import { formatBytes, formatDuration } from '../format';
import type { Model } from '../types';

type SettingsPanelProps = {
  models: Model[];
  selectedModel: string;
  onModelChange: (model: string) => void;
  temperature: number;
  onTemperatureChange: (temperature: number) => void;
  context: number;
  onContextChange: (context: number) => void;
  streaming: boolean;
  orchestratorMode: boolean;
  onOrchestratorModeChange: (checked: boolean) => void;
  agentMode: boolean;
  onAgentModeChange: (checked: boolean) => void;
  agentToken: string;
  onAgentTokenChange: (token: string) => void;
  agentStepCount: number;
  agentElapsedMs: number;
  agentStatus: string;
};

export default function SettingsPanel({
  models,
  selectedModel,
  onModelChange,
  temperature,
  onTemperatureChange,
  context,
  onContextChange,
  streaming,
  orchestratorMode,
  onOrchestratorModeChange,
  agentMode,
  onAgentModeChange,
  agentToken,
  onAgentTokenChange,
  agentStepCount,
  agentElapsedMs,
  agentStatus,
}: SettingsPanelProps) {
  return (
    <section className="settings-card">
      <div className="settings-title">
        <Settings2 size={17} />
        <b>Настройки генерации</b>
        <span>хранятся только в этом браузере</span>
      </div>
      <div className="settings-grid">
        <label>
          Модель
          <select value={selectedModel} onChange={(event) => onModelChange(event.target.value)} disabled={streaming}>
            {models.length ? (
              models.map((model) => (
                <option value={model.name} key={model.name}>
                  {model.name} {model.details?.quantization_level ? `· ${model.details.quantization_level}` : ''}{' '}
                  {model.size ? `· ${formatBytes(model.size)}` : ''}
                </option>
              ))
            ) : (
              <option value={selectedModel}>{selectedModel} (не установлена)</option>
            )}
          </select>
        </label>
        <label>
          Температура <output>{temperature.toFixed(1)}</output>
          <input
            type="range"
            min="0"
            max="2"
            step="0.1"
            value={temperature}
            onChange={(event) => onTemperatureChange(Number(event.target.value))}
          />
        </label>
        <label>
          Макс. контекст <output>{context.toLocaleString('ru-RU')}</output>
          <input
            type="range"
            min="2048"
            max="32768"
            step="1024"
            value={context}
            onChange={(event) => onContextChange(Number(event.target.value))}
          />
        </label>
      </div>
      <div className="agent-panel">
        <label className="agent-toggle">
          <input
            type="checkbox"
            checked={orchestratorMode}
            onChange={(event) => onOrchestratorModeChange(event.target.checked)}
            disabled={streaming}
          />
          <span>
            <b>Оркестратор production-задач</b>
            <small>Аналитик, архитектор, разработчик, тестировщик, ревьюер и релиз работают по очереди.</small>
          </span>
        </label>
        <label className="agent-toggle">
          <input
            type="checkbox"
            checked={agentMode}
            onChange={(event) => onAgentModeChange(event.target.checked)}
            disabled={streaming}
          />
          <span>
            <b>Режим разработчика</b>
            <small>Один агент работает с файлами и терминалом до завершения задачи.</small>
          </span>
        </label>
        {(agentMode || orchestratorMode) && (
          <label className="agent-token-field">
            LOCAL_AGENT_TOKEN
            <input
              type="password"
              value={agentToken}
              onChange={(event) => onAgentTokenChange(event.target.value)}
              placeholder="Введите токен из .env.local"
              autoComplete="off"
              disabled={streaming}
            />
          </label>
        )}
        {(agentMode || orchestratorMode) && (
          <div className="agent-runtime">
            <span>{agentStepCount ? `Шагов: ${agentStepCount}` : 'Готов к задаче'}</span>
            <span>Время: {formatDuration(agentElapsedMs)}</span>
          </div>
        )}
        {(agentMode || orchestratorMode) && agentStatus && <div className="agent-status">{agentStatus}</div>}
      </div>
    </section>
  );
}
