export type OrchestrationRole = 'analyst' | 'architect' | 'developer' | 'tester' | 'reviewer' | 'release';
export type OrchestrationStageStatus = 'queued' | 'running' | 'done' | 'error' | 'waiting';

export type OrchestrationStage = {
  id: OrchestrationRole;
  label: string;
  description: string;
  role: OrchestrationRole;
  modelCandidates: string[];
};

export type RunStage = OrchestrationStage & {
  status: OrchestrationStageStatus;
  model: string | null;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  summary?: string;
  error?: string;
};

export type OrchestrationRun = {
  id: string;
  task: string;
  baseModel: string;
  status: 'running' | 'waiting_for_clarification' | 'completed' | 'error' | 'stopped';
  currentStage: OrchestrationRole | null;
  createdAt: string;
  updatedAt: string;
  stages: RunStage[];
  artifacts: Record<string, string>;
  events: OrchestrationEvent[];
};

export type OrchestrationEvent = {
  at: string;
  type: 'status' | 'stage' | 'tool' | 'error';
  stage?: OrchestrationRole;
  message: string;
  model?: string | null;
  details?: Record<string, unknown>;
};

export const ORCHESTRATION_STAGES: OrchestrationStage[] = [
  {
    id: 'analyst',
    label: 'Аналитик',
    description: 'Уточняет цель, ограничения, неизвестные и критерии результата.',
    role: 'analyst',
    modelCandidates: ['qwen3.5:9b', 'qwen3:8b', 'gemma3:4b'],
  },
  {
    id: 'architect',
    label: 'Архитектор',
    description: 'Разбивает задачу на этапы, артефакты и проверяемые критерии.',
    role: 'architect',
    modelCandidates: ['deepseek-r1:8b', 'qwen3.5:9b', 'qwen3:8b'],
  },
  {
    id: 'developer',
    label: 'Разработчик',
    description: 'Создаёт и изменяет проект через разрешённые инструменты.',
    role: 'developer',
    modelCandidates: ['qwen3:8b', 'qwen2.5-coder:7b', 'qwen3.5:9b'],
  },
  {
    id: 'tester',
    label: 'Тестировщик',
    description: 'Проверяет код, запускает тесты, сборку и локальный preview.',
    role: 'tester',
    modelCandidates: ['qwen3:8b', 'qwen2.5-coder:7b', 'gemma4:e4b'],
  },
  {
    id: 'reviewer',
    label: 'Ревьюер',
    description: 'Сверяет результат с требованиями и ищет критичные проблемы.',
    role: 'reviewer',
    modelCandidates: ['deepseek-r1:8b', 'qwen3.5:9b', 'qwen3:8b'],
  },
  {
    id: 'release',
    label: 'Релиз-менеджер',
    description: 'Собирает итог, команды запуска и честный отчёт о проверках.',
    role: 'release',
    modelCandidates: ['qwen3:8b', 'gemma3:4b'],
  },
];

export function chooseModelForRole(role: OrchestrationRole, installedModels: string[]): string | null {
  const stage = ORCHESTRATION_STAGES.find((item) => item.role === role);
  if (!stage) return null;
  return stage.modelCandidates.find((candidate) => installedModels.some((installed) => installed === candidate || installed.split(':')[0] === candidate.split(':')[0])) || null;
}

export function nextStageAfter(stage: OrchestrationRole): OrchestrationRole | null {
  const index = ORCHESTRATION_STAGES.findIndex((item) => item.id === stage);
  return index >= 0 ? ORCHESTRATION_STAGES[index + 1]?.id || null : null;
}

export function createInitialRun(task: string, baseModel: string): OrchestrationRun {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  return {
    id,
    task,
    baseModel,
    status: 'running',
    currentStage: 'analyst',
    createdAt: now,
    updatedAt: now,
    stages: ORCHESTRATION_STAGES.map((stage, index) => ({
      ...stage,
      status: index === 0 ? 'running' : 'queued',
      model: null,
      ...(index === 0 ? { startedAt: now } : {}),
    })),
    artifacts: {},
    events: [{ at: now, type: 'status', stage: 'analyst', message: 'Запуск принят. Аналитик готовит уточняющие вопросы.' }],
  };
}

export function prepareRunForRetry(run: OrchestrationRun, role: OrchestrationRole) {
  const index = run.stages.findIndex((stage) => stage.id === role);
  if (index < 0) throw new Error(`Неизвестный этап: ${role}`);
  for (let stageIndex = index; stageIndex < run.stages.length; stageIndex += 1) {
    const stage = run.stages[stageIndex];
    stage.status = 'queued';
    stage.model = null;
    delete stage.startedAt;
    delete stage.finishedAt;
    delete stage.durationMs;
    delete stage.summary;
    delete stage.error;
    delete run.artifacts[stage.id];
  }
  run.status = 'running';
  run.currentStage = role;
  run.updatedAt = new Date().toISOString();
  return run;
}

export function stageDefinition(role: OrchestrationRole) {
  return ORCHESTRATION_STAGES.find((stage) => stage.id === role)!;
}
