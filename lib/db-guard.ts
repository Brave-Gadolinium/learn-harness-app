import { createHash } from 'node:crypto';
import type { AppDatabase } from '@/lib/app-db';
import { writeAudit } from '@/lib/auth';

/** Серверный предел числа фактических вызовов db_query на один ответ в режиме базы данных. */
export const DB_QUERY_BUDGET_PER_RUN = 10;

export type DbQueryBudget = {
  readonly limit: number;
  used: number;
};

export type DbToolAuditOutcome = 'ok' | 'error' | 'budget_exceeded';

export type DbToolAuditEvent = {
  tool: string;
  args: Record<string, unknown>;
  outcome: DbToolAuditOutcome;
  durationMs: number;
  result?: unknown;
  at?: number;
};

const AUDITED_TOOLS = new Set(['db_list_databases', 'db_list_tables', 'db_describe_table', 'db_query']);

/** Создаёт независимый счётчик для одного запуска runDatabaseAnswer. */
export function createDbQueryBudget(limit: number = DB_QUERY_BUDGET_PER_RUN): DbQueryBudget {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('DB_QUERY_BUDGET_INVALID: лимит db_query должен быть целым числом от 1 до 100');
  }
  return { limit, used: 0 };
}

/** Списывает одну попытку db_query; после исчерпания лимита запрос не выполняется. */
export function consumeDbQueryBudget(budget: DbQueryBudget): boolean {
  if (budget.used >= budget.limit) return false;
  budget.used += 1;
  return true;
}

/** Хэш и длина SQL для аудита: сам текст запроса и его литералы в audit_log не попадают. */
export function fingerprintDbQuerySql(sql: unknown): { sqlSha256: string; sqlChars: number } {
  const text = typeof sql === 'string' ? sql : '';
  return {
    sqlSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    sqlChars: text.length,
  };
}

/**
 * Пишет санитизированную запись аудита о вызове инструмента БД.
 * Сырой SQL, значения ячеек, имена таблиц и текст ошибок MySQL не сохраняются.
 */
export function auditDbToolCall(db: AppDatabase, event: DbToolAuditEvent): boolean {
  if (!AUDITED_TOOLS.has(event.tool)) return false;
  const details: Record<string, unknown> = {
    tool: event.tool,
    outcome: event.outcome,
    durationMs: Number.isFinite(event.durationMs) ? Math.max(0, Math.round(event.durationMs)) : 0,
    server: event.args.server === 'remote' ? 'remote' : event.args.server === 'local' ? 'local' : 'unset',
  };
  if (event.tool === 'db_query') {
    Object.assign(details, fingerprintDbQuerySql(event.args.sql));
  }
  if (event.outcome === 'ok' && event.result && typeof event.result === 'object') {
    const result = event.result as Record<string, unknown>;
    if (typeof result.returnedRows === 'number') details.returnedRows = result.returnedRows;
    if (typeof result.truncated === 'boolean') details.truncated = result.truncated;
  }
  writeAudit(db, {
    actor: 'system:db-preview',
    action: `db.${event.tool}`,
    target: 'mysql-preview',
    result: event.outcome === 'ok' ? 'success' : event.outcome === 'budget_exceeded' ? 'denied' : 'failure',
    details,
    at: event.at,
  });
  return true;
}
