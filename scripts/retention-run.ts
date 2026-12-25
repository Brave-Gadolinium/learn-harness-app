import { openAppDatabase } from "../lib/app-db";
import {
  DEFAULT_EVAL_REPORT_KEEP,
  EvalRetentionError,
  MAX_EVAL_REPORT_KEEP,
} from "../lib/eval-retention";
import {
  DEFAULT_QUALITY_ARTIFACT_KEEP,
  MAX_QUALITY_ARTIFACT_KEEP,
  QualityRetentionError,
} from "../lib/quality/artifact-retention";
import {
  APPLY_RETENTION_KEEP_DEFAULT,
  APPLY_RETENTION_KEEP_MAX,
  ApplyRetentionError,
} from "../lib/workspace/apply-retention";
import {
  RetentionRunAuditError,
  runRetention,
  type RetentionRunEntry,
} from "../lib/retention-run";

const USAGE = [
  "Использование:",
  "  npm run retention:run -- [--dry-run] [--keep-eval N] [--keep-quality N] [--keep-applies N]",
  "",
  "Каталог данных берётся из APP_DATA_DIR (иначе ./data).",
  "Последовательно выполняются три ручных прохода retention:",
  `  1) отчёты EVAL-v1 — самые свежие ${DEFAULT_EVAL_REPORT_KEEP} сохраняются;`,
  `  2) артефакты quality harness — самые свежие ${DEFAULT_QUALITY_ARTIFACT_KEEP};`,
  `  3) backup-каталоги откатанных применений staging — самые свежие ${APPLY_RETENTION_KEEP_DEFAULT}.`,
  "Файлы моложе минимального возраста модуля не удаляются; посторонние файлы,",
  "каталоги и ссылки не затрагиваются.",
  "Удаление необратимо; сначала используйте --dry-run.",
  "Каждый проход (включая dry-run) пишется в audit_log приложения как system:retention.",
  "При ошибке прохода или записи аудита следующие проходы не запускаются; уже",
  "удалённые файлы не восстанавливаются. Это не планировщик и не шифрование.",
].join("\n");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function parseKeep(raw: string | undefined, flag: string, max: number): number {
  const value = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    fail(`${flag} требует целое число от 1 до ${max}.`);
  }
  return value;
}

function printEntry(entry: RetentionRunEntry, dryRun: boolean): void {
  if (entry.kind === "eval-reports") {
    console.log("== Отчёты EVAL-v1 ==");
    console.log(`Каталог отчётов EVAL: ${entry.directory}`);
    console.log(
      `Найдено отчётов: ${entry.scanned}; кандидатов на удаление: ${entry.candidates}${dryRun ? " (dry-run, файлы не удалялись)" : ""}.`,
    );
    console.log(`Удалено: ${entry.removed.length}; оставлено из-за возраста: ${entry.skippedYoung}.`);
  } else if (entry.kind === "quality-artifacts") {
    console.log("== Артефакты quality harness ==");
    console.log(`Каталог артефактов: ${entry.directory}`);
    console.log(
      `Найдено артефактов: ${entry.scanned}; кандидатов на удаление: ${entry.candidates}${dryRun ? " (dry-run, файлы не удалялись)" : ""}.`,
    );
    console.log(`Удалено: ${entry.removed.length}; оставлено из-за возраста: ${entry.skippedYoung}.`);
  } else {
    console.log("== Резервные копии применений staging ==");
    console.log(`Каталог применений: ${entry.directory}`);
    console.log(
      `Найдено откатанных копий: ${entry.scanned}; кандидатов на удаление: ${entry.candidates}${dryRun ? " (dry-run, файлы не удалялись)" : ""}.`,
    );
    console.log(
      `Удалено: ${entry.removed.length}; оставлено по возрасту: ${entry.skippedYoung}; активно и сохранено: ${entry.skippedApplied ?? 0}.`,
    );
  }
  for (const warning of entry.warnings) console.warn(`Предупреждение retention: ${warning}`);
}

function main(): void {
  let dryRun = false;
  let keepEvalReports = DEFAULT_EVAL_REPORT_KEEP;
  let keepQualityArtifacts = DEFAULT_QUALITY_ARTIFACT_KEEP;
  let keepApplyBackups = APPLY_RETENTION_KEEP_DEFAULT;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--keep-eval") {
      keepEvalReports = parseKeep(args[i + 1], "--keep-eval", MAX_EVAL_REPORT_KEEP);
      i += 1;
    } else if (arg === "--keep-quality") {
      keepQualityArtifacts = parseKeep(args[i + 1], "--keep-quality", MAX_QUALITY_ARTIFACT_KEEP);
      i += 1;
    } else if (arg === "--keep-applies") {
      keepApplyBackups = parseKeep(args[i + 1], "--keep-applies", APPLY_RETENTION_KEEP_MAX);
      i += 1;
    } else {
      fail(`Неизвестный аргумент: ${arg}\n\n${USAGE}`);
    }
  }
  // БД открывается до первого удаления: если аудит недоступен, проходы не начинаются.
  const db = openAppDatabase();
  try {
    const result = runRetention(db, {
      dryRun,
      keepEvalReports,
      keepQualityArtifacts,
      keepApplyBackups,
    });
    for (const entry of result.entries) printEntry(entry, dryRun);
    const removed = result.entries.reduce((sum, entry) => sum + entry.removed.length, 0);
    const warnings = result.entries.reduce((sum, entry) => sum + entry.warnings.length, 0);
    console.log(
      `Единый retention завершён: проходов ${result.entries.length}; удалено всего ${removed}; предупреждений ${warnings}${dryRun ? " (dry-run)" : ""}.`,
    );
    console.log("Аудит retention: записи добавлены в audit_log (system:retention).");
  } finally {
    try {
      db.close();
    } catch {
      // Соединение уже может быть закрыто.
    }
  }
}

try {
  main();
} catch (error) {
  if (error instanceof RetentionRunAuditError) {
    console.error(
      `Внимание: проход ${error.step} выполнен, но запись аудита в audit_log не удалась; оставшиеся проходы не запускались.`,
    );
  } else if (
    error instanceof EvalRetentionError ||
    error instanceof QualityRetentionError ||
    error instanceof ApplyRetentionError
  ) {
    console.error(`[${error.code}] ${error.message}`);
  } else {
    console.error("Не удалось выполнить единый retention; уже выполненные проходы могли изменить файлы.");
  }
  process.exit(1);
}
