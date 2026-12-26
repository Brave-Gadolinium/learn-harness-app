import { lstatSync, readFileSync } from "node:fs";
import { DpapiError, parseDpapiEnvelope, unprotectDpapiSecret } from "./dpapi";

/**
 * Чтение секретов (парольных фраз) из локальных файлов для CLI и quality worker.
 *
 * Файл может содержать обычный текст (снимается максимум один завершающий
 * перевод строки) либо Windows DPAPI-конверт CurrentUser с префиксом
 * `dpapi-current-user/v1:`. Содержимое файла, ключ и путь никогда не попадают
 * в сообщения об ошибках. Символические ссылки и не-обычные файлы отклоняются,
 * размер ограничен, чтобы нельзя было прочитать произвольный большой файл.
 */
export const BACKUP_PASSPHRASE_FILE_ENV = "BACKUP_PASSPHRASE_FILE";
export const EVAL_REPORT_PASSPHRASE_FILE_ENV = "EVAL_REPORT_PASSPHRASE_FILE";
export const QUALITY_ARTIFACT_PASSPHRASE_FILE_ENV = "QUALITY_ARTIFACT_PASSPHRASE_FILE";
export const SECRET_FILE_MAX_BYTES = 64 * 1024 + 256;

export type SecretFileErrorCode =
  | "SECRET_FILE_INVALID"
  | "SECRET_FILE_UNREADABLE"
  | "SECRET_FILE_TOO_LARGE"
  | "SECRET_FILE_EMPTY"
  | "SECRET_DPAPI_UNAVAILABLE"
  | "SECRET_DPAPI_FAILED";

export class SecretFileError extends Error {
  readonly code: SecretFileErrorCode;
  constructor(code: SecretFileErrorCode, message: string) {
    super(message);
    this.name = "SecretFileError";
    this.code = code;
  }
}

export type SecretSource = "env" | "file";
export type ResolvedSecret = { value: string; source: SecretSource };

function secretErrorMessage(code: SecretFileErrorCode): string {
  switch (code) {
    case "SECRET_FILE_INVALID":
      return "Файл секрета должен быть обычным файлом без символических ссылок.";
    case "SECRET_FILE_UNREADABLE":
      return "Не удалось прочитать файл секрета.";
    case "SECRET_FILE_TOO_LARGE":
      return "Файл секрета превышает допустимый размер.";
    case "SECRET_FILE_EMPTY":
      return "Файл секрета пуст.";
    case "SECRET_DPAPI_UNAVAILABLE":
      return "DPAPI-конверт файла секрета можно открыть только в Windows.";
    case "SECRET_DPAPI_FAILED":
      return "Не удалось расшифровать DPAPI-конверт файла секрета.";
  }
}

function stripOneTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n") || text.endsWith("\r")) return text.slice(0, -1);
  return text;
}

/**
 * Читает секрет из обычного файла: открытый текст или DPAPI CurrentUser
 * конверт. Ошибки нормализуются в SecretFileError с устойчивым кодом и без
 * содержимого файла; ключ не кэшируется, поэтому ротация файла применяется со
 * следующего чтения.
 */
export function readSecretTextFile(filePath: string): string {
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    throw new SecretFileError("SECRET_FILE_INVALID", secretErrorMessage("SECRET_FILE_INVALID"));
  }
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch {
    throw new SecretFileError("SECRET_FILE_UNREADABLE", secretErrorMessage("SECRET_FILE_UNREADABLE"));
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new SecretFileError("SECRET_FILE_INVALID", secretErrorMessage("SECRET_FILE_INVALID"));
  }
  if (stat.size > SECRET_FILE_MAX_BYTES) {
    throw new SecretFileError("SECRET_FILE_TOO_LARGE", secretErrorMessage("SECRET_FILE_TOO_LARGE"));
  }
  let raw: Buffer;
  try {
    raw = readFileSync(filePath);
  } catch {
    throw new SecretFileError("SECRET_FILE_UNREADABLE", secretErrorMessage("SECRET_FILE_UNREADABLE"));
  }
  if (raw.length > SECRET_FILE_MAX_BYTES) {
    throw new SecretFileError("SECRET_FILE_TOO_LARGE", secretErrorMessage("SECRET_FILE_TOO_LARGE"));
  }
  let text = raw.toString("utf8");
  try {
    const envelope = parseDpapiEnvelope(text);
    if (envelope) text = unprotectDpapiSecret(envelope);
  } catch (error) {
    const code: SecretFileErrorCode =
      error instanceof DpapiError && error.code === "DPAPI_UNAVAILABLE"
        ? "SECRET_DPAPI_UNAVAILABLE"
        : "SECRET_DPAPI_FAILED";
    throw new SecretFileError(code, secretErrorMessage(code));
  }
  text = stripOneTrailingNewline(text);
  if (text.length === 0) {
    throw new SecretFileError("SECRET_FILE_EMPTY", secretErrorMessage("SECRET_FILE_EMPTY"));
  }
  return text;
}

/**
 * Возвращает парольную фразу из переменной окружения со значением или из
 * переменной окружения с путём к файлу. Явно заданное (даже пустое) значение
 * имеет приоритет; `emptyValueMeansUnset` сохраняет прежнее поведение quality
 * handler, где пустая переменная означала «шифрование выключено».
 */
export function resolvePassphraseSource(
  env: Record<string, string | undefined>,
  valueEnvName: string,
  fileEnvName: string,
  options: { emptyValueMeansUnset?: boolean } = {},
): ResolvedSecret | null {
  const raw = env[valueEnvName];
  if (raw !== undefined && !(options.emptyValueMeansUnset === true && raw === "")) {
    return { value: raw, source: "env" };
  }
  const filePath = env[fileEnvName];
  if (filePath === undefined || filePath === "") return null;
  return { value: readSecretTextFile(filePath), source: "file" };
}
