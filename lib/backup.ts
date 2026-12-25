import Database from "better-sqlite3";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { getAppDbPath, resolveAppDataDir } from "./app-db";

/**
 * Локальные резервные копии SQLite (OPS-03, первый срез).
 *
 * Это операторские функции: они не вызываются из HTTP API, модели или UI.
 * Копия снимается штатным online backup API SQLite, поэтому её можно делать
 * при работающем приложении; восстановление — только при остановленных
 * приложении и worker. Восстановление небезопасно при открытой БД, поэтому
 * перед заменой проверяются файлы WAL/SHM/journal и создаётся страховая копия.
 */

export type BackupErrorCode =
  | "BACKUP_SOURCE_NOT_FOUND"
  | "BACKUP_OPTIONS_INVALID"
  | "BACKUP_FAILED"
  | "BACKUP_INTEGRITY_FAILED"
  | "BACKUP_NOT_FOUND"
  | "BACKUP_MANIFEST_INVALID"
  | "BACKUP_HASH_MISMATCH"
  | "BACKUP_SCHEMA_MISMATCH"
  | "BACKUP_PASSPHRASE_REQUIRED"
  | "BACKUP_PASSPHRASE_INVALID"
  | "BACKUP_ENCRYPTION_FAILED"
  | "BACKUP_DECRYPT_FAILED"
  | "RESTORE_DB_IN_USE"
  | "RESTORE_FAILED";

export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = "BackupError";
    this.code = code;
  }
}

export const BACKUP_FORMAT = "local-assistant-backup/v1" as const;
export const DEFAULT_BACKUP_KEEP = 7;
export const MAX_BACKUP_KEEP = 100;
export const BACKUP_ENCRYPTION_FORMAT = "aes-256-gcm+scrypt/v1" as const;
export const BACKUP_PASSPHRASE_MIN_CHARS = 12;
export const BACKUP_PASSPHRASE_MAX_CHARS = 1024;

const BACKUP_SCRYPT_N = 32768;
const BACKUP_SCRYPT_R = 8;
const BACKUP_SCRYPT_P = 1;
const BACKUP_SCRYPT_MAXMEM = 64 * 1024 * 1024;
const BACKUP_AUTH_TAG_LENGTH = 16;

const backupNamePattern = /^local-assistant-(\d{8}-\d{6}-\d{3})-([0-9a-f]{8})\.sqlite$/;
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

const encryptionSchema = z
  .object({
    format: z.literal(BACKUP_ENCRYPTION_FORMAT),
    algorithm: z.literal("aes-256-gcm"),
    kdf: z.literal("scrypt"),
    N: z.literal(BACKUP_SCRYPT_N),
    r: z.literal(BACKUP_SCRYPT_R),
    p: z.literal(BACKUP_SCRYPT_P),
    salt: z.string().regex(base64Pattern).max(64),
    iv: z.string().regex(base64Pattern).max(64),
    authTag: z.string().regex(base64Pattern).max(64),
  })
  .strict();

const manifestSchema = z
  .object({
    format: z.literal(BACKUP_FORMAT),
    createdAt: z.string().min(1),
    schemaVersion: z.number().int().min(1).max(1000),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    sizeBytes: z.number().int().nonnegative(),
    sourceFileName: z.string().min(1).max(255),
    /** Поля ниже присутствуют только у зашифрованной копии (AES-256-GCM + scrypt). */
    encryption: encryptionSchema.optional(),
    cipherSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    cipherSizeBytes: z.number().int().nonnegative().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasEncryption = value.encryption !== undefined;
    if (
      hasEncryption !== (value.cipherSha256 !== undefined) ||
      hasEncryption !== (value.cipherSizeBytes !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Поля encryption, cipherSha256 и cipherSizeBytes должны присутствовать вместе.",
      });
    }
    if (value.encryption) {
      const salt = Buffer.from(value.encryption.salt, "base64");
      const iv = Buffer.from(value.encryption.iv, "base64");
      const tag = Buffer.from(value.encryption.authTag, "base64");
      if (salt.length !== 16 || iv.length !== 12 || tag.length !== BACKUP_AUTH_TAG_LENGTH) {
        ctx.addIssue({ code: "custom", message: "Некорректные размеры salt/iv/authTag шифрования." });
      }
    }
  });

export type BackupManifest = z.infer<typeof manifestSchema>;
export type BackupEncryptionInfo = z.infer<typeof encryptionSchema>;

export type BackupResult = {
  path: string;
  manifestPath: string;
  manifest: BackupManifest;
  removedBackups: string[];
  retentionWarnings: string[];
};

export type RestoreResult = {
  restoredFrom: string;
  targetPath: string;
  schemaVersion: number;
  safetyBackup: string | null;
};

export type RestoreBackupOptions = {
  dataDir?: string;
  now?: () => number;
  /** Парольная фраза для зашифрованной копии; в CLI берётся из BACKUP_PASSPHRASE. */
  passphrase?: string;
};

function normalizePassphrase(passphrase: string): string {
  if (
    typeof passphrase !== "string" ||
    passphrase.length < BACKUP_PASSPHRASE_MIN_CHARS ||
    passphrase.length > BACKUP_PASSPHRASE_MAX_CHARS ||
    passphrase.trim().length < BACKUP_PASSPHRASE_MIN_CHARS ||
    passphrase.includes("\0")
  ) {
    throw new BackupError(
      "BACKUP_PASSPHRASE_INVALID",
      `Парольная фраза шифрования должна содержать от ${BACKUP_PASSPHRASE_MIN_CHARS} до ${BACKUP_PASSPHRASE_MAX_CHARS} символов, не быть пустой или пробельной и не содержать NUL.`,
    );
  }
  return passphrase;
}

function deriveBackupKey(passphrase: string, salt: Buffer, encryption?: BackupEncryptionInfo): Buffer {
  try {
    return scryptSync(Buffer.from(passphrase, "utf8"), salt, 32, {
      N: encryption?.N ?? BACKUP_SCRYPT_N,
      r: encryption?.r ?? BACKUP_SCRYPT_R,
      p: encryption?.p ?? BACKUP_SCRYPT_P,
      maxmem: BACKUP_SCRYPT_MAXMEM,
    });
  } catch {
    throw new BackupError(
      "BACKUP_ENCRYPTION_FAILED",
      "Не удалось вывести ключ шифрования резервной копии.",
    );
  }
}

async function encryptBackupFile(
  sourcePath: string,
  encryptedPath: string,
  passphrase: string,
): Promise<{
  encryption: BackupEncryptionInfo;
  cipherSha256: string;
  cipherSizeBytes: number;
}> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveBackupKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: BACKUP_AUTH_TAG_LENGTH });
  try {
    await pipeline(
      fs.createReadStream(sourcePath),
      cipher,
      fs.createWriteStream(encryptedPath, { flags: "wx", mode: 0o600 }),
    );
  } catch {
    throw new BackupError(
      "BACKUP_ENCRYPTION_FAILED",
      "Не удалось зашифровать резервную копию.",
    );
  }
  return {
    encryption: {
      format: BACKUP_ENCRYPTION_FORMAT,
      algorithm: "aes-256-gcm",
      kdf: "scrypt",
      N: BACKUP_SCRYPT_N,
      r: BACKUP_SCRYPT_R,
      p: BACKUP_SCRYPT_P,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      authTag: cipher.getAuthTag().toString("base64"),
    },
    cipherSha256: sha256File(encryptedPath),
    cipherSizeBytes: fs.statSync(encryptedPath).size,
  };
}

async function decryptBackupFile(
  sourcePath: string,
  decryptedPath: string,
  passphrase: string,
  manifest: BackupManifest,
): Promise<void> {
  if (!manifest.encryption) {
    throw new BackupError("BACKUP_MANIFEST_INVALID", "В манифесте отсутствуют параметры шифрования.");
  }
  let key: Buffer;
  try {
    key = scryptSync(
      Buffer.from(passphrase, "utf8"),
      Buffer.from(manifest.encryption.salt, "base64"),
      32,
      {
        N: manifest.encryption.N,
        r: manifest.encryption.r,
        p: manifest.encryption.p,
        maxmem: BACKUP_SCRYPT_MAXMEM,
      },
    );
  } catch {
    throw new BackupError(
      "BACKUP_DECRYPT_FAILED",
      "Не удалось расшифровать резервную копию: неверная парольная фраза или повреждённые параметры.",
    );
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(manifest.encryption.iv, "base64"),
    { authTagLength: BACKUP_AUTH_TAG_LENGTH },
  );
  decipher.setAuthTag(Buffer.from(manifest.encryption.authTag, "base64"));
  try {
    await pipeline(
      fs.createReadStream(sourcePath),
      decipher,
      fs.createWriteStream(decryptedPath, { flags: "wx", mode: 0o600 }),
    );
  } catch {
    throw new BackupError(
      "BACKUP_DECRYPT_FAILED",
      "Не удалось расшифровать резервную копию: неверная парольная фраза или повреждённые данные.",
    );
  }
}

export function backupDirOf(dataDir?: string): string {
  const dir = resolveAppDataDir(dataDir);
  return path.join(dir, "backups");
}

function sha256File(file: string): string {
  const hash = createHash("sha256");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

function timestampForName(now: number): string {
  // UTC: YYYYMMDD-HHmmss-SSS без двоеточий — имя переносимо между Windows и POSIX
  // и совпадает с backupNamePattern (30 символов до случайного суффикса).
  const iso = new Date(now).toISOString();
  return `${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}-${iso.slice(20, 23)}`;
}

function isRegularFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

function removeSqliteSidecars(file: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      fs.rmSync(`${file}${suffix}`, { force: true });
    } catch {
      // Sidecar-файлы временной проверяемой копии не должны влиять на результат.
    }
  }
}

function safeUnlink(file: string): string | null {
  try {
    fs.unlinkSync(file);
    return null;
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    return `${path.basename(file)}: ${e.code ?? e.message}`;
  }
}

function normalizeKeep(keep: number): number {
  if (!Number.isInteger(keep) || keep < 1 || keep > MAX_BACKUP_KEEP) {
    throw new BackupError(
      "BACKUP_OPTIONS_INVALID",
      `Параметр retention должен быть целым числом от 1 до ${MAX_BACKUP_KEEP}.`,
    );
  }
  return keep;
}

function normalizeBackupDir(dir: string): string {
  const resolved = path.resolve(dir);
  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new BackupError(
      "BACKUP_OPTIONS_INVALID",
      "Каталог резервных копий должен быть обычным каталогом, не символической ссылкой.",
    );
  }
  return resolved;
}

function appSchemaVersion(db: Database.Database): number {
  const hasMigrations = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (!hasMigrations) {
    throw new BackupError(
      "BACKUP_INTEGRITY_FAILED",
      "SQLite-файл не содержит таблицу schema_migrations этого приложения.",
    );
  }
  const userVersion = db.pragma("user_version", { simple: true }) as number;
  const maxRow = db
    .prepare("SELECT MAX(version) AS version FROM schema_migrations")
    .get() as { version: number | null } | undefined;
  if (
    !Number.isInteger(userVersion) ||
    userVersion < 1 ||
    !maxRow ||
    maxRow.version !== userVersion
  ) {
    throw new BackupError(
      "BACKUP_INTEGRITY_FAILED",
      "Версия схемы SQLite-файла не совпадает с историей schema_migrations.",
    );
  }
  return userVersion;
}

/**
 * Проверяет целостность и базовую схему SQLite-файла. Бросает BackupError.
 */
export function verifySqliteBackupFile(file: string): { schemaVersion: number } {
  if (!isRegularFile(file)) {
    throw new BackupError("BACKUP_NOT_FOUND", "Файл резервной копии не найден или не является обычным файлом.");
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const integrity = db.pragma("integrity_check") as Array<{ integrity_check: string }>;
    if (!Array.isArray(integrity) || integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      throw new BackupError("BACKUP_INTEGRITY_FAILED", "SQLite integrity_check не вернул ok.");
    }
    const fk = db.pragma("foreign_key_check") as unknown[];
    if (!Array.isArray(fk) || fk.length > 0) {
      throw new BackupError("BACKUP_INTEGRITY_FAILED", "SQLite foreign_key_check обнаружил нарушения.");
    }
    return { schemaVersion: appSchemaVersion(db) };
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError("BACKUP_INTEGRITY_FAILED", "Не удалось проверить целостность SQLite-файла.");
  } finally {
    try {
      db?.close();
    } catch {
      // Соединение проверки уже не нужно.
    }
  }
}

/**
 * Удаляет только старые файлы, созданные этим модулем, и их .json-манифесты.
 * Посторонние файлы в каталоге не трогаются. Ошибки удаления возвращаются
 * как предупреждения, чтобы не скрывать уже созданную резервную копию.
 */
export function pruneBackups(
  backupDir: string,
  keep: number,
): { removed: string[]; warnings: string[] } {
  const normalizedKeep = normalizeKeep(keep);
  const safeDir = normalizeBackupDir(backupDir);
  const names = fs
    .readdirSync(safeDir)
    .filter((name) => backupNamePattern.test(name) && isRegularFile(path.join(safeDir, name)))
    .sort()
    .reverse();
  const removed: string[] = [];
  const warnings: string[] = [];
  for (const name of names.slice(normalizedKeep)) {
    const sqlitePath = path.join(safeDir, name);
    const manifestPath = `${sqlitePath}.json`;
    const sqliteError = safeUnlink(sqlitePath);
    if (sqliteError) {
      warnings.push(`Не удалось удалить ${name}: ${sqliteError}`);
      continue;
    }
    removed.push(name);
    if (isRegularFile(manifestPath)) {
      const manifestError = safeUnlink(manifestPath);
      if (manifestError) warnings.push(`Не удалось удалить манифест ${path.basename(manifestPath)}: ${manifestError}`);
    }
  }
  return { removed, warnings };
}

export type CreateBackupOptions = {
  /** Каталог резервных копий; по умолчанию <APP_DATA_DIR>/backups. */
  backupDir?: string;
  /** Сколько последних копий оставлять; null отключает retention (для страховой копии). */
  keep?: number | null;
  /** Инъекция времени для тестов/воспроизводимых имён. */
  now?: () => number;
  /** Если задана — копия шифруется AES-256-GCM (ключ scrypt); без неё формат прежний, открытый. */
  passphrase?: string;
};

/**
 * Снимает согласованную online-копию БД приложения через SQLite backup API.
 * Копия проверяется (integrity_check, schema_migrations), к ней пишется
 * строгий .json-манифест с SHA-256 и размером. БД-источник не мигрируется.
 */
export async function createBackup(
  dataDir?: string,
  options: CreateBackupOptions = {},
): Promise<BackupResult> {
  const dir = resolveAppDataDir(dataDir);
  const sourcePath = getAppDbPath(dataDir);
  if (!isRegularFile(sourcePath)) {
    throw new BackupError(
      "BACKUP_SOURCE_NOT_FOUND",
      "База данных приложения ещё не создана или не является обычным файлом.",
    );
  }
  const passphrase = options.passphrase === undefined ? null : normalizePassphrase(options.passphrase);
  const keep = options.keep === undefined ? DEFAULT_BACKUP_KEEP : options.keep;
  if (keep !== null) normalizeKeep(keep);
  const backupDir = normalizeBackupDir(options.backupDir ?? backupDirOf(dir));

  const now = options.now ? options.now() : Date.now();
  if (!Number.isFinite(now)) {
    throw new BackupError("BACKUP_OPTIONS_INVALID", "Некорректное время резервной копии.");
  }
  let finalName = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = `local-assistant-${timestampForName(now)}-${randomBytes(4).toString("hex")}.sqlite`;
    if (!fs.existsSync(path.join(backupDir, candidate))) {
      finalName = candidate;
      break;
    }
  }
  if (!finalName) {
    throw new BackupError("BACKUP_FAILED", "Не удалось подобрать уникальное имя резервной копии.");
  }
  const finalPath = path.join(backupDir, finalName);
  const manifestPath = `${finalPath}.json`;
  const tempPath = path.join(backupDir, `.${finalName}.${randomBytes(4).toString("hex")}.tmp`);
  const tempEncryptedPath = path.join(backupDir, `.${finalName}.${randomBytes(4).toString("hex")}.enc.tmp`);

  let source: Database.Database | null = null;
  let renamed = false;
  try {
    source = new Database(sourcePath, { fileMustExist: true });
    source.pragma("busy_timeout = 5000");
    await source.backup(tempPath);
    try {
      source.close();
    } catch {
      // Закрытие источника не должно отменять уже снятую копию.
    }
    source = null;

    const verified = verifySqliteBackupFile(tempPath);
    removeSqliteSidecars(tempPath);
    fs.chmodSync(tempPath, 0o600);
    const sizeBytes = fs.statSync(tempPath).size;
    const sha256 = sha256File(tempPath);
    const baseManifest: BackupManifest = {
      format: BACKUP_FORMAT,
      createdAt: new Date(now).toISOString(),
      schemaVersion: verified.schemaVersion,
      sha256,
      sizeBytes,
      sourceFileName: path.basename(sourcePath),
    };
    let manifest: BackupManifest;
    if (passphrase !== null) {
      const encrypted = await encryptBackupFile(tempPath, tempEncryptedPath, passphrase);
      try {
        fs.unlinkSync(tempPath);
      } catch {
        throw new BackupError(
          "BACKUP_ENCRYPTION_FAILED",
          "Зашифрованная копия создана, но временный открытый файл не удалось удалить.",
        );
      }
      fs.renameSync(tempEncryptedPath, finalPath);
      renamed = true;
      manifest = { ...baseManifest, ...encrypted };
    } else {
      fs.renameSync(tempPath, finalPath);
      renamed = true;
      manifest = baseManifest;
    }
    const manifestTemp = `${manifestPath}.tmp-${randomBytes(4).toString("hex")}`;
    fs.writeFileSync(manifestTemp, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(manifestTemp, manifestPath);

    let removedBackups: string[] = [];
    let retentionWarnings: string[] = [];
    if (keep !== null) {
      const pruned = pruneBackups(backupDir, keep);
      removedBackups = pruned.removed;
      retentionWarnings = pruned.warnings;
    }
    return { path: finalPath, manifestPath, manifest, removedBackups, retentionWarnings };
  } catch (error) {
    try {
      if (source?.open) source.close();
    } catch {
      // Ниже важнее исходная ошибка.
    }
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Временный файл можно удалить вручную.
    }
    removeSqliteSidecars(tempPath);
    try {
      if (fs.existsSync(tempEncryptedPath)) fs.unlinkSync(tempEncryptedPath);
    } catch {
      // Временный зашифрованный файл можно удалить вручную.
    }
    if (renamed) {
      try {
        if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
      } catch {
        // Неполная копия будет видна оператору; не скрываем исходную ошибку.
      }
      try {
        if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
      } catch {
        // См. выше.
      }
    }
    if (error instanceof BackupError) throw error;
    throw new BackupError("BACKUP_FAILED", "Не удалось создать резервную копию SQLite.");
  }
}

function targetSidecars(targetPath: string): string[] {
  return [`${targetPath}-wal`, `${targetPath}-shm`, `${targetPath}-journal`].filter((file) =>
    fs.existsSync(file),
  );
}

function assertRestoreTargetOffline(targetPath: string): void {
  const sidecars = targetSidecars(targetPath);
  if (sidecars.length > 0) {
    throw new BackupError(
      "RESTORE_DB_IN_USE",
      "База данных выглядит открытой или незавершённой: обнаружены WAL/SHM/journal-файлы. Остановите приложение и worker, корректно завершите все процессы и повторите восстановление.",
    );
  }
}

function isBusyFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

/**
 * Восстановление из резервной копии, созданной createBackup.
 *
 * Требования: приложение и worker остановлены, sidecar-файлы WAL/SHM/journal
 * отсутствуют. Перед заменой проверяются манифест, SHA-256, целостность и
 * схема источника, затем снимается страховая копия текущей БД. Целевой файл
 * заменяется через временный файл в том же каталоге; при ошибке замены
 * старая БД возвращается на место.
 */
export async function restoreBackup(
  backupFile: string,
  options: RestoreBackupOptions = {},
): Promise<RestoreResult> {
  const sourcePath = path.resolve(backupFile);
  if (!isRegularFile(sourcePath)) {
    throw new BackupError("BACKUP_NOT_FOUND", "Файл резервной копии не найден или не является обычным файлом.");
  }
  const manifestPath = `${sourcePath}.json`;
  if (!isRegularFile(manifestPath)) {
    throw new BackupError("BACKUP_MANIFEST_INVALID", "Рядом с копией нет .json-манифеста.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    throw new BackupError("BACKUP_MANIFEST_INVALID", "Манифест резервной копии повреждён.");
  }
  const manifestResult = manifestSchema.safeParse(parsed);
  if (!manifestResult.success || !Number.isFinite(Date.parse(manifestResult.data.createdAt))) {
    throw new BackupError("BACKUP_MANIFEST_INVALID", "Манифест резервной копии имеет неверный формат.");
  }
  const manifest = manifestResult.data;
  const encrypted = manifest.encryption !== undefined;
  let passphrase: string | null = null;
  let decryptedPath: string | null = null;
  let plainPath = sourcePath;
  try {
    if (encrypted) {
      if (options.passphrase === undefined) {
        throw new BackupError(
          "BACKUP_PASSPHRASE_REQUIRED",
          "Резервная копия зашифрована: задайте парольную фразу BACKUP_PASSPHRASE (не менее 12 символов).",
        );
      }
      passphrase = normalizePassphrase(options.passphrase);
      if (fs.statSync(sourcePath).size !== manifest.cipherSizeBytes) {
        throw new BackupError("BACKUP_HASH_MISMATCH", "Размер зашифрованной резервной копии не совпадает с манифестом.");
      }
      if (sha256File(sourcePath) !== manifest.cipherSha256) {
        throw new BackupError("BACKUP_HASH_MISMATCH", "SHA-256 зашифрованной резервной копии не совпадает с манифестом.");
      }
      const dataDirForDecrypt = resolveAppDataDir(options.dataDir);
      fs.mkdirSync(dataDirForDecrypt, { recursive: true });
      decryptedPath = path.join(
        dataDirForDecrypt,
        `.local-assistant.restore-decrypt-${randomBytes(6).toString("hex")}.tmp`,
      );
      await decryptBackupFile(sourcePath, decryptedPath, passphrase, manifest);
      if (
        fs.statSync(decryptedPath).size !== manifest.sizeBytes ||
        sha256File(decryptedPath) !== manifest.sha256
      ) {
        throw new BackupError(
          "BACKUP_HASH_MISMATCH",
          "Расшифрованная резервная копия не совпадает с SHA-256/размером в манифесте.",
        );
      }
      plainPath = decryptedPath;
    } else {
      if (fs.statSync(sourcePath).size !== manifest.sizeBytes) {
        throw new BackupError("BACKUP_HASH_MISMATCH", "Размер резервной копии не совпадает с манифестом.");
      }
      if (sha256File(sourcePath) !== manifest.sha256) {
        throw new BackupError("BACKUP_HASH_MISMATCH", "SHA-256 резервной копии не совпадает с манифестом.");
      }
    }
    const verified = verifySqliteBackupFile(plainPath);
    if (verified.schemaVersion !== manifest.schemaVersion) {
      throw new BackupError("BACKUP_SCHEMA_MISMATCH", "Версия схемы копии не совпадает с манифестом.");
    }

    const dataDir = resolveAppDataDir(options.dataDir);
    const backupDir = backupDirOf(dataDir);
    const targetPath = getAppDbPath(dataDir);
    fs.mkdirSync(dataDir, { recursive: true });
    assertRestoreTargetOffline(targetPath);

    let safetyBackup: string | null = null;
    if (fs.existsSync(targetPath)) {
      if (!isRegularFile(targetPath)) {
        throw new BackupError("RESTORE_FAILED", "Целевой путь БД не является обычным файлом.");
      }
      const safety = await createBackup(dataDir, {
        backupDir,
        keep: null,
        ...(passphrase !== null ? { passphrase } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
      safetyBackup = safety.path;
      assertRestoreTargetOffline(targetPath);
    }

    const suffix = randomBytes(6).toString("hex");
    const tempPath = path.join(dataDir, `.local-assistant.restore-${suffix}.tmp`);
    const oldPath = `${targetPath}.restore-old-${suffix}`;
    let movedOld = false;
    let installed = false;
    try {
      fs.copyFileSync(plainPath, tempPath, fs.constants.COPYFILE_EXCL);
    try {
      fs.chmodSync(tempPath, 0o600);
    } catch {
      // На Windows chmod ограничен; копия всё равно создана в каталоге данных.
    }
    if (sha256File(tempPath) !== manifest.sha256) {
      throw new BackupError("BACKUP_HASH_MISMATCH", "Скопированная резервная копия не прошла проверку SHA-256.");
    }
    const fd = fs.openSync(tempPath, "r+");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    if (fs.existsSync(targetPath)) {
      try {
        fs.renameSync(targetPath, oldPath);
        movedOld = true;
      } catch (error) {
        if (isBusyFsError(error)) {
          throw new BackupError("RESTORE_DB_IN_USE", "Не удалось заменить БД: вероятно, приложение или worker ещё держат файл открытым.");
        }
        throw new BackupError("RESTORE_FAILED", "Не удалось подготовить замену файла БД.");
      }
    }
    try {
      fs.renameSync(tempPath, targetPath);
      installed = true;
    } catch (error) {
      if (movedOld) {
        try {
          fs.renameSync(oldPath, targetPath);
          movedOld = false;
        } catch {
          // Ниже сообщаем об ошибке замены; страховая копия остаётся в backups.
        }
      }
      if (isBusyFsError(error)) {
        throw new BackupError("RESTORE_DB_IN_USE", "Не удалось установить восстановленную БД: файл занят другим процессом.");
      }
      throw new BackupError("RESTORE_FAILED", "Не удалось установить восстановленную БД.");
    }
    if (movedOld) {
      try {
        fs.rmSync(oldPath, { force: true });
      } catch {
        // Старый файл можно удалить вручную; цель восстановления уже заменена.
      }
    }
    return {
      restoredFrom: sourcePath,
      targetPath,
      schemaVersion: verified.schemaVersion,
      safetyBackup,
    };
    } finally {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // Временный файл не должен скрывать исходную ошибку.
      }
      if (!installed && movedOld && !fs.existsSync(targetPath)) {
        try {
          fs.renameSync(oldPath, targetPath);
        } catch {
          // Если вернуть файл не удалось, страховая копия остаётся в backups.
        }
      }
    }
  } finally {
    if (decryptedPath) {
      removeSqliteSidecars(decryptedPath);
      try {
        if (fs.existsSync(decryptedPath)) fs.unlinkSync(decryptedPath);
      } catch {
        // Расшифрованный временный файл можно удалить вручную.
      }
    }
  }
}
