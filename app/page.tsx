'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, LogOut, Menu, Moon, Plus, ShieldCheck, Sun } from 'lucide-react';
import Sidebar from './_chat/components/Sidebar';
import OrchestratorBoard from './_chat/components/OrchestratorBoard';
import MessageList from './_chat/components/MessageList';
import Composer from './_chat/components/Composer';
import SettingsPanel from './_chat/components/SettingsPanel';
import AuthScreen from './_chat/components/AuthScreen';
import JobsBoard from './_chat/components/JobsBoard';
import StagingBoard from './_chat/components/StagingBoard';
import MemoryKnowledgeBoard from './_chat/components/MemoryKnowledgeBoard';
import ApprovalsBoard from './_chat/components/ApprovalsBoard';
import { DEFAULT_CONTEXT, DEFAULT_MODEL, ORCHESTRATOR_STAGES, SETTINGS_STORAGE_KEY } from './_chat/constants';
import { formatDuration, looksSensitive, runStatusLabel } from './_chat/format';
import type { AuthSession, Chat, GenerationSettings, Message, Model, OrchestrationStage, RunSummary } from './_chat/types';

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
  context?: {
    memoryCount?: number;
    knowledgeCount?: number;
    truncated?: boolean;
    scope?: 'global' | 'project';
    projectId?: string | null;
    knowledgeMode?: 'lexical' | 'hybrid';
    knowledgeModel?: string | null;
  };
};

export default function Home() {
  const [auth, setAuth] = useState<AuthSession | null>(null);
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
  const [databaseMode, setDatabaseMode] = useState(false);
  const [useMemory, setUseMemory] = useState(false);
  const [useKnowledge, setUseKnowledge] = useState(false);
  const [knowledgeMode, setKnowledgeMode] = useState<'lexical' | 'hybrid'>('lexical');
  const [contextScope, setContextScope] = useState<'global' | 'project'>('global');
  const [contextProjectId, setContextProjectId] = useState('');
  const [contextStatus, setContextStatus] = useState('');
  const [agentStatus, setAgentStatus] = useState('');
  const [agentStepCount, setAgentStepCount] = useState(0);
  const [agentElapsedMs, setAgentElapsedMs] = useState(0);
  const [runId, setRunId] = useState<string | null>(null);
  const [orchestrationStages, setOrchestrationStages] = useState<OrchestrationStage[]>(ORCHESTRATOR_STAGES);
  const [currentStage, setCurrentStage] = useState('');

  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [showJobs, setShowJobs] = useState(false);
  const [showStaging, setShowStaging] = useState(false);
  const [showMemory, setShowMemory] = useState(false);
  const [showApprovals, setShowApprovals] = useState(false);

  const controllerRef = useRef<AbortController | null>(null);
  const csrfRef = useRef<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const agentStartedAtRef = useRef<number | null>(null);
  const currentChat = useMemo(() => chats.find((chat) => chat.id === currentChatId), [chats, currentChatId]);

  const apiFetch = useCallback(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const method = (init.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfRef.current) {
      headers.set('x-csrf-token', csrfRef.current);
    }
    return fetch(input, { ...init, headers, credentials: 'same-origin', cache: init.cache ?? 'no-store' });
  }, []);

  const expireSession = useCallback((message = 'Сессия истекла. Войдите снова.') => {
    controllerRef.current?.abort();
    csrfRef.current = null;
    setAuth((previous) => ({
      initialized: true,
      authenticated: false,
      capabilities: previous?.capabilities ?? {
        releaseStage: '0.9-safety-preview',
        authRequired: true,
        developerMode: false,
        orchestratorExecution: false,
        databaseReadOnly: false,
        lanAccess: false,
      },
    }));
    setChats([]);
    setMessages([]);
    setCurrentChatId(null);
    setStreaming(false);
    setContextStatus('');
    setLoading(false);
    setError(message);
  }, []);

  const loadChats = useCallback(async () => {
    const response = await apiFetch('/api/chats');
    if (response.status === 401) {
      expireSession();
      throw new Error('Требуется вход владельца.');
    }
    if (!response.ok) throw new Error('Не удалось загрузить историю');
    setChats((await response.json() as { chats: Chat[] }).chats);
  }, [apiFetch, expireSession]);

  const loadModels = useCallback(async () => {
    const response = await apiFetch('/api/models');
    if (response.status === 401) {
      expireSession();
      throw new Error('Требуется вход владельца.');
    }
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
  }, [apiFetch, expireSession]);

  const loadRuns = useCallback(async () => {
    setRunsLoading(true);
    try {
      const response = await apiFetch('/api/orchestrate/runs');
      if (response.status === 401) {
        expireSession();
        return;
      }
      if (!response.ok) return;
      const data = await response.json() as { runs?: RunSummary[] };
      setRuns(data.runs ?? []);
    } catch {
      // Список журналов — вспомогательный интерфейс, его сбой не должен ломать чат.
    } finally {
      setRunsLoading(false);
    }
  }, [apiFetch, expireSession]);

  async function loadChat(id: number) {
    const response = await apiFetch(`/api/chats/${id}`);
    if (response.status === 401) {
      expireSession();
      throw new Error('Требуется вход владельца.');
    }
    if (!response.ok) throw new Error('Не удалось открыть чат');
    const data = await response.json() as { chat: Chat; messages: Message[] };
    setCurrentChatId(data.chat.id);
    setSelectedModel(data.chat.model);
    setMessages(data.messages);
    setError('');
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch('/api/auth/session', { cache: 'no-store', credentials: 'same-origin' });
        const data = await response.json().catch(() => null) as AuthSession | null;
        if (cancelled) return;
        if (!data || typeof data.initialized !== 'boolean') {
          setError('Не удалось проверить локальную сессию.');
          return;
        }
        csrfRef.current = data.csrfToken ?? null;
        setAuth(data);
        if (!data.authenticated) setLoading(false);
      } catch {
        if (!cancelled) {
          setError('Не удалось проверить локальную сессию.');
          setLoading(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    csrfRef.current = auth?.csrfToken ?? null;
  }, [auth?.csrfToken]);

  useEffect(() => {
    if (!auth?.authenticated) return undefined;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void Promise.all([loadChats(), loadModels()])
        .catch((reason: unknown) => {
          if (!cancelled) setError(reason instanceof Error ? reason.message : 'Не удалось загрузить приложение');
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [auth?.authenticated, loadChats, loadModels]);

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    window.localStorage.setItem('local-assistant-theme', dark ? 'dark' : 'light');
  }, [dark]);

  useEffect(() => {
    if (!streaming || (!agentMode && !orchestratorMode && !databaseMode)) return undefined;
    agentStartedAtRef.current = Date.now();
    const timer = window.setInterval(() => {
      if (agentStartedAtRef.current) setAgentElapsedMs(Date.now() - agentStartedAtRef.current);
    }, 250);
    return () => window.clearInterval(timer);
  }, [streaming, agentMode, orchestratorMode, databaseMode]);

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
    setShowJobs(false);
    setShowStaging(false);
    setShowMemory(false);
    setShowApprovals(false);
    setStreaming(false);
    setCurrentChatId(null);
    setMessages([]);
    setError('');
    setSensitiveWarning(false);
    setContextStatus('');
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
    setShowJobs(false);
    setShowStaging(false);
    setShowMemory(false);
    setShowApprovals(false);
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
    const response = await apiFetch(`/api/chats/${id}`, { method: 'DELETE' });
    if (response.status === 401) {
      expireSession();
      return;
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({})) as { error?: string };
      setError(data.error || 'Не удалось удалить чат');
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
    if (orchestratorMode && !auth?.capabilities.orchestratorExecution) {
      setError('Оркестратор отключён настройкой сервера: AI_ORCHESTRATOR_ENABLED=false.');
      return;
    }
    if (agentMode && !auth?.capabilities.developerMode) {
      setError('Режим разработчика отключён настройкой сервера: AI_DEVELOPER_MODE_ENABLED=false.');
      return;
    }
    if (databaseMode && !auth?.capabilities.databaseReadOnly) {
      setError('Режим базы данных отключён настройкой сервера: AI_DB_LOCAL_READONLY_PREVIEW=false.');
      return;
    }
    const cleanContextProjectId = contextProjectId.trim();
    const usesChatContext = !orchestratorMode && !agentMode && !databaseMode && (useMemory || useKnowledge);
    if (
      usesChatContext
      && contextScope === 'project'
      && (cleanContextProjectId.length < 1 || cleanContextProjectId.length > 200)
    ) {
      setError('Для проектной области памяти и знаний укажите ID проекта длиной 1..200 символов.');
      return;
    }
    if (!force && looksSensitive(content)) {
      setSensitiveWarning(true);
      return;
    }
    setSensitiveWarning(false);
    setError('');
    setContextStatus('');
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
      const response = await apiFetch(endpoint, {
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
          databaseMode,
          useMemory,
          useKnowledge,
          knowledgeMode: !orchestratorMode && !agentMode && !databaseMode && useKnowledge ? knowledgeMode : 'lexical',
          contextScope,
          ...(contextScope === 'project' && cleanContextProjectId ? { projectId: cleanContextProjectId } : {}),
          action: options?.action,
          stage: options?.stage,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string };
        if (response.status === 401) {
          expireSession('Сессия истекла. Войдите снова, чтобы продолжить.');
          return;
        }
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
          if (eventName === 'context' && payload.context) {
            const memoryCount = payload.context.memoryCount || 0;
            const knowledgeCount = payload.context.knowledgeCount || 0;
            const scopeLabel = payload.context.scope === 'project'
              ? `проект «${payload.context.projectId || '—'}» и глобальные`
              : 'глобальная';
            const knowledgeModeLabel = payload.context.knowledgeMode === 'hybrid'
              ? ' · гибридный поиск знаний'
              : ' · лексический поиск знаний';
            setContextStatus(
              memoryCount === 0 && knowledgeCount === 0
                ? `Память/знания включены (область: ${scopeLabel}${knowledgeModeLabel}), но подходящих записей не найдено.`
                : `В контекст добавлено (область: ${scopeLabel}${knowledgeModeLabel}): память — ${memoryCount}, знания — ${knowledgeCount}${payload.context.truncated ? ' (часть сокращена по бюджету)' : ''}.`,
            );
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

  async function logout() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Даже при сетевой ошибке локальный интерфейс скрывает данные до новой проверки сессии.
    }
    controllerRef.current?.abort();
    csrfRef.current = null;
    setAuth((previous) => ({
      initialized: true,
      authenticated: false,
      capabilities: previous?.capabilities ?? {
        releaseStage: '0.9-safety-preview',
        authRequired: true,
        developerMode: false,
        orchestratorExecution: false,
        databaseReadOnly: false,
        lanAccess: false,
      },
    }));
    setChats([]);
    setMessages([]);
    setCurrentChatId(null);
    setStreaming(false);
    setLoading(false);
    setRuns([]);
    setError('');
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
    setShowJobs(false);
    setShowStaging(false);
    setShowApprovals(false);
    setOrchestratorMode(checked);
    if (checked) {
      setAgentMode(false);
      setDatabaseMode(false);
      setKnowledgeMode('lexical');
    }
  }

  function handleAgentModeChange(checked: boolean) {
    setAgentMode(checked);
    if (checked) {
      setOrchestratorMode(false);
      setDatabaseMode(false);
      setRunId(null);
      setKnowledgeMode('lexical');
    }
  }

  function handleDatabaseModeChange(checked: boolean) {
    setDatabaseMode(checked);
    if (checked) {
      setAgentMode(false);
      setOrchestratorMode(false);
      setRunId(null);
      setKnowledgeMode('lexical');
    }
  }

  if (!auth) return <div className="loading-screen">Проверяем локальную сессию…</div>;
  if (!auth.authenticated) {
    return (
      <AuthScreen
        initialized={auth.initialized}
        onAuthenticated={(session) => {
          csrfRef.current = session.csrfToken ?? null;
          setLoading(true);
          setError('');
          setAuth(session);
        }}
      />
    );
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
        onOpenJobs={() => { setShowJobs(true); setShowStaging(false); setShowMemory(false); setShowApprovals(false); setSidebarOpen(false); }}
        jobsActive={showJobs}
        onOpenStaging={() => { setShowStaging(true); setShowJobs(false); setShowMemory(false); setShowApprovals(false); setSidebarOpen(false); }}
        stagingActive={showStaging}
        onOpenApprovals={() => { setShowApprovals(true); setShowJobs(false); setShowStaging(false); setShowMemory(false); setSidebarOpen(false); }}
        approvalsActive={showApprovals}
        onOpenMemory={() => { setShowMemory(true); setShowJobs(false); setShowStaging(false); setShowApprovals(false); setSidebarOpen(false); }}
        memoryActive={showMemory}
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
              {orchestratorMode ? `Оркестратор · ${currentStage || 'готов'}` : databaseMode ? `БД только чтение · ${selectedModel}` : selectedModel}
            </span>
            <button className="icon-button" onClick={() => setDark((value) => !value)} aria-label="Сменить тему">
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            <button className="icon-button" onClick={() => void logout()} aria-label="Выйти" title={`Выйти (${auth.owner?.name || 'владелец'})`}>
              <LogOut size={17} />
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
          {contextStatus && (
            <div className="context-note" role="status">
              {contextStatus}
            </div>
          )}
          {showJobs && (
            <JobsBoard apiFetch={apiFetch} onUnauthorized={expireSession} onClose={() => setShowJobs(false)} />
          )}
          {showStaging && (
            <StagingBoard
              apiFetch={apiFetch}
              onUnauthorized={expireSession}
              onClose={() => setShowStaging(false)}
              onOpenApprovals={() => { setShowStaging(false); setShowApprovals(true); }}
            />
          )}
          {showMemory && (
            <MemoryKnowledgeBoard apiFetch={apiFetch} onUnauthorized={expireSession} onClose={() => setShowMemory(false)} />
          )}
          {showApprovals && (
            <ApprovalsBoard apiFetch={apiFetch} onUnauthorized={expireSession} onClose={() => setShowApprovals(false)} />
          )}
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
            databaseMode={databaseMode}
            onDatabaseModeChange={handleDatabaseModeChange}
            useMemory={useMemory}
            onUseMemoryChange={setUseMemory}
            useKnowledge={useKnowledge}
            onUseKnowledgeChange={(checked) => {
              setUseKnowledge(checked);
              if (!checked) setKnowledgeMode('lexical');
            }}
            knowledgeMode={knowledgeMode}
            onKnowledgeModeChange={setKnowledgeMode}
            contextScope={contextScope}
            onContextScopeChange={setContextScope}
            contextProjectId={contextProjectId}
            onContextProjectIdChange={setContextProjectId}
            capabilities={auth.capabilities}
            agentStepCount={agentStepCount}
            agentElapsedMs={agentElapsedMs}
            agentStatus={agentStatus}
          />
          <footer>
            Локальный AI-ассистент · {auth.capabilities.releaseStage} · владелец: {auth.owner?.name || '—'} · {orchestratorMode ? 'оркестратор' : databaseMode ? 'MySQL только чтение' : 'Ollama'} · {selectedModel} · без передачи переписки в облако
          </footer>
        </section>
      </main>
    </div>
  );
}
