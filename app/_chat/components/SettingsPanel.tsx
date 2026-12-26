import { Settings2 } from 'lucide-react';
import { formatBytes, formatDuration } from '../format';
import type { AuthCapabilities, Model } from '../types';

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
  databaseMode: boolean;
  onDatabaseModeChange: (checked: boolean) => void;
  useMemory: boolean;
  onUseMemoryChange: (checked: boolean) => void;
  useKnowledge: boolean;
  onUseKnowledgeChange: (checked: boolean) => void;
  knowledgeMode: 'lexical' | 'hybrid';
  onKnowledgeModeChange: (mode: 'lexical' | 'hybrid') => void;
  contextScope: 'global' | 'project';
  onContextScopeChange: (scope: 'global' | 'project') => void;
  contextProjectId: string;
  onContextProjectIdChange: (projectId: string) => void;
  capabilities: AuthCapabilities;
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
  databaseMode,
  onDatabaseModeChange,
  useMemory,
  onUseMemoryChange,
  useKnowledge,
  onUseKnowledgeChange,
  knowledgeMode,
  onKnowledgeModeChange,
  contextScope,
  onContextScopeChange,
  contextProjectId,
  onContextProjectIdChange,
  capabilities,
  agentStepCount,
  agentElapsedMs,
  agentStatus,
}: SettingsPanelProps) {
  const contextScopeDisabled = streaming || databaseMode || (!useMemory && !useKnowledge);
  const knowledgeModeDisabled = streaming || databaseMode || agentMode || !useKnowledge;
  const selectedModelInfo = models.find((model) => model.name === selectedModel);
  const modelCapabilities = selectedModelInfo && Array.isArray(selectedModelInfo.capabilities)
    ? selectedModelInfo.capabilities
    : null;
  const lacksCompletion = modelCapabilities !== null && modelCapabilities.length > 0 && !modelCapabilities.includes('completion');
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
          {modelCapabilities !== null ? (
            <span className={`model-capabilities${lacksCompletion ? ' is-warning' : ''}`}>
              {modelCapabilities.length > 0
                ? `Возможности (Ollama /api/show): ${modelCapabilities.join(', ')}.`
                : 'Ollama /api/show не перечислил возможности модели.'}
              {lacksCompletion ? ' Генерация текста (completion) не заявлена — чат с этой моделью будет отклонён.' : ''}
            </span>
          ) : selectedModelInfo?.capabilityError ? (
            <span className="model-capabilities is-warning">
              Возможности модели не определены: {selectedModelInfo.capabilityError}. Чат не блокируется, совместимость не подтверждена.
            </span>
          ) : null}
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
            disabled={streaming || !capabilities.orchestratorExecution}
          />
          <span>
            <b>Оркестратор production-задач</b>
            <small>
              {capabilities.orchestratorExecution
                ? 'Локальный режим: аналитик, архитектор, разработчик, тестировщик, ревьюер и релиз работают по очереди. Команды и запись файлов идут на этом компьютере в разрешённых папках, без отдельного sandbox.'
                : 'Отключён настройкой сервера: AI_ORCHESTRATOR_ENABLED=false.'}
            </small>
          </span>
        </label>
        <label className="agent-toggle">
          <input
            type="checkbox"
            checked={agentMode}
            onChange={(event) => onAgentModeChange(event.target.checked)}
            disabled={streaming || !capabilities.developerMode}
          />
          <span>
            <b>Режим разработчика</b>
            <small>
              {capabilities.developerMode
                ? 'Локальный режим: один агент читает и пишет файлы и запускает разрешённые команды на этом компьютере в разрешённых папках. Отдельный sandbox не используется.'
                : 'Отключён настройкой сервера: AI_DEVELOPER_MODE_ENABLED=false.'}
            </small>
          </span>
        </label>
        <label className="agent-toggle">
          <input
            type="checkbox"
            checked={databaseMode}
            onChange={(event) => onDatabaseModeChange(event.target.checked)}
            disabled={streaming || !capabilities.databaseReadOnly}
          />
          <span>
            <b>База данных (только чтение)</b>
            <small>
              {capabilities.databaseReadOnly
                ? 'Локальный источник из белого списка, запросы только на чтение; удалённые серверы и запись недоступны.'
                : 'Отключено настройкой сервера: AI_DB_LOCAL_READONLY_PREVIEW=false.'}
            </small>
          </span>
        </label>
        <label className="agent-toggle">
          <input
            type="checkbox"
            checked={useMemory}
            onChange={(event) => onUseMemoryChange(event.target.checked)}
            disabled={streaming || databaseMode}
          />
          <span>
            <b>Память в ответах{contextScope === 'project' ? ' (проект + глобальные)' : ' (глобальная)'}</b>
            <small>
              {contextScope === 'project'
                ? 'В обычный чат добавляются активные подтверждённые глобальные факты и факты выбранного проекта. Предложенные, удалённые, просроченные, sensitive-записи и чужие проекты не используются. По умолчанию выключено.'
                : 'В обычный чат добавляются только активные подтверждённые глобальные факты. Предложенные, удалённые, просроченные и sensitive-записи не используются. По умолчанию выключено.'}
            </small>
          </span>
        </label>
        <label className="agent-toggle">
          <input
            type="checkbox"
            checked={useKnowledge}
            onChange={(event) => onUseKnowledgeChange(event.target.checked)}
            disabled={streaming || databaseMode}
          />
          <span>
            <b>Поиск по локальным знаниям</b>
            <small>
              {contextScope === 'project'
                ? 'Поиск по глобальной базе знаний и выбранному проекту: только нечувствительные фрагменты, ссылки [K1] в ответе. Работает только в обычном чате; источник считается недоверенными данными. Режим поиска выбирается ниже; гибридный режим требует локальной модели эмбеддингов. По умолчанию выключено.'
                : 'Поиск по глобальной базе знаний: только нечувствительные фрагменты, ссылки [K1] в ответе. Работает только в обычном чате; источник считается недоверенными данными. Режим поиска выбирается ниже; гибридный режим требует локальной модели эмбеддингов. По умолчанию выключено.'}
            </small>
          </span>
        </label>
        <div className="context-scope" data-has-project={contextScope === 'project' ? 'true' : 'false'}>
          <label>
            Режим поиска знаний в чате
            <select
              value={knowledgeMode}
              onChange={(event) => onKnowledgeModeChange(event.target.value === 'hybrid' ? 'hybrid' : 'lexical')}
              disabled={knowledgeModeDisabled}
            >
              <option value="lexical">Лексический (FTS5)</option>
              <option value="hybrid">Гибридный (FTS5 + локальные эмбеддинги)</option>
            </select>
          </label>
          <label>
            Область памяти и знаний
            <select
              value={contextScope}
              onChange={(event) => onContextScopeChange(event.target.value === 'project' ? 'project' : 'global')}
              disabled={contextScopeDisabled}
            >
              <option value="global">Глобальная</option>
              <option value="project">Проект (+ глобальные)</option>
            </select>
          </label>
          {contextScope === 'project' && (
            <label>
              ID проекта
              <input
                type="text"
                value={contextProjectId}
                onChange={(event) => onContextProjectIdChange(event.target.value)}
                maxLength={200}
                placeholder="например, project-a"
                autoComplete="off"
                spellCheck={false}
                disabled={contextScopeDisabled}
              />
            </label>
          )}
          {useKnowledge && knowledgeMode === 'hybrid' && (
            <small className="context-scope-hint">
              Гибридный режим запрашивает эмбеддинг запроса у локального Ollama (модель из KNOWLEDGE_EMBEDDING_MODEL) и объединяет его с FTS5. Если модель не настроена или сервис недоступен, сообщение не отправляется — тихого перехода на лексический поиск нет.
            </small>
          )}
          <small className="context-scope-hint">
            {!useMemory && !useKnowledge
              ? 'Сначала включите память или поиск по знаниям, затем выберите область.'
              : contextScope === 'project'
                ? 'В контекст попадут только глобальные записи и записи указанного проекта; другие проекты и sensitive-данные не используются.'
                : 'В контекст попадут только глобальные записи; проектные записи недоступны, пока выбрана глобальная область.'}
          </small>
        </div>
        {(agentMode || orchestratorMode || databaseMode) && (
          <div className="agent-runtime">
            <span>{agentStepCount ? `Шагов: ${agentStepCount}` : 'Готов к задаче'}</span>
            <span>Время: {formatDuration(agentElapsedMs)}</span>
          </div>
        )}
        {(agentMode || orchestratorMode || databaseMode) && agentStatus && <div className="agent-status">{agentStatus}</div>}
      </div>
    </section>
  );
}
