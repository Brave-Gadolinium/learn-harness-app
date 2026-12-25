import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "./canonical-json";
import { resolveAppDataDir } from "./app-db";
import { ollamaBaseUrl } from "./ollama";
import { EvalReportCryptoError, encryptEvalReport } from "./eval-report-crypto";

/**
 * EVAL-v1: минимальный локальный стенд повторяемой оценки модели.
 * Набор и порог задаются владельцем; конкретные целевые метрики 1.0 здесь
 * не утверждаются. Стенд не обращается к облачным сервисам: клиент Ollama
 * принимает только loopback-адрес.
 */

export const EVAL_SCHEMA_VERSION = 1 as const;
export const EVAL_MIN_REPEATS = 3;
export const EVAL_MAX_REPEATS = 10;
export const EVAL_MIN_CASES = 1;
export const EVAL_MAX_CASES = 100;
export const EVAL_MAX_DATASET_FILE_BYTES = 2_000_000;
export const EVAL_DEFAULT_TIMEOUT_MS = 120_000;

export type EvalErrorCode =
  | "EVAL_DATASET_INVALID"
  | "EVAL_OPTIONS_INVALID"
  | "EVAL_OLLAMA_NOT_LOCAL"
  | "EVAL_MODEL_FAILED"
  | "EVAL_OUTPUT_FAILED";

export class EvalError extends Error {
  readonly code: EvalErrorCode;

  constructor(code: EvalErrorCode, message: string) {
    super(message);
    this.name = "EvalError";
    this.code = code;
  }
}

export type EvalCase = {
  id: string;
  prompt: string;
  system?: string;
  mustInclude: string[];
  mustNotInclude?: string[];
};

export type EvalDataset = {
  version: 1;
  name: string;
  description?: string;
  cases: EvalCase[];
};

export type EvalCheckKind = "mustInclude" | "mustNotInclude";

export type EvalCheckResult = {
  kind: EvalCheckKind;
  index: number;
  passed: boolean;
};

export type EvalAttempt = {
  repeat: number;
  passed: boolean;
  checks: EvalCheckResult[];
  durationMs: number;
  responseChars: number;
  responseSha256: string;
  /** Присутствует только при явном includeOutputs:true. */
  response?: string;
};

export type EvalCaseResult = {
  id: string;
  attempts: EvalAttempt[];
  passedAttempts: number;
  attemptPassRate: number;
  /** Все повторы дали одинаковый исход (все pass или все fail). */
  stable: boolean;
};

export type EvalSummary = {
  totalAttempts: number;
  passedAttempts: number;
  attemptPassRate: number;
  casesPassedAllRepeats: number;
  allRepeatsPassRate: number;
  stableCases: number;
  stableCaseRate: number;
  meanDurationMs: number;
};

export type EvalReport = {
  schemaVersion: 1;
  createdAt: string;
  model: string;
  dataset: {
    name: string;
    version: 1;
    sha256: string;
    caseCount: number;
  };
  repeats: number;
  includeOutputs: boolean;
  summary: EvalSummary;
  minPassRate: number | null;
  /** null — порог не задавался; иначе результат сравнения attemptPassRate >= minPassRate. */
  gatePassed: boolean | null;
  cases: EvalCaseResult[];
};

export type EvalRunOptions = {
  model: string;
  repeats: number;
  minPassRate?: number | null;
  includeOutputs?: boolean;
};

export type EvalGenerateInput = {
  model: string;
  prompt: string;
  system?: string;
  caseId: string;
  /** Номер повтора, начиная с 1. */
  repeat: number;
};

export type EvalGenerate = (input: EvalGenerateInput) => Promise<string>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function invalidDataset(message: string): EvalError {
  return new EvalError("EVAL_DATASET_INVALID", message);
}

function assertOnlyKeys(record: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw invalidDataset(`${where}: неизвестное поле «${key}».`);
  }
}

function parseKeywordList(value: unknown, where: string, required: boolean): string[] {
  if (value === undefined) {
    if (required) throw invalidDataset(`${where}: требуется непустой список фрагментов.`);
    return [];
  }
  if (!Array.isArray(value)) throw invalidDataset(`${where}: ожидается массив строк.`);
  if (required && value.length === 0) throw invalidDataset(`${where}: список не может быть пустым.`);
  if (value.length > 10) throw invalidDataset(`${where}: допускается не более 10 фрагментов.`);
  const seen = new Set<string>();
  const result: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (typeof item !== "string") throw invalidDataset(`${where}[${index}]: ожидается строка.`);
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > 200) {
      throw invalidDataset(`${where}[${index}]: длина фрагмента должна быть 1..200 символов.`);
    }
    const folded = trimmed.toLowerCase();
    if (seen.has(folded)) throw invalidDataset(`${where}[${index}]: повторяющийся фрагмент «${trimmed}».`);
    seen.add(folded);
    result.push(trimmed);
  }
  return result;
}

/**
 * Строгая проверка набора EVAL-v1. Лишние поля отклоняются, чтобы опечатка
 * в имени проверки не превращалась молча в неоцениваемый кейс.
 */
export function parseEvalDataset(value: unknown): EvalDataset {
  if (!isPlainObject(value)) throw invalidDataset("Набор EVAL должен быть JSON-объектом.");
  assertOnlyKeys(value, ["version", "name", "description", "cases"], "Набор");
  if (value.version !== 1) throw invalidDataset("Поддерживается только версия набора 1.");
  if (typeof value.name !== "string") throw invalidDataset("Поле name должно быть строкой.");
  const name = value.name.trim();
  if (name.length === 0 || name.length > 120) throw invalidDataset("Имя набора должно быть длиной 1..120 символов.");
  let description: string | undefined;
  if (value.description !== undefined) {
    if (typeof value.description !== "string") throw invalidDataset("Поле description должно быть строкой.");
    const trimmed = value.description.trim();
    if (trimmed.length > 2000) throw invalidDataset("Описание набора длиннее 2000 символов.");
    if (trimmed.length > 0) description = trimmed;
  }
  if (!Array.isArray(value.cases)) throw invalidDataset("Поле cases должно быть массивом.");
  if (value.cases.length < EVAL_MIN_CASES || value.cases.length > EVAL_MAX_CASES) {
    throw invalidDataset(`В наборе должно быть от ${EVAL_MIN_CASES} до ${EVAL_MAX_CASES} кейсов.`);
  }
  const ids = new Set<string>();
  const cases: EvalCase[] = [];
  for (let index = 0; index < value.cases.length; index += 1) {
    const raw = value.cases[index];
    const where = `cases[${index}]`;
    if (!isPlainObject(raw)) throw invalidDataset(`${where}: ожидается объект.`);
    assertOnlyKeys(raw, ["id", "prompt", "system", "mustInclude", "mustNotInclude"], where);
    if (typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw.id)) {
      throw invalidDataset(`${where}.id: ожидается идентификатор из строчных латинских букв, цифр, «_» или «-» длиной до 64.`);
    }
    if (ids.has(raw.id)) throw invalidDataset(`${where}.id: повторяющийся идентификатор «${raw.id}».`);
    ids.add(raw.id);
    if (typeof raw.prompt !== "string") throw invalidDataset(`${where}.prompt: ожидается строка.`);
    const promptTrimmed = raw.prompt.trim();
    if (promptTrimmed.length === 0 || raw.prompt.length > 8000) {
      throw invalidDataset(`${where}.prompt: длина запроса должна быть 1..8000 символов.`);
    }
    let system: string | undefined;
    if (raw.system !== undefined) {
      if (typeof raw.system !== "string") throw invalidDataset(`${where}.system: ожидается строка.`);
      if (raw.system.trim().length === 0 || raw.system.length > 4000) {
        throw invalidDataset(`${where}.system: длина системной инструкции должна быть 1..4000 символов.`);
      }
      system = raw.system;
    }
    const mustInclude = parseKeywordList(raw.mustInclude, `${where}.mustInclude`, true);
    const mustNotInclude = parseKeywordList(raw.mustNotInclude, `${where}.mustNotInclude`, false);
    const included = new Set(mustInclude.map((item) => item.toLowerCase()));
    for (const item of mustNotInclude) {
      if (included.has(item.toLowerCase())) {
        throw invalidDataset(`${where}: фрагмент «${item}» одновременно обязателен и запрещён.`);
      }
    }
    const parsed: EvalCase = { id: raw.id, prompt: raw.prompt, mustInclude };
    if (system !== undefined) parsed.system = system;
    if (mustNotInclude.length > 0) parsed.mustNotInclude = mustNotInclude;
    cases.push(parsed);
  }
  const dataset: EvalDataset = { version: 1, name, cases };
  if (description !== undefined) dataset.description = description;
  return dataset;
}

/**
 * Детерминированная оценка одного ответа: без LLM-судьи, регистр не важен.
 * Ответ проходит кейс только при выполнении всех mustInclude и отсутствии
 * всех mustNotInclude.
 */
export function scoreEvalResponse(
  evalCase: Pick<EvalCase, "mustInclude" | "mustNotInclude">,
  response: string,
): { passed: boolean; checks: EvalCheckResult[] } {
  const haystack = response.toLowerCase();
  const checks: EvalCheckResult[] = [];
  for (let index = 0; index < evalCase.mustInclude.length; index += 1) {
    checks.push({
      kind: "mustInclude",
      index,
      passed: haystack.includes(evalCase.mustInclude[index].toLowerCase()),
    });
  }
  for (const [index, keyword] of (evalCase.mustNotInclude ?? []).entries()) {
    checks.push({
      kind: "mustNotInclude",
      index,
      passed: !haystack.includes(keyword.toLowerCase()),
    });
  }
  return { passed: checks.every((check) => check.passed), checks };
}

function roundMetric(value: number, digits = 6): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function validateRunOptions(options: EvalRunOptions): Required<Omit<EvalRunOptions, "minPassRate" | "includeOutputs">> & {
  minPassRate: number | null;
  includeOutputs: boolean;
} {
  if (!isPlainObject(options)) throw new EvalError("EVAL_OPTIONS_INVALID", "Параметры EVAL-прогона должны быть объектом.");
  const model = typeof options.model === "string" ? options.model.trim() : "";
  if (model.length === 0 || model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) {
    throw new EvalError("EVAL_OPTIONS_INVALID", "Имя модели должно быть непустой строкой длиной до 200 символов без управляющих символов.");
  }
  if (!Number.isInteger(options.repeats) || options.repeats < EVAL_MIN_REPEATS || options.repeats > EVAL_MAX_REPEATS) {
    throw new EvalError("EVAL_OPTIONS_INVALID", `Число повторов должно быть целым от ${EVAL_MIN_REPEATS} до ${EVAL_MAX_REPEATS}.`);
  }
  const minPassRate = options.minPassRate ?? null;
  if (minPassRate !== null && (typeof minPassRate !== "number" || !Number.isFinite(minPassRate) || minPassRate < 0 || minPassRate > 1)) {
    throw new EvalError("EVAL_OPTIONS_INVALID", "Порог minPassRate должен быть числом от 0 до 1.");
  }
  if (options.includeOutputs !== undefined && typeof options.includeOutputs !== "boolean") {
    throw new EvalError("EVAL_OPTIONS_INVALID", "Параметр includeOutputs должен быть булевым.");
  }
  return {
    model,
    repeats: options.repeats,
    minPassRate,
    includeOutputs: options.includeOutputs === true,
  };
}

/**
 * Выполняет каждый кейс указанное число повторов (по умолчанию требуется
 * минимум 3). Ошибка генерации прерывает прогон: частичный отчёт не
 * маскируется под успешный замер.
 */
export async function runEval(
  datasetInput: EvalDataset,
  optionsInput: EvalRunOptions,
  generate: EvalGenerate,
  now: () => number = Date.now,
): Promise<EvalReport> {
  const dataset = parseEvalDataset(datasetInput);
  const options = validateRunOptions(optionsInput);
  if (typeof generate !== "function") throw new EvalError("EVAL_OPTIONS_INVALID", "Функция генерации ответа не задана.");
  const startedAt = now();
  const caseResults: EvalCaseResult[] = dataset.cases.map((evalCase) => ({
    id: evalCase.id,
    attempts: [],
    passedAttempts: 0,
    attemptPassRate: 0,
    stable: false,
  }));
  const byId = new Map(caseResults.map((item) => [item.id, item]));

  for (let repeat = 1; repeat <= options.repeats; repeat += 1) {
    for (let caseIndex = 0; caseIndex < dataset.cases.length; caseIndex += 1) {
      const evalCase = dataset.cases[caseIndex];
      const input: EvalGenerateInput = {
        model: options.model,
        prompt: evalCase.prompt,
        caseId: evalCase.id,
        repeat,
      };
      if (evalCase.system !== undefined) input.system = evalCase.system;
      const callStart = now();
      let response: string;
      try {
        response = await generate(input);
      } catch (error) {
        if (error instanceof EvalError) throw error;
        throw new EvalError("EVAL_MODEL_FAILED", "Не удалось получить ответ модели во время EVAL-прогона.");
      }
      if (typeof response !== "string") {
        throw new EvalError("EVAL_MODEL_FAILED", "Генератор вернул ответ не в виде строки.");
      }
      const durationMs = Math.max(0, now() - callStart);
      const score = scoreEvalResponse(evalCase, response);
      const attempt: EvalAttempt = {
        repeat,
        passed: score.passed,
        checks: score.checks,
        durationMs,
        responseChars: response.length,
        responseSha256: sha256Hex(response),
      };
      if (options.includeOutputs) attempt.response = response;
      const caseResult = byId.get(evalCase.id)!;
      caseResult.attempts.push(attempt);
      if (score.passed) caseResult.passedAttempts += 1;
    }
  }

  let passedAttempts = 0;
  let totalDurationMs = 0;
  let casesPassedAllRepeats = 0;
  let stableCases = 0;
  for (const caseResult of caseResults) {
    caseResult.attemptPassRate = roundMetric(caseResult.passedAttempts / caseResult.attempts.length);
    caseResult.stable = caseResult.passedAttempts === 0 || caseResult.passedAttempts === caseResult.attempts.length;
    passedAttempts += caseResult.passedAttempts;
    totalDurationMs += caseResult.attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0);
    if (caseResult.passedAttempts === caseResult.attempts.length) casesPassedAllRepeats += 1;
    if (caseResult.stable) stableCases += 1;
  }
  const totalAttempts = caseResults.length * options.repeats;
  const attemptPassRate = totalAttempts === 0 ? 0 : passedAttempts / totalAttempts;
  const summary: EvalSummary = {
    totalAttempts,
    passedAttempts,
    attemptPassRate: roundMetric(attemptPassRate),
    casesPassedAllRepeats,
    allRepeatsPassRate: roundMetric(casesPassedAllRepeats / caseResults.length),
    stableCases,
    stableCaseRate: roundMetric(stableCases / caseResults.length),
    meanDurationMs: totalAttempts === 0 ? 0 : roundMetric(totalDurationMs / totalAttempts, 3),
  };
  const report: EvalReport = {
    schemaVersion: EVAL_SCHEMA_VERSION,
    createdAt: new Date(startedAt).toISOString(),
    model: options.model,
    dataset: {
      name: dataset.name,
      version: dataset.version,
      sha256: sha256Hex(JSON.stringify(dataset)),
      caseCount: dataset.cases.length,
    },
    repeats: options.repeats,
    includeOutputs: options.includeOutputs,
    summary,
    minPassRate: options.minPassRate,
    gatePassed: options.minPassRate === null ? null : attemptPassRate >= options.minPassRate,
    cases: caseResults,
  };
  return report;
}

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Разрешён только loopback URL без учётных данных, query/hash и посторонних
 * компонентов пути: EVAL не должен случайно обратиться к облачному сервису.
 */
export function assertLocalOllamaUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new EvalError("EVAL_OLLAMA_NOT_LOCAL", "OLLAMA_BASE_URL должен быть корректным локальным URL.");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !LOOPBACK_HOSTNAMES.has(parsed.hostname) ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    throw new EvalError("EVAL_OLLAMA_NOT_LOCAL", "OLLAMA_BASE_URL должен указывать только на локальный loopback-адрес без пути и учётных данных.");
  }
  return parsed.toString().replace(/\/$/, "");
}

export type OllamaEvalClientOptions = {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

/**
 * Клиент non-streaming /api/chat локального Ollama. Любая сетевая ошибка,
 * non-2xx или некорректная форма ответа дают EVAL_MODEL_FAILED; тихой
 * подмены модели или провайдера нет.
 */
export function createOllamaEvalClient(options: OllamaEvalClientOptions = {}): EvalGenerate {
  const base = assertLocalOllamaUrl(options.baseUrl ?? ollamaBaseUrl);
  const timeoutMs = options.timeoutMs ?? EVAL_DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) {
    throw new EvalError("EVAL_OPTIONS_INVALID", "Таймаут запроса к Ollama должен быть целым от 1000 до 600000 мс.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (input: EvalGenerateInput): Promise<string> => {
    const messages: Array<{ role: "system" | "user"; content: string }> = [];
    if (input.system !== undefined) messages.push({ role: "system", content: input.system });
    messages.push({ role: "user", content: input.prompt });
    let response: Response;
    try {
      response = await fetchImpl(`${base}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: input.model,
          messages,
          stream: false,
          options: { temperature: 0 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
        cache: "no-store",
      });
    } catch {
      throw new EvalError("EVAL_MODEL_FAILED", "Не удалось получить ответ локального Ollama.");
    }
    if (!response.ok) {
      throw new EvalError("EVAL_MODEL_FAILED", `Локальный Ollama вернул HTTP ${response.status}.`);
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new EvalError("EVAL_MODEL_FAILED", "Локальный Ollama вернул некорректный JSON.");
    }
    const content = isPlainObject(data) && isPlainObject(data.message) ? data.message.content : undefined;
    if (typeof content !== "string") {
      throw new EvalError("EVAL_MODEL_FAILED", "Локальный Ollama вернул ответ без текста сообщения.");
    }
    return content;
  };
}

function safeModelSlug(model: string): string {
  const slug = model.toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^[._-]+/, "").slice(0, 48);
  return slug.length > 0 ? slug : "model";
}

export function evalReportFileName(model: string, createdAtMs: number): string {
  const stamp = new Date(createdAtMs).toISOString().replace(/[-:]/g, "").replace(".", "");
  return `eval_${safeModelSlug(model)}_${stamp}.json`;
}

export type WriteEvalReportOptions = {
  /** Явный путь; существующий файл не перезаписывается. */
  outputPath?: string;
  /** Для default-имени; по умолчанию берётся createdAt отчёта. */
  nowMs?: number;
  /**
   * Opt-in парольная фраза: отчёт шифруется в памяти (AES-256-GCM+scrypt)
   * и на диск попадает только зашифрованный конверт. Без фразы — прежний JSON.
   */
  passphrase?: string;
};

/**
 * Пишет JSON-отчёт в `<APP_DATA_DIR>/evals` (или в явно указанный путь).
 * Файл создаётся эксклюзивно (wx), чтобы не затереть чужой отчёт.
 */
export function writeEvalReport(dataDir: string | undefined, report: EvalReport, options: WriteEvalReportOptions = {}): string {
  // Валидация фразы и шифрование выполняются до создания каталогов и файла:
  // при ошибке на диск не попадает ни открытый, ни частично записанный отчёт.
  const plaintext = `${JSON.stringify(report, null, 2)}\n`;
  const content = options.passphrase === undefined ? plaintext : encryptEvalReport(plaintext, options.passphrase);
  let target: string;
  try {
    if (options.outputPath !== undefined) {
      if (typeof options.outputPath !== "string" || options.outputPath.trim().length === 0) {
        throw new EvalError("EVAL_OPTIONS_INVALID", "Путь отчёта --output не должен быть пустым.");
      }
      target = path.resolve(options.outputPath.trim());
    } else {
      const directory = path.join(resolveAppDataDir(dataDir), "evals");
      fs.mkdirSync(directory, { recursive: true });
      const nowMs = options.nowMs ?? Date.parse(report.createdAt);
      if (!Number.isFinite(nowMs)) throw new EvalError("EVAL_OPTIONS_INVALID", "Некорректная дата отчёта EVAL.");
      target = path.join(directory, evalReportFileName(report.model, nowMs));
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return target;
  } catch (error) {
    if (error instanceof EvalError || error instanceof EvalReportCryptoError) throw error;
    throw new EvalError("EVAL_OUTPUT_FAILED", "Не удалось записать отчёт EVAL (файл уже существует или каталог недоступен).");
  }
}
