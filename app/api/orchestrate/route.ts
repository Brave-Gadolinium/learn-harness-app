import { z } from 'zod';
import { addMessage, createChat, getChat, listMessages, renameFromFirstPrompt, updateChat } from '@/lib/chat-db';
import { allowedRoots, listAgentFiles, readAgentFile, runAgentCommand, writeAgentFile } from '@/lib/agent-security';
import { configuredModel, listOllamaModels, ollamaBaseUrl } from '@/lib/ollama';
import { createInitialRun, nextStageAfter, parseReviewVerdict, pendingStageIndex, prepareRunForRetry, stageDefinition, type CommandCheck, type OrchestrationRole, type OrchestrationRun } from '@/lib/orchestrator';
import { loadRunJournal, saveRunJournal } from '@/lib/orchestrator-store';
import { evaluateOrchestrationCompletion } from '@/lib/orchestrator-gate';
import { bootstrapMessages, callOllamaOnce, extractToolCalls, parseToolArguments, requiredToolsForRole, requiresToolsForRole, stagePrompt, stageSystemPrompt, toolsForRole, type OllamaMessage } from '@/lib/orchestrator-runtime';
import { clipText, fitMessages, promptTokenBudget, TOOL_RESULT_LIMIT } from '@/lib/context-budget';
import { apiError, isErrorResponse, requireApiSession } from '@/lib/api-security';
import { FEATURE_DISABLED_MESSAGES, isCapabilityEnabled } from '@/lib/feature-flags';

const inputSchema = z.object({
  chatId: z.number().int().positive().nullable().optional(),
  runId: z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/).nullable().optional(),
  content: z.string().trim().min(1, 'Введите сообщение').max(20000),
  model: z.string().trim().min(1).max(120).default(configuredModel),
  temperature: z.number().min(0).max(2).default(0.7),
  context: z.number().int().min(1024).max(32768).default(8192),
  action: z.enum(['retry']).nullable().optional(),
  stage: z.enum(['analyst', 'architect', 'developer', 'tester', 'reviewer', 'release']).nullable().optional(),
});

const encoder = new TextEncoder();
const sse = (event: string, payload: unknown) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
const maxToolTurnsPerStage = 60;
const maxFixCycles = Math.max(0, Number(process.env.ORCHESTRATOR_FIX_CYCLES ?? 1));
const stageTimeoutMs = Math.max(60_000, Number(process.env.ORCHESTRATOR_STAGE_TIMEOUT_MS) || 20 * 60_000);

async function executeTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
  if (name === 'list_files') return listAgentFiles(String(args.path || '.'), Number(args.depth || 2));
  if (name === 'read_file') return readAgentFile(String(args.path || ''));
  if (name === 'write_file') return writeAgentFile(String(args.path || ''), String(args.content || ''));
  if (name === 'run_command') return runAgentCommand(String(args.command || ''), String(args.cwd || '.'), Number(args.timeout_ms || 900000), signal);
  throw new Error(`Неизвестный инструмент: ${name}`);
}

function addRunEvent(run: OrchestrationRun, event: OrchestrationRun['events'][number]) {
  run.events.push(event);
  run.updatedAt = event.at;
}

async function runStage(
  run: OrchestrationRun,
  role: OrchestrationRole,
  installedModels: string[],
  temperature: number,
  context: number,
  signal: AbortSignal,
  emit: (event: string, payload: unknown) => void,
) {
  const stage = run.stages.find((item) => item.id === role)!;
  const model = stage.model || stageDefinition(role).modelCandidates.find((candidate) => installedModels.includes(candidate)) || null;
  if (!model) throw new Error(`Для роли «${stage.label}» нет установленной совместимой модели`);
  const startedAt = Date.now();
  stage.status = 'running';
  stage.model = model;
  stage.startedAt = new Date().toISOString();
  run.currentStage = role;
  run.status = 'running';
  emit('stage', { id: role, label: stage.label, role, model, status: 'running', description: stage.description });
  addRunEvent(run, { at: stage.startedAt, type: 'stage', stage: role, model, message: `${stage.label} начал работу` });

  const messages: OllamaMessage[] = [
    { role: 'system', content: stageSystemPrompt(role, allowedRoots()) },
    { role: 'user', content: stagePrompt(role, run.task, run.artifacts) },
  ];
  let answer = '';
  const usedToolNames = new Set<string>();
  let previousToolKey = '';
  let repeatedToolCalls = 0;
  let previousToolName = '';
  let repeatedToolNameTurns = 0;
  let textOnlyRecovery = false;
  const checks: CommandCheck[] = [];
  const tools = toolsForRole(role);
  const requiredTools = role === 'developer' && run.events.some((event) => event.stage === role && event.type === 'tool' && event.message.startsWith('write_file'))
    ? []
    : requiredToolsForRole(role);
  for (let turn = 1; ; turn += 1) {
    if (signal.aborted) throw new Error('Выполнение остановлено пользователем');
    if (Date.now() - startedAt > stageTimeoutMs) throw new Error(`Этап «${stage.label}» превысил лимит времени ${Math.round(stageTimeoutMs / 1000)} с`);
    if (turn > maxToolTurnsPerStage) throw new Error(`Этап «${stage.label}» превысил защитный лимит вызовов инструментов`);
    const missingRequiredTools = requiredTools.filter((required) => !usedToolNames.has(required));
    const forceTool = missingRequiredTools.length && turn <= 2 ? missingRequiredTools[0] : undefined;
    const requestMessages = fitMessages(
      forceTool ? bootstrapMessages(role, run.task, allowedRoots(), forceTool) : messages,
      promptTokenBudget(context),
    );
    const assistant = await callOllamaOnce(ollamaBaseUrl, requestMessages, model, temperature, context, signal, textOnlyRecovery ? [] : tools, textOnlyRecovery ? undefined : forceTool);
    const calls = extractToolCalls(assistant);
    if (!calls.length) {
      if (requiresToolsForRole(role) && missingRequiredTools.length) {
        if (turn >= 3) throw new Error(`Этап «${stage.label}» не выполнил обязательный осмотр проекта инструментами`);
        messages.push(assistant);
        messages.push({ role: 'user', content: `Ты не выполнил обязательные действия: ${missingRequiredTools.join(', ')}. Вызови их сейчас через tool-call. Не отвечай текстом до фактического выполнения.` });
        emit('status', { message: `${stage.label} не вызвал инструмент; требую фактическую проверку.` });
        continue;
      }
      answer = assistant.content || '';
      break;
    }
    if (textOnlyRecovery) {
      answer = assistant.content || 'Инструменты уже выполнили необходимые действия; этап завершён.';
      break;
    }
    const firstCall = calls[0];
    const firstArgs = parseToolArguments(firstCall.function?.arguments);
    const firstToolKey = `${firstCall.function?.name || ''}|${String(firstArgs.path || firstArgs.command || '')}`;
    repeatedToolCalls = firstToolKey === previousToolKey ? repeatedToolCalls + 1 : 0;
    previousToolKey = firstToolKey;
    const firstToolName = firstCall.function?.name || '';
    repeatedToolNameTurns = firstToolName === previousToolName ? repeatedToolNameTurns + 1 : 0;
    previousToolName = firstToolName;
    if (repeatedToolCalls >= 2 || repeatedToolNameTurns >= 7) {
      messages.push(assistant);
      messages.push({ role: 'user', content: 'Этот вызов инструмента уже повторялся и его результат получен. Не вызывай инструменты снова; верни краткий финальный отчёт о фактически сделанном.' });
      textOnlyRecovery = true;
      continue;
    }
    messages.push(assistant);
    for (const call of calls) {
      const name = call.function?.name || '';
      usedToolNames.add(name);
      const args = parseToolArguments(call.function?.arguments);
      const command = name === 'run_command' ? String(args.command || '') : undefined;
      emit('tool', { stage: role, name, status: 'running', round: turn, command });
      addRunEvent(run, { at: new Date().toISOString(), type: 'tool', stage: role, model, message: `${name} выполняется`, details: { command, round: turn } });
      const toolStarted = Date.now();
      let result: unknown;
      try { result = await executeTool(name, args, signal); }
      catch (error) { result = { error: error instanceof Error ? error.message : 'Инструмент завершился ошибкой' }; }
      const durationMs = Date.now() - toolStarted;
      emit('tool', { stage: role, name, status: 'done', round: turn, durationMs, command });
      if (name === 'run_command' && result && typeof result === 'object') {
        const payload = result as { exitCode?: number | null; timedOut?: boolean; detached?: boolean };
        if (!payload.detached) checks.push({ command: String(args.command || ''), exitCode: payload.exitCode ?? null, timedOut: Boolean(payload.timedOut) });
      }
      messages.push({ role: 'tool', content: clipText(JSON.stringify(result), TOOL_RESULT_LIMIT) });
    }
  }
  const finishedAt = new Date().toISOString();
  stage.status = 'done';
  stage.finishedAt = finishedAt;
  stage.durationMs = Date.now() - startedAt;
  stage.summary = answer.slice(0, 4000);
  if (role === 'tester') stage.checks = checks;
  run.artifacts[role] = answer;
  run.currentStage = nextStageAfter(role);
  addRunEvent(run, { at: finishedAt, type: 'stage', stage: role, model, message: `${stage.label} завершил работу`, details: { durationMs: stage.durationMs } });
  emit('stage', { id: role, label: stage.label, role, model, status: 'done', durationMs: stage.durationMs, output: answer.slice(0, 4000) });
  return answer;
}

export async function POST(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  if (!isCapabilityEnabled('orchestratorExecution')) {
    return apiError(403, 'FEATURE_DISABLED', FEATURE_DISABLED_MESSAGES.orchestratorExecution);
  }
  const parsed = inputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: parsed.error.issues[0]?.message || 'Некорректный запрос' }, { status: 400 });
  const input = parsed.data;
  const workspaceRoot = allowedRoots()[0];
  let chat = input.chatId ? getChat(input.chatId) : undefined;
  if (input.chatId && !chat) return Response.json({ error: 'Чат не найден' }, { status: 404 });
  let run = input.runId ? await loadRunJournal(workspaceRoot, input.runId) : null;
  if (input.runId && !run) return Response.json({ error: 'Запуск оркестратора не найден' }, { status: 404 });
  if (run && chat && run.status === 'completed') return Response.json({ error: 'Этот запуск уже завершён' }, { status: 409 });
  if (input.action === 'retry' && (!run || !input.stage)) return Response.json({ error: 'Для повтора этапа нужны runId и stage' }, { status: 400 });
  if (!chat) chat = createChat(input.model, 'Новый оркестратор');
  const previous = listMessages(chat.id);
  addMessage(chat.id, 'user', input.content);
  updateChat(chat.id, { model: input.model });
  if (!run) {
    const installed = await listOllamaModels().catch(() => []);
    if (!installed.length) return Response.json({ error: 'Ollama недоступен или модели не установлены' }, { status: 503 });
    run = createInitialRun(input.content, input.model, chat.id);
    await saveRunJournal(workspaceRoot, run);
  } else {
    run.task = `${run.task}\n\nУточнение пользователя:\n${input.content}`;
    if (input.action === 'retry' && input.stage) {
      if (input.stage === 'analyst') return Response.json({ error: 'Повтор аналитика запускается новым сообщением, чтобы заново собрать уточнения' }, { status: 400 });
      prepareRunForRetry(run, input.stage);
      await saveRunJournal(workspaceRoot, run);
    }
  }
  const runId = run.id;
  const upstreamAbort = new AbortController();
  request.signal.addEventListener('abort', () => upstreamAbort.abort(), { once: true });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: string, payload: unknown) => controller.enqueue(sse(event, payload));
      let finalAnswer = '';
      try {
        const installed = (await listOllamaModels()).map((model) => model.name);
        emit('meta', { chatId: chat!.id, runId, model: input.model, mode: 'orchestrator' });
        run!.status = 'running';
        const retryIndex = input.action === 'retry' && input.stage ? run!.stages.findIndex((stage) => stage.id === input.stage) : -1;
        let index = retryIndex >= 0 ? retryIndex : pendingStageIndex(run!);
        if (index < 0) index = run!.stages.length;
        let fixCycles = 0;
        while (index < run!.stages.length) {
          const stage = run!.stages[index];
          if (stage.status === 'done') { index += 1; continue; }
          finalAnswer = await runStage(run!, stage.id, installed, input.temperature, input.context, upstreamAbort.signal, emit);
          await saveRunJournal(workspaceRoot, run!);

          if (stage.id === 'analyst') {
            run!.status = 'waiting_for_clarification';
            run!.currentStage = 'architect';
            const next = run!.stages.find((item) => item.id === 'architect');
            if (next) next.status = 'waiting';
            addRunEvent(run!, { at: new Date().toISOString(), type: 'status', stage: 'analyst', message: 'Ожидание уточнений пользователя перед архитектурой.' });
            emit('status', { message: 'Аналитик подготовил уточнения. Ответьте на них в этом чате, чтобы продолжить.' });
            break;
          }

          const testerFailed = stage.id === 'tester' && fixCycles < maxFixCycles
            && (stage.checks || []).some((check) => check.exitCode !== 0 || check.timedOut);
          const reviewerRejected = stage.id === 'reviewer' && fixCycles < maxFixCycles && parseReviewVerdict(finalAnswer) === 'fix_required';
          if (testerFailed || reviewerRejected) {
            fixCycles += 1;
            const reason = testerFailed
              ? `Проверки тестировщика завершились с ошибкой (${(stage.checks || []).filter((check) => check.exitCode !== 0 || check.timedOut).map((check) => check.command).join('; ').slice(0, 300)})`
              : 'Ревьюер вернул VERDICT: FIX_REQUIRED';
            addRunEvent(run!, { at: new Date().toISOString(), type: 'status', stage: stage.id, message: `${reason}. Возвращаю этап разработчику (попытка ${fixCycles} из ${maxFixCycles}).` });
            emit('status', { message: `${reason}. Возвращаю этап разработчику — попытка ${fixCycles} из ${maxFixCycles}.` });
            prepareRunForRetry(run!, 'developer');
            await saveRunJournal(workspaceRoot, run!);
            index = run!.stages.findIndex((item) => item.id === 'developer');
            continue;
          }
          index += 1;
        }
        if (run!.status !== 'waiting_for_clarification') {
          const gate = evaluateOrchestrationCompletion(run!);
          const completed = gate.status === 'completed';
          run!.status = completed ? 'completed' : 'blocked';
          run!.currentStage = completed ? null : gate.blockingStage;
          if (completed) {
            addRunEvent(run!, { at: new Date().toISOString(), type: 'status', message: 'Production pipeline завершён: обязательные проверки и ревью подтверждены.' });
            emit('status', { message: 'Все этапы завершены и подтверждены проверками. Формирую итоговый ответ.' });
          } else {
            const details = gate.reasons.join(' ');
            addRunEvent(run!, { at: new Date().toISOString(), type: 'status', stage: gate.blockingStage ?? undefined, message: `Запуск заблокирован строгими quality gates: ${details}` });
            emit('status', { message: `Запуск не принят строгими quality gates: ${details} Повторите этап после исправления.` });
          }
        }
        const accepted = run!.status === 'completed';
        await saveRunJournal(workspaceRoot, run!);
        if (accepted && finalAnswer.trim()) {
          addMessage(chat!.id, 'assistant', finalAnswer, input.model);
          for (let index = 0; index < finalAnswer.length; index += 100) emit('token', { token: finalAnswer.slice(index, index + 100) });
        }
        if (accepted && previous.length === 0) renameFromFirstPrompt(chat!.id, input.content);
        emit('done', { chatId: chat!.id, runId, status: run!.status, waitingForClarification: run!.status === 'waiting_for_clarification', saved: accepted && Boolean(finalAnswer.trim()), stopped: false });
      } catch (error) {
        const stopped = upstreamAbort.signal.aborted || request.signal.aborted;
        run!.status = stopped ? 'stopped' : 'error';
        run!.updatedAt = new Date().toISOString();
        const interruptedStage = run!.stages.find((stage) => stage.id === run!.currentStage);
        if (interruptedStage?.status === 'running') {
          interruptedStage.status = stopped ? 'waiting' : 'error';
          interruptedStage.finishedAt = run!.updatedAt;
          interruptedStage.durationMs = interruptedStage.startedAt ? Date.now() - Date.parse(interruptedStage.startedAt) : undefined;
          emit('stage', {
            id: interruptedStage.id,
            label: interruptedStage.label,
            role: interruptedStage.role,
            model: interruptedStage.model,
            status: interruptedStage.status,
            durationMs: interruptedStage.durationMs,
            description: interruptedStage.description,
          });
        }
        addRunEvent(run!, { at: run!.updatedAt, type: stopped ? 'status' : 'error', stage: run!.currentStage || undefined, message: error instanceof Error ? error.message : 'Ошибка оркестратора' });
        await saveRunJournal(workspaceRoot, run!);
        if (!stopped) emit('error', { message: error instanceof Error ? error.message : 'Ошибка оркестратора' });
        emit('done', { chatId: chat!.id, runId, status: run!.status, saved: Boolean(finalAnswer.trim()), stopped });
      } finally { try { controller.close(); } catch { /* Клиент мог уже отменить поток. */ } }
    },
    cancel() { upstreamAbort.abort(); },
  });
  return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' } });
}
