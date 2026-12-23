export type OllamaModel = {
  name: string;
  size: number;
  modified_at?: string;
  details?: {
    parameter_size?: string;
    quantization_level?: string;
    family?: string;
  };
};

export const ollamaBaseUrl = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
export const configuredModel = process.env.OLLAMA_MODEL || 'qwen3:8b';

export async function listOllamaModels(signal?: AbortSignal): Promise<OllamaModel[]> {
  const response = await fetch(`${ollamaBaseUrl}/api/tags`, {
    signal: signal ?? AbortSignal.timeout(2500),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`Ollama вернул HTTP ${response.status}`);
  const data = await response.json() as { models?: OllamaModel[] };
  return Array.isArray(data.models) ? data.models : [];
}

export async function assertInstalledModel(model: string): Promise<OllamaModel> {
  const models = await listOllamaModels();
  const found = models.find((item) => item.name === model || item.name.split(':')[0] === model);
  if (!found) throw new Error(`Модель «${model}» не установлена в локальном Ollama`);
  return found;
}
