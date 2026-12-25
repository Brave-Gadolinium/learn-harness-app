import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from "node:crypto";

/**
 * Opt-in шифрование файлов отчётов EVAL-v1.
 *
 * Отчёт (включая сырые ответы модели при --include-outputs) шифруется в памяти
 * до записи на диск: AES-256-GCM, ключ из парольной фразы через scrypt.
 * Формат конверта строгий: параметры KDF и шифра фиксированы, посторонние поля
 * отклоняются. Парольная фраза не сохраняется в файле и не попадает в тексты
 * ошибок. Это автономный AES-256-GCM+scrypt preview, а не DPAPI/защита ключа.
 */

export const EVAL_REPORT_ENCRYPTION_FORMAT = "learn-harness-eval-report-encrypted/v1" as const;
export const EVAL_REPORT_PASSPHRASE_MIN_CHARS = 12;
export const EVAL_REPORT_PASSPHRASE_MAX_CHARS = 1024;
/** Верхний предел размера зашифрованного файла, читаемого CLI расшифровки. */
export const EVAL_REPORT_ENCRYPTED_MAX_BYTES = 32 * 1024 * 1024;

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type EvalReportCryptoErrorCode =
  | "EVAL_REPORT_PASSPHRASE_REQUIRED"
  | "EVAL_REPORT_PASSPHRASE_INVALID"
  | "EVAL_REPORT_ENCRYPTION_FAILED"
  | "EVAL_REPORT_NOT_ENCRYPTED"
  | "EVAL_REPORT_INPUT_INVALID"
  | "EVAL_REPORT_DECRYPT_FAILED"
  | "EVAL_REPORT_OUTPUT_FAILED";

export class EvalReportCryptoError extends Error {
  readonly code: EvalReportCryptoErrorCode;

  constructor(code: EvalReportCryptoErrorCode, message: string) {
    super(message);
    this.name = "EvalReportCryptoError";
    this.code = code;
  }
}

export type EncryptedEvalReportEnvelope = {
  format: typeof EVAL_REPORT_ENCRYPTION_FORMAT;
  kdf: {
    name: "scrypt";
    N: typeof SCRYPT_N;
    r: typeof SCRYPT_R;
    p: typeof SCRYPT_P;
    salt: string;
  };
  cipher: {
    name: "aes-256-gcm";
    iv: string;
    authTag: string;
  };
  ciphertext: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnlyKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function invalidEnvelope(message: string): never {
  throw new EvalReportCryptoError("EVAL_REPORT_INPUT_INVALID", message);
}

function decodeBase64Field(value: unknown, expectedBytes: number | null, field: string): Buffer {
  if (typeof value !== "string" || value.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    invalidEnvelope(`Поле ${field} зашифрованного отчёта EVAL должно быть корректным base64.`);
  }
  const buffer = Buffer.from(value, "base64");
  if (buffer.toString("base64") !== value) {
    invalidEnvelope(`Поле ${field} зашифрованного отчёта EVAL должно быть каноническим base64.`);
  }
  if (expectedBytes !== null && buffer.length !== expectedBytes) {
    invalidEnvelope(`Поле ${field} зашифрованного отчёта EVAL имеет неверную длину.`);
  }
  return buffer;
}

function parseEnvelope(raw: string): { kdf: { salt: Buffer }; cipher: { iv: Buffer; authTag: Buffer }; ciphertext: Buffer } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    invalidEnvelope("Файл не является корректным JSON-конвертом зашифрованного отчёта EVAL.");
  }
  if (isPlainObject(parsed) && parsed.format === undefined) {
    throw new EvalReportCryptoError(
      "EVAL_REPORT_NOT_ENCRYPTED",
      `Отчёт EVAL не зашифрован (ожидается формат ${EVAL_REPORT_ENCRYPTION_FORMAT}).`,
    );
  }
  if (!isPlainObject(parsed) || !hasOnlyKeys(parsed, ["format", "kdf", "cipher", "ciphertext"])) {
    invalidEnvelope("Зашифрованный отчёт EVAL должен содержать только format, kdf, cipher и ciphertext.");
  }
  if (parsed.format !== EVAL_REPORT_ENCRYPTION_FORMAT) {
    invalidEnvelope(`Неподдерживаемый формат зашифрованного отчёта EVAL (ожидается ${EVAL_REPORT_ENCRYPTION_FORMAT}).`);
  }
  const kdf = parsed.kdf;
  const cipher = parsed.cipher;
  if (!isPlainObject(kdf) || !hasOnlyKeys(kdf, ["name", "N", "r", "p", "salt"])) {
    invalidEnvelope("Поле kdf зашифрованного отчёта EVAL имеет неверный состав.");
  }
  if (kdf.name !== "scrypt" || kdf.N !== SCRYPT_N || kdf.r !== SCRYPT_R || kdf.p !== SCRYPT_P) {
    invalidEnvelope("Параметры scrypt зашифрованного отчёта EVAL не поддерживаются.");
  }
  if (!isPlainObject(cipher) || !hasOnlyKeys(cipher, ["name", "iv", "authTag"])) {
    invalidEnvelope("Поле cipher зашифрованного отчёта EVAL имеет неверный состав.");
  }
  if (cipher.name !== "aes-256-gcm") {
    invalidEnvelope("Алгоритм зашифрованного отчёта EVAL не поддерживается.");
  }
  return {
    kdf: { salt: decodeBase64Field(kdf.salt, SALT_BYTES, "kdf.salt") },
    cipher: {
      iv: decodeBase64Field(cipher.iv, IV_BYTES, "cipher.iv"),
      authTag: decodeBase64Field(cipher.authTag, TAG_BYTES, "cipher.authTag"),
    },
    ciphertext: decodeBase64Field(parsed.ciphertext, null, "ciphertext"),
  };
}

/** Проверяет и нормализует парольную фразу; пробельная/короткая/длинная с NUL отклоняются. */
export function normalizeEvalReportPassphrase(passphrase: unknown): string {
  if (typeof passphrase !== "string") {
    throw new EvalReportCryptoError("EVAL_REPORT_PASSPHRASE_REQUIRED", "Для зашифрованного отчёта EVAL задайте парольную фразу.");
  }
  if (
    passphrase.length < EVAL_REPORT_PASSPHRASE_MIN_CHARS ||
    passphrase.length > EVAL_REPORT_PASSPHRASE_MAX_CHARS ||
    passphrase.trim().length < EVAL_REPORT_PASSPHRASE_MIN_CHARS ||
    passphrase.includes("\0")
  ) {
    throw new EvalReportCryptoError(
      "EVAL_REPORT_PASSPHRASE_INVALID",
      `Парольная фраза отчёта EVAL должна содержать от ${EVAL_REPORT_PASSPHRASE_MIN_CHARS} до ${EVAL_REPORT_PASSPHRASE_MAX_CHARS} символов, не быть пробельной и не содержать NUL.`,
    );
  }
  return passphrase;
}

/**
 * Шифрует готовый JSON-текст отчёта и возвращает красивый JSON-конверт.
 * Исходный открытый текст в конверт не попадает.
 */
export function encryptEvalReport(plaintext: string, passphrase: unknown): string {
  const normalized = normalizeEvalReportPassphrase(passphrase);
  if (typeof plaintext !== "string") {
    throw new EvalReportCryptoError("EVAL_REPORT_ENCRYPTION_FAILED", "Не удалось зашифровать отчёт EVAL.");
  }
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  let key: Buffer | null = null;
  try {
    key = scryptSync(normalized, salt, KEY_BYTES, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(EVAL_REPORT_ENCRYPTION_FORMAT, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const envelope: EncryptedEvalReportEnvelope = {
      format: EVAL_REPORT_ENCRYPTION_FORMAT,
      kdf: {
        name: "scrypt",
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        salt: salt.toString("base64"),
      },
      cipher: {
        name: "aes-256-gcm",
        iv: iv.toString("base64"),
        authTag: cipher.getAuthTag().toString("base64"),
      },
      ciphertext: ciphertext.toString("base64"),
    };
    return `${JSON.stringify(envelope, null, 2)}\n`;
  } catch (error) {
    if (error instanceof EvalReportCryptoError) throw error;
    throw new EvalReportCryptoError("EVAL_REPORT_ENCRYPTION_FAILED", "Не удалось зашифровать отчёт EVAL.");
  } finally {
    key?.fill(0);
  }
}

/**
 * Расшифровывает строгий конверт и возвращает исходный JSON-текст.
 * Неверная фраза и повреждённый шифртекст/метаданные дают одинаковую общую ошибку.
 */
export function decryptEvalReport(encrypted: string, passphrase: unknown): string {
  const normalized = normalizeEvalReportPassphrase(passphrase);
  if (typeof encrypted !== "string") {
    throw new EvalReportCryptoError("EVAL_REPORT_INPUT_INVALID", "Файл зашифрованного отчёта EVAL не прочитан.");
  }
  const envelope = parseEnvelope(encrypted);
  let key: Buffer | null = null;
  try {
    key = scryptSync(normalized, envelope.kdf.salt, KEY_BYTES, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    });
    const decipher = createDecipheriv("aes-256-gcm", key, envelope.cipher.iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(EVAL_REPORT_ENCRYPTION_FORMAT, "utf8"));
    decipher.setAuthTag(envelope.cipher.authTag);
    const plaintext = Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]).toString("utf8");
    return plaintext;
  } catch {
    throw new EvalReportCryptoError(
      "EVAL_REPORT_DECRYPT_FAILED",
      "Не удалось расшифровать отчёт EVAL: неверная парольная фраза или повреждённые данные.",
    );
  } finally {
    key?.fill(0);
  }
}
