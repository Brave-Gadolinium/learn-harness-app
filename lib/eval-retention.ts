import fs from "node:fs";
import path from "node:path";
import { resolveAppDataDir } from "./app-db";

/**
 * Ручной retention отчётов EVAL-v1 (OPS-03).
 *
 * Отчёты по умолчанию пишутся `writeEvalReport` в `<dataDir>/evals` под
 * именем `eval_<model>_<UTC timestamp>.json`. Функция удаляет только старые
 * обычные файлы, имя которых совпадает с этим детерминированным шаблоном и
 * содержит корректную UTC-метку времени. Отчёты, созданные с явным `--output`
 * под произвольным именем, посторонние файлы, каталоги и ссылки не
 * затрагиваются. Файлы моложе `minAgeMs` не удаляются даже при превышении
 * `keep`, чтобы ручной запуск не задел отчёт текущего прогона.
 */
export const EVAL_REPORT_NAME_PATTERN = /^eval_([a-z0-9][a-z0-9._-]{0,47})_(\d{8}T\d{9}Z)\.json$/;
export const DEFAULT_EVAL_REPORT_KEEP = 50;
export const MAX_EVAL_REPORT_KEEP = 1000;
export const DEFAULT_EVAL_REPORT_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_EVAL_REPORT_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type EvalRetentionErrorCode =
  | "EVAL_RETENTION_OPTIONS_INVALID"
  | "EVAL_REPORT_DIR_INVALID"
  | "EVAL_RETENTION_FAILED";

export class EvalRetentionError extends Error {
  readonly code: EvalRetentionErrorCode;

  constructor(code: EvalRetentionErrorCode, message: string) {
    super(message);
    this.name = "EvalRetentionError";
    this.code = code;
  }
}

export type PruneEvalReportsOptions = {
  keep?: number;
  minAgeMs?: number;
  now?: number;
  dryRun?: boolean;
};

export type PruneEvalReportsResult = {
  directory: string;
  scanned: number;
  candidates: string[];
  removed: string[];
  skippedYoung: number;
  warnings: string[];
};

type ReportEntry = {
  name: string;
  mtimeMs: number;
};

export function evalReportsDir(dataDir?: string): string {
  return path.join(resolveAppDataDir(dataDir), "evals");
}

function normalizeKeep(keep: number): number {
  if (!Number.isInteger(keep) || keep < 1 || keep > MAX_EVAL_REPORT_KEEP) {
    throw new EvalRetentionError(
      "EVAL_RETENTION_OPTIONS_INVALID",
      `Параметр keep должен быть целым числом от 1 до ${MAX_EVAL_REPORT_KEEP}.`,
    );
  }
  return keep;
}

function normalizeMinAgeMs(minAgeMs: number): number {
  if (!Number.isInteger(minAgeMs) || minAgeMs < 0 || minAgeMs > MAX_EVAL_REPORT_MIN_AGE_MS) {
    throw new EvalRetentionError(
      "EVAL_RETENTION_OPTIONS_INVALID",
      `Параметр minAgeMs должен быть целым числом от 0 до ${MAX_EVAL_REPORT_MIN_AGE_MS}.`,
    );
  }
  return minAgeMs;
}

function normalizeNow(now: number): number {
  if (!Number.isFinite(now) || now < 0) {
    throw new EvalRetentionError(
      "EVAL_RETENTION_OPTIONS_INVALID",
      "Параметр now должен быть неотрицательным конечным числом.",
    );
  }
  return now;
}

/**
 * Проверяет, что имя могло быть создано `evalReportFileName`
 * (`lib/eval.ts`): слаг модели + реальная UTC-метка времени.
 */
export function isEvalReportFileName(name: string): boolean {
  const match = EVAL_REPORT_NAME_PATTERN.exec(name);
  if (!match) return false;
  const stamp = match[2];
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.${stamp.slice(15, 18)}Z`;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return false;
  const normalized = new Date(parsed).toISOString().replace(/[-:]/g, "").replace(".", "");
  return normalized === stamp;
}

export function pruneEvalReports(
  dataDir?: string,
  options: PruneEvalReportsOptions = {},
): PruneEvalReportsResult {
  const keep = normalizeKeep(options.keep ?? DEFAULT_EVAL_REPORT_KEEP);
  const minAgeMs = normalizeMinAgeMs(options.minAgeMs ?? DEFAULT_EVAL_REPORT_MIN_AGE_MS);
  const now = normalizeNow(options.now ?? Date.now());
  const dryRun = options.dryRun === true;
  const directory = evalReportsDir(dataDir);
  const result: PruneEvalReportsResult = {
    directory,
    scanned: 0,
    candidates: [],
    removed: [],
    skippedYoung: 0,
    warnings: [],
  };

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw new EvalRetentionError(
      "EVAL_RETENTION_FAILED",
      "Не удалось проверить каталог отчётов EVAL.",
    );
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new EvalRetentionError(
      "EVAL_REPORT_DIR_INVALID",
      "Путь evals существует, но не является обычным каталогом.",
    );
  }

  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    throw new EvalRetentionError(
      "EVAL_RETENTION_FAILED",
      "Не удалось прочитать каталог отчётов EVAL.",
    );
  }

  const entries: ReportEntry[] = [];
  for (const name of names) {
    if (!isEvalReportFileName(name)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(directory, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        result.warnings.push(`${name}: ${(error as NodeJS.ErrnoException).code ?? "STAT_FAILED"}`);
      }
      continue;
    }
    // Только обычный файл: каталог или ссылка с подходящим именем не трогаются.
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    entries.push({ name, mtimeMs: stat.mtimeMs });
  }
  result.scanned = entries.length;
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  // Кандидаты перечисляются от самых старых к более новым, но всегда только
  // за пределами keep самых свежих отчётов.
  for (let index = entries.length - 1; index >= keep; index -= 1) {
    const entry = entries[index];
    if (now - entry.mtimeMs < minAgeMs) {
      result.skippedYoung += 1;
      continue;
    }
    result.candidates.push(entry.name);
  }

  if (dryRun) return result;

  for (const name of result.candidates) {
    try {
      fs.unlinkSync(path.join(directory, name));
      result.removed.push(name);
    } catch (error) {
      result.warnings.push(`${name}: ${(error as NodeJS.ErrnoException).code ?? "UNLINK_FAILED"}`);
    }
  }
  return result;
}
