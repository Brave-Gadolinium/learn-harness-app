import { openAppDatabase } from "../lib/app-db";
import {
  DEFAULT_QUALITY_ARTIFACT_KEEP,
  DEFAULT_QUALITY_ARTIFACT_MIN_AGE_MS,
  MAX_QUALITY_ARTIFACT_KEEP,
  QualityRetentionError,
  pruneQualityArtifacts,
} from "../lib/quality/artifact-retention";
import { auditRetentionRun } from "../lib/retention-audit";

const USAGE = [
  "Использование:",
  "  npm run quality:prune -- [--keep N] [--dry-run]",
  "",
  "Каталог данных берётся из APP_DATA_DIR (иначе ./data).",
  `Удаляются только старые обычные файлы qa_<sha256>.json сверх ${DEFAULT_QUALITY_ARTIFACT_KEEP} самых свежих;`,
  "посторонние файлы, каталоги и ссылки не затрагиваются.",
  `Файлы моложе ${Math.round(DEFAULT_QUALITY_ARTIFACT_MIN_AGE_MS / 60000)} мин не удаляются.`,
  "Результат прохода (включая dry-run) пишется в audit_log приложения как system:retention.",
].join("\n");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function main(): void {
  let keep = DEFAULT_QUALITY_ARTIFACT_KEEP;
  let dryRun = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--keep") {
      const raw = args[i + 1];
      if (!raw || !/^\d+$/.test(raw)) fail(`--keep требует целое число от 1 до ${MAX_QUALITY_ARTIFACT_KEEP}.`);
      keep = Number(raw);
      i += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      fail(`Неизвестный аргумент: ${arg}\n\n${USAGE}`);
    }
  }

  // БД открывается до удаления: если аудит недоступен, проход не начинается.
  const db = openAppDatabase();
  try {
    const result = pruneQualityArtifacts(undefined, { keep, dryRun });
    console.log(`Каталог артефактов: ${result.directory}`);
    console.log(
      `Найдено артефактов: ${result.scanned}; кандидатов на удаление: ${result.candidates.length}${dryRun ? " (dry-run, файлы не удалялись)" : ""}.`,
    );
    console.log(`Удалено: ${result.removed.length}; оставлено из-за возраста: ${result.skippedYoung}.`);
    for (const warning of result.warnings) console.warn(`Предупреждение retention: ${warning}`);
    try {
      auditRetentionRun(db, {
        kind: "quality-artifacts",
        dryRun,
        scanned: result.scanned,
        candidates: result.candidates.length,
        removed: result.removed,
        skippedYoung: result.skippedYoung,
        warnings: result.warnings,
      });
      console.log("Аудит retention: запись добавлена в audit_log (system:retention).");
    } catch {
      console.error("Внимание: retention выполнен, но запись аудита в audit_log не удалась.");
      process.exitCode = 1;
    }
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
  if (error instanceof QualityRetentionError) {
    console.error(`[${error.code}] ${error.message}`);
  } else {
    console.error("Не удалось выполнить retention артефактов quality harness.");
  }
  process.exit(1);
}
