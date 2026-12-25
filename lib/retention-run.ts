import type { AppDatabase } from "./app-db";
import {
  DEFAULT_EVAL_REPORT_KEEP,
  pruneEvalReports,
  type PruneEvalReportsResult,
} from "./eval-retention";
import {
  DEFAULT_QUALITY_ARTIFACT_KEEP,
  pruneQualityArtifacts,
  type PruneQualityArtifactsResult,
} from "./quality/artifact-retention";
import {
  APPLY_RETENTION_KEEP_DEFAULT,
  pruneApplyBackups,
  type PruneApplyBackupsResult,
} from "./workspace/apply-retention";
import {
  auditRetentionRun,
  type RetentionAuditKind,
} from "./retention-audit";

/**
 * Единый ручной прогон трёх retention-проходов (OPS-03).
 *
 * Проходы выполняются последовательно: отчёты EVAL-v1 → артефакты quality
 * harness → резервные копии применений staging. После каждого прохода (включая
 * dry-run) пишется отдельная запись audit_log. При ошибке прохода или записи
 * аудита следующие проходы не запускаются; уже удалённые файлы не
 * восстанавливаются. Это не планировщик и не фоновый worker.
 */
export type RetentionRunOptions = {
  /** Каталог данных для отчётов EVAL и артефактов quality; applies берётся из db.name. */
  dataDir?: string;
  dryRun?: boolean;
  /** Инъекция времени для расчёта возраста; на метку времени аудита не влияет. */
  now?: number;
  keepEvalReports?: number;
  keepQualityArtifacts?: number;
  keepApplyBackups?: number;
};

export type RetentionRunEntry = {
  kind: RetentionAuditKind;
  directory: string;
  scanned: number;
  candidates: number;
  removed: readonly string[];
  skippedYoung: number;
  skippedApplied?: number;
  warnings: readonly string[];
};

export type RetentionRunResult = {
  dryRun: boolean;
  entries: RetentionRunEntry[];
};

/**
 * Проход завершился, но запись о нём в audit_log не удалась. Оставшиеся
 * проходы не запускаются; вызывающий код должен сообщить об этом оператору.
 */
export class RetentionRunAuditError extends Error {
  readonly step: RetentionAuditKind;

  constructor(step: RetentionAuditKind) {
    super(`Не удалось записать аудит retention для прохода ${step}.`);
    this.name = "RetentionRunAuditError";
    this.step = step;
  }
}

export function runRetention(
  db: AppDatabase,
  options: RetentionRunOptions = {},
): RetentionRunResult {
  const dryRun = options.dryRun === true;
  const entries: RetentionRunEntry[] = [];

  const record = (
    kind: RetentionAuditKind,
    result: PruneEvalReportsResult | PruneQualityArtifactsResult | PruneApplyBackupsResult,
    skippedApplied?: number,
  ): void => {
    try {
      auditRetentionRun(db, {
        kind,
        dryRun,
        scanned: result.scanned,
        candidates: result.candidates.length,
        removed: result.removed,
        skippedYoung: result.skippedYoung,
        ...(skippedApplied !== undefined ? { skippedApplied } : {}),
        warnings: result.warnings,
      });
    } catch {
      throw new RetentionRunAuditError(kind);
    }
    entries.push({
      kind,
      directory: result.directory,
      scanned: result.scanned,
      candidates: result.candidates.length,
      removed: result.removed,
      skippedYoung: result.skippedYoung,
      ...(skippedApplied !== undefined ? { skippedApplied } : {}),
      warnings: result.warnings,
    });
  };

  const evalResult = pruneEvalReports(options.dataDir, {
    keep: options.keepEvalReports ?? DEFAULT_EVAL_REPORT_KEEP,
    now: options.now,
    dryRun,
  });
  record("eval-reports", evalResult);

  const qualityResult = pruneQualityArtifacts(options.dataDir, {
    keep: options.keepQualityArtifacts ?? DEFAULT_QUALITY_ARTIFACT_KEEP,
    now: options.now,
    dryRun,
  });
  record("quality-artifacts", qualityResult);

  const applyResult = pruneApplyBackups(db, {
    keep: options.keepApplyBackups ?? APPLY_RETENTION_KEEP_DEFAULT,
    now: options.now,
    dryRun,
  });
  record("apply-backups", applyResult, applyResult.skippedApplied);

  return { dryRun, entries };
}
