'use client';

import { useCallback, useEffect, useState } from 'react';
import { Ban, Check, RefreshCw, ShieldCheck, X } from 'lucide-react';
import {
  approvalActionLabel,
  approvalStatusLabel,
  isApprovalDecidable,
  isApprovalRevocable,
  type ApprovalStatusView,
} from '@/lib/approvals-presentation';

type Approval = {
  id: string;
  runId: string;
  stageId: string | null;
  toolCallId: string;
  toolId: string;
  toolVersion: string;
  action: string;
  args: unknown;
  scope: unknown;
  consequences: string[];
  affected: string[];
  bindingHash: string;
  status: ApprovalStatusView;
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
  consumedAt: number | null;
  version: number;
};

type ApprovalsBoardProps = {
  apiFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onUnauthorized: () => void;
  onClose: () => void;
};

type StatusFilter = 'all' | ApprovalStatusView;

const FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'pending', label: 'Ожидают' },
  { value: 'approved', label: 'Разрешены' },
  { value: 'denied', label: 'Отклонены' },
  { value: 'consumed', label: 'Использованы' },
  { value: 'expired', label: 'Истекли' },
  { value: 'revoked', label: 'Отозваны' },
  { value: 'all', label: 'Все' },
];

function formatWhen(ms: number | null): string {
  if (!ms) return '—';
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('ru-RU');
}

function shortId(id: string): string {
  return id.length > 18 ? `${id.slice(0, 18)}…` : id;
}

function pretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '—';
  } catch {
    return '—';
  }
}

function shortError(error: unknown): string {
  return error instanceof Error ? error.message : 'Не удалось выполнить действие';
}

export default function ApprovalsBoard({ apiFetch, onUnauthorized, onClose }: ApprovalsBoardProps) {
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('pending');
  const [clock, setClock] = useState(0);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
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

  const loadApprovals = useCallback(async () => {
    setLoading(true);
    try {
      const response = await apiFetch('/api/approvals?limit=200');
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { approvals?: Approval[] };
      setApprovals(Array.isArray(data.approvals) ? data.approvals : []);
      setClock(Date.now());
    } catch (reason: unknown) {
      setError(shortError(reason));
    } finally {
      setLoading(false);
    }
  }, [apiFetch, handleAuth, readError]);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadApprovals(), 0);
    return () => window.clearTimeout(timer);
  }, [loadApprovals]);

  async function decide(approval: Approval, decision: 'allow' | 'deny') {
    if (busyId) return;
    if (!isApprovalDecidable(approval, Date.now())) {
      setError('Согласование уже не ожидает решения или его срок истёк. Обновите список.');
      return;
    }
    const actionLabel = approvalActionLabel(approval.action);
    const question = decision === 'allow'
      ? `Разрешить действие «${actionLabel}»? Разрешение относится только к показанным параметрам и будет погашено при выполнении.`
      : `Отклонить действие «${actionLabel}»? Операция не будет разрешена.`;
    if (!window.confirm(question)) return;
    setBusyId(approval.id);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/approvals/${encodeURIComponent(approval.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision,
          version: approval.version,
          bindingHash: approval.bindingHash,
        }),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { approval?: Approval };
      if (!data.approval) throw new Error('Сервер не вернул обновлённое согласование');
      const updated = data.approval;
      setApprovals((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      setClock(Date.now());
      setStatusFilter('all');
      setNotice(decision === 'allow'
        ? 'Согласование разрешено. Операция ещё не выполнена: исполнитель сможет использовать разрешение один раз и только с теми же параметрами.'
        : 'Согласование отклонено. Операция не будет выполнена.');
    } catch (reason: unknown) {
      setError(shortError(reason));
      void loadApprovals();
    } finally {
      setBusyId(null);
    }
  }

  async function revoke(approval: Approval) {
    if (busyId) return;
    if (!isApprovalRevocable(approval, Date.now())) {
      setError('Согласование уже нельзя отозвать: оно использовано, завершено или его срок истёк. Обновите список.');
      return;
    }
    const actionLabel = approvalActionLabel(approval.action);
    const question = approval.status === 'approved'
      ? `Отозвать разрешение на действие «${actionLabel}»? Если исполнитель ещё не погасил разрешение, операция не будет выполнена. Уже начатое исполнение отзыв не остановит.`
      : `Отозвать запрос на действие «${actionLabel}»? Он больше не сможет быть разрешён или выполнен.`;
    if (!window.confirm(question)) return;
    setBusyId(approval.id);
    setError('');
    setNotice('');
    try {
      const response = await apiFetch(`/api/approvals/${encodeURIComponent(approval.id)}/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: approval.version,
          bindingHash: approval.bindingHash,
        }),
      });
      if (handleAuth(response)) return;
      if (!response.ok) throw new Error(await readError(response));
      const data = await response.json() as { approval?: Approval };
      if (!data.approval) throw new Error('Сервер не вернул обновлённое согласование');
      const updated = data.approval;
      setApprovals((previous) => previous.map((item) => (item.id === updated.id ? updated : item)));
      setClock(Date.now());
      setStatusFilter('all');
      setNotice(approval.status === 'approved'
        ? 'Разрешение отозвано. Пока исполнитель не погасил его, операция не будет выполнена; уже начатое исполнение отзыв не останавливает.'
        : 'Запрос отозван. Разрешить или выполнить его уже нельзя.');
    } catch (reason: unknown) {
      setError(shortError(reason));
      void loadApprovals();
    } finally {
      setBusyId(null);
    }
  }

  const filtered = statusFilter === 'all'
    ? approvals
    : approvals.filter((item) => item.status === statusFilter);
  const selected = filtered.find((item) => item.id === selectedId) ?? filtered[0] ?? null;
  const pendingCount = approvals.filter((item) => item.status === 'pending').length;
  const decidable = selected ? isApprovalDecidable(selected, clock) : false;
  const revocable = selected ? isApprovalRevocable(selected, clock) : false;
  const locallyExpired = selected?.status === 'pending' && !decidable;

  function filterCount(value: StatusFilter): number {
    return value === 'all' ? approvals.length : approvals.filter((item) => item.status === value).length;
  }

  return (
    <section className="jobs-board approvals-board" aria-label="Согласования действий">
      <div className="jobs-head">
        <div>
          <span className="eyebrow">БЕЗОПАСНЫЕ СОГЛАСОВАНИЯ</span>
          <h2>Согласования действий</h2>
        </div>
        <button type="button" className="secondary-button" onClick={onClose}>
          <X size={15} /> К чату
        </button>
      </div>
      <p className="jobs-note">
        Здесь владелец разрешает или отклоняет конкретную операцию с зафиксированными параметрами и сроком действия.
        Решение само по себе не запускает команду и не изменяет файлы: его проверит и погасит серверный исполнитель.
        Разрешение можно отозвать до погашения; создание запросов на согласование браузеру недоступно.
      </p>
      <div className="jobs-actions">
        <button type="button" className="secondary-button" onClick={() => void loadApprovals()} disabled={loading}>
          <RefreshCw size={15} /> {loading ? 'Обновление…' : 'Обновить'}
        </button>
        <span className="approvals-summary" role="status">Ожидают решения: {pendingCount}</span>
      </div>
      {error && <div className="jobs-error" role="alert">{error}</div>}
      {notice && <div className="jobs-notice" role="status">{notice}</div>}
      <div className="approval-filters" role="group" aria-label="Фильтр по статусу">
        {FILTERS.map((filter) => (
          <button
            type="button"
            key={filter.value}
            className={`approval-filter ${statusFilter === filter.value ? 'active' : ''}`}
            onClick={() => { setStatusFilter(filter.value); setNotice(''); }}
            aria-pressed={statusFilter === filter.value}
          >
            {filter.label} <span>{filterCount(filter.value)}</span>
          </button>
        ))}
      </div>
      <div className="jobs-layout">
        <div className="jobs-list" aria-label="Список согласований">
          <h3><ShieldCheck size={15} /> Согласования <span>{filtered.length}</span></h3>
          {filtered.length === 0 && (
            <p className="jobs-empty">
              {approvals.length === 0
                ? 'Запросов на согласование пока нет. Они появятся, когда серверный исполнитель запросит разрешение на операцию.'
                : 'В выбранном статусе согласований нет.'}
            </p>
          )}
          <div className="jobs-list-items">
            {filtered.map((item) => (
              <button
                type="button"
                key={item.id}
                className={`approval-row ${selected?.id === item.id ? 'active' : ''}`}
                onClick={() => { setSelectedId(item.id); setNotice(''); setError(''); }}
                aria-pressed={selected?.id === item.id}
              >
                <span className={`job-status-dot approval-dot ${item.status}`} />
                <span className="job-row-main">
                  <b>{approvalActionLabel(item.action)}</b>
                  <small>{shortId(item.id)} · {formatWhen(item.createdAt)}</small>
                </span>
                <span className={`job-status-badge approval-badge ${item.status}`}>
                  {approvalStatusLabel(item.status)}
                </span>
              </button>
            ))}
          </div>
        </div>
        <div className="jobs-detail" aria-live="polite">
          {!selected ? (
            <p className="jobs-empty">
              {loading ? 'Загрузка согласований…' : 'Выберите согласование слева или измените фильтр.'}
            </p>
          ) : (
            <>
              <div className="approval-detail-head">
                <div>
                  <span className="eyebrow">APPROVAL {shortId(selected.id)}</span>
                  <h3>{approvalActionLabel(selected.action)}</h3>
                </div>
                <span className={`job-status-badge approval-badge ${selected.status}`}>
                  {approvalStatusLabel(selected.status)}
                </span>
              </div>
              {locallyExpired && (
                <div className="approval-expired-note" role="status">
                  Срок действия истёк по локальным часам. Разрешить или отклонить его уже нельзя;
                  обновите список, чтобы сервер зафиксировал статус «Истекло».
                </div>
              )}
              <dl className="jobs-meta">
                <div><dt>ID</dt><dd><code>{selected.id}</code></dd></div>
                <div><dt>Версия</dt><dd>{selected.version}</dd></div>
                <div><dt>Запуск</dt><dd><code>{selected.runId}</code></dd></div>
                <div><dt>Инструмент</dt><dd><code>{selected.toolId}</code> · {selected.toolVersion}</dd></div>
                <div><dt>Вызов</dt><dd><code>{selected.toolCallId}</code></dd></div>
                <div><dt>Этап</dt><dd>{selected.stageId || '—'}</dd></div>
                <div><dt>Создано</dt><dd>{formatWhen(selected.createdAt)}</dd></div>
                <div><dt>Действует до</dt><dd>{formatWhen(selected.expiresAt)}</dd></div>
                {selected.resolvedAt && (
                  <div><dt>Решение принято</dt><dd>{formatWhen(selected.resolvedAt)}</dd></div>
                )}
                {selected.consumedAt && (
                  <div><dt>Использовано</dt><dd>{formatWhen(selected.consumedAt)}</dd></div>
                )}
              </dl>
              <div className="approval-binding">
                <span>bindingHash</span>
                <code>{selected.bindingHash}</code>
              </div>
              <h4 className="approval-section-title">Последствия</h4>
              {selected.consequences.length > 0 ? (
                <ul className="approval-consequences">
                  {selected.consequences.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}
                </ul>
              ) : (
                <p className="jobs-empty">Последствия не описаны.</p>
              )}
              {selected.affected.length > 0 && (
                <>
                  <h4 className="approval-section-title">Затронутые объекты</h4>
                  <div className="approval-affected">
                    {selected.affected.map((item, index) => <code key={`${index}-${item}`}>{item}</code>)}
                  </div>
                </>
              )}
              <details className="jobs-result">
                <summary>Аргументы операции</summary>
                <pre>{pretty(selected.args)}</pre>
              </details>
              <details className="jobs-result">
                <summary>Область действия</summary>
                <pre>{pretty(selected.scope)}</pre>
              </details>
              {selected.status === 'pending' || selected.status === 'approved' ? (
                <div className="jobs-controls">
                  {selected.status === 'pending' && (
                    <>
                      <button
                        type="button"
                        className="job-action approve"
                        onClick={() => void decide(selected, 'allow')}
                        disabled={Boolean(busyId) || !decidable}
                      >
                        <Check size={14} /> {busyId === selected.id ? 'Сохранение…' : 'Разрешить'}
                      </button>
                      <button
                        type="button"
                        className="job-action danger"
                        onClick={() => void decide(selected, 'deny')}
                        disabled={Boolean(busyId) || !decidable}
                      >
                        <X size={14} /> Отклонить
                      </button>
                    </>
                  )}
                  {revocable && (
                    <button
                      type="button"
                      className="job-action danger"
                      onClick={() => void revoke(selected)}
                      disabled={Boolean(busyId)}
                    >
                      <Ban size={14} /> {busyId === selected.id
                        ? 'Сохранение…'
                        : selected.status === 'approved' ? 'Отозвать разрешение' : 'Отозвать запрос'}
                    </button>
                  )}
                </div>
              ) : null}
              {selected.status === 'approved' ? (
                <p className="jobs-note">
                  Разрешение ещё не использовано. Его можно отозвать до погашения исполнителем; уже начатое исполнение отзыв не останавливает.
                </p>
              ) : (
                selected.status !== 'pending' && (
                  <p className="jobs-note">
                    Решение уже зафиксировано. История решений и действий исполнителя сохраняется в журнале аудита.
                  </p>
                )
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
