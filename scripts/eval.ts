import fs from "node:fs";
import path from "node:path";
import {
  EvalError,
  EVAL_DEFAULT_TIMEOUT_MS,
  EVAL_MAX_DATASET_FILE_BYTES,
  EVAL_MAX_REPEATS,
  EVAL_MIN_REPEATS,
  assertLocalOllamaUrl,
  createOllamaEvalClient,
  parseEvalDataset,
  runEval,
  writeEvalReport,
} from "../lib/eval";
import { configuredModel, ollamaBaseUrl } from "../lib/ollama";
import {
  EVAL_REPORT_PASSPHRASE_MAX_CHARS,
  EVAL_REPORT_PASSPHRASE_MIN_CHARS,
  EvalReportCryptoError,
  normalizeEvalReportPassphrase,
} from "../lib/eval-report-crypto";
import {
  EVAL_REPORT_PASSPHRASE_FILE_ENV,
  SecretFileError,
  resolvePassphraseSource,
} from "../lib/secret-file";

const USAGE = [
  "Использование: npm run eval -- --dataset <файл.json> [--model <имя>] [--repeats N]",
  "  [--min-pass-rate 0..1] [--include-outputs] [--output <файл.json>] [--encrypt]",
  "",
  "EVAL-v1 — локальная повторяемая оценка модели через Ollama /api/chat (только loopback).",
  `Повторы: целое от ${EVAL_MIN_REPEATS} до ${EVAL_MAX_REPEATS}, по умолчанию 3.`,
  `Модель по умолчанию: OLLAMA_MODEL («${configuredModel}»).`,
  "Отчёт по умолчанию: <APP_DATA_DIR>/evals/eval_<model>_<timestamp>.json.",
  "Сырые ответы модели в отчёт НЕ включаются без явного --include-outputs.",
  `--encrypt шифрует файл отчёта (AES-256-GCM + scrypt) в памяти до записи; фраза ${EVAL_REPORT_PASSPHRASE_MIN_CHARS}..${EVAL_REPORT_PASSPHRASE_MAX_CHARS} символов задаётся в EVAL_REPORT_PASSPHRASE или путь к обычному/DPAPI-файлу в EVAL_REPORT_PASSPHRASE_FILE.`,
  "Расшифровка: npm run eval:decrypt -- <зашифрованный.json> [--output <файл.json>] (фраза из EVAL_REPORT_PASSPHRASE или EVAL_REPORT_PASSPHRASE_FILE).",
  "Код выхода: 0 — прогон успешен (и порог выполнен или не задан); 2 — порог не выполнен; 1 — ошибка.",
].join("\n");

type CliOptions = {
  datasetPath: string;
  model: string;
  repeats: number;
  minPassRate: number | null;
  includeOutputs: boolean;
  outputPath?: string;
  encrypt: boolean;
};

function usage(message: string): never {
  throw new EvalError("EVAL_OPTIONS_INVALID", `${message}\n${USAGE}`);
}

function parseArgs(argv: string[]): CliOptions {
  let datasetPath: string | undefined;
  let model: string | undefined;
  let repeats = EVAL_MIN_REPEATS;
  let minPassRate: number | null = null;
  let includeOutputs = false;
  let outputPath: string | undefined;
  let encrypt = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dataset") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) usage("После --dataset требуется путь к JSON-файлу.");
      datasetPath = value;
      index += 1;
    } else if (arg === "--model") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) usage("После --model требуется имя установленной модели.");
      model = value;
      index += 1;
    } else if (arg === "--repeats") {
      const value = argv[index + 1];
      if (value === undefined || !/^\d+$/.test(value)) usage("--repeats требует целое число.");
      repeats = Number(value);
      index += 1;
    } else if (arg === "--min-pass-rate") {
      const value = argv[index + 1];
      if (value === undefined || !/^(?:0|1)(?:\.\d+)?$/.test(value)) usage("--min-pass-rate требует число от 0 до 1, например 0.8.");
      minPassRate = Number(value);
      index += 1;
    } else if (arg === "--include-outputs") {
      includeOutputs = true;
    } else if (arg === "--output") {
      const value = argv[index + 1];
      if (value === undefined || value.trim().length === 0 || value.startsWith("--")) usage("После --output требуется путь к файлу отчёта.");
      outputPath = value;
      index += 1;
    } else if (arg === "--encrypt") {
      encrypt = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      usage(`Неизвестный аргумент «${arg}».`);
    }
  }
  if (datasetPath === undefined) usage("Не указан обязательный --dataset <файл.json>.");
  return {
    datasetPath,
    model: model ?? configuredModel,
    repeats,
    minPassRate,
    includeOutputs,
    outputPath,
    encrypt,
  };
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  let passphrase: string | undefined;
  if (options.encrypt) {
    const resolved = resolvePassphraseSource(
      process.env,
      "EVAL_REPORT_PASSPHRASE",
      EVAL_REPORT_PASSPHRASE_FILE_ENV,
    );
    if (resolved === null) {
      throw new EvalReportCryptoError(
        "EVAL_REPORT_PASSPHRASE_REQUIRED",
        "Для --encrypt задайте парольную фразу отчёта EVAL в EVAL_REPORT_PASSPHRASE или путь в EVAL_REPORT_PASSPHRASE_FILE.",
      );
    }
    const raw = resolved.value;
    // Проверка фразы до обращения к Ollama: неверная фраза не запускает прогон.
    normalizeEvalReportPassphrase(raw);
    passphrase = raw;
  }
  const datasetFile = path.resolve(options.datasetPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(datasetFile);
  } catch {
    throw new EvalError("EVAL_DATASET_INVALID", "Не удалось открыть файл набора EVAL.");
  }
  if (!stat.isFile()) throw new EvalError("EVAL_DATASET_INVALID", "Путь набора EVAL должен указывать на обычный файл.");
  if (stat.size > EVAL_MAX_DATASET_FILE_BYTES) {
    throw new EvalError("EVAL_DATASET_INVALID", `Файл набора EVAL больше ${EVAL_MAX_DATASET_FILE_BYTES} байт.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(datasetFile, "utf8"));
  } catch {
    throw new EvalError("EVAL_DATASET_INVALID", "Набор EVAL должен быть корректным JSON-файлом.");
  }
  const dataset = parseEvalDataset(raw);
  const baseUrl = assertLocalOllamaUrl(ollamaBaseUrl);
  const generate = createOllamaEvalClient({ baseUrl, timeoutMs: EVAL_DEFAULT_TIMEOUT_MS });

  console.log(`EVAL-v1: локальный Ollama ${baseUrl}, модель «${options.model}», набор «${dataset.name}» (${dataset.cases.length} кейсов), повторов: ${options.repeats}...`);
  const report = await runEval(dataset, {
    model: options.model,
    repeats: options.repeats,
    minPassRate: options.minPassRate,
    includeOutputs: options.includeOutputs,
  }, generate);
  const reportPath = writeEvalReport(undefined, report, {
    outputPath: options.outputPath,
    ...(passphrase !== undefined ? { passphrase } : {}),
  });
  const summary = report.summary;
  console.log(`Попыток: ${summary.totalAttempts}; успешных: ${summary.passedAttempts} (${formatPercent(summary.attemptPassRate)}).`);
  console.log(`Кейсов, где все повторы успешны: ${summary.casesPassedAllRepeats} из ${report.dataset.caseCount} (${formatPercent(summary.allRepeatsPassRate)}).`);
  console.log(`Стабильных кейсов (все повторы pass или все fail): ${summary.stableCases} из ${report.dataset.caseCount} (${formatPercent(summary.stableCaseRate)}).`);
  if (report.gatePassed === null) {
    console.log("Порог --min-pass-rate не задан; итог по порогу не выносится.");
  } else {
    console.log(`Порог по доле успешных попыток ${report.minPassRate}: ${report.gatePassed ? "выполнен" : "НЕ выполнен"}.`);
  }
  console.log(`Отчёт: ${reportPath}`);
  if (report.includeOutputs) {
    console.log(passphrase !== undefined
      ? "Внимание: сырые ответы модели включены в отчёт (--include-outputs); файл зашифрован (AES-256-GCM + scrypt)."
      : "Внимание: сырые ответы модели включены в отчёт (--include-outputs) и хранятся в открытом виде.");
  } else if (passphrase !== undefined) {
    console.log("Отчёт зашифрован (AES-256-GCM + scrypt).");
  } else {
    console.log("Сырые ответы модели в отчёт не включены.");
  }
  if (report.gatePassed === false) process.exitCode = 2;
}

main().catch((error: unknown) => {
  if (error instanceof EvalError) {
    console.error(`[${error.code}] ${error.message}`);
  } else if (error instanceof EvalReportCryptoError) {
    console.error(`[${error.code}] ${error.message}`);
  } else if (error instanceof SecretFileError) {
    console.error(`[${error.code}] ${error.message}`);
  } else {
    console.error("Не удалось выполнить EVAL-прогон.");
  }
  process.exitCode = 1;
});
