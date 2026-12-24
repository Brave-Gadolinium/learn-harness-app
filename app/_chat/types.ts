export type Chat = { id: number; title: string; model: string; createdAt: string; updatedAt: string };

export type Message = {
  id: number | string;
  chatId: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  model?: string | null;
  createdAt?: string;
};

export type Model = {
  name: string;
  size: number;
  details?: { parameter_size?: string; quantization_level?: string; family?: string };
};

export type StageStatus = 'queued' | 'running' | 'done' | 'error' | 'waiting';

export type OrchestrationStage = {
  id: string;
  label: string;
  role: string;
  description: string;
  status: StageStatus;
  model?: string | null;
  durationMs?: number;
  output?: string;
};

export type RunStageSummary = {
  id: string;
  label: string;
  description: string;
  status: StageStatus;
  model: string | null;
  durationMs?: number;
  output?: string | null;
  error?: string | null;
};

export type RunSummary = {
  id: string;
  task: string;
  status: string;
  currentStage: string | null;
  createdAt: string;
  updatedAt: string;
  chatId: number | null;
  stages: RunStageSummary[];
};

export type GenerationSettings = { model: string; temperature: number; context: number };
