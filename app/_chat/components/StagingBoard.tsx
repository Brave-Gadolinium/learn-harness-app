'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  FileDiff,
  FilePlus2,
  PenLine,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  applyJobBody,
  findActiveStagingApply,
  findStagingApprovals,
  formatStagingBytes,
  isStagingEditable,
  prepareApplyJobBody,
  stagingChangeLabel,
  stagingStatusLabel,
  type StagingApplyView,
  type StagingApprovalView,
  type StagingDiffView,
  type StagingSessionView,
} from '@/lib/staging-presentation';

type Approval = StagingApprovalView & {
  createdAt?: number;
  expiresAt?: number;
  toolId?: string;
};

type StagingDetail = {
  session: StagingSessionView;
  diff: StagingDiffView | null;
  applies: StagingApplyView[];
};

type FileReadResponse = {
  path: string;
  exists: boolean;
  size: number | null;
  content: string | null;
  binary: boolean;
};

type StagingBoardProps = {
  apiFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onUnauthorized: () => void;
  onClose: () => void;
  onOpenApprovals?: () => void;
};

function formatWhen(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('ru-RU');
}

function shortError(reason: unknown): string {
  return reason instanceof Error ? reason.message : 'Не удалось выполнить запрос к серверу.';
}

function statusDotClass(status: string): string {
  if (status === 'applied') return 'completed';
  if (status === 'discarded') return 'cancelled';
  return 'running';
}

export default function StagingBoard({ apiFetch, onUnauthorized, onClose, onOpenApprovals }: StagingBoardProps) {
  const [sessions, setSessions] = useState<StagingSessionView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<StagingDetail | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [fileLoading, setFileLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pathInput, setPathInput] = useState('');
  const [content, setContent] = useState('');
  const [binaryPath, setBinaryPath] = useState<string | null>(null);
  const [preparedDiffHash, setPreparedDiffHash] = useState<string | null>(null);
  const [applyRequestedFor, setApplyRequestedFor] = useState<string | null>(null);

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

  const loadSessions = useCallback(async () => {
    setLoading(true);
    try {
      const response = await apiFetch('/api/staging?limit=100');
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { sessions?: StagingSessionView[] };
      const next = Array.isArray(data.sessions) ? data.sessions : [];
      setSessions(next);
      setSelectedId((previous) => (
        previous && next.some((item) => item.id === previous) ? previous : next[0]?.id ?? null
      ));
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setLoading(false);
    }
  }, [apiFetch, handleAuth, readError]);

  const loadDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    try {
      const response = await apiFetch(`/api/staging/${encodeURIComponent(id)}`);
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as {
        session?: StagingSessionView;
        diff?: StagingDiffView | null;
        applies?: StagingApplyView[];
      };
      if (!data.session) throw new Error('Сервер не вернул staging-сессию.');
      setDetail({
        session: data.session,
        diff: data.diff ?? null,
        applies: Array.isArray(data.applies) ? data.applies : [],
      });
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setDetailLoading(false);
    }
  }, [apiFetch, handleAuth, readError]);

  const loadApprovals = useCallback(async () => {
    try {
      const response = await apiFetch('/api/approvals?limit=200');
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { approvals?: Approval[] };
      setApprovals(Array.isArray(data.approvals) ? data.approvals : []);
    } catch (reason: unknown) {
      setError(shortError(reason));
    }
  }, [apiFetch, handleAuth, readError]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadSessions(); }, 0);
    return () => window.clearTimeout(timer);
  }, [loadSessions]);

  useEffect(() => {
    if (!selectedId) return;
    const timer = window.setTimeout(() => {
      void loadDetail(selectedId);
      void loadApprovals();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [selectedId, loadDetail, loadApprovals]);

  function resetEditor() {
    setPathInput('');
    setContent('');
    setBinaryPath(null);
    setPreparedDiffHash(null);
    setApplyRequestedFor(null);
  }

  function selectSession(id: string) {
    if (id === selectedId) return;
    setSelectedId(id);
    setError('');
    setNotice('');
    resetEditor();
  }

  async function refreshAll() {
    setError('');
    await loadSessions();
    if (selectedId) {
      await loadDetail(selectedId);
      await loadApprovals();
    }
  }

  async function createStaging() {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch('/api/staging', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { session?: StagingSessionView };
      if (!data.session) throw new Error('Сервер не вернул созданную staging-сессию.');
      const created = data.session;
      resetEditor();
      setSessions((previous) => [created, ...previous.filter((item) => item.id !== created.id)]);
      setSelectedId(created.id);
      setNotice('Staging-копия создана. Рабочая область не изменена: изменения применяются только после разрешения владельца и задания worker.');
      await loadSessions();
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function openStagingFile(path: string) {
    if (!selectedId || !detail || !isStagingEditable(detail.session.status) || busy || fileLoading) return;
    setFileLoading(true);
    setError('');
    setNotice('');
    setPathInput(path);
    try {
      const response = await apiFetch(
        `/api/staging/${encodeURIComponent(selectedId)}/file?path=${encodeURIComponent(path)}`,
      );
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as FileReadResponse;
      if (data.exists) {
        setContent(data.content ?? '');
        setBinaryPath(data.binary ? data.path : null);
        if (data.binary) {
          setNotice('Файл не является текстом UTF-8: редактирование в панели недоступно, чтобы не повредить двоичные данные.');
        } else {
          setNotice(`Файл ${data.path} загружен из staging-копии (${formatStagingBytes(data.size)}).`);
        }
      } else {
        setContent('');
        setBinaryPath(null);
        setNotice('Файла нет в staging-копии. Можно создать его текстом или удалить из снимка.');
      }
    } catch (reason: unknown) {
      setError(shortError(reason));
      setContent('');
      setBinaryPath(null);
    } finally {
      setFileLoading(false);
    }
  }

  function startNewFile() {
    setPathInput('');
    setContent('');
    setBinaryPath(null);
    setError('');
    setNotice('Введите относительный POSIX-путь (например, src/example.ts) и текст файла. Запись идёт только в staging-копию.');
  }

  async function saveFile() {
    if (busy || !selectedId || !detail || !isStagingEditable(detail.session.status)) return;
    const path = pathInput.trim();
    if (!path) {
      setError('Укажите относительный путь файла в staging-копии.');
      return;
    }
    if (binaryPath !== null && path === binaryPath) {
      setError('Двоичный файл нельзя перезаписать через текстовый редактор панели.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/staging/${encodeURIComponent(selectedId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'write_file', path, content }),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { file?: { path: string; size: number } };
      const savedPath = data.file?.path ?? path;
      setPathInput(savedPath);
      setBinaryPath(null);
      setPreparedDiffHash(null);
      setApplyRequestedFor(null);
      setNotice(`Файл ${savedPath} записан только в staging-копию (${formatStagingBytes(data.file?.size)}). Рабочая область не изменена.`);
      await Promise.all([loadDetail(selectedId), loadApprovals()]);
      await loadSessions();
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function deleteFile() {
    if (busy || !selectedId || !detail || !isStagingEditable(detail.session.status)) return;
    const path = pathInput.trim();
    if (!path) {
      setError('Укажите путь файла, который нужно удалить из staging-копии.');
      return;
    }
    if (!window.confirm(`Удалить «${path}» из staging-копии? Рабочая область не изменится.`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/staging/${encodeURIComponent(selectedId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'delete_file', path }),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { file?: { path: string; deleted: boolean } };
      setContent('');
      setBinaryPath(null);
      setPreparedDiffHash(null);
      setApplyRequestedFor(null);
      setNotice(data.file?.deleted
        ? `Файл ${data.file.path} удалён только из staging-копии. Рабочая область не изменена.`
        : 'Файла не было в staging-копии: diff не изменился.');
      await Promise.all([loadDetail(selectedId), loadApprovals()]);
      await loadSessions();
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function discardStaging() {
    if (busy || !selectedId || !detail || !isStagingEditable(detail.session.status)) return;
    if (!window.confirm('Отменить staging-сессию и удалить её копию? Рабочая область не изменится.')) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/staging/${encodeURIComponent(selectedId)}`, { method: 'DELETE' });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      resetEditor();
      setNotice('Staging-сессия отменена, её копия удалена. Рабочая область не изменялась.');
      await Promise.all([loadDetail(selectedId), loadApprovals()]);
      await loadSessions();
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function requestPrepare() {
    if (busy || !selectedId || !detail || !isStagingEditable(detail.session.status)) return;
    const diff = detail.diff;
    if (!diff || diff.entries.length === 0) {
      setError('В staging-копии нет изменений для согласования.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch('/api/jobs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify(prepareApplyJobBody(selectedId)),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      setPreparedDiffHash(diff.diffHash);
      setApplyRequestedFor(null);
      setNotice('Задание подготовки согласования поставлено в очередь. После его выполнения worker (статус waiting_approval) откройте «Согласования» и разрешите изменение.');
      await loadApprovals();
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function applyApproved(approvalId: string) {
    if (busy || !selectedId || !detail || !isStagingEditable(detail.session.status)) return;
    const diff = detail.diff;
    if (!diff) return;
    const current = findStagingApprovals(approvals, selectedId, diff.diffHash).approved;
    if (!current || current.id !== approvalId) {
      setError('Одобренное согласование для текущего diff больше не актуально. Обновите панель.');
      return;
    }
    if (!window.confirm('Применить текущий diff к рабочей области? Будет создано задание worker; одноразовое согласование расходуется только при фактическом применении.')) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch('/api/jobs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify(applyJobBody(selectedId, approvalId)),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      setApplyRequestedFor(approvalId);
      setNotice('Задание применения поставлено в очередь. Worker применит файлы и погасит согласование один раз; обновите панель после выполнения.');
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function rollbackApplied(applyId: string) {
    if (busy || !selectedId || !detail || detail.session.status !== 'applied') return;
    if (!window.confirm('Откатить применённые изменения? Будут восстановлены только затронутые файлы из резервной копии; если рабочая область изменилась после применения, сервер откажет. Staging-сессия снова станет открытой.')) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/staging/${encodeURIComponent(selectedId)}/rollback`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ applyId }),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      resetEditor();
      setNotice('Применение откатено: рабочая область восстановлена, staging-сессия снова открыта.');
      await Promise.all([loadDetail(selectedId), loadApprovals()]);
      await loadSessions();
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  const editable = detail ? isStagingEditable(detail.session.status) : false;
  const activeApply = detail ? findActiveStagingApply(detail.applies) : null;
  const diff = detail?.diff ?? null;
  const matchedApprovals = selectedId && diff
    ? findStagingApprovals(approvals, selectedId, diff.diffHash)
    : { pending: null as Approval | null, approved: null as Approval | null };
  const binaryBlocked = binaryPath !== null && pathInput.trim() === binaryPath;
  const hasDiff = Boolean(diff && diff.entries.length > 0);

  return (
    <section className="jobs-board staging-board" aria-label="Staging рабочей области">
      <div className="jobs-head">
        <div>
          <span className="eyebrow">ИЗОЛИРОВАННАЯ КОПИЯ</span>
          <h2>Staging рабочей области</h2>
        </div>
        <button type="button" className="secondary-button" onClick={onClose}>
          <X size={15} /> К чату
        </button>
      </div>
      <p className="jobs-note">
        Staging создаёт копию разрешённых файлов в пределах <code>AGENT_WORKSPACE_ROOTS</code>.
        Все правки ниже записываются только в копию. Рабочая область изменится только после того,
        как владелец разрешит согласование и запущенный worker выполнит отдельное задание применения.
      </p>
      <div className="jobs-actions">
        <button type="button" className="new-chat-button jobs-primary" onClick={() => void createStaging()} disabled={busy}>
          <FilePlus2 size={15} /> Создать staging
        </button>
        <button type="button" className="secondary-button" onClick={() => void refreshAll()} disabled={loading || detailLoading}>
          <RefreshCw size={15} /> {loading || detailLoading ? 'Обновление…' : 'Обновить'}
        </button>
      </div>
      {error && <div className="error-note" role="alert">{error}<button onClick={() => setError('')} aria-label="Закрыть ошибку">×</button></div>}
      {notice && <div className="jobs-notice" role="status">{notice}</div>}
      <div className="jobs-layout">
        <div className="jobs-list" aria-label="Список staging-сессий">
          <h3><FileDiff size={15} /> Копии <span>{sessions.length}</span></h3>
          {sessions.length === 0 && <p className="jobs-empty">Staging-сессий пока нет. Создайте копию, чтобы подготовить безопасное изменение.</p>}
          <div className="jobs-list-items">
            {sessions.map((session) => (
              <button
                type="button"
                key={session.id}
                className={`job-row staging-row ${selectedId === session.id ? 'active' : ''}`}
                onClick={() => selectSession(session.id)}
                aria-pressed={selectedId === session.id}
              >
                <span className={`job-status-dot ${statusDotClass(session.status)}`} />
                <span className="job-row-main">
                  <b>{session.id.slice(0, 18)}…</b>
                  <small>{formatWhen(session.createdAt)}</small>
                </span>
                <span className={`job-status-badge ${session.status === 'open' ? 'running' : session.status === 'applied' ? 'completed' : 'cancelled'}`}>
                  {stagingStatusLabel(session.status)}
                </span>
              </button>
            ))}
          </div>
        </div>
        <div className="jobs-detail" aria-live="polite">
          {!selectedId ? (
            <p className="jobs-empty">Выберите staging-сессию слева или создайте новую копию.</p>
          ) : !detail ? (
            <p className="jobs-empty">Загрузка staging-сессии…</p>
          ) : (
            <>
              <div className="jobs-detail-head">
                <div>
                  <span className="eyebrow">STAGING {detail.session.id.slice(0, 8)}</span>
                  <h3>Копия рабочей области</h3>
                </div>
                <span className={`job-status-badge ${detail.session.status === 'open' ? 'running' : detail.session.status === 'applied' ? 'completed' : 'cancelled'}`}>
                  <FileDiff size={14} /> {stagingStatusLabel(detail.session.status)}
                </span>
              </div>
              <dl className="jobs-meta">
                <div><dt>ID</dt><dd><code>{detail.session.id}</code></dd></div>
                <div><dt>Рабочая область</dt><dd><code>{detail.session.workspaceRoot}</code></dd></div>
                <div><dt>Создана</dt><dd>{formatWhen(detail.session.createdAt)}</dd></div>
                <div><dt>Изменена</dt><dd>{formatWhen(detail.session.updatedAt)}</dd></div>
                {detail.session.appliedAt !== null && (
                  <div><dt>Применена</dt><dd>{formatWhen(detail.session.appliedAt)}</dd></div>
                )}
              </dl>
              {editable ? (
                <>
                  <div className="staging-section-head">
                    <h4><FileDiff size={14} /> Изменения <span>{diff?.entries.length ?? 0}</span></h4>
                    {diff && <code className="staging-diff-hash">diffHash {diff.diffHash.slice(0, 16)}…</code>}
                  </div>
                  {!hasDiff ? (
                    <p className="jobs-empty">Изменений пока нет. Выберите файл ниже или создайте новый текстовый файл.</p>
                  ) : (
                    <ul className="staging-diff-list" aria-label="Изменённые файлы">
                      {(diff?.entries ?? []).map((entry) => (
                        <li key={entry.path} className={`staging-diff-entry ${entry.change}`}>
                          <button
                            type="button"
                            className="staging-diff-button"
                            onClick={() => void openStagingFile(entry.path)}
                            disabled={busy || fileLoading}
                          >
                            <span className={`staging-change-badge ${entry.change}`}>{stagingChangeLabel(entry.change)}</span>
                            <code>{entry.path}</code>
                            <small>{formatStagingBytes(entry.beforeSize)} → {formatStagingBytes(entry.afterSize)}</small>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="staging-editor">
                    <div className="staging-section-head">
                      <h4><PenLine size={14} /> Файл в копии</h4>
                      <button type="button" className="job-action" onClick={startNewFile} disabled={busy || fileLoading}>
                        <FilePlus2 size={13} /> Новый файл
                      </button>
                    </div>
                    <label className="memory-field">
                      Относительный путь в рабочей области
                      <input
                        value={pathInput}
                        onChange={(event) => setPathInput(event.target.value)}
                        placeholder="src/example.ts"
                        maxLength={240}
                        disabled={busy || fileLoading}
                        spellCheck={false}
                      />
                    </label>
                    <label className="memory-field">
                      Содержимое файла (UTF-8)
                      <textarea
                        value={content}
                        onChange={(event) => setContent(event.target.value)}
                        placeholder="Текст, который будет записан только в staging-копию…"
                        rows={12}
                        disabled={busy || fileLoading || binaryBlocked}
                        spellCheck={false}
                      />
                    </label>
                    <div className="staging-editor-actions">
                      <button
                        type="button"
                        className="new-chat-button jobs-primary staging-save"
                        onClick={() => void saveFile()}
                        disabled={busy || fileLoading || !pathInput.trim() || binaryBlocked}
                      >
                        <Save size={14} /> Записать в копию
                      </button>
                      <button
                        type="button"
                        className="job-action danger"
                        onClick={() => void deleteFile()}
                        disabled={busy || fileLoading || !pathInput.trim()}
                      >
                        <Trash2 size={14} /> Удалить из копии
                      </button>
                      {binaryBlocked && <span className="staging-hint">Двоичный файл нельзя перезаписать текстом.</span>}
                    </div>
                  </div>
                  <div className="staging-apply">
                    <h4><ShieldCheck size={14} /> Применение к рабочей области</h4>
                    <p className="staging-hint">
                      Согласование привязано к текущему <code>diffHash</code>. После любой правки файлов в копии
                      запросите новое согласование: старое не совпадёт с изменённым diff.
                    </p>
                    {matchedApprovals.pending && (
                      <div className="staging-approval pending">
                        <b>Согласование ожидает решения владельца.</b>
                        <code>{matchedApprovals.pending.id}</code>
                        {onOpenApprovals && (
                          <button type="button" className="job-action" onClick={onOpenApprovals}>
                            <ShieldCheck size={13} /> Открыть согласования
                          </button>
                        )}
                      </div>
                    )}
                    {matchedApprovals.approved && !applyRequestedFor && (
                      <div className="staging-approval approved">
                        <b>Согласование разрешено — можно применить текущий diff.</b>
                        <code>{matchedApprovals.approved.id}</code>
                        <button
                          type="button"
                          className="new-chat-button jobs-primary staging-apply-button"
                          onClick={() => void applyApproved(matchedApprovals.approved!.id)}
                          disabled={busy}
                        >
                          <CheckCircle2 size={14} /> Применить изменения
                        </button>
                      </div>
                    )}
                    {!matchedApprovals.pending && !matchedApprovals.approved && (
                      <p className="staging-hint">
                        Актуального согласования для этого diff нет. «Запросить применение» создаст задание worker,
                        которое подготовит pending approval; само по себе оно файлы не меняет.
                      </p>
                    )}
                    <div className="staging-apply-actions">
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => void requestPrepare()}
                        disabled={busy || !hasDiff || Boolean(matchedApprovals.pending) || Boolean(matchedApprovals.approved) || Boolean(diff && preparedDiffHash === diff.diffHash)}
                      >
                        <Send size={14} /> Запросить применение
                      </button>
                      <button
                        type="button"
                        className="secondary-button staging-discard-button"
                        onClick={() => void discardStaging()}
                        disabled={busy}
                      >
                        <Trash2 size={14} /> Отменить staging
                      </button>
                    </div>
                    {diff && preparedDiffHash === diff.diffHash && !matchedApprovals.pending && !matchedApprovals.approved && (
                      <p className="staging-hint">
                        Задание подготовки уже поставлено. Approval появится после выполнения worker — обновите панель.
                        Если worker не запущен, задание останется в очереди.
                      </p>
                    )}
                  </div>
                </>
              ) : (
                <>
                <div className="jobs-notice">
                  {detail.session.status === 'applied'
                    ? 'Изменения этой staging-сессии применены к рабочей области. Повторное применение из этого состояния недоступно.'
                    : 'Staging-сессия отменена. Её копия удалена, рабочая область не изменялась.'}
                </div>
                {detail.session.status === 'applied' && (
                  <div className="staging-rollback">
                    <p className="staging-hint">
                      Откат — компенсирующее действие: сервер восстановит только затронутые файлы из резервной копии
                      и снова откроет staging-сессию. Если рабочая область изменилась после применения, откат будет
                      отклонён без изменения файлов.
                    </p>
                    {activeApply ? (
                      <>
                        <p className="staging-hint">
                          Активное применение: <code>{activeApply.id}</code>
                        </p>
                        <button
                          type="button"
                          className="secondary-button staging-rollback-button"
                          onClick={() => void rollbackApplied(activeApply.id)}
                          disabled={busy}
                        >
                          <RotateCcw size={14} /> Откатить применение
                        </button>
                      </>
                    ) : (
                      <p className="staging-hint">
                        Активное применение не найдено. Обновите панель; если статус остаётся «Применена», откат
                        недоступен.
                      </p>
                    )}
                  </div>
                )}
                </>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
