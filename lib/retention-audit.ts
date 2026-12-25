import type { AppDatabase } from "./app-db";
import { writeAudit } from "./auth";

/**
 * Аудит ручного retention (OPS-03).
 *
 * Retention удаляет файлы вне транзакции SQLite, поэтому запись аудита
 * делается вызывающим CLI после завершения прохода (включая dry-run) и
 * только по фактическому результату. В audit_log попадают счётчики, имена
 * удалённых объектов (basename, не полный путь) и ограниченный список
 * предупреждений; каталог данных и содержимое файлов не сохраняются.
 */
export type RetentionAuditKind = "eval-reports" | "quality-artifacts" | "apply-backups";

export const RETENTION_AUDIT_MAX_REMOVED_NAMES = 100;
export const RETENTION_AUDIT_MAX_WARNINGS = 20;
export const RETENTION_AUDIT_MAX_TEXT_CHARS = 300;

const RETENTION_AUDIT_ACTIONS: Record<RetentionAuditKind, string> = {
  "eval-reports": "retention.eval_prune",
  "quality-artifacts": "retention.quality_prune",
  "apply-backups": "retention.applies_prune",
};

export type RetentionAuditEvent = {
  kind: RetentionAuditKind;
  dryRun: boolean;
  scanned: number;
  candidates: number;
  removed: readonly string[];
  skippedYoung: number;
  skippedApplied?: number;
  warnings: readonly string[];
  at?: number;
};

function boundedText(value: string): string {
  return value.slice(0, RETENTION_AUDIT_MAX_TEXT_CHARS);
}

function safeCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

/**
 * Добавляет одну санитизированную запись о проходе retention.
 * result="failure" означает, что часть операций завершилась предупреждением;
 * причина каждого предупреждения сохраняется в ограниченном списке warnings.
 */
export function auditRetentionRun(db: AppDatabase, event: RetentionAuditEvent): void {
  const removed = event.removed.slice(0, RETENTION_AUDIT_MAX_REMOVED_NAMES);
  const warnings = event.warnings.slice(0, RETENTION_AUDIT_MAX_WARNINGS);
  const details: Record<string, unknown> = {
    kind: event.kind,
    dryRun: event.dryRun === true,
    scanned: safeCount(event.scanned),
    candidates: safeCount(event.candidates),
    removedCount: event.removed.length,
    removedNames: removed.map((name) => boundedText(String(name))),
    removedTruncated: event.removed.length > removed.length,
    skippedYoung: safeCount(event.skippedYoung),
    warningsCount: event.warnings.length,
    warnings: warnings.map((warning) => boundedText(String(warning))),
    warningsTruncated: event.warnings.length > warnings.length,
  };
  if (event.skippedApplied !== undefined) {
    details.skippedApplied = safeCount(event.skippedApplied);
  }
  writeAudit(db, {
    actor: "system:retention",
    action: RETENTION_AUDIT_ACTIONS[event.kind],
    target: event.kind,
    result: event.warnings.length > 0 ? "failure" : "success",
    details,
    at: event.at,
  });
}
