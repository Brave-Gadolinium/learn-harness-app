import fs from "node:fs";
import path from "node:path";
import { resolveAppDataDir, type AppDatabase } from "../app-db";

/**
 * Ручной retention резервных копий применённых staging-диффов (OPS-03).
 *
 * Каталог `<dataDir>/applies/<applyId>/backup` нужен только для отката
 * применённого diff. После успешного отката запись `workspace_applies`
 * остаётся в статусе `rolled_back`, а копия больше не используется:
 * повторный откат идемпотентно возвращает строку без чтения файлов.
 * Эта функция удаляет backup-каталоги только для записей `rolled_back`,
 * не затрагивая активные (`applied`) копии, неизвестные каталоги и файлы
 * вне `<dataDir>/applies/<uuid>/backup`. Удаление необратимо.
 */
export const APPLY_RETENTION_KEEP_DEFAULT = 20;
export const APPLY_RETENTION_KEEP_MAX = 1000;
export const APPLY_RETENTION_MIN_AGE_MS_DEFAULT = 60 * 60 * 1000;
export const APPLY_RETENTION_MIN_AGE_MS_MAX = 30 * 24 * 60 * 60 * 1000;
export const APPLY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ApplyRetentionErrorCode =
  | "APPLY_RETENTION_OPTIONS_INVALID"
  | "APPLY_RETENTION_DIR_INVALID"
  | "APPLY_RETENTION_FAILED";

export class ApplyRetentionError extends Error {
  readonly code: ApplyRetentionErrorCode;

  constructor(code: ApplyRetentionErrorCode, message: string) {
    super(message);
    this.name = "ApplyRetentionError";
    this.code = code;
  }
}

export type PruneApplyBackupsOptions = {
  keep?: number;
  minAgeMs?: number;
  now?: number;
  dryRun?: boolean;
};

export type PruneApplyBackupsResult = {
  directory: string;
  scanned: number;
  candidates: string[];
  removed: string[];
  skippedYoung: number;
  skippedApplied: number;
  warnings: string[];
};

type ApplyRetentionRow = {
  id: string;
  status: string;
  rolled_back_at: number | null;
};

type CandidateEntry = {
  id: string;
  rolledBackAt: number;
};

export function applyBackupsDir(dataDir?: string): string {
  return path.join(resolveAppDataDir(dataDir), "applies");
}

function normalizeKeep(keep: number): number {
  if (!Number.isInteger(keep) || keep < 1 || keep > APPLY_RETENTION_KEEP_MAX) {
    throw new ApplyRetentionError(
      "APPLY_RETENTION_OPTIONS_INVALID",
      `Параметр keep должен быть целым числом от 1 до ${APPLY_RETENTION_KEEP_MAX}.`,
    );
  }
  return keep;
}

function normalizeMinAgeMs(minAgeMs: number): number {
  if (
    !Number.isInteger(minAgeMs) ||
    minAgeMs < 0 ||
    minAgeMs > APPLY_RETENTION_MIN_AGE_MS_MAX
  ) {
    throw new ApplyRetentionError(
      "APPLY_RETENTION_OPTIONS_INVALID",
      `Параметр minAgeMs должен быть целым числом от 0 до ${APPLY_RETENTION_MIN_AGE_MS_MAX}.`,
    );
  }
  return minAgeMs;
}

function normalizeNow(now: number): number {
  if (!Number.isFinite(now) || now < 0) {
    throw new ApplyRetentionError(
      "APPLY_RETENTION_OPTIONS_INVALID",
      "Параметр now должен быть неотрицательным конечным числом.",
    );
  }
  return now;
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? "FS_FAILED";
}

export function pruneApplyBackups(
  db: AppDatabase,
  options: PruneApplyBackupsOptions = {},
): PruneApplyBackupsResult {
  const keep = normalizeKeep(options.keep ?? APPLY_RETENTION_KEEP_DEFAULT);
  const minAgeMs = normalizeMinAgeMs(options.minAgeMs ?? APPLY_RETENTION_MIN_AGE_MS_DEFAULT);
  const now = normalizeNow(options.now ?? Date.now());
  const dryRun = options.dryRun === true;

  const name = db?.name;
  if (typeof name !== "string" || name.length === 0 || name === ":memory:") {
    throw new ApplyRetentionError(
      "APPLY_RETENTION_FAILED",
      "Не удалось определить каталог данных приложения для резервных копий применений.",
    );
  }
  const directory = path.join(path.dirname(path.resolve(name)), "applies");
  const result: PruneApplyBackupsResult = {
    directory,
    scanned: 0,
    candidates: [],
    removed: [],
    skippedYoung: 0,
    skippedApplied: 0,
    warnings: [],
  };

  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return result;
    throw new ApplyRetentionError(
      "APPLY_RETENTION_FAILED",
      "Не удалось проверить каталог резервных копий применений.",
    );
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new ApplyRetentionError(
      "APPLY_RETENTION_DIR_INVALID",
      "Путь applies существует, но не является обычным каталогом.",
    );
  }

  let rows: ApplyRetentionRow[];
  try {
    rows = db
      .prepare("SELECT id, status, rolled_back_at FROM workspace_applies")
      .all() as ApplyRetentionRow[];
  } catch {
    throw new ApplyRetentionError(
      "APPLY_RETENTION_FAILED",
      "Не удалось прочитать применения staging из базы данных приложения.",
    );
  }

  const entries: CandidateEntry[] = [];
  for (const row of rows) {
    if (typeof row.id !== "string" || !APPLY_ID_PATTERN.test(row.id)) continue;
    const applyDir = path.join(directory, row.id);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(applyDir);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      result.warnings.push(`${row.id}: ${errorCode(error)}`);
      continue;
    }
    if (row.status === "applied") {
      if (stat.isDirectory() && !stat.isSymbolicLink()) result.skippedApplied += 1;
      continue;
    }
    if (row.status !== "rolled_back") continue;
    if (typeof row.rolled_back_at !== "number" || !Number.isFinite(row.rolled_back_at)) {
      result.warnings.push(`${row.id}: нет корректного времени отката`);
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      result.warnings.push(`${row.id}: каталог применения не является обычным каталогом`);
      continue;
    }
    const backupDir = path.join(applyDir, "backup");
    let backupStat: fs.Stats;
    try {
      backupStat = fs.lstatSync(backupDir);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      result.warnings.push(`${row.id}: ${errorCode(error)}`);
      continue;
    }
    if (!backupStat.isDirectory() || backupStat.isSymbolicLink()) {
      result.warnings.push(`${row.id}: backup не является обычным каталогом`);
      continue;
    }
    entries.push({ id: row.id, rolledBackAt: row.rolled_back_at });
  }

  result.scanned = entries.length;
  entries.sort(
    (a, b) =>
      b.rolledBackAt - a.rolledBackAt ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );

  // Кандидаты — от самых старых к более новым, но всегда за пределами keep
  // самых свежих откатанных применений.
  for (let index = entries.length - 1; index >= keep; index -= 1) {
    const entry = entries[index];
    if (now - entry.rolledBackAt < minAgeMs) {
      result.skippedYoung += 1;
      continue;
    }
    result.candidates.push(entry.id);
  }

  if (dryRun) return result;

  for (const id of result.candidates) {
    const applyDir = path.join(directory, id);
    const backupDir = path.join(applyDir, "backup");
    try {
      fs.rmSync(backupDir, { recursive: true, force: false });
    } catch (error) {
      result.warnings.push(`${id}: ${errorCode(error)}`);
      continue;
    }
    try {
      fs.rmdirSync(applyDir);
    } catch (error) {
      const code = errorCode(error);
      // Если в каталоге применения остались посторонние файлы, не трогаем их.
      if (code !== "ENOTEMPTY" && code !== "ENOENT") {
        result.warnings.push(`${id}: ${code}`);
      }
    }
    result.removed.push(id);
  }
  return result;
}
