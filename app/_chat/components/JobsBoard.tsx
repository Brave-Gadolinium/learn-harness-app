'use client';

import { useCallback, useEffect, useState } from 'react';
import { Activity, CheckCircle2, Clock3, Play, RefreshCw, RotateCcw, Square, X } from 'lucide-react';

type JobStatus =
  | 'queued' | 'running' | 'needs_input' | 'waiting_approval' | 'paused'
  | 'interrupted' | 'blocked' | 'failed' | 'cancelled' | 'completed';

type Job = {
  id: string;
  kind: string;
  status: JobStatus;
  stage: string | null;
  attempt: number;
  maxAttempts: number;
  priority: number;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  cancelRequestedAt: number | null;
  result: unknown | null;
};

type JobEvent = {
  schemaVersion: number;
  runId: string;
  eventId: number;
  timestamp: number;
  kind: 'queued' | 'status' | 'stage' | 'done';
  stageId?: string;
  attempt?: number;
  payload: Record<string, unknown>;
};

type JobsBoardProps = {
  apiFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onUnauthorized: () => void;
  onClose: () => void;
};

const STATUS_LABELS: Record<JobStatus, string> = {
  queued: 'В очереди',
  running: 'Выполняется',
  needs_input: 'Нужны данные',
  waiting_approval: 'Ждёт подтверждения',
  paused: 'На паузе',
  interrupted: 'Прервано',
  blocked: 'Заблокировано',
  failed: 'Ошибка',
  cancelled: 'Отменено',
  completed: 'Завершено',
};

const TERMINAL: JobStatus[] = ['completed', 'failed', 'cancelled'];

const JOB_KIND_LABELS: Record<string, string> = {
  system: 'Системная проверка',
  evaluation: 'Проверка качества',
  agent: 'Одобренный инструмент',
};

function isTerminal(status: JobStatus): boolean {
  return TERMINAL.includes(status);
}

function formatWhen(ms: number | null): string {
  if (!ms) return '—';
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('ru-RU');
}

function shortError(error: unknown): string {
  return error instanceof Error ? error.message : 'Не удалось выполнить действие';
}

export default function JobsBoard({ apiFetch, onUnauthorized, onClose }: JobsBoardProps) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedJob, setSelectedJob] = useState<Job | null>(null);
  const [events, setEvents] = useState<JobEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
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

  const loadJobs = useCallback(async () => {
    setLoading(true);
    try {
      const response = await apiFetch('/api/jobs?limit=100');
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { jobs?: Job[] };
      const next = data.jobs ?? [];
      setJobs(next);
      setSelectedId((previous) => previous ?? next[0]?.id ?? null);
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setLoading(false);
    }
  }, [apiFetch, handleAuth, readError]);

  const refreshSelected = useCallback(async (id: string) => {
    try {
      const response = await apiFetch(`/api/jobs/${encodeURIComponent(id)}?limit=500`);
      if (handleAuth(response)) return null;
      if (response.status === 404) {
        setSelectedJob(null);
        return null;
      }
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { job: Job; events?: JobEvent[] };
      setSelectedJob(data.job);
      if (Array.isArray(data.events)) {
        setEvents((previous) => {
          const map = new Map<number, JobEvent>();
          for (const event of previous) map.set(event.eventId, event);
          for (const event of data.events ?? []) map.set(event.eventId, event);
          return [...map.values()].sort((a, b) => a.eventId - b.eventId).slice(-500);
        });
      }
      return data.job;
    } catch (reason: unknown) {
      setError(shortError(reason));
      return null;
    }
  }, [apiFetch, handleAuth, readError]);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadJobs(), 0);
    return () => window.clearTimeout(timer);
  }, [loadJobs]);

  useEffect(() => {
    if (!selectedId) return undefined;
    let disposed = false;
    let source: EventSource | null = null;
    let retryTimer: number | undefined;
    let snapshotTimer: number | undefined;

    const stopSource = () => {
      if (source) {
        source.close();
        source = null;
      }
    };

    const openStream = () => {
      if (disposed) return;
      stopSource();
      source = new EventSource(`/api/jobs/${encodeURIComponent(selectedId)}/events`);
      source.addEventListener('job', (raw) => {
        try {
          const event = JSON.parse((raw as MessageEvent<string>).data) as JobEvent;
          if (!event || typeof event.eventId !== 'number') return;
          setEvents((previous) => {
            if (previous.some((item) => item.eventId === event.eventId)) return previous;
            return [...previous, event].sort((a, b) => a.eventId - b.eventId).slice(-500);
          });
          if (event.kind === 'done') stopSource();
          void refreshSelected(selectedId).then((job) => {
            if (job && isTerminal(job.status)) stopSource();
            void loadJobs();
          });
        } catch {
          // Повреждённое событие не должно ломать интерфейс очереди.
        }
      });
      source.onerror = () => {
        stopSource();
        if (disposed) return;
        void refreshSelected(selectedId).then((job) => {
          if (disposed) return;
          if (!job || isTerminal(job.status)) return;
          retryTimer = window.setTimeout(openStream, 1500);
        });
      };
    };

    const initialTimer = window.setTimeout(() => {
      void refreshSelected(selectedId).then((job) => {
        if (disposed) return;
        if (job && !isTerminal(job.status)) openStream();
        snapshotTimer = window.setInterval(() => {
          void refreshSelected(selectedId).then((latest) => {
            void loadJobs();
            if (latest && isTerminal(latest.status)) stopSource();
          });
        }, 4000);
      });
    }, 0);

    return () => {
      disposed = true;
      stopSource();
      if (initialTimer) window.clearTimeout(initialTimer);
      if (retryTimer) window.clearTimeout(retryTimer);
      if (snapshotTimer) window.clearInterval(snapshotTimer);
    };
  }, [selectedId, refreshSelected, loadJobs]);

  async function createHealthcheck() {
    if (busy) return;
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
        body: JSON.stringify({ kind: 'system', input: { action: 'healthcheck' } }),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { job: Job; created: boolean };
      setSelectedId(data.job.id);
      setSelectedJob(data.job);
      setNotice('Задача поставлена в локальную очередь. Её выполнит только запущенный worker.');
      await loadJobs();
      await refreshSelected(data.job.id);
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  function selectJob(id: string) {
    if (id === selectedId) return;
    setSelectedId(id);
    setSelectedJob(null);
    setEvents([]);
    setError('');
    setNotice('');
  }

  async function act(action: 'cancel' | 'retry') {
    if (!selectedId || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/jobs/${encodeURIComponent(selectedId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { job?: Job; pending?: boolean; alreadyTerminal?: boolean };
      if (action === 'cancel') {
        setNotice(data.pending
          ? 'Запрос отмены отправлен worker. Статус изменится только после подтверждения остановки.'
          : data.alreadyTerminal ? 'Задача уже завершена и не изменена.' : 'Задача отменена до начала выполнения.');
      } else {
        setNotice('Задача возвращена в очередь. Повторяемый этап начнётся с сохранённого checkpoint.');
      }
      if (data.job) setSelectedJob(data.job);
      await refreshSelected(selectedId);
      await loadJobs();
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="jobs-board" aria-label="Локальные задачи">
      <div className="jobs-head">
        <div>
          <span className="eyebrow">ДЛИТЕЛЬНЫЕ ЗАДАЧИ</span>
          <h2>Очередь и восстановление</h2>
        </div>
        <button type="button" className="secondary-button" onClick={onClose}>
          <X size={15} /> К чату
        </button>
      </div>
      <p className="jobs-note">
        Задачи хранятся в SQLite и выполняются отдельным процессом worker. Закрытие вкладки не останавливает запуск.
        Если worker не запущен, новая задача честно останется в очереди.
      </p>
      <div className="jobs-actions">
        <button type="button" className="new-chat-button jobs-primary" onClick={() => void createHealthcheck()} disabled={busy}>
          <Play size={15} /> Проверка очереди (healthcheck)
        </button>
        <button type="button" className="secondary-button" onClick={() => void loadJobs()} disabled={loading}>
          <RefreshCw size={15} /> {loading ? 'Обновление…' : 'Обновить'}
        </button>
      </div>
      {error && <div className="error-note" role="alert">{error}<button onClick={() => setError('')} aria-label="Закрыть ошибку">×</button></div>}
      {notice && <div className="jobs-notice" role="status">{notice}</div>}
      <div className="jobs-layout">
        <div className="jobs-list" aria-label="Список задач">
          <h3><Clock3 size={15} /> Задачи <span>{jobs.length}</span></h3>
          {jobs.length === 0 && <p className="jobs-empty">Задач пока нет. Создайте безопасную системную проверку.</p>}
          <div className="jobs-list-items">
            {jobs.map((job) => (
              <button
                type="button"
                key={job.id}
                className={`job-row ${selectedId === job.id ? 'active' : ''}`}
                onClick={() => selectJob(job.id)}
                aria-pressed={selectedId === job.id}
              >
                <span className={`job-status-dot ${job.status}`} />
                <span className="job-row-main">
                  <b>{JOB_KIND_LABELS[job.kind] || job.kind}</b>
                  <small>{job.id.slice(0, 18)}… · {formatWhen(job.createdAt)}</small>
                </span>
                <span className={`job-status-badge ${job.status}`}>{STATUS_LABELS[job.status] || job.status}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="jobs-detail" aria-live="polite">
          {!selectedId || !selectedJob ? (
            <p className="jobs-empty">{selectedId ? 'Загрузка состояния задачи…' : 'Выберите задачу слева.'}</p>
          ) : (
            <>
              <div className="jobs-detail-head">
                <div>
                  <span className="eyebrow">RUN {selectedJob.id.slice(0, 8)}</span>
                  <h3>{JOB_KIND_LABELS[selectedJob.kind] || selectedJob.kind}</h3>
                </div>
                <span className={`job-status-badge ${selectedJob.status}`}>
                  {selectedJob.status === 'completed' ? <CheckCircle2 size={14} /> : <Activity size={14} />}
                  {STATUS_LABELS[selectedJob.status] || selectedJob.status}
                </span>
              </div>
              <dl className="jobs-meta">
                <div><dt>ID</dt><dd><code>{selectedJob.id}</code></dd></div>
                <div><dt>Этап</dt><dd>{selectedJob.stage || '—'}</dd></div>
                <div><dt>Попытка</dt><dd>{selectedJob.attempt} / {selectedJob.maxAttempts}</dd></div>
                <div><dt>Создана</dt><dd>{formatWhen(selectedJob.createdAt)}</dd></div>
                <div><dt>Начата</dt><dd>{formatWhen(selectedJob.startedAt)}</dd></div>
                <div><dt>Завершена</dt><dd>{formatWhen(selectedJob.finishedAt)}</dd></div>
              </dl>
              {selectedJob.cancelRequestedAt && !isTerminal(selectedJob.status) && (
                <div className="jobs-notice">Отмена запрошена {formatWhen(selectedJob.cancelRequestedAt)}. Ожидается подтверждение остановки worker.</div>
              )}
              {selectedJob.errorCode && (
                <div className="jobs-error">
                  <b>{selectedJob.errorCode}</b>
                  {selectedJob.errorMessage ? ` — ${selectedJob.errorMessage}` : ''}
                </div>
              )}
              {selectedJob.result !== null && (
                <details className="jobs-result">
                  <summary>Результат задачи</summary>
                  <pre>{JSON.stringify(selectedJob.result, null, 2)}</pre>
                </details>
              )}
              <div className="jobs-controls">
                {!isTerminal(selectedJob.status) && selectedJob.status !== 'cancelled' && (
                  <button type="button" className="job-action danger" onClick={() => void act('cancel')} disabled={busy || Boolean(selectedJob.cancelRequestedAt)}>
                    <Square size={14} /> {selectedJob.status === 'running' ? 'Запросить отмену' : 'Отменить'}
                  </button>
                )}
                {(selectedJob.status === 'blocked' || selectedJob.status === 'interrupted') && (
                  <button type="button" className="job-action" onClick={() => void act('retry')} disabled={busy || Boolean(selectedJob.cancelRequestedAt)}>
                    <RotateCcw size={14} /> Повторить безопасно
                  </button>
                )}
              </div>
              <div className="jobs-events">
                <h4>События <span>{events.length}</span></h4>
                {events.length === 0 ? (
                  <p className="jobs-empty">Событий пока нет.</p>
                ) : (
                  <ol>
                    {events.map((event) => (
                      <li key={event.eventId}>
                        <span className="job-event-id">#{event.eventId}</span>
                        <span className="job-event-time">{formatWhen(event.timestamp)}</span>
                        <b>{event.kind}</b>
                        {event.stageId ? <code>{event.stageId}</code> : null}
                        {event.kind !== 'done' && (
                          <code className="job-event-payload">{JSON.stringify(event.payload)}</code>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
