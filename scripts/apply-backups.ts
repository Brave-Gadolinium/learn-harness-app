import { openAppDatabase } from "../lib/app-db";
import { auditRetentionRun } from "../lib/retention-audit";
import {
  APPLY_RETENTION_KEEP_DEFAULT,
  APPLY_RETENTION_KEEP_MAX,
  APPLY_RETENTION_MIN_AGE_MS_DEFAULT,
  ApplyRetentionError,
  pruneApplyBackups,
} from "../lib/workspace/apply-retention";

const USAGE = [
  "Использование:",
  "  npm run applies:prune -- [--keep N] [--dry-run]",
  "",
  "Каталог данных берётся из APP_DATA_DIR (иначе ./data).",
  "Обрабатываются только backup-каталоги применений staging в статусе rolled_back",
  `(откат завершён), сверх ${APPLY_RETENTION_KEEP_DEFAULT} самых свежих;`,
  "активные применения (applied), посторонние файлы и ссылки не затрагиваются.",
  `Копии моложе ${Math.round(APPLY_RETENTION_MIN_AGE_MS_DEFAULT / 60000)} мин не удаляются.`,
  "Удаление необратимо; повторный откат уже откатанного применения остаётся",
  "идемпотентным чтением статуса и файлы не меняет.",
  "Результат прохода (включая dry-run) пишется в audit_log приложения как system:retention.",
].join("\n");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function main(): void {
  let keep = APPLY_RETENTION_KEEP_DEFAULT;
  let dryRun = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--keep") {
      const raw = args[i + 1];
      if (!raw || !/^\d+$/.test(raw)) fail(`--keep требует целое число от 1 до ${APPLY_RETENTION_KEEP_MAX}.`);
      keep = Number(raw);
      i += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      fail(`Неизвестный аргумент: ${arg}\n\n${USAGE}`);
    }
  }

  const db = openAppDatabase();
  try {
    const result = pruneApplyBackups(db, { keep, dryRun });
    console.log(`Каталог применений: ${result.directory}`);
    console.log(
      `Найдено откатанных копий: ${result.scanned}; кандидатов на удаление: ${result.candidates.length}${dryRun ? " (dry-run, файлы не удалялись)" : ""}.`,
    );
    console.log(
      `Удалено: ${result.removed.length}; оставлено по возрасту: ${result.skippedYoung}; активно и сохранено: ${result.skippedApplied}.`,
    );
    for (const warning of result.warnings) console.warn(`Предупреждение retention применений: ${warning}`);
    try {
      auditRetentionRun(db, {
        kind: "apply-backups",
        dryRun,
        scanned: result.scanned,
        candidates: result.candidates.length,
        removed: result.removed,
        skippedYoung: result.skippedYoung,
        skippedApplied: result.skippedApplied,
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
  if (error instanceof ApplyRetentionError) {
    console.error(`[${error.code}] ${error.message}`);
  } else {
    console.error("Не удалось выполнить retention резервных копий применений staging.");
  }
  process.exit(1);
}
