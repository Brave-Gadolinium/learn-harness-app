import fs from "node:fs";
import path from "node:path";
import { resolveAppDataDir } from "../app-db";

/**
 * Ручной retention артефактов quality harness (OPS-03, продолжение).
 *
 * Артефакты `qa_<sha256>.json` лежат в `<dataDir>/quality-artifacts` и имеют
 * имена, детерминированно выведенные из содержимого. Эта функция удаляет
 * только старые обычные файлы с таким именем: посторонние файлы, каталоги
 * и ссылки не затрагиваются. Файлы моложе `minAgeMs` не удаляются даже при
 * превышении `keep`, чтобы ручной запуск не мог задеть артефакт,
 * проверяемый прямо сейчас параллельным worker.
 */
export const QUALITY_ARTIFACT_NAME_PATTERN = /^qa_[0-9a-f]{64}\.json$/;
export const DEFAULT_QUALITY_ARTIFACT_KEEP = 100;
export const MAX_QUALITY_ARTIFACT_KEEP = 1000;
export const DEFAULT_QUALITY_ARTIFACT_MIN_AGE_MS = 60 * 60 * 1000;
export const MAX_QUALITY_ARTIFACT_MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type QualityRetentionErrorCode =
  | "QUALITY_RETENTION_OPTIONS_INVALID"
  | "QUALITY_ARTIFACT_DIR_INVALID"
  | "QUALITY_RETENTION_FAILED";

export class QualityRetentionError extends Error {
  readonly code: QualityRetentionErrorCode;

  constructor(code: QualityRetentionErrorCode, message: string) {
    super(message);
    this.name = "QualityRetentionError";
    this.code = code;
  }
}

export type PruneQualityArtifactsOptions = {
  keep?: number;
  minAgeMs?: number;
  now?: number;
  dryRun?: boolean;
};

export type PruneQualityArtifactsResult = {
  directory: string;
  scanned: number;
  candidates: string[];
  removed: string[];
  skippedYoung: number;
  warnings: string[];
};

type ArtifactEntry = {
  name: string;
  mtimeMs: number;
};

export function qualityArtifactsDir(dataDir?: string): string {
  return path.join(resolveAppDataDir(dataDir), "quality-artifacts");
}

function normalizeKeep(keep: number): number {
  if (!Number.isInteger(keep) || keep < 1 || keep > MAX_QUALITY_ARTIFACT_KEEP) {
    throw new QualityRetentionError(
      "QUALITY_RETENTION_OPTIONS_INVALID",
      `Параметр keep должен быть целым числом от 1 до ${MAX_QUALITY_ARTIFACT_KEEP}.`,
    );
  }
  return keep;
}

function normalizeMinAgeMs(minAgeMs: number): number {
  if (
    !Number.isInteger(minAgeMs) ||
    minAgeMs < 0 ||
    minAgeMs > MAX_QUALITY_ARTIFACT_MIN_AGE_MS
  ) {
    throw new QualityRetentionError(
      "QUALITY_RETENTION_OPTIONS_INVALID",
      `Параметр minAgeMs должен быть целым числом от 0 до ${MAX_QUALITY_ARTIFACT_MIN_AGE_MS}.`,
    );
  }
  return minAgeMs;
}

function normalizeNow(now: number): number {
  if (!Number.isFinite(now) || now < 0) {
    throw new QualityRetentionError(
      "QUALITY_RETENTION_OPTIONS_INVALID",
      "Параметр now должен быть неотрицательным конечным числом.",
    );
  }
  return now;
}

export function pruneQualityArtifacts(
  dataDir?: string,
  options: PruneQualityArtifactsOptions = {},
): PruneQualityArtifactsResult {
  const keep = normalizeKeep(options.keep ?? DEFAULT_QUALITY_ARTIFACT_KEEP);
  const minAgeMs = normalizeMinAgeMs(options.minAgeMs ?? DEFAULT_QUALITY_ARTIFACT_MIN_AGE_MS);
  const now = normalizeNow(options.now ?? Date.now());
  const dryRun = options.dryRun === true;
  const directory = qualityArtifactsDir(dataDir);
  const result: PruneQualityArtifactsResult = {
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
    throw new QualityRetentionError(
      "QUALITY_RETENTION_FAILED",
      "Не удалось проверить каталог артефактов quality harness.",
    );
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new QualityRetentionError(
      "QUALITY_ARTIFACT_DIR_INVALID",
      "Путь quality-artifacts существует, но не является обычным каталогом.",
    );
  }

  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    throw new QualityRetentionError(
      "QUALITY_RETENTION_FAILED",
      "Не удалось прочитать каталог артефактов quality harness.",
    );
  }

  const entries: ArtifactEntry[] = [];
  for (const name of names) {
    if (!QUALITY_ARTIFACT_NAME_PATTERN.test(name)) continue;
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
  // за пределами keep самых свежих артефактов.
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
