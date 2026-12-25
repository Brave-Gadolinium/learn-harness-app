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

export type OllamaModelWithCapabilities = OllamaModel & {
  /** Массив из Ollama /api/show; null — возможности не определены (старый Ollama или ошибка probe). */
  capabilities: string[] | null;
  capabilityError?: string;
};

export const ollamaBaseUrl = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
export const configuredModel = process.env.OLLAMA_MODEL || 'qwen3:8b';

export async function listOllamaModels(signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<OllamaModel[]> {
  const response = await fetchImpl(`${ollamaBaseUrl}/api/tags`, {
    signal: signal ?? AbortSignal.timeout(2500),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`Ollama вернул HTTP ${response.status}`);
  const data = await response.json() as { models?: OllamaModel[] };
  return Array.isArray(data.models) ? data.models : [];
}

export async function assertInstalledModel(model: string, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<OllamaModel> {
  const models = await listOllamaModels(signal, fetchImpl);
  const found = models.find((item) => item.name === model || item.name.split(':')[0] === model);
  if (!found) throw new Error(`Модель «${model}» не установлена в локальном Ollama`);
  return found;
}

/**
 * Читает возможности модели из локального Ollama POST /api/show.
 * Возвращает null, если Ollama не прислал массив capabilities (старая версия):
 * по имени модели возможности не угадываются.
 */
export async function showOllamaModel(
  model: string,
  options: { signal?: AbortSignal; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<string[] | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${ollamaBaseUrl}/api/show`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model }),
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 2500),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`Ollama /api/show вернул HTTP ${response.status}`);
  const data = await response.json() as { capabilities?: unknown };
  if (!Array.isArray(data.capabilities)) return null;
  const result: string[] = [];
  for (const item of data.capabilities) {
    if (typeof item !== 'string') continue;
    const value = item.trim();
    if (!value || value.length > 64 || result.includes(value)) continue;
    result.push(value);
  }
  return result;
}

/**
 * Дополняет /api/tags возможностями каждой модели (параллельно, не более 4 probe).
 * Ошибка /api/show для одной модели не скрывает остальные и не блокирует список:
 * для неё capabilities=null и capabilityError с текстом ошибки.
 */
export async function listOllamaModelsWithCapabilities(
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<OllamaModelWithCapabilities[]> {
  const models = await listOllamaModels(signal, fetchImpl);
  const result: OllamaModelWithCapabilities[] = new Array(models.length);
  let nextIndex = 0;
  async function probeWorker() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= models.length) return;
      const model = models[index];
      try {
        const capabilities = await showOllamaModel(model.name, { signal, fetchImpl });
        result[index] = { ...model, capabilities };
      } catch (error) {
        result[index] = {
          ...model,
          capabilities: null,
          capabilityError: error instanceof Error ? error.message : 'Возможности модели не определены',
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, models.length) }, () => probeWorker()));
  return result;
}

/**
 * Проверка для обычного чата: установленная модель должна поддерживать генерацию
 * текста. Если /api/show недоступен (старый Ollama или сетевой сбой), считаем
 * возможности неизвестными и не блокируем чат: это совместимость, а не догадка.
 * Если Ollama явно сообщил список без capability "completion" — модель отклоняется.
 */
export async function assertCompletionModel(
  model: string,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<OllamaModel> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const found = await assertInstalledModel(model, options.signal, fetchImpl);
  let capabilities: string[] | null;
  try {
    capabilities = await showOllamaModel(found.name, { signal: options.signal, fetchImpl });
  } catch {
    return found;
  }
  if (capabilities !== null && capabilities.length > 0 && !capabilities.includes('completion')) {
    throw new Error(`Модель «${model}» не поддерживает генерацию текста (Ollama capabilities: ${capabilities.join(', ')})`);
  }
  return found;
}
