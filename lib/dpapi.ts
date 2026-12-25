import { spawnSync } from "node:child_process";

/**
 * Windows DPAPI (CurrentUser) для локальных секретов приложения. Модуль
 * намеренно не содержит облачных/KMS-путей и не принимает ключи в аргументах
 * командной строки: base64 передаётся PowerShell только через stdin, а в
 * сообщениях об ошибках никогда не выводятся секрет, шифртекст или stderr.
 */
export const DPAPI_SECRET_FORMAT = "dpapi-current-user/v1" as const;
export const DPAPI_FILE_PREFIX = `${DPAPI_SECRET_FORMAT}:`;

const MAX_SECRET_BYTES = 8 * 1024;
const MAX_CIPHERTEXT_CHARS = 64 * 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export type DpapiSecretEnvelope = {
  format: typeof DPAPI_SECRET_FORMAT;
  ciphertext: string;
};

export type DpapiErrorCode =
  | "DPAPI_UNAVAILABLE"
  | "DPAPI_ENVELOPE_INVALID"
  | "DPAPI_PROTECT_FAILED"
  | "DPAPI_UNPROTECT_FAILED";

export class DpapiError extends Error {
  readonly code: DpapiErrorCode;
  constructor(code: DpapiErrorCode, message: string) {
    super(message);
    this.name = "DpapiError";
    this.code = code;
  }
}

const PROTECT_SCRIPT = [
  "Add-Type -AssemblyName System.Security;",
  "$in = [Console]::In.ReadToEnd().Trim();",
  "$b = [Convert]::FromBase64String($in);",
  "$p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
  "[Console]::Out.Write([Convert]::ToBase64String($p))",
].join(" ");

const UNPROTECT_SCRIPT = [
  "Add-Type -AssemblyName System.Security;",
  "$in = [Console]::In.ReadToEnd().Trim();",
  "$b = [Convert]::FromBase64String($in);",
  "$u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
  "[Console]::Out.Write([Convert]::ToBase64String($u))",
].join(" ");

export function isDpapiAvailable(): boolean {
  return process.platform === "win32";
}

function runPowerShell(script: string, input: string, code: DpapiErrorCode): string {
  if (!isDpapiAvailable()) {
    throw new DpapiError("DPAPI_UNAVAILABLE", "Windows DPAPI доступен только в Windows.");
  }
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      input,
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
      maxBuffer: 128 * 1024,
    },
  );
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    throw new DpapiError(code, "Не удалось выполнить операцию Windows DPAPI.");
  }
  return result.stdout.trim();
}

/**
 * Шифрует строку секрета через Windows DPAPI CurrentUser и возвращает
 * переносимый в файл конверт. На не-Windows и при длине секрета больше 8 КБ
 * выбрасывает DpapiError без включения значения секрета в текст.
 */
export function protectDpapiSecret(secret: string): DpapiSecretEnvelope {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new DpapiError("DPAPI_ENVELOPE_INVALID", "Секрет для DPAPI не должен быть пустым.");
  }
  if (Buffer.byteLength(secret, "utf8") > MAX_SECRET_BYTES) {
    throw new DpapiError("DPAPI_ENVELOPE_INVALID", "Секрет для DPAPI слишком длинный.");
  }
  const out = runPowerShell(
    PROTECT_SCRIPT,
    Buffer.from(secret, "utf8").toString("base64"),
    "DPAPI_PROTECT_FAILED",
  );
  if (out.length === 0 || out.length > MAX_CIPHERTEXT_CHARS || !BASE64_PATTERN.test(out)) {
    throw new DpapiError("DPAPI_PROTECT_FAILED", "Не удалось выполнить операцию Windows DPAPI.");
  }
  return { format: DPAPI_SECRET_FORMAT, ciphertext: out };
}

/**
 * Расшифровывает конверт DPAPI CurrentUser. Проверяет форму и размер
 * шифртекста; при неверном формате, повреждении или ошибке PowerShell
 * выбрасывает DpapiError с устойчивым кодом и без утечки значения.
 */
export function unprotectDpapiSecret(value: unknown): string {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value as Record<string, unknown>).some((key) => key !== "format" && key !== "ciphertext")
  ) {
    throw new DpapiError("DPAPI_ENVELOPE_INVALID", "Некорректный конверт Windows DPAPI.");
  }
  const envelope = value as { format?: unknown; ciphertext?: unknown };
  if (
    envelope.format !== DPAPI_SECRET_FORMAT ||
    typeof envelope.ciphertext !== "string" ||
    envelope.ciphertext.length === 0 ||
    envelope.ciphertext.length > MAX_CIPHERTEXT_CHARS ||
    !BASE64_PATTERN.test(envelope.ciphertext)
  ) {
    throw new DpapiError("DPAPI_ENVELOPE_INVALID", "Некорректный конверт Windows DPAPI.");
  }
  const out = runPowerShell(UNPROTECT_SCRIPT, envelope.ciphertext, "DPAPI_UNPROTECT_FAILED");
  if (out.length === 0 || out.length > MAX_SECRET_BYTES * 2 || !BASE64_PATTERN.test(out)) {
    throw new DpapiError("DPAPI_UNPROTECT_FAILED", "Не удалось выполнить операцию Windows DPAPI.");
  }
  const secret = Buffer.from(out, "base64").toString("utf8");
  if (
    secret.length === 0 ||
    Buffer.byteLength(secret, "utf8") > MAX_SECRET_BYTES ||
    Buffer.from(secret, "utf8").toString("base64") !== out
  ) {
    throw new DpapiError("DPAPI_UNPROTECT_FAILED", "Не удалось выполнить операцию Windows DPAPI.");
  }
  return secret;
}

/** Сериализует конверт в текст с однозначным префиксом для файла секрета. */
export function serializeDpapiEnvelope(envelope: DpapiSecretEnvelope): string {
  return `${DPAPI_FILE_PREFIX}${envelope.ciphertext}\n`;
}

/**
 * Разбирает содержимое файла-конверта. Возвращает null, если текст не
 * начинается с префикса DPAPI (тогда вызывающий код может трактовать его как
 * обычный секрет). Битый конверт с префиксом — всегда ошибка.
 */
export function parseDpapiEnvelope(text: string): DpapiSecretEnvelope | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(DPAPI_FILE_PREFIX)) return null;
  const ciphertext = trimmed.slice(DPAPI_FILE_PREFIX.length).trim();
  if (
    ciphertext.length === 0 ||
    ciphertext.length > MAX_CIPHERTEXT_CHARS ||
    !BASE64_PATTERN.test(ciphertext)
  ) {
    throw new DpapiError("DPAPI_ENVELOPE_INVALID", "Некорректный конверт Windows DPAPI.");
  }
  return { format: DPAPI_SECRET_FORMAT, ciphertext };
}
