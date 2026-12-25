import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { canonicalJson } from "../canonical-json";

/**
 * Opt-in шифрование артефактов quality harness at-rest (OPS-03/ORC-03 preview).
 *
 * Внешний файл `qa_<sha256>.json` остаётся каноническим JSON: его sha256/bytes
 * по-прежнему задают id артефакта и проверяются evidence reviewer-ом. При
 * включённой фразе канонический JSON исходного payload шифруется в AES-256-GCM
 * (ключ из scrypt) и помещается в строгий конверт. Парольная фраза не пишется
 * в файл и не попадает в тексты ошибок. Это автономный preview, а не DPAPI и не
 * защита ключа средствами ОС.
 */

export const QUALITY_ARTIFACT_ENCRYPTION_FORMAT = "learn-harness-quality-artifact-encrypted/v1" as const;
export const QUALITY_ARTIFACT_PASSPHRASE_MIN_CHARS = 12;
export const QUALITY_ARTIFACT_PASSPHRASE_MAX_CHARS = 1024;

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type QualityArtifactCryptoErrorCode =
  | "QUALITY_ARTIFACT_PASSPHRASE_INVALID"
  | "QUALITY_ARTIFACT_ENCRYPTION_FAILED"
  | "QUALITY_ARTIFACT_ENVELOPE_INVALID"
  | "QUALITY_ARTIFACT_DECRYPT_FAILED";

export class QualityArtifactCryptoError extends Error {
  readonly code: QualityArtifactCryptoErrorCode;

  constructor(code: QualityArtifactCryptoErrorCode, message: string) {
    super(message);
    this.name = "QualityArtifactCryptoError";
    this.code = code;
  }
}

export type EncryptedQualityArtifactEnvelope = {
  schemaVersion: 1;
  kind: "quality-check-output-encrypted";
  format: typeof QUALITY_ARTIFACT_ENCRYPTION_FORMAT;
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
  throw new QualityArtifactCryptoError("QUALITY_ARTIFACT_ENVELOPE_INVALID", message);
}

function decodeBase64Field(value: unknown, expectedBytes: number | null, field: string): Buffer {
  if (typeof value !== "string" || value.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    invalidEnvelope(`Поле ${field} зашифрованного артефакта quality должно быть корректным base64.`);
  }
  const buffer = Buffer.from(value, "base64");
  if (buffer.toString("base64") !== value) {
    invalidEnvelope(`Поле ${field} зашифрованного артефакта quality должно быть каноническим base64.`);
  }
  if (expectedBytes !== null && buffer.length !== expectedBytes) {
    invalidEnvelope(`Поле ${field} зашифрованного артефакта quality имеет неверную длину.`);
  }
  return buffer;
}

function parseEnvelope(raw: string): { kdf: { salt: Buffer }; cipher: { iv: Buffer; authTag: Buffer }; ciphertext: Buffer } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    invalidEnvelope("Файл не является корректным JSON-конвертом зашифрованного артефакта quality.");
  }
  if (
    !isPlainObject(parsed) ||
    !hasOnlyKeys(parsed, ["schemaVersion", "kind", "format", "kdf", "cipher", "ciphertext"])
  ) {
    invalidEnvelope("Зашифрованный артефакт quality имеет неверный состав полей.");
  }
  if (parsed.schemaVersion !== 1 || parsed.kind !== "quality-check-output-encrypted") {
    invalidEnvelope("Зашифрованный артефакт quality имеет неверные schemaVersion или kind.");
  }
  if (parsed.format !== QUALITY_ARTIFACT_ENCRYPTION_FORMAT) {
    invalidEnvelope(`Неподдерживаемый формат зашифрованного артефакта quality (ожидается ${QUALITY_ARTIFACT_ENCRYPTION_FORMAT}).`);
  }
  const kdf = parsed.kdf;
  const cipher = parsed.cipher;
  if (!isPlainObject(kdf) || !hasOnlyKeys(kdf, ["name", "N", "r", "p", "salt"])) {
    invalidEnvelope("Поле kdf зашифрованного артефакта quality имеет неверный состав.");
  }
  if (kdf.name !== "scrypt" || kdf.N !== SCRYPT_N || kdf.r !== SCRYPT_R || kdf.p !== SCRYPT_P) {
    invalidEnvelope("Параметры scrypt зашифрованного артефакта quality не поддерживаются.");
  }
  if (!isPlainObject(cipher) || !hasOnlyKeys(cipher, ["name", "iv", "authTag"])) {
    invalidEnvelope("Поле cipher зашифрованного артефакта quality имеет неверный состав.");
  }
  if (cipher.name !== "aes-256-gcm") {
    invalidEnvelope("Алгоритм зашифрованного артефакта quality не поддерживается.");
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

/** Проверяет и нормализует парольную фразу; пустая/короткая/длинная/пробельная/NUL отклоняются. */
export function normalizeQualityArtifactPassphrase(passphrase: unknown): string {
  if (
    typeof passphrase !== "string" ||
    passphrase.length < QUALITY_ARTIFACT_PASSPHRASE_MIN_CHARS ||
    passphrase.length > QUALITY_ARTIFACT_PASSPHRASE_MAX_CHARS ||
    passphrase.trim().length < QUALITY_ARTIFACT_PASSPHRASE_MIN_CHARS ||
    passphrase.includes("\0")
  ) {
    throw new QualityArtifactCryptoError(
      "QUALITY_ARTIFACT_PASSPHRASE_INVALID",
      `Парольная фраза артефакта quality должна содержать от ${QUALITY_ARTIFACT_PASSPHRASE_MIN_CHARS} до ${QUALITY_ARTIFACT_PASSPHRASE_MAX_CHARS} символов, не быть пробельной и не содержать NUL.`,
    );
  }
  return passphrase;
}

/**
 * Шифрует канонический JSON payload и возвращает канонический JSON конверта
 * (без завершающего перевода строки). Открытый payload в конверт не попадает.
 */
export function encryptQualityArtifact(plaintext: string, passphrase: unknown): string {
  const normalized = normalizeQualityArtifactPassphrase(passphrase);
  if (typeof plaintext !== "string") {
    throw new QualityArtifactCryptoError("QUALITY_ARTIFACT_ENCRYPTION_FAILED", "Не удалось зашифровать артефакт quality.");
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
    cipher.setAAD(Buffer.from(QUALITY_ARTIFACT_ENCRYPTION_FORMAT, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const envelope: EncryptedQualityArtifactEnvelope = {
      schemaVersion: 1,
      kind: "quality-check-output-encrypted",
      format: QUALITY_ARTIFACT_ENCRYPTION_FORMAT,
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
    return canonicalJson(envelope);
  } catch (error) {
    if (error instanceof QualityArtifactCryptoError) throw error;
    throw new QualityArtifactCryptoError("QUALITY_ARTIFACT_ENCRYPTION_FAILED", "Не удалось зашифровать артефакт quality.");
  } finally {
    key?.fill(0);
  }
}

/**
 * Расшифровывает строгий конверт и возвращает исходный канонический JSON payload.
 * Неверная фраза и повреждённый шифртекст/метаданные дают общую ошибку без секретов.
 */
export function decryptQualityArtifact(encrypted: string, passphrase: unknown): string {
  const normalized = normalizeQualityArtifactPassphrase(passphrase);
  if (typeof encrypted !== "string") {
    invalidEnvelope("Файл зашифрованного артефакта quality не прочитан.");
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
    decipher.setAAD(Buffer.from(QUALITY_ARTIFACT_ENCRYPTION_FORMAT, "utf8"));
    decipher.setAuthTag(envelope.cipher.authTag);
    return Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]).toString("utf8");
  } catch (error) {
    if (error instanceof QualityArtifactCryptoError) throw error;
    throw new QualityArtifactCryptoError(
      "QUALITY_ARTIFACT_DECRYPT_FAILED",
      "Не удалось расшифровать артефакт quality: неверная парольная фраза или повреждённые данные.",
    );
  } finally {
    key?.fill(0);
  }
}
