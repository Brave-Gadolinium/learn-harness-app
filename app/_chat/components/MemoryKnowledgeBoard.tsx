'use client';

import { useCallback, useEffect, useState } from 'react';
import { BookOpenText, Brain, Check, FileUp, Pencil, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { buildMemoryConfirmBody, findMemoryConflictsNow } from '@/lib/memory-ui';

type Tab = 'memory' | 'knowledge';
type MemoryKind = 'preference' | 'fact' | 'term' | 'decision';

type MemoryRecord = {
  id: string;
  scope: 'global' | 'project';
  projectId: string | null;
  kind: MemoryKind;
  subject: string;
  value: string;
  sourceId: string;
  status: string;
  sensitivity: 'normal' | 'sensitive';
  version: number;
  createdAt: number;
  updatedAt: number;
  lastConfirmedAt: number | null;
  expiresAt: number | null;
};

type KnowledgeSource = {
  id: string;
  scope: 'global' | 'project';
  projectId: string | null;
  displayName: string;
  localPath: string;
  sensitivity: 'normal' | 'sensitive';
  status: string;
  activeVersion: number;
  updatedAt: number;
  chunkCount: number;
};

type KnowledgeResult = {
  chunkId: string;
  sourceId: string;
  sourceVersion: number;
  chunkIndex: number;
  content: string;
  locator: unknown;
  sensitivity: string;
  stale: boolean;
  source: { displayName: string; localPath: string };
};

type BoardProps = {
  apiFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onUnauthorized: () => void;
  onClose: () => void;
  initialTab?: Tab;
};

type ConflictPrompt = {
  memoryId: string;
  version: number;
  subject: string;
  candidates: MemoryRecord[];
  selected: string[];
};

const KIND_LABELS: Record<MemoryKind, string> = {
  preference: 'Предпочтение',
  fact: 'Факт',
  term: 'Термин',
  decision: 'Решение',
};

const MEMORY_STATUS_LABELS: Record<string, string> = {
  proposed: 'Предложено',
  confirmed: 'Подтверждено',
  active: 'Активно',
  superseded: 'Замещено',
  expired: 'Истекло',
  deleted: 'Удалено',
};

const SOURCE_STATUS_LABELS: Record<string, string> = {
  ready: 'Готов',
  stale: 'Устарел',
  deleted: 'Удалён',
};

function shortError(error: unknown): string {
  return error instanceof Error ? error.message : 'Не удалось выполнить действие';
}

function formatWhen(ms: number | null): string {
  if (!ms) return '—';
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('ru-RU');
}

function unknownToText(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return '—';
  }
}

export default function MemoryKnowledgeBoard({ apiFetch, onUnauthorized, onClose, initialTab }: BoardProps) {
  const [tab, setTab] = useState<Tab>(initialTab ?? 'memory');
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [sources, setSources] = useState<KnowledgeSource[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [subject, setSubject] = useState('');
  const [value, setValue] = useState('');
  const [kind, setKind] = useState<MemoryKind>('fact');
  const [memoryScope, setMemoryScope] = useState<'global' | 'project'>('global');
  const [memoryProjectId, setMemoryProjectId] = useState('');
  const [memorySensitive, setMemorySensitive] = useState(false);
  const [memoryExplicit, setMemoryExplicit] = useState(false);
  const [conflictPrompt, setConflictPrompt] = useState<ConflictPrompt | null>(null);

  const [displayName, setDisplayName] = useState('');
  const [documentText, setDocumentText] = useState('');
  const [knowledgeSensitivity, setKnowledgeSensitivity] = useState<'normal' | 'sensitive'>('normal');
  const [knowledgeExplicit, setKnowledgeExplicit] = useState(false);
  const [knowledgeScope, setKnowledgeScope] = useState<'global' | 'project'>('global');
  const [knowledgeProjectId, setKnowledgeProjectId] = useState('');
  const [pendingFile, setPendingFile] = useState<{ name: string; base64: string; size: number } | null>(null);
  const [editing, setEditing] = useState<KnowledgeSource | null>(null);
  const [query, setQuery] = useState('');
  const [knowledgeSearchMode, setKnowledgeSearchMode] = useState<'lexical' | 'hybrid'>('lexical');
  const [results, setResults] = useState<KnowledgeResult[]>([]);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);

  const handleAuth = useCallback((response: Response): boolean => {
    if (response.status === 401) {
      onUnauthorized();
      return true;
    }
    return false;
  }, [onUnauthorized]);

  const readError = useCallback(async (response: Response): Promise<string> => {
    try {
      const data = await response.json() as { error?: string; code?: string };
      return data.error || data.code || `Ошибка запроса (${response.status})`;
    } catch {
      return `Ошибка запроса (${response.status})`;
    }
  }, []);

  const loadMemories = useCallback(async () => {
    setMemoriesLoading(true);
    try {
      const response = await apiFetch('/api/memory?limit=200');
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { memories?: MemoryRecord[] };
      setMemories(data.memories ?? []);
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setMemoriesLoading(false);
    }
  }, [apiFetch, handleAuth, readError]);

  const loadSources = useCallback(async () => {
    setSourcesLoading(true);
    try {
      const response = await apiFetch('/api/knowledge');
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { sources?: KnowledgeSource[] };
      setSources(data.sources ?? []);
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setSourcesLoading(false);
    }
  }, [apiFetch, handleAuth, readError]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadMemories();
      void loadSources();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadMemories, loadSources]);

  function resetKnowledgeForm() {
    setEditing(null);
    setDisplayName('');
    setDocumentText('');
    setKnowledgeSensitivity('normal');
    setKnowledgeExplicit(false);
    setKnowledgeScope('global');
    setKnowledgeProjectId('');
    setPendingFile(null);
    setResults([]);
    setSearched(false);
  }

  async function createMemoryEntry() {
    if (busy) return;
    const cleanSubject = subject.trim();
    const cleanValue = value.trim();
    if (!cleanSubject || !cleanValue) {
      setError('Укажите тему и значение записи памяти.');
      return;
    }
    if (memorySensitive && !memoryExplicit) {
      setError('Для чувствительной записи нужно явное подтверждение.');
      return;
    }
    const cleanProjectId = memoryProjectId.trim();
    if (memoryScope === 'project' && !cleanProjectId) {
      setError('Для проектной записи укажите ID проекта.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch('/api/memory', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: memoryScope,
          ...(memoryScope === 'project' ? { projectId: cleanProjectId } : {}),
          kind,
          subject: cleanSubject,
          value: cleanValue,
          sourceId: 'ui:manual',
          ...(memorySensitive ? { sensitivity: 'sensitive' } : {}),
          ...(memoryExplicit ? { explicit: true } : {}),
        }),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { memory: MemoryRecord; conflicts?: unknown[] };
      setMemories((previous) => [data.memory, ...previous.filter((item) => item.id !== data.memory.id)]);
      setSubject('');
      setValue('');
      setMemorySensitive(false);
      setMemoryExplicit(false);
      if (data.memory.status === 'active') {
        setNotice('Запись создана и активна. Она станет доступна в чате при включённой «Памяти в ответах».');
      } else if ((data.conflicts?.length ?? 0) > 0) {
        setNotice('Запись создана как предложение. Есть конфликт с активной записью: автоматическое замещение не выполняется. При подтверждении выберите замещаемые записи вручную.');
      } else {
        setNotice('Запись создана как предложение. Проверьте её и подтвердите или отклоните.');
      }
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function actOnMemory(
    id: string,
    version: number,
    action: 'confirm' | 'reject',
    supersedeConflictIds: readonly string[] = [],
  ): Promise<boolean> {
    if (busy) return false;
    const replacing = action === 'confirm' && supersedeConflictIds.length > 0;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/memory/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(action === 'confirm'
          ? buildMemoryConfirmBody(version, supersedeConflictIds)
          : { action, expectedVersion: version }),
      });
      if (handleAuth(response)) return false;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { memory: MemoryRecord };
      setConflictPrompt(null);
      if (replacing) {
        await loadMemories();
        setNotice('Запись подтверждена и активна. Выбранные конфликтующие записи замещены.');
      } else {
        setMemories((previous) => previous.map((item) => (item.id === id ? data.memory : item)));
        setNotice(action === 'confirm' ? 'Запись подтверждена и активна.' : 'Запись отклонена и не будет использоваться в ответах.');
      }
      return true;
    } catch (reason: unknown) {
      setError(shortError(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function requestMemoryConfirm(memory: MemoryRecord) {
    if (busy) return;
    const candidates = findMemoryConflictsNow(memories, memory);
    if (candidates.length === 0) {
      void actOnMemory(memory.id, memory.version, 'confirm');
      return;
    }
    setError('');
    setNotice('');
    setConflictPrompt({
      memoryId: memory.id,
      version: memory.version,
      subject: memory.subject,
      candidates,
      selected: [],
    });
  }

  function toggleConflictCandidate(id: string) {
    setConflictPrompt((previous) => {
      if (!previous) return previous;
      const selected = previous.selected.includes(id)
        ? previous.selected.filter((item) => item !== id)
        : [...previous.selected, id];
      return { ...previous, selected };
    });
  }

  async function confirmWithSupersede() {
    if (busy || !conflictPrompt) return;
    const allIds = conflictPrompt.candidates.map((candidate) => candidate.id);
    if (!allIds.every((id) => conflictPrompt.selected.includes(id))) {
      setError('Отметьте все конфликтующие записи, чтобы разрешить замещение.');
      return;
    }
    const ok = await actOnMemory(conflictPrompt.memoryId, conflictPrompt.version, 'confirm', allIds);
    if (ok) setConflictPrompt(null);
  }

  async function forgetMemoryEntry(memory: MemoryRecord) {
    if (busy) return;
    if (!window.confirm(`Удалить запись памяти «${memory.subject}» без возможности восстановления?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/memory/${encodeURIComponent(memory.id)}`, { method: 'DELETE' });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      setMemories((previous) => previous.filter((item) => item.id !== memory.id));
      setConflictPrompt((previous) => (previous?.memoryId === memory.id ? null : previous));
      setNotice('Запись памяти удалена.');
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function selectKnowledgeFile(file: File | null) {
    setError('');
    setNotice('');
    setPendingFile(null);
    if (!file) return;
    if (editing) {
      setError('Импорт файла доступен только для нового источника.');
      return;
    }
    if (file.size < 1) {
      setError('Выбран пустой файл.');
      return;
    }
    if (file.size > 1_500_000) {
      setError('Файл больше 1,5 МБ: уменьшите документ или вставьте текст вручную.');
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      const chunk = 0x8000;
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
      }
      setPendingFile({ name: file.name, base64: window.btoa(binary), size: file.size });
      if (!displayName.trim()) setDisplayName(file.name.replace(/\.[^.]+$/, '').slice(0, 300));
    } catch {
      setError('Не удалось прочитать выбранный файл.');
    }
  }

  async function saveKnowledge() {
    if (busy) return;
    const cleanName = displayName.trim();
    const importingFile = !editing && pendingFile !== null;
    if (!cleanName || (!importingFile && !documentText.trim())) {
      setError(importingFile ? 'Укажите название документа.' : 'Укажите название и текст документа.');
      return;
    }
    if (knowledgeSensitivity === 'sensitive' && !knowledgeExplicit) {
      setError('Для чувствительного документа нужно явное подтверждение.');
      return;
    }
    const cleanProjectId = knowledgeProjectId.trim();
    if (knowledgeScope === 'project' && !cleanProjectId) {
      setError('Для проектного источника укажите ID проекта.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const sourceId = editing ? editing.id : `ui_${crypto.randomUUID().replace(/-/g, '')}`;
      const localPath = editing ? editing.localPath : `manual://${sourceId}`;
      const response = importingFile && pendingFile
        ? await apiFetch('/api/knowledge/import', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              scope: knowledgeScope,
              ...(knowledgeScope === 'project' ? { projectId: cleanProjectId } : {}),
              displayName: cleanName,
              filename: pendingFile.name,
              contentBase64: pendingFile.base64,
              ...(knowledgeSensitivity === 'sensitive'
                ? { sensitivity: 'sensitive', explicitSensitive: knowledgeExplicit }
                : { sensitivity: 'normal' }),
            }),
          })
        : await apiFetch('/api/knowledge', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              sourceId,
              scope: knowledgeScope,
              ...(knowledgeScope === 'project' ? { projectId: cleanProjectId } : {}),
              displayName: cleanName,
              localPath,
              text: documentText,
              ...(editing ? { expectedVersion: editing.activeVersion } : {}),
              ...(knowledgeSensitivity === 'sensitive'
                ? { sensitivity: 'sensitive', explicitSensitive: knowledgeExplicit }
                : { sensitivity: 'normal' }),
            }),
          });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as {
        result: { sourceId: string; version: number; unchanged: boolean; chunkCount: number };
        imported?: { filename: string; format: string; parserVersion: string; bytes: number; extractedChars: number };
      };
      const { result } = data;
      resetKnowledgeForm();
      await loadSources();
      setNotice(result.unchanged
        ? 'Текст не изменился: создана новая версия не требуется.'
        : data.imported
          ? `Файл «${data.imported.filename}» импортирован (${data.imported.format}, ${data.imported.extractedChars} символов): версия ${result.version}, фрагментов ${result.chunkCount}.`
          : `Источник сохранён: версия ${result.version}, фрагментов ${result.chunkCount}.`);
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  function startEditingSource(source: KnowledgeSource) {
    setEditing(source);
    setDisplayName(source.displayName);
    setDocumentText('');
    setKnowledgeSensitivity(source.sensitivity);
    setKnowledgeExplicit(false);
    setKnowledgeScope(source.scope);
    setKnowledgeProjectId(source.projectId ?? '');
    setPendingFile(null);
    setResults([]);
    setSearched(false);
    setError('');
    setNotice('Введите новый текст документа. Будет создана следующая версия; старая версия сохранится как замещённая.');
  }

  async function markSourceStale(source: KnowledgeSource) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/knowledge/${encodeURIComponent(source.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'mark_stale' }),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      await loadSources();
      setNotice('Источник помечен как устаревший.');
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function deleteKnowledgeSource(source: KnowledgeSource) {
    if (busy) return;
    if (!window.confirm(`Удалить источник «${source.displayName}» и все его версии/фрагменты?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/knowledge/${encodeURIComponent(source.id)}`, { method: 'DELETE' });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      if (editing?.id === source.id) resetKnowledgeForm();
      setResults((previous) => previous.filter((item) => item.sourceId !== source.id));
      await loadSources();
      setNotice('Источник знаний удалён.');
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function searchKnowledgeBase() {
    const cleanQuery = query.trim();
    if (!cleanQuery) {
      setError('Введите поисковый запрос.');
      return;
    }
    const cleanProjectId = knowledgeProjectId.trim();
    if (knowledgeScope === 'project' && !cleanProjectId) {
      setError('Для поиска по проекту укажите ID проекта.');
      return;
    }
    setSearching(true);
    setError('');
    try {
      const params = new URLSearchParams({ q: cleanQuery, scope: knowledgeScope, limit: '8' });
      if (knowledgeScope === 'project') params.set('projectId', cleanProjectId);
      if (knowledgeSearchMode === 'hybrid') params.set('mode', 'hybrid');
      const response = await apiFetch(`/api/knowledge?${params.toString()}`);
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { results?: KnowledgeResult[] };
      setResults(data.results ?? []);
      setSearched(true);
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setSearching(false);
    }
  }

  return (
    <section className="memory-board" aria-label="Память и знания">
      <div className="jobs-head">
        <div>
          <span className="eyebrow">ЛОКАЛЬНЫЕ ЗНАНИЯ</span>
          <h2>Память и знания</h2>
        </div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть панель памяти и знаний">
          <X size={16} />
        </button>
      </div>
      <p className="jobs-note">
        Только локальные данные владельца. Запись памяти по умолчанию создаётся как предложение и не используется в ответах до подтверждения.
        В обычном чате при включённых переключателях контекста используются выбранные в настройках область и записи без sensitive-данных; проектная область добавляет только выбранный проект к глобальным записям.
      </p>

      <div className="memory-tabs" role="tablist" aria-label="Разделы памяти и знаний">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'memory'}
          className={`memory-tab ${tab === 'memory' ? 'active' : ''}`}
          onClick={() => { setTab('memory'); setError(''); setNotice(''); }}
        >
          <Brain size={15} /> Память
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'knowledge'}
          className={`memory-tab ${tab === 'knowledge' ? 'active' : ''}`}
          onClick={() => { setTab('knowledge'); setError(''); setNotice(''); }}
        >
          <BookOpenText size={15} /> Знания
        </button>
      </div>

      {error && <div className="jobs-error" role="alert">{error}</div>}
      {notice && <div className="jobs-notice" role="status">{notice}</div>}

      {tab === 'memory' ? (
        <div className="memory-layout">
          <form
            className="memory-card"
            onSubmit={(event) => { event.preventDefault(); void createMemoryEntry(); }}
          >
            <h3><Brain size={14} /> Новая запись памяти</h3>
            <label className="memory-field">
              <span>Тема</span>
              <input
                value={subject}
                onChange={(event) => setSubject(event.target.value)}
                placeholder="Например: стиль-ответов"
                maxLength={200}
                disabled={busy}
              />
            </label>
            <label className="memory-field">
              <span>Тип</span>
              <select value={kind} onChange={(event) => setKind(event.target.value as MemoryKind)} disabled={busy}>
                {Object.entries(KIND_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </label>
            <label className="memory-field">
              <span>Область</span>
              <select
                value={memoryScope}
                onChange={(event) => setMemoryScope(event.target.value as 'global' | 'project')}
                disabled={busy}
              >
                <option value="global">Глобальная</option>
                <option value="project">Проект</option>
              </select>
            </label>
            {memoryScope === 'project' && (
              <label className="memory-field">
                <span>ID проекта</span>
                <input
                  value={memoryProjectId}
                  onChange={(event) => setMemoryProjectId(event.target.value)}
                  placeholder="Например: learn-harness-app"
                  maxLength={200}
                  disabled={busy}
                />
              </label>
            )}
            <label className="memory-field">
              <span>Значение</span>
              <textarea
                value={value}
                onChange={(event) => setValue(event.target.value)}
                placeholder="Короткий проверенный факт, решение или предпочтение"
                rows={4}
                maxLength={8000}
                disabled={busy}
              />
            </label>
            <label className="memory-check">
              <input
                type="checkbox"
                checked={memorySensitive}
                onChange={(event) => setMemorySensitive(event.target.checked)}
                disabled={busy}
              />
              <span>Чувствительная запись (не попадёт в обычный чат)</span>
            </label>
            <label className="memory-check">
              <input
                type="checkbox"
                checked={memoryExplicit}
                onChange={(event) => setMemoryExplicit(event.target.checked)}
                disabled={busy}
              />
              <span>Подтверждаю сейчас и разрешаю сразу сделать активной</span>
            </label>
            <button type="submit" className="jobs-primary memory-submit" disabled={busy}>
              <Check size={14} /> {busy ? 'Сохранение…' : 'Создать запись'}
            </button>
            <p className="jobs-note">В обычный чат подключаются только глобальные активные нечувствительные записи; проектные доступны через API с scope=project. Чувствительные записи требуют явного согласия и в чат не подключаются.</p>
          </form>

          <div className="memory-card">
            <h3>
              <Brain size={14} /> Записи
              <button type="button" className="memory-icon-button" onClick={() => void loadMemories()} disabled={memoriesLoading} aria-label="Обновить список памяти">
                <RefreshCw size={13} />
              </button>
            </h3>
            {conflictPrompt && (
              <div className="memory-conflict" role="alert">
                <b>Конфликт записи «{conflictPrompt.subject}»</b>
                <p className="jobs-note">Чтобы подтвердить новую запись, отметьте все перечисленные активные записи как замещаемые. Без явного выбора подтверждение не выполняется.</p>
                <ul className="memory-conflict-list">
                  {conflictPrompt.candidates.map((candidate) => (
                    <li key={candidate.id}>
                      <label className="memory-check">
                        <input
                          type="checkbox"
                          checked={conflictPrompt.selected.includes(candidate.id)}
                          onChange={() => toggleConflictCandidate(candidate.id)}
                          disabled={busy}
                        />
                        <span><code>{candidate.id}</code> · {candidate.value} (версия {candidate.version})</span>
                      </label>
                    </li>
                  ))}
                </ul>
                <div className="memory-form-actions">
                  <button
                    type="button"
                    className="job-action danger"
                    onClick={() => void confirmWithSupersede()}
                    disabled={busy || conflictPrompt.selected.length !== conflictPrompt.candidates.length}
                  >
                    <Check size={13} /> Подтвердить и заместить выбранные
                  </button>
                  <button type="button" className="job-action" onClick={() => setConflictPrompt(null)} disabled={busy}>
                    Отмена
                  </button>
                </div>
              </div>
            )}
            {memoriesLoading && memories.length === 0 && <p className="jobs-empty">Загружаем память…</p>}
            {!memoriesLoading && memories.length === 0 && (
              <p className="jobs-empty">Записей памяти пока нет. Создайте первую запись слева.</p>
            )}
            <ul className="memory-list">
              {memories.map((memory) => (
                <li className={`memory-item ${memory.status}`} key={memory.id}>
                  <div className="memory-item-head">
                    <b>{memory.subject}</b>
                    <span className={`job-status-badge ${memory.status === 'active' ? 'completed' : memory.status === 'proposed' ? 'queued' : ''}`}>
                      {MEMORY_STATUS_LABELS[memory.status] ?? memory.status}
                    </span>
                  </div>
                  <p className="memory-item-value">{memory.value}</p>
                  <div className="memory-item-meta">
                    {KIND_LABELS[memory.kind]} · {memory.scope === 'global' ? 'глобальная' : `проект ${memory.projectId ?? '—'}`} · версия {memory.version}
                    {memory.sensitivity === 'sensitive' ? ' · sensitive' : ''}
                    {memory.expiresAt ? ` · до ${formatWhen(memory.expiresAt)}` : ''}
                  </div>
                  <div className="memory-item-actions">
                    {(memory.status === 'proposed' || memory.status === 'confirmed') && (
                      <>
                        <button type="button" className="job-action" onClick={() => requestMemoryConfirm(memory)} disabled={busy}>
                          <Check size={13} /> Подтвердить
                        </button>
                        <button type="button" className="job-action danger" onClick={() => void actOnMemory(memory.id, memory.version, 'reject')} disabled={busy}>
                          <X size={13} /> Отклонить
                        </button>
                      </>
                    )}
                    <button type="button" className="job-action danger" onClick={() => void forgetMemoryEntry(memory)} disabled={busy}>
                      <Trash2 size={13} /> Удалить
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : (
        <div className="memory-layout">
          <div className="memory-side">
            <form
              className="memory-card"
              onSubmit={(event) => { event.preventDefault(); void saveKnowledge(); }}
            >
              <h3><BookOpenText size={14} /> {editing ? 'Новая версия источника' : 'Импорт текста в знания'}</h3>
              {editing && (
                <p className="jobs-note">
                  Редактируется источник <code>{editing.id}</code> (активная версия {editing.activeVersion}). Ключ и путь источника сохраняются.
                </p>
              )}
              <label className="memory-field">
                <span>Область</span>
                <select
                  value={knowledgeScope}
                  onChange={(event) => {
                    setKnowledgeScope(event.target.value as 'global' | 'project');
                    setResults([]);
                    setSearched(false);
                  }}
                  disabled={busy || editing !== null}
                >
                  <option value="global">Глобальная</option>
                  <option value="project">Проект</option>
                </select>
              </label>
              {knowledgeScope === 'project' && (
                <label className="memory-field">
                  <span>ID проекта</span>
                  <input
                    value={knowledgeProjectId}
                    onChange={(event) => {
                      setKnowledgeProjectId(event.target.value);
                      setResults([]);
                      setSearched(false);
                    }}
                    placeholder="Например: learn-harness-app"
                    maxLength={200}
                    disabled={busy || editing !== null}
                  />
                </label>
              )}
              <label className="memory-field">
                <span>Название</span>
                <input
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  placeholder="Например: Регламент дежурств"
                  maxLength={300}
                  disabled={busy}
                />
              </label>
              <label className="memory-field">
                <span>Текст документа</span>
                <textarea
                  value={documentText}
                  onChange={(event) => setDocumentText(event.target.value)}
                  placeholder={editing ? 'Вставьте новую редакцию текста…' : 'Вставьте текст, который нужно искать локально…'}
                  rows={8}
                  maxLength={1_500_000}
                  disabled={busy}
                />
              </label>
              {!editing && (
                <label className="memory-field memory-file">
                  <span><FileUp size={12} /> Или импортируйте файл (TXT, MD, CSV, код, DOCX, XLSX, текстовый PDF)</span>
                  <input
                    type="file"
                    accept=".txt,.md,.markdown,.csv,.tsv,.json,.jsonl,.log,.py,.ts,.tsx,.js,.jsx,.mjs,.cjs,.sql,.css,.html,.htm,.xml,.yaml,.yml,.toml,.ini,.cfg,.conf,.sh,.ps1,.go,.rs,.java,.c,.h,.cpp,.hpp,.cs,.php,.rb,.swift,.kt,.scala,.gradle,.properties,.docx,.xlsx,.pdf"
                    onChange={(event) => { void selectKnowledgeFile(event.target.files?.[0] ?? null); event.target.value = ''; }}
                    disabled={busy}
                  />
                  {pendingFile && (
                    <span className="memory-file-note">
                      Выбран файл «{pendingFile.name}» ({(pendingFile.size / 1024).toFixed(1)} КБ). При отправке сервер извлечёт текст; файл с диска напрямую не читается.
                      <button type="button" className="job-action" onClick={() => setPendingFile(null)} disabled={busy}>Убрать файл</button>
                    </span>
                  )}
                </label>
              )}
              <label className="memory-field">
                <span>Чувствительность</span>
                <select
                  value={knowledgeSensitivity}
                  onChange={(event) => setKnowledgeSensitivity(event.target.value as 'normal' | 'sensitive')}
                  disabled={busy}
                >
                  <option value="normal">Обычный документ</option>
                  <option value="sensitive">Чувствительный документ</option>
                </select>
              </label>
              {knowledgeSensitivity === 'sensitive' && (
                <label className="memory-check">
                  <input
                    type="checkbox"
                    checked={knowledgeExplicit}
                    onChange={(event) => setKnowledgeExplicit(event.target.checked)}
                    disabled={busy}
                  />
                  <span>Явно согласен индексировать чувствительный документ (в чат он не попадёт)</span>
                </label>
              )}
              <div className="memory-form-actions">
                <button type="submit" className="jobs-primary memory-submit" disabled={busy}>
                  <Check size={14} /> {busy ? 'Сохранение…' : editing ? 'Сохранить новую версию' : 'Добавить в знания'}
                </button>
                {editing && (
                  <button type="button" className="job-action" onClick={resetKnowledgeForm} disabled={busy}>
                    Отмена
                  </button>
                )}
              </div>
              <p className="jobs-note">Можно вставить текст или импортировать локальный файл до 1,5 МБ: TXT/MD/CSV/код читаются как UTF-8, DOCX/XLSX/текстовый PDF разбираются на сервере без исполнения макросов и ссылок. Произвольные файлы с диска по пути не читаются. В обычный чат не подключаются проектные и чувствительные источники; область и ID проекта у существующего источника при создании новой версии не меняются.</p>
            </form>

            <div className="memory-card">
              <h3><Search size={14} /> Поиск по знаниям</h3>
              <label className="memory-field">
                <span>Режим поиска</span>
                <select
                  value={knowledgeSearchMode}
                  onChange={(event) => setKnowledgeSearchMode(event.target.value as 'lexical' | 'hybrid')}
                  disabled={searching}
                >
                  <option value="lexical">Лексический (FTS5)</option>
                  <option value="hybrid">Гибридный (FTS5 + локальные embeddings)</option>
                </select>
              </label>
              <label className="memory-field">
                <span>Запрос ({knowledgeScope === 'global' ? 'глобальные' : 'проектные'} обычные фрагменты)</span>
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Слова для локального полнотекстового поиска"
                  maxLength={1000}
                  disabled={searching}
                />
              </label>
              <button type="button" className="jobs-primary memory-submit" onClick={() => void searchKnowledgeBase()} disabled={searching}>
                <Search size={14} /> {searching ? 'Ищем…' : 'Найти'}
              </button>
              <p className="jobs-note">Поиск идёт по выбранной выше области: {knowledgeScope === 'global' ? 'глобальной' : `проект ${knowledgeProjectId.trim() || '—'}`}. Чувствительные фрагменты в выдачу не включаются. {knowledgeSearchMode === 'hybrid' ? 'Гибридный режим использует локальную модель эмбеддингов (KNOWLEDGE_EMBEDDING_MODEL); без неё сервер вернёт ошибку, лексический поиск не подменяется молча. В гибридную выдачу входят только индексированные с эмбеддингами фрагменты области.' : 'Лексический режим ищет по словам через FTS5 и не требует модели эмбеддингов.'}</p>
              {searched && results.length === 0 && <p className="jobs-empty">Ничего не найдено среди {knowledgeScope === 'global' ? 'глобальных' : 'проектных'} обычных фрагментов.</p>}
              <ul className="memory-search-results">
                {results.map((result) => (
                  <li key={result.chunkId}>
                    <div className="memory-item-head">
                      <b>{result.source.displayName}</b>
                      <span className="memory-item-meta">v{result.sourceVersion} · чанк {result.chunkIndex + 1}</span>
                    </div>
                    <p className="memory-item-value">{result.content}</p>
                    <div className="memory-item-meta">citations: {result.sourceId} / v{result.sourceVersion} / {result.chunkId} · locator {unknownToText(result.locator)}</div>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <div className="memory-card">
            <h3>
              <BookOpenText size={14} /> Источники
              <button type="button" className="memory-icon-button" onClick={() => void loadSources()} disabled={sourcesLoading} aria-label="Обновить список источников">
                <RefreshCw size={13} />
              </button>
            </h3>
            {sourcesLoading && sources.length === 0 && <p className="jobs-empty">Загружаем источники…</p>}
            {!sourcesLoading && sources.length === 0 && (
              <p className="jobs-empty">Источников знаний пока нет. Вставьте текст документа слева.</p>
            )}
            <ul className="memory-list">
              {sources.map((source) => (
                <li className={`memory-item ${source.status}`} key={source.id}>
                  <div className="memory-item-head">
                    <b>{source.displayName}</b>
                    <span className={`job-status-badge ${source.status === 'ready' ? 'completed' : 'queued'}`}>
                      {SOURCE_STATUS_LABELS[source.status] ?? source.status}
                    </span>
                  </div>
                  <div className="memory-item-meta">
                    {source.scope === 'global' ? 'глобальный' : `проект ${source.projectId ?? '—'}`} · версия {source.activeVersion} · фрагментов {source.chunkCount}
                    {source.sensitivity === 'sensitive' ? ' · sensitive' : ''} · обновлён {formatWhen(source.updatedAt)}
                  </div>
                  <div className="memory-item-meta"><code>{source.id}</code></div>
                  <div className="memory-item-actions">
                    <button type="button" className="job-action" onClick={() => startEditingSource(source)} disabled={busy}>
                      <Pencil size={13} /> Новая версия
                    </button>
                    {source.status === 'ready' && (
                      <button type="button" className="job-action" onClick={() => void markSourceStale(source)} disabled={busy}>
                        Пометить устаревшим
                      </button>
                    )}
                    <button type="button" className="job-action danger" onClick={() => void deleteKnowledgeSource(source)} disabled={busy}>
                      <Trash2 size={13} /> Удалить
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
