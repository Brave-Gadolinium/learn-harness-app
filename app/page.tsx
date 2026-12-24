'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Menu, Moon, Plus, ShieldCheck, Sun } from 'lucide-react';
import Sidebar from './_chat/components/Sidebar';
import OrchestratorBoard from './_chat/components/OrchestratorBoard';
import MessageList from './_chat/components/MessageList';
import Composer from './_chat/components/Composer';
import SettingsPanel from './_chat/components/SettingsPanel';
import { DEFAULT_CONTEXT, DEFAULT_MODEL, ORCHESTRATOR_STAGES, SETTINGS_STORAGE_KEY } from './_chat/constants';
import { formatDuration, looksSensitive, runStatusLabel } from './_chat/format';
import type { Chat, GenerationSettings, Message, Model, OrchestrationStage, RunSummary } from './_chat/types';

type StreamPayload = {
  chatId?: number;
  runId?: string;
  model?: string;
  token?: string;
  message?: string;
  name?: string;
  id?: string;
  label?: string;
  role?: string;
  description?: string;
  output?: string;
  mode?: string;
  status?: string;
  round?: number;
  durationMs?: number;
  command?: string;
};

export default function Home() {
  const [chats, setChats] = useState<Chat[]>([]);
  const [currentChatId, setCurrentChatId] = useState<number | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [models, setModels] = useState<Model[]>([]);

  const [selectedModel, setSelectedModel] = useState(DEFAULT_MODEL);
  const [temperature, setTemperature] = useState(0.7);
  const [context, setContext] = useState(DEFAULT_CONTEXT);
  const [settingsReady, setSettingsReady] = useState(false);

  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [dark, setDark] = useState(() => typeof window !== 'undefined' && window.localStorage.getItem('local-assistant-theme') === 'dark');
  const [error, setError] = useState('');
  const [sensitiveWarning, setSensitiveWarning] = useState(false);
  const [ollamaAvailable, setOllamaAvailable] = useState<boolean | null>(null);

  const [agentMode, setAgentMode] = useState(false);
  const [orchestratorMode, setOrchestratorMode] = useState(false);
  const [agentToken, setAgentToken] = useState('');
  const [agentStatus, setAgentStatus] = useState('');
  const [agentStepCount, setAgentStepCount] = useState(0);
  const [agentElapsedMs, setAgentElapsedMs] = useState(0);
  const [runId, setRunId] = useState<string | null>(null);
  const [orchestrationStages, setOrchestrationStages] = useState<OrchestrationStage[]>(ORCHESTRATOR_STAGES);
  const [currentStage, setCurrentStage] = useState('');

  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);

  const controllerRef = useRef<AbortController | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const agentStartedAtRef = useRef<number | null>(null);
  const currentChat = useMemo(() => chats.find((chat) => chat.id === currentChatId), [chats, currentChatId]);

  const loadChats = useCallback(async () => {
    const response = await fetch('/api/chats', { cache: 'no-store' });
    if (!response.ok) throw new Error('Не удалось загрузить историю');
    setChats((await response.json() as { chats: Chat[] }).chats);
  }, []);

  const loadModels = useCallback(async () => {
    const response = await fetch('/api/models', { cache: 'no-store' });
    const data = await response.json() as { available: boolean; models: Model[] };
    setOllamaAvailable(data.available);
    setModels(data.models || []);
    if (data.models?.length) {
      setSelectedModel((current) => (
        data.models.some((model) => model.name === current)
          ? current
          : (data.models.find((model) => model.name === DEFAULT_MODEL) || data.models[0]).name
      ));
    }
  }, []);

  const loadRuns = useCallback(async () => {
    setRunsLoading(true);
    try {
      const response = await fetch('/api/orchestrate/runs', { cache: 'no-store' });
      if (!response.ok) return;
      const data = await response.json() as { runs?: RunSummary[] };
      setRuns(data.runs ?? []);
    } catch {
      // Список журналов — вспомогательный интерфейс, его сбой не должен ломать чат.
    } finally {
      setRunsLoading(false);
    }
  }, []);

  async function loadChat(id: number) {
    const response = await fetch(`/api/chats/${id}`, { cache: 'no-store' });
    if (!response.ok) throw new Error('Не удалось открыть чат');
    const data = await response.json() as { chat: Chat; messages: Message[] };
    setCurrentChatId(data.chat.id);
    setSelectedModel(data.chat.model);
    setMessages(data.messages);
    setError('');
  }

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void Promise.all([loadChats(), loadModels()])
        .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Не удалось загрузить приложение'))
        .finally(() => setLoading(false));
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadChats, loadModels]);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    window.localStorage.setItem('local-assistant-theme', dark ? 'dark' : 'light');
  }, [dark]);

  useEffect(() => {
    if (!streaming || (!agentMode && !orchestratorMode)) return undefined;
    agentStartedAtRef.current = Date.now();
    const timer = window.setInterval(() => {
      if (agentStartedAtRef.current) setAgentElapsedMs(Date.now() - agentStartedAtRef.current);
    }, 250);
    return () => window.clearInterval(timer);
  }, [streaming, agentMode, orchestratorMode]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
        if (raw) {
          const saved = JSON.parse(raw) as Partial<GenerationSettings>;
          if (typeof saved.model === 'string' && saved.model) setSelectedModel(saved.model);
          if (typeof saved.temperature === 'number' && saved.temperature >= 0 && saved.temperature <= 2) setTemperature(saved.temperature);
          if (typeof saved.context === 'number' && saved.context >= 1024 && saved.context <= 32768) setContext(saved.context);
        }
      } catch {
        // Повреждённые настройки игнорируем и используем значения по умолчанию.
      }
      setSettingsReady(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!settingsReady) return;
    try {
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ model: selectedModel, temperature, context }));
    } catch {
      // localStorage может быть недоступен в приватном режиме — не мешаем работе чата.
    }
  }, [settingsReady, selectedModel, temperature, context]);

  useEffect(() => {
    if (!orchestratorMode) return;
    const timer = window.setTimeout(() => void loadRuns(), 0);
    return () => window.clearTimeout(timer);
  }, [orchestratorMode, loadRuns]);

  function newChat() {
    controllerRef.current?.abort();
    setStreaming(false);
    setCurrentChatId(null);
    setMessages([]);
    setError('');
    setSensitiveWarning(false);
    setAgentStatus('');
    setAgentStepCount(0);
    setAgentElapsedMs(0);
    setRunId(null);
    setCurrentStage('');
    setOrchestrationStages(ORCHESTRATOR_STAGES);
    setDraft('');
    textareaRef.current?.focus();
    setSidebarOpen(false);
  }

  async function selectChat(id: number) {
    try {
      await loadChat(id);
      setRunId(null);
      setCurrentStage('');
      setOrchestrationStages(ORCHESTRATOR_STAGES);
      setAgentStatus('');
      setAgentStepCount(0);
      setAgentElapsedMs(0);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'Не удалось открыть чат');
    }
    setSidebarOpen(false);
  }

  async function removeChat(id: number) {
    if (!window.confirm('Удалить этот чат и его локальную историю?')) return;
    const response = await fetch(`/api/chats/${id}`, { method: 'DELETE' });
    if (!response.ok) {
      setError('Не удалось удалить чат');
      return;
    }
    if (id === currentChatId) newChat();
    await loadChats();
  }

  async function openRun(id: string) {
    const run = runs.find((item) => item.id === id);
    if (!run) return;
    if (run.chatId) {
      try {
        await loadChat(run.chatId);
      } catch (reason: unknown) {
        setError(reason instanceof Error ? reason.message : 'Не удалось открыть чат запуска');
      }
    }
    setRunId(run.id);
    setOrchestrationStages((previous) => previous.map((stage) => {
      const saved = run.stages.find((item) => item.id === stage.id);
      if (!saved) return { ...stage, status: 'queued', model: undefined, durationMs: undefined, output: undefined };
      return {
        ...stage,
        label: saved.label || stage.label,
        description: saved.description || stage.description,
        status: saved.status,
        model: saved.model,
        durationMs: saved.durationMs,
        output: saved.output ?? saved.error ?? undefined,
      };
    }));
    setCurrentStage(run.currentStage ?? '');
    setAgentStatus(`Открыт журнал запуска ${run.id.slice(0, 8)} · ${runStatusLabel(run.status)}`);
    setError('');
    setSidebarOpen(false);
  }

  async function sendMessage(force = false, options?: { content?: string; action?: 'retry'; stage?: string }) {
    const content = (options?.content ?? draft).trim();
    if (!content || streaming) return;
    if (!force && looksSensitive(content)) {
      setSensitiveWarning(true);
      return;
    }
    setSensitiveWarning(false);
    setError('');
    setAgentStatus('');
    setAgentStepCount(0);
    setAgentElapsedMs(0);
    setDraft('');
    const messageIdBase = `${messages.length}-${agentStepCount}-${runId || 'new'}`;
    const localId = `local-${messageIdBase}`;
    const assistantId = `assistant-${messageIdBase}`;
    setMessages((old) => [
      ...old,
      { id: localId, chatId: currentChatId || 0, role: 'user', content },
      { id: assistantId, chatId: currentChatId || 0, role: 'assistant', content: '' },
    ]);
    setStreaming(true);
    const controller = new AbortController();
    controllerRef.current = controller;
    let liveChatId = currentChatId;
    try {
      const endpoint = orchestratorMode ? '/api/orchestrate' : '/api/chat';
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatId: currentChatId,
          runId: orchestratorMode && runId ? runId : undefined,
          content,
          model: selectedModel,
          temperature,
          context,
          agentMode,
          agentToken: (agentMode || orchestratorMode) ? agentToken : undefined,
          action: options?.action,
          stage: options?.stage,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(data.error || `Ошибка сервера HTTP ${response.status}`);
      }
      if (!response.body) throw new Error('Сервер не вернул поток ответа');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let eventName = '';
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          if (!line.startsWith('data:')) continue;
          const payload = JSON.parse(line.slice(5).trim()) as StreamPayload;
          if (eventName === 'meta' && payload.chatId) {
            liveChatId = payload.chatId;
            setCurrentChatId(payload.chatId);
            if (payload.runId) setRunId(payload.runId);
          }
          if (eventName === 'token' && payload.token) {
            setMessages((old) => old.map((message) => (
              message.id === assistantId ? { ...message, content: message.content + payload.token } : message
            )));
          }
          if (eventName === 'stage' && payload.id) {
            setCurrentStage(payload.id);
            setOrchestrationStages((old) => old.map((stage) => (
              stage.id === payload.id
                ? {
                    ...stage,
                    status: (payload.status as OrchestrationStage['status']) || stage.status,
                    model: payload.model,
                    durationMs: payload.durationMs,
                    output: payload.output,
                    label: payload.label || stage.label,
                    description: payload.description || stage.description,
                  }
                : stage
            )));
            setAgentStatus(`${payload.label || payload.id} · ${payload.status === 'running' ? 'выполняет этап' : 'этап завершён'}`);
          }
          if (eventName === 'status' && payload.message) setAgentStatus(payload.message);
          if (eventName === 'tool' && payload.name) {
            if (payload.round) setAgentStepCount(payload.round);
            setAgentStatus(
              payload.status === 'running'
                ? `Шаг ${payload.round || 0} · ${payload.name} выполняется${payload.command ? `: ${payload.command}` : ''}`
                : `${payload.name} завершён за ${formatDuration(payload.durationMs || 0)}`,
            );
          }
          if (eventName === 'error' && payload.message) setError(payload.message);
        }
      }
      await loadChats();
      if (liveChatId) await loadChat(liveChatId);
    } catch (reason: unknown) {
      if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
        setError(reason instanceof Error ? reason.message : 'Генерация завершилась ошибкой');
      }
    } finally {
      controllerRef.current = null;
      setStreaming(false);
      setSensitiveWarning(false);
      if (orchestratorMode) void loadRuns();
    }
  }

  function stopGeneration() {
    controllerRef.current?.abort();
    setStreaming(false);
    setAgentStatus('Задача остановлена пользователем.');
  }

  function retryStage(stageId: string) {
    if (!runId || streaming) return;
    const stage = orchestrationStages.find((item) => item.id === stageId);
    const targetIndex = orchestrationStages.findIndex((item) => item.id === stageId);
    const content = `Повтори этап «${stage?.label || stageId}» и все следующие этапы по текущему журналу.`;
    setCurrentStage(stageId);
    setOrchestrationStages((old) => old.map((item, index) => (
      index >= targetIndex ? { ...item, status: 'queued', durationMs: undefined, output: undefined } : item
    )));
    void sendMessage(false, { content, action: 'retry', stage: stageId });
  }

  function exportChat() {
    const title = currentChat?.title || 'Новый чат';
    const markdown = `# ${title}\n\n${messages.map((message) => `## ${message.role === 'user' ? 'Вы' : 'Ассистент'}\n\n${message.content}`).join('\n\n')}`;
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${title.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 60) || 'chat'}.md`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const copyMessage = useCallback((content: string) => {
    void navigator.clipboard.writeText(content);
  }, []);

  function handleOrchestratorModeChange(checked: boolean) {
    setOrchestratorMode(checked);
    if (checked) setAgentMode(false);
  }

  function handleAgentModeChange(checked: boolean) {
    setAgentMode(checked);
    if (checked) {
      setOrchestratorMode(false);
      setRunId(null);
    }
  }

  if (loading) return <div className="loading-screen">Запускаем локальный интерфейс…</div>;

  return (
    <div className="app-shell">
      <Sidebar
        chats={chats}
        currentChatId={currentChatId}
        open={sidebarOpen}
        ollamaAvailable={ollamaAvailable}
        onClose={() => setSidebarOpen(false)}
        onNewChat={newChat}
        onSelectChat={(id) => void selectChat(id)}
        onRemoveChat={(id) => void removeChat(id)}
      />
      <main className="main-area">
        <header className="topbar">
          <button className="icon-button" onClick={() => setSidebarOpen((value) => !value)} aria-label="Открыть меню">
            <Menu size={20} />
          </button>
          <div className="top-title">
            <span className="eyebrow">ПРИВАТНАЯ ЛОКАЛЬНАЯ СЕССИЯ</span>
            <strong>{currentChat?.title || 'Новый чат'}</strong>
          </div>
          <div className="top-actions">
            <span className="model-pill">
              {orchestratorMode ? `Оркестратор · ${currentStage || 'готов'}` : selectedModel}
            </span>
            <button className="icon-button" onClick={() => setDark((value) => !value)} aria-label="Сменить тему">
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
          </div>
        </header>
        <section className="workspace">
          <div className="chat-toolbar">
            <div>
              <span className="eyebrow">ЛОКАЛЬНЫЙ РЕЖИМ</span>
              <h1>{messages.length ? 'Продолжайте диалог' : 'Чем займёмся сегодня?'}</h1>
            </div>
            <div className="toolbar-actions">
              {messages.length > 0 && (
                <button className="secondary-button" onClick={exportChat}>
                  <Download size={16} /> Экспорт
                </button>
              )}
              <button className="secondary-button" onClick={newChat}>
                <Plus size={16} /> Новый чат
              </button>
            </div>
          </div>
          <div className="privacy-note">
            <ShieldCheck size={17} />
            <span>
              <b>Обработка только на этом компьютере.</b> Не отправляйте пароли, ключи и другие секреты. Перед отправкой
              чувствительных данных появится дополнительное подтверждение.
            </span>
          </div>
          {orchestratorMode && (
            <OrchestratorBoard
              stages={orchestrationStages}
              currentStage={currentStage}
              runId={runId}
              streaming={streaming}
              onRetry={retryStage}
              runs={runs}
              runsLoading={runsLoading}
              onRefreshRuns={() => void loadRuns()}
              onOpenRun={(id) => void openRun(id)}
            />
          )}
          {error && (
            <div className="error-note" role="alert">
              {error}
              <button onClick={() => setError('')} aria-label="Закрыть">
                ×
              </button>
            </div>
          )}
          <MessageList
            messages={messages}
            streaming={streaming}
            orchestratorMode={orchestratorMode}
            onCopy={copyMessage}
            onQuickPrompt={setDraft}
          />
          <Composer
            draft={draft}
            onDraftChange={setDraft}
            onSend={() => void sendMessage()}
            onForceSend={() => void sendMessage(true)}
            onStop={stopGeneration}
            streaming={streaming}
            context={context}
            sensitiveWarning={sensitiveWarning}
            onDismissWarning={() => setSensitiveWarning(false)}
            textareaRef={textareaRef}
          />
          <SettingsPanel
            models={models}
            selectedModel={selectedModel}
            onModelChange={setSelectedModel}
            temperature={temperature}
            onTemperatureChange={setTemperature}
            context={context}
            onContextChange={setContext}
            streaming={streaming}
            orchestratorMode={orchestratorMode}
            onOrchestratorModeChange={handleOrchestratorModeChange}
            agentMode={agentMode}
            onAgentModeChange={handleAgentModeChange}
            agentToken={agentToken}
            onAgentTokenChange={setAgentToken}
            agentStepCount={agentStepCount}
            agentElapsedMs={agentElapsedMs}
            agentStatus={agentStatus}
          />
          <footer>
            Локальный AI-ассистент · {orchestratorMode ? 'оркестратор' : 'Ollama'} · {selectedModel} · без передачи переписки в облако
          </footer>
        </section>
      </main>
    </div>
  );
}
