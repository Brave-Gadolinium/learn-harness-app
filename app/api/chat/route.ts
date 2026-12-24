import { z } from 'zod';
import { addMessage, createChat, getChat, listMessages, renameFromFirstPrompt, updateChat } from '@/lib/chat-db';
import { allowedRoots, listAgentFiles, readAgentFile, runAgentCommand, verifyAgentToken, writeAgentFile } from '@/lib/agent-security';
import { assertInstalledModel, configuredModel, ollamaBaseUrl } from '@/lib/ollama';
import { clipText, fitMessages, promptTokenBudget, TOOL_RESULT_LIMIT } from '@/lib/context-budget';
import { callOllamaOnce, type OrchestrationTool } from '@/lib/orchestrator-runtime';

const inputSchema = z.object({
  chatId: z.number().int().positive().nullable().optional(),
  content: z.string().trim().min(1, 'Введите сообщение').max(20000),
  model: z.string().trim().min(1).max(120).default(configuredModel),
  temperature: z.number().min(0).max(2).default(0.7),
  context: z.number().int().min(1024).max(32768).default(8192),
  agentMode: z.boolean().default(false),
  agentToken: z.string().max(200).optional(),
});

type OllamaMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; tool_calls?: OllamaToolCall[] };
type OllamaToolCall = { function?: { name?: string; arguments?: Record<string, unknown> | string } };
type OllamaResponse = { message?: OllamaMessage; done?: boolean; error?: string };

const encoder = new TextEncoder();
const sse = (event: string, payload: unknown) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
const maxAgentSteps = Math.max(1, Number(process.env.AGENT_MAX_STEPS) || 60);
const streamIdleTimeoutMs = Math.max(15_000, Number(process.env.OLLAMA_STREAM_IDLE_TIMEOUT_MS) || 180_000);

const agentTools: OrchestrationTool[] = [
  { type: 'function', function: { name: 'list_files', description: 'Показать дерево файлов в разрешённой рабочей папке перед изменениями.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'Абсолютный путь или путь относительно рабочей папки.' }, depth: { type: 'integer', minimum: 0, maximum: 4 } }, required: ['path'] } } },
  { type: 'function', function: { name: 'read_file', description: 'Прочитать текстовый файл из разрешённой рабочей папки.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'write_file', description: 'Создать или перезаписать текстовый файл в разрешённой рабочей папке.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'run_command', description: 'Запустить разрешённую команду проверки или сборки в разрешённой рабочей папке. Выполнение можно остановить из интерфейса.', parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeout_ms: { type: 'integer', minimum: 1000, maximum: 900000 } }, required: ['command', 'cwd'] } } },
];

const agentSystem = (roots: string[]) => `Ты локальный инженер-программист. Работаешь только через разрешённые инструменты в этих папках: ${roots.join('; ')}. Если пользователь просит новый проект, создай его в отдельной подпапке и не перезаписывай файлы самого ассистента. Самостоятельно доводи задачу до рабочего проверенного результата: сначала осмотри структуру и код, затем вноси связанные изменения, запускай проверки, исправляй ошибки и повторяй проверку. Не останавливайся после частичного шага и не сообщай о готовности до завершения проверки. Длительные dev-серверы запускай как фоновый процесс и продолжай проверку. Не читай и не создавай секреты, .env, ключи, базы данных и .git. Кратко сообщай, какие файлы изменил и какие проверки прошли.`;

function parseToolArguments(value: Record<string, unknown> | string | undefined) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value) as Record<string, unknown>; } catch { return {}; }
  }
  return value;
}

async function executeAgentTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
  if (name === 'list_files') return listAgentFiles(String(args.path || '.'), Number(args.depth || 2));
  if (name === 'read_file') return readAgentFile(String(args.path || ''));
  if (name === 'write_file') return writeAgentFile(String(args.path || ''), String(args.content || ''));
  if (name === 'run_command') return runAgentCommand(String(args.command || ''), String(args.cwd || '.'), Number(args.timeout_ms || 900000), signal);
  throw new Error(`Неизвестный инструмент: ${name}`);
}

async function streamNormalAnswer(controller: ReadableStreamDefaultController<Uint8Array>, history: OllamaMessage[], input: z.infer<typeof inputSchema>, signal: AbortSignal) {
  const localAbort = new AbortController();
  const forwardAbort = () => localAbort.abort();
  if (signal.aborted) localAbort.abort();
  else signal.addEventListener('abort', forwardAbort, { once: true });
  let lastActivity = Date.now();
  const watchdog = setInterval(() => {
    if (Date.now() - lastActivity > streamIdleTimeoutMs) localAbort.abort();
  }, 1_000);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(`${ollamaBaseUrl}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: input.model, messages: history, stream: true, think: false, options: { temperature: input.temperature, num_ctx: input.context }, keep_alive: '10m' }), signal: localAbort.signal });
    if (!response.ok || !response.body) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Ollama вернул HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
    }
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let answer = '';
    let finished = false;
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      lastActivity = Date.now();
      buffer += decoder.decode(result.value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const chunk = JSON.parse(line) as OllamaResponse;
        if (chunk.error) throw new Error(chunk.error);
        const token = chunk.message?.content || '';
        if (token) { answer += token; controller.enqueue(sse('token', { token })); }
        if (chunk.done) finished = true;
      }
      if (finished) break;
    }
    if (buffer.trim()) {
      const chunk = JSON.parse(buffer) as OllamaResponse;
      const token = chunk.message?.content || '';
      if (token) { answer += token; controller.enqueue(sse('token', { token })); }
    }
    return answer;
  } catch (error) {
    if (localAbort.signal.aborted && !signal.aborted) {
      throw new Error(`Ollama не присылает данные дольше ${Math.round(streamIdleTimeoutMs / 1000)} с — поток остановлен по таймауту`);
    }
    throw error;
  } finally {
    clearInterval(watchdog);
    signal.removeEventListener('abort', forwardAbort);
    try { reader?.releaseLock(); } catch { /* reader уже освобождён */ }
  }
}

async function runAgentAnswer(controller: ReadableStreamDefaultController<Uint8Array>, history: OllamaMessage[], input: z.infer<typeof inputSchema>, signal: AbortSignal) {
  const messages: OllamaMessage[] = [{ role: 'system', content: agentSystem(allowedRoots()) }, ...history];
  for (let round = 1; ; round += 1) {
    if (round > maxAgentSteps) throw new Error(`Режим разработчика превысил лимит шагов (${maxAgentSteps})`);
    controller.enqueue(sse('status', { message: `Шаг ${round}: модель анализирует результат и выбирает следующее действие.` }));
    const assistant = await callOllamaOnce(ollamaBaseUrl, fitMessages(messages, promptTokenBudget(input.context)), input.model, input.temperature, input.context, signal, agentTools);
    const toolCalls = assistant.tool_calls || [];
    if (!toolCalls.length) return assistant.content || '';
    messages.push(assistant);
    for (const call of toolCalls) {
      const name = call.function?.name || '';
      const args = parseToolArguments(call.function?.arguments);
      const startedAt = Date.now();
      controller.enqueue(sse('tool', { name, status: 'running', round, command: name === 'run_command' ? String(args.command || '') : undefined }));
      let result: unknown;
      try { result = await executeAgentTool(name, args, signal); } catch (error) { result = { error: error instanceof Error ? error.message : 'Инструмент завершился ошибкой' }; }
      controller.enqueue(sse('tool', { name, status: 'done', round, durationMs: Date.now() - startedAt }));
      messages.push({ role: 'tool', content: clipText(JSON.stringify(result), TOOL_RESULT_LIMIT) });
    }
  }
}

export async function POST(request: Request) {
  const parsed = inputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message || 'Некорректный запрос' }, { status: 400 });
  const input = parsed.data;
  if (input.agentMode && !verifyAgentToken(input.agentToken)) return Response.json({ error: 'Режим разработчика заблокирован: неверный LOCAL_AGENT_TOKEN' }, { status: 401 });

  let chat = input.chatId ? getChat(input.chatId) : undefined;
  if (input.chatId && !chat) return Response.json({ error: 'Чат не найден' }, { status: 404 });
  if (!chat) chat = createChat(input.model);
  try { await assertInstalledModel(input.model); } catch (error) { return Response.json({ error: error instanceof Error ? error.message : 'Выбранная модель недоступна' }, { status: 400 }); }

  const previous = listMessages(chat.id);
  addMessage(chat.id, 'user', input.content);
  const rawHistory: OllamaMessage[] = [...previous, { role: 'user' as const, content: input.content }]
    .filter((message) => message.role !== 'system')
    .map((message) => ({ role: message.role, content: message.content }));
  const history = fitMessages(rawHistory, promptTokenBudget(input.context));
  updateChat(chat.id, { model: input.model });

  const upstreamAbort = new AbortController();
  request.signal.addEventListener('abort', () => upstreamAbort.abort(), { once: true });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let answer = '';
      try {
        controller.enqueue(sse('meta', { chatId: chat!.id, model: input.model, agentMode: input.agentMode }));
        if (input.agentMode) {
          controller.enqueue(sse('status', { message: 'Режим разработчика включён: осматриваю проект и выполняю разрешённые шаги.' }));
          answer = await runAgentAnswer(controller, history, input, upstreamAbort.signal);
          for (let index = 0; index < answer.length; index += 80) controller.enqueue(sse('token', { token: answer.slice(index, index + 80) }));
        } else {
          answer = await streamNormalAnswer(controller, history, input, upstreamAbort.signal);
        }
        if (answer.trim()) addMessage(chat!.id, 'assistant', answer, input.model);
        renameFromFirstPrompt(chat!.id, previous.length === 0 ? input.content : (getChat(chat!.id)?.title || input.content));
        controller.enqueue(sse('done', { chatId: chat!.id, saved: Boolean(answer.trim()), stopped: false }));
      } catch (error) {
        if (answer.trim()) addMessage(chat!.id, 'assistant', answer, input.model);
        const stopped = upstreamAbort.signal.aborted || request.signal.aborted;
        if (!stopped) { controller.enqueue(sse('error', { message: error instanceof Error ? error.message : 'Ошибка генерации' })); controller.enqueue(sse('done', { chatId: chat!.id, saved: Boolean(answer.trim()), stopped: false })); }
      } finally { try { controller.close(); } catch { /* Поток уже мог быть закрыт клиентом. */ } }
    },
    cancel() { upstreamAbort.abort(); },
  });

  return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' } });
}
