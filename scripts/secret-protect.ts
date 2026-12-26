import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { DpapiError, parseDpapiEnvelope, protectDpapiSecret, serializeDpapiEnvelope } from "../lib/dpapi";
import { SecretFileError, readSecretTextFile } from "../lib/secret-file";

const USAGE = `Использование:
  npm run secret:protect -- --in <обычный-текстовый-файл> --out <dpapi-файл>

Создаёт Windows DPAPI (CurrentUser) конверт для парольной фразы или секрета.
Входной файл — обычный текст (не DPAPI-конверт), не пустой и не более 8 КБ.
Выходной файл создаётся только если его ещё нет; путь и содержимое секрета не
печатаются. Для ключа HMAC audit_log используйте npm run audit:key-protect.`;

class ArgError extends Error {}

function parseArgs(argv: string[]): { input: string; output: string } {
  let input: string | null = null;
  let output: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--in" || arg === "--out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new ArgError();
      if (arg === "--in") {
        if (input !== null) throw new ArgError();
        input = value;
      } else {
        if (output !== null) throw new ArgError();
        output = value;
      }
      i += 1;
    } else {
      throw new ArgError();
    }
  }
  if (!input || !output) throw new ArgError();
  return { input, output };
}

function stripOneTrailingNewline(text: string): string {
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n") || text.endsWith("\r")) return text.slice(0, -1);
  return text;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return;
  }
  try {
    const { input, output } = parseArgs(argv);
    let stat;
    try {
      stat = lstatSync(input);
    } catch {
      throw new SecretFileError("SECRET_FILE_UNREADABLE", "Не удалось прочитать файл секрета.");
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new SecretFileError("SECRET_FILE_INVALID", "Файл секрета должен быть обычным файлом без символических ссылок.");
    }
    if (stat.size > 16 * 1024) {
      throw new SecretFileError("SECRET_FILE_TOO_LARGE", "Файл секрета слишком большой для DPAPI-обёртки.");
    }
    let raw: string;
    try {
      raw = readFileSync(input, "utf8");
    } catch {
      throw new SecretFileError("SECRET_FILE_UNREADABLE", "Не удалось прочитать файл секрета.");
    }
    if (raw.length > 16 * 1024) {
      throw new SecretFileError("SECRET_FILE_TOO_LARGE", "Файл секрета слишком большой для DPAPI-обёртки.");
    }
    try {
      const existing = parseDpapiEnvelope(raw);
      if (existing) {
        throw new SecretFileError(
          "SECRET_FILE_INVALID",
          "Входной файл уже является DPAPI-конвертом; укажите обычный текстовый секрет.",
        );
      }
    } catch (error) {
      if (error instanceof SecretFileError) throw error;
      throw new SecretFileError(
        "SECRET_FILE_INVALID",
        "Входной файл содержит повреждённый DPAPI-конверт; укажите обычный текстовый секрет.",
      );
    }
    const text = stripOneTrailingNewline(raw);
    if (text.length === 0) {
      throw new SecretFileError("SECRET_FILE_EMPTY", "Файл секрета пуст.");
    }
    const serialized = serializeDpapiEnvelope(protectDpapiSecret(text));
    writeFileSync(output, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    // Повторное чтение проверяет, что созданный конверт действительно открывается
    // текущим пользователем; текст секрета при этом не выводится.
    readSecretTextFile(output);
    console.log("DPAPI-файл секрета создан (Windows CurrentUser).");
  } catch (error) {
    if (error instanceof SecretFileError) {
      console.error(`[${error.code}] ${error.message}`);
    } else if (error instanceof DpapiError) {
      console.error(`[${error.code}] ${error.message}`);
    } else if (error instanceof ArgError) {
      console.error(USAGE);
    } else {
      console.error("Не удалось создать DPAPI-файл секрета: проверьте аргументы и права доступа.");
    }
    process.exitCode = 1;
  }
}

main();
