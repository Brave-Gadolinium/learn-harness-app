import { BackupError, createBackup, restoreBackup } from "../lib/backup";
import {
  BACKUP_PASSPHRASE_FILE_ENV,
  SecretFileError,
  resolvePassphraseSource,
} from "../lib/secret-file";

const USAGE = [
  "Использование:",
  "  npm run db:backup -- [--keep N] [--encrypt]",
  "  npm run db:restore -- --confirm <path-to-backup.sqlite>",
  "",
  "Каталог данных берётся из APP_DATA_DIR (иначе ./data).",
  "Шифрование копии (AES-256-GCM + scrypt) включается флагом --encrypt; парольная фраза — BACKUP_PASSPHRASE (не менее 12 символов) или путь к обычному/DPAPI-файлу в BACKUP_PASSPHRASE_FILE.",
  "Для восстановления зашифрованной копии также нужна BACKUP_PASSPHRASE; без флага --encrypt копия остаётся открытой.",
  "Восстановление выполняется только при остановленных приложении и worker.",
].join("\n");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command === "backup") {
    let keep = 7;
    let encrypt = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "--keep") {
        const raw = args[i + 1];
        if (!raw || !/^\d+$/.test(raw)) fail("--keep требует целое число от 1 до 100.");
        keep = Number(raw);
        i += 1;
      } else if (arg === "--encrypt") {
        encrypt = true;
      } else {
        fail(`Неизвестный аргумент: ${arg}\n\n${USAGE}`);
      }
    }
    let passphrase: string | undefined;
    if (encrypt) {
      const resolved = resolvePassphraseSource(process.env, "BACKUP_PASSPHRASE", BACKUP_PASSPHRASE_FILE_ENV);
      if (resolved === null) {
        fail("Для --encrypt задайте парольную фразу в BACKUP_PASSPHRASE или путь в BACKUP_PASSPHRASE_FILE (не менее 12 символов).");
      }
      passphrase = resolved.value;
    }
    const result = await createBackup(undefined, {
      keep,
      ...(passphrase !== undefined ? { passphrase } : {}),
    });
    console.log(`Резервная копия создана: ${result.path}`);
    console.log(`Манифест: ${result.manifestPath}`);
    console.log(
      `Размер: ${result.manifest.sizeBytes} байт; схема v${result.manifest.schemaVersion}; SHA-256: ${result.manifest.sha256}`,
    );
    console.log(
      result.manifest.encryption
        ? `Шифрование: ${result.manifest.encryption.format} (${result.manifest.encryption.algorithm}, ${result.manifest.encryption.kdf}); размер файла: ${result.manifest.cipherSizeBytes} байт.`
        : "Шифрование: нет (открытая копия SQLite).",
    );
    console.log(`Удалено старых копий по retention: ${result.removedBackups.length}.`);
    for (const warning of result.retentionWarnings) console.warn(`Предупреждение retention: ${warning}`);
    return;
  }

  if (command === "restore") {
    let confirmed = false;
    let file: string | undefined;
    for (const arg of args) {
      if (arg === "--confirm") {
        confirmed = true;
      } else if (arg.startsWith("-")) {
        fail(`Неизвестный аргумент: ${arg}\n\n${USAGE}`);
      } else if (file) {
        fail(`Можно указать только один файл резервной копии.\n\n${USAGE}`);
      } else {
        file = arg;
      }
    }
    if (!file) fail(`Не указан файл резервной копии.\n\n${USAGE}`);
    if (!confirmed) {
      fail(
        "Восстановление заменяет текущую БД. Остановите приложение и worker, затем повторите с флагом --confirm.",
      );
    }
    const passphrase = resolvePassphraseSource(
      process.env,
      "BACKUP_PASSPHRASE",
      BACKUP_PASSPHRASE_FILE_ENV,
    )?.value;
    const result = await restoreBackup(file, {
      ...(passphrase !== undefined ? { passphrase } : {}),
    });
    console.log(`База восстановлена из: ${result.restoredFrom}`);
    console.log(`Целевой файл: ${result.targetPath} (схема v${result.schemaVersion}).`);
    console.log(
      result.safetyBackup
        ? `Страховая копия прежней БД: ${result.safetyBackup}`
        : "Прежней БД не было; страховая копия не создавалась.",
    );
    return;
  }

  fail(USAGE);
}

main().catch((error: unknown) => {
  if (error instanceof BackupError) {
    console.error(`[${error.code}] ${error.message}`);
  } else if (error instanceof SecretFileError) {
    console.error(`[${error.code}] ${error.message}`);
  } else {
    console.error("Не удалось выполнить операцию резервного копирования.");
  }
  process.exit(1);
});
