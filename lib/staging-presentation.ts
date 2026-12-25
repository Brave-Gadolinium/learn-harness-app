/**
 * Чистые подписи и отбор согласований для панели staging.
 *
 * Модуль не импортирует серверный lib/workspace/staging.ts (node:fs, SQLite),
 * поэтому безопасен для клиентского бандла.
 */

export type StagingStatusView = "open" | "applied" | "discarded";
export type StagingChangeView = "added" | "modified" | "deleted";

export type StagingSessionView = {
  id: string;
  workspaceRoot: string;
  status: StagingStatusView | string;
  baseline: Array<{ path: string; size: number; sha256: string }>;
  createdAt: number;
  updatedAt: number;
  appliedAt: number | null;
};

export type StagingDiffEntryView = {
  path: string;
  change: StagingChangeView | string;
  beforeSha256: string | null;
  afterSha256: string | null;
  beforeSize: number | null;
  afterSize: number | null;
};

export type StagingDiffView = {
  stagingId: string;
  workspaceRoot: string;
  entries: StagingDiffEntryView[];
  diffHash: string;
};

export type StagingApprovalView = {
  id: string;
  action: string;
  status: string;
  args?: unknown;
};

export type StagingApplyView = {
  id: string;
  stagingId: string;
  status: string;
  createdAt?: number;
  rolledBackAt?: number | null;
};

const STATUS_LABELS: Record<string, string> = {
  open: "Открыта",
  applied: "Применена",
  discarded: "Отменена",
};

const CHANGE_LABELS: Record<string, string> = {
  added: "Добавлен",
  modified: "Изменён",
  deleted: "Удалён",
};

export function stagingStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

export function stagingChangeLabel(change: string): string {
  return CHANGE_LABELS[change] ?? change;
}

export function isStagingEditable(status: string): boolean {
  return status === "open";
}

export function formatStagingBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return "—";
  if (value < 1024) return `${value} Б`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} КБ`;
  return `${(value / (1024 * 1024)).toFixed(1)} МБ`;
}

function approvalArgs(item: StagingApprovalView): Record<string, unknown> | null {
  if (typeof item.args !== "object" || item.args === null || Array.isArray(item.args)) return null;
  return item.args as Record<string, unknown>;
}

/**
 * Находит среди согласований текущей сессии ожидающее и разрешённое
 * согласования именно для этой сессии staging и её актуального diffHash.
 * Список API приходит от новых к старым, поэтому берётся первое совпадение.
 * Это только UI-отбор: сервер всё равно проверяет approval при consume.
 */
export function findStagingApprovals<T extends StagingApprovalView>(
  approvals: T[],
  stagingId: string,
  diffHash: string,
): { pending: T | null; approved: T | null } {
  let pending: T | null = null;
  let approved: T | null = null;
  for (const item of approvals) {
    if (item.action !== "file.apply_patch") continue;
    if (item.status !== "pending" && item.status !== "approved") continue;
    const args = approvalArgs(item);
    if (!args || args.stagingId !== stagingId || args.diffHash !== diffHash) continue;
    if (item.status === "pending" && !pending) pending = item;
    if (item.status === "approved" && !approved) approved = item;
  }
  return { pending, approved };
}

export function prepareApplyJobBody(stagingId: string): {
  kind: "agent";
  input: { action: "workspace.prepare_apply"; stagingId: string };
} {
  return { kind: "agent", input: { action: "workspace.prepare_apply", stagingId } };
}

export function applyJobBody(stagingId: string, approvalId: string): {
  kind: "agent";
  input: { action: "workspace.apply"; stagingId: string; approvalId: string };
} {
  return { kind: "agent", input: { action: "workspace.apply", stagingId, approvalId } };
}

/**
 * Активное (ещё не откатанное) применение staging-сессии. Возвращает только
 * ссылку для кнопки отката; решение и все проверки снова выполняет сервер.
 */
export function findActiveStagingApply<T extends StagingApplyView>(
  applies: readonly T[] | null | undefined,
): T | null {
  if (!Array.isArray(applies)) return null;
  return applies.find((item) => item && item.status === "applied") ?? null;
}
