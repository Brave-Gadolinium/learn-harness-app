import fs from "node:fs";
import path from "node:path";
import {
  EVAL_REPORT_ENCRYPTED_MAX_BYTES,
  EVAL_REPORT_ENCRYPTION_FORMAT,
  EvalReportCryptoError,
  decryptEvalReport,
} from "../lib/eval-report-crypto";
import {
  EVAL_REPORT_PASSPHRASE_FILE_ENV,
  SecretFileError,
  resolvePassphraseSource,
} from "../lib/secret-file";

const USAGE = [
  "Использование: npm run eval:decrypt -- <зашифрованный.json> [--output <файл.json>]",
  "",
  `Расшифровывает отчёт EVAL в формате ${EVAL_REPORT_ENCRYPTION_FORMAT} (AES-256-GCM + scrypt).`,
  "Парольная фраза берётся из EVAL_REPORT_PASSPHRASE (12..1024 символов) или путь к обычному/DPAPI-файлу из EVAL_REPORT_PASSPHRASE_FILE.",
  "По умолчанию результат пишется рядом как <имя>.decrypted.json; существующий файл не перезаписывается.",
  "Расшифрованный отчёт — открытый текст; удалите его после использования.",
  "Код выхода: 0 — расшифровано; 1 — ошибка.",
].join("\n");

type DecryptOptions = {
  inputPath: string;
  outputPath?: string;
};

function usage(message: string): never {
  throw new EvalReportCryptoError("EVAL_REPORT_INPUT_INVALID", `${message}\n${USAGE}`);
}

function parseArgs(argv: string[]): DecryptOptions {
  let inputPath: string | undefined;
  let outputPath: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg === "--output") {
      const value = argv[index + 1];
      if (value === undefined || value.trim().length === 0 || value.startsWith("--")) {
        usage("После --output требуется путь к файлу.");
      }
      if (outputPath !== undefined) usage("--output указан повторно.");
      outputPath = value;
      index += 1;
    } else if (arg.startsWith("--")) {
      usage(`Неизвестный аргумент «${arg}».`);
    } else {
      if (inputPath !== undefined) usage("Укажите ровно один путь к зашифрованному отчёту.");
      if (arg.trim().length === 0) usage("Путь к зашифрованному отчёту не должен быть пустым.");
      inputPath = arg;
    }
  }
  if (inputPath === undefined) usage("Не указан путь к зашифрованному отчёту EVAL.");
  return { inputPath, outputPath };
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const resolved = resolvePassphraseSource(
    process.env,
    "EVAL_REPORT_PASSPHRASE",
    EVAL_REPORT_PASSPHRASE_FILE_ENV,
  );
  if (resolved === null) {
    throw new EvalReportCryptoError(
      "EVAL_REPORT_PASSPHRASE_REQUIRED",
      "Для расшифровки задайте парольную фразу отчёта EVAL в EVAL_REPORT_PASSPHRASE или путь в EVAL_REPORT_PASSPHRASE_FILE.",
    );
  }
  const rawPassphrase = resolved.value;
  const input = path.resolve(options.inputPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(input);
  } catch {
    throw new EvalReportCryptoError("EVAL_REPORT_INPUT_INVALID", "Не удалось открыть зашифрованный отчёт EVAL.");
  }
  if (!stat.isFile()) {
    throw new EvalReportCryptoError("EVAL_REPORT_INPUT_INVALID", "Путь должен указывать на обычный файл отчёта EVAL.");
  }
  if (stat.size > EVAL_REPORT_ENCRYPTED_MAX_BYTES) {
    throw new EvalReportCryptoError(
      "EVAL_REPORT_INPUT_INVALID",
      `Файл зашифрованного отчёта EVAL больше ${EVAL_REPORT_ENCRYPTED_MAX_BYTES} байт.`,
    );
  }
  let encrypted: string;
  try {
    encrypted = fs.readFileSync(input, "utf8");
  } catch {
    throw new EvalReportCryptoError("EVAL_REPORT_INPUT_INVALID", "Не удалось прочитать зашифрованный отчёт EVAL.");
  }
  const plaintext = decryptEvalReport(encrypted, rawPassphrase);
  try {
    JSON.parse(plaintext);
  } catch {
    throw new EvalReportCryptoError("EVAL_REPORT_DECRYPT_FAILED", "Расшифрованный отчёт EVAL не является корректным JSON.");
  }
  const output = options.outputPath !== undefined
    ? path.resolve(options.outputPath.trim())
    : `${input.replace(/\.json$/i, "")}.decrypted.json`;
  if (output === input) {
    throw new EvalReportCryptoError("EVAL_REPORT_OUTPUT_FAILED", "Нельзя перезаписать исходный зашифрованный отчёт.");
  }
  try {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, plaintext, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch {
    throw new EvalReportCryptoError(
      "EVAL_REPORT_OUTPUT_FAILED",
      "Не удалось записать расшифрованный отчёт EVAL (файл уже существует или каталог недоступен).",
    );
  }
  console.log(`Расшифровано: ${input}`);
  console.log(`Отчёт записан: ${output}`);
  console.log("Внимание: расшифрованный отчёт содержит открытый текст; удалите его после использования.");
}

try {
  main();
} catch (error) {
  if (error instanceof EvalReportCryptoError) {
    console.error(`[${error.code}] ${error.message}`);
  } else if (error instanceof SecretFileError) {
    console.error(`[${error.code}] ${error.message}`);
  } else {
    console.error("Не удалось расшифровать отчёт EVAL.");
  }
  process.exitCode = 1;
}
