import type { OrchestrationRole } from './orchestrator';
import { clipText } from './context-budget';

export type OllamaMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: OllamaToolCall[];
};

export type OllamaToolCall = {
  function?: { name?: string; arguments?: Record<string, unknown> | string };
};

export type OllamaResponse = {
  message?: OllamaMessage;
  done?: boolean;
  error?: string;
};

export type OrchestrationTool = {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};

export const orchestrationTools: OrchestrationTool[] = [
  { type: 'function', function: { name: 'list_files', description: 'Показать дерево файлов в разрешённой рабочей папке перед изменениями.', parameters: { type: 'object', properties: { path: { type: 'string' }, depth: { type: 'integer', minimum: 0, maximum: 4 } }, required: ['path'] } } },
  { type: 'function', function: { name: 'read_file', description: 'Прочитать текстовый файл из разрешённой рабочей папки.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'write_file', description: 'Создать или изменить текстовый файл только в разрешённой рабочей папке проекта.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'run_command', description: 'Запустить разрешённую команду проверки или сборки в разрешённой рабочей папке. Длительные dev-серверы запускаются фоном.', parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1000, maximum: 900000 } }, required: ['command', 'cwd'] } } },
];

const roleTools: Record<OrchestrationRole, string[]> = {
  analyst: [],
  architect: [],
  developer: ['list_files', 'read_file', 'write_file', 'run_command'],
  tester: ['list_files', 'read_file', 'run_command'],
  reviewer: ['list_files', 'read_file', 'run_command'],
  release: [],
};

const roleInstructions: Record<OrchestrationRole, string> = {
  analyst: 'Проанализируй запрос и сначала сформулируй конкретные уточняющие вопросы. Отдельно укажи, какие ответы критичны для начала реализации. Файлы пока не изменяй.',
  architect: 'Составь реалистичный технический план: стек, структуру проекта, этапы, критерии готовности, проверки и риски. Не изменяй файлы.',
  developer: 'Реализуй план в проекте. Сначала осмотри файлы, затем вноси минимальные связанные изменения, запускай проверки и исправляй найденные ошибки. Не изменяй файлы ассистента, секреты или .git.',
  tester: 'Проведи проверки фактического проекта: найди команды lint/test/build, запусти доступные проверки и локальный preview. Не изменяй исходники; зафиксируй точные результаты и ошибки.',
  reviewer: 'Сверь реализацию с задачей, планом и результатами тестов. Ищи функциональные, архитектурные и security-проблемы. Не изменяй исходники; в конце напиши VERDICT: PASS или VERDICT: FIX_REQUIRED и список причин.',
  release: 'Подготовь итоговый production-отчёт: что сделано, какие файлы/команды использованы, как запустить, что проверено, что осталось непроверенным и какие ограничения есть.',
};

export function requiresToolsForRole(role: OrchestrationRole) {
  return role === 'developer' || role === 'tester' || role === 'reviewer';
}

export function requiredToolsForRole(role: OrchestrationRole) {
  if (role === 'developer') return ['write_file'];
  if (role === 'tester') return ['run_command'];
  if (role === 'reviewer') return ['read_file'];
  return [];
}

export function stageSystemPrompt(role: OrchestrationRole, roots: string[]) {
  const required = requiredToolsForRole(role);
  const toolRule = requiresToolsForRole(role)
    ? `ОБЯЗАТЕЛЬНО используй доступные инструменты: сначала осмотри реальную папку проекта, а затем выполни необходимые действия. Для завершения этого этапа обязательно вызови: ${required.join(', ')}. Текстовое описание без вызова обязательного инструмента не считается выполнением этапа.`
    : 'Это только текстовый этап: инструменты не требуются.';
  return `Ты часть локального оркестратора. Работаешь только в разрешённых папках: ${roots.join('; ')}. Не используй сеть, секреты, .env, .git, node_modules или .next. Если вызываешь инструмент, дождись его результата. Не утверждай о проверках без фактического запуска. ${toolRule}`;
}

export function bootstrapMessages(role: OrchestrationRole, task: string, roots: string[], tool: string): OllamaMessage[] {
  const action = tool === 'write_file'
    ? `Создай первый непустой файл проекта README.md внутри целевой папки из задачи. Путь должен указывать именно на файл, не на каталог, а content должен содержать реальный текст.`
    : `Сделай обязательный стартовый вызов ${tool}`;
  return [
    { role: 'system', content: `${stageSystemPrompt(role, roots)} Верни сейчас только JSON-вызов инструмента ${tool}, без markdown и объяснений.` },
    { role: 'user', content: `${action} Задача: ${task.slice(0, 12000)}` },
  ];
}

export function toolNamesForRole(role: OrchestrationRole) {
  return roleTools[role];
}

export function toolsForRole(role: OrchestrationRole) {
  const allowed = new Set(roleTools[role]);
  return orchestrationTools.filter((tool) => allowed.has(tool.function.name));
}

export function stagePrompt(role: OrchestrationRole, task: string, artifacts: Record<string, string>, maxChars = 14_000) {
  const previous = Object.entries(artifacts)
    .map(([name, value]) => `\n--- ${name} ---\n${clipText(value, 12_000)}`)
    .join('');
  const prompt = `Ты отвечаешь за этап «${role}» в локальном production-оркестраторе.\n\nЗАДАЧА ПОЛЬЗОВАТЕЛЯ:\n${task}\n\nПРЕДЫДУЩИЕ АРТЕФАКТЫ:${previous || '\nнет'}\n\n${roleInstructions[role]}\nПиши по-русски, не утверждай о выполнении того, чего не проверял. Ключевые решения и результаты оформляй структурированно.`;
  return clipText(prompt, maxChars);
}

export function parseToolArguments(value: Record<string, unknown> | string | undefined) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value) as Record<string, unknown>; } catch { return {}; }
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (item && typeof item === 'object' && 'content' in item && typeof (item as { content?: unknown }).content === 'string') {
      return [key, (item as { content: string }).content];
    }
    return [key, item];
  }));
}

export function extractToolCalls(message: OllamaMessage) {
  if (message.tool_calls?.length) return message.tool_calls;
  const content = message.content.trim();
  if (!content) return [];
  const candidates = [content, content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''), content.match(/\{[\s\S]*\}/)?.[0] || ''];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as { name?: unknown; arguments?: unknown; tool_calls?: unknown };
      if (typeof parsed.name === 'string') return [{ function: { name: parsed.name, arguments: (parsed.arguments || {}) as Record<string, unknown> } }];
      if (Array.isArray(parsed.tool_calls)) return parsed.tool_calls as OllamaToolCall[];
    } catch { /* Обычный текстовый ответ не является вызовом инструмента. */ }
  }
  return [];
}

export async function callOllamaOnce(
  baseUrl: string,
  messages: OllamaMessage[],
  model: string,
  temperature: number,
  context: number,
  signal: AbortSignal,
  tools?: OrchestrationTool[],
  forceTool?: string,
) {
  const timeoutMs = Number(process.env.OLLAMA_REQUEST_TIMEOUT_MS) || 10 * 60_000;
  const attempts = Math.max(1, Math.min(5, Number(process.env.OLLAMA_REQUEST_ATTEMPTS) || 2));
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal.aborted) throw new Error('Выполнение остановлено пользователем');
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    let retryable = false;
    try {
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages,
          stream: false,
          think: false,
          ...(tools?.length ? { tools } : {}),
          ...(forceTool ? { tool_choice: { type: 'function', function: { name: forceTool } } } : {}),
          options: { temperature, num_ctx: context },
          keep_alive: '10m',
        }),
        signal: combined,
      });
      const data = await response.json().catch(() => ({})) as OllamaResponse;
      if (!response.ok) {
        retryable = response.status >= 500 || response.status === 429;
        throw new Error(`Ollama вернул HTTP ${response.status}${data.error ? `: ${data.error}` : ''}`);
      }
      if (data.error) { retryable = true; throw new Error(data.error); }
      return data.message || { role: 'assistant' as const, content: '' };
    } catch (error) {
      lastError = error;
      const timedOut = timeout.aborted && !signal.aborted;
      if (timedOut) retryable = true;
      if (!retryable && error instanceof TypeError) retryable = true;
      if (signal.aborted || !retryable || attempt >= attempts) {
        if (timedOut) throw new Error(`Ollama не ответил за ${Math.round(timeoutMs / 1000)} с (таймаут запроса)`);
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
  throw lastError;
}
