import type { OrchestrationStage } from './types';

export const DEFAULT_MODEL = 'qwen3:8b';
export const DEFAULT_CONTEXT = 8192;
export const SETTINGS_STORAGE_KEY = 'local-assistant-settings';

export const ORCHESTRATOR_STAGES: OrchestrationStage[] = [
  { id: 'analyst', label: 'Аналитик', role: 'analyst', description: 'Уточняет цель и ограничения.', status: 'queued' },
  { id: 'architect', label: 'Архитектор', role: 'architect', description: 'Создаёт план и критерии готовности.', status: 'queued' },
  { id: 'developer', label: 'Разработчик', role: 'developer', description: 'Пишет код в папке проекта.', status: 'queued' },
  { id: 'tester', label: 'Тестировщик', role: 'tester', description: 'Запускает проверки и preview.', status: 'queued' },
  { id: 'reviewer', label: 'Ревьюер', role: 'reviewer', description: 'Проверяет результат и риски.', status: 'queued' },
  { id: 'release', label: 'Релиз', role: 'release', description: 'Готовит production-отчёт.', status: 'queued' },
];
