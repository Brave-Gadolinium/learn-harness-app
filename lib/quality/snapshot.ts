import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalJson, sha256Hex } from "../canonical-json";

/**
 * ORC-03: детерминированный снимок рабочей копии.
 *
 * В снимок попадают только обычные файлы из разрешённого набора путей;
 * символические ссылки, специальные файлы, секреты и файлы БД отклоняются
 * или исключаются. Хеш фиксирует и путь, и содержимое каждого файла.
 */

export const SNAPSHOT_LIMITS = {
  maxFiles: 1000,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxPathChars: 240,
} as const;

const EXCLUDED_DIR_NAMES = new Set([".git", "node_modules", ".next", ".orchestrator"]);
const EXCLUDED_FILE_NAMES = new Set([
  "local-assistant.sqlite",
  "local-assistant.sqlite-wal",
  "local-assistant.sqlite-shm",
]);
const EXCLUDED_FILE_SUFFIXES = [".sqlite", ".sqlite-wal", ".sqlite-shm", ".pem", ".key", ".pfx", ".p12"];
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export class QualitySnapshotError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "QualitySnapshotError";
  }
}

export type SnapshotEntry = {
  path: string;
  size: number;
  sha256: string;
};

export type WorkspaceSnapshot = {
  /** Реальный абсолютный путь каталога, к которому относится снимок. */
  root: string;
  entries: SnapshotEntry[];
  hash: string;
};

export type FrozenSnapshot = {
  snapshot: WorkspaceSnapshot;
  cleanup: () => void;
};

function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isExcludedFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (EXCLUDED_FILE_NAMES.has(lower)) return true;
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  return EXCLUDED_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function validateRelativePath(input: string): string {
  if (typeof input !== "string" || input.length === 0 || input.length > SNAPSHOT_LIMITS.maxPathChars) {
    throw new QualitySnapshotError("SNAPSHOT_PATH_INVALID", "Путь снимка пустой или слишком длинный.");
  }
  if (input.includes("\\") || input.includes("\0") || input.startsWith("/") || input.endsWith("/")) {
    throw new QualitySnapshotError("SNAPSHOT_PATH_INVALID", "Путь снимка должен быть относительным POSIX-путём.");
  }
  const segments = input.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new QualitySnapshotError("SNAPSHOT_PATH_INVALID", "Путь снимка содержит недопустимые сегменты.");
  }
  for (const segment of segments) {
    if (
      segment.length > 120 ||
      segment.includes(":") ||
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      WINDOWS_RESERVED.test(segment)
    ) {
      throw new QualitySnapshotError("SNAPSHOT_PATH_INVALID", "Путь снимка содержит недопустимый для Windows сегмент.");
    }
  }
  return segments.join("/");
}

function readRegularFile(file: string): Buffer {
  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(file, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new QualitySnapshotError("SNAPSHOT_UNSAFE_ENTRY", "Допустимы только обычные файлы.");
    }
    return fs.readFileSync(fd);
  } catch (error) {
    if (error instanceof QualitySnapshotError) throw error;
    throw new QualitySnapshotError("SNAPSHOT_FILE_READ_FAILED", "Не удалось прочитать обычный файл снимка.");
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function realDirectory(input: string): string {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new QualitySnapshotError("SNAPSHOT_INPUT_INVALID", "Не указана рабочая область для снимка.");
  }
  let root: string;
  try {
    root = fs.realpathSync.native(path.resolve(input));
  } catch {
    throw new QualitySnapshotError("SNAPSHOT_INPUT_INVALID", "Рабочая область для снимка не найдена.");
  }
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new QualitySnapshotError("SNAPSHOT_INPUT_INVALID", "Рабочая область снимка должна быть каталогом.");
  }
  if (root === path.parse(root).root) {
    throw new QualitySnapshotError("SNAPSHOT_INPUT_INVALID", "Корень диска нельзя использовать как рабочую область снимка.");
  }
  return root;
}

function sortedChildren(absDir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    throw new QualitySnapshotError("SNAPSHOT_UNREADABLE", "Не удалось прочитать каталог снимка.");
  }
}

function lstatEntry(abs: string): fs.Stats {
  try {
    return fs.lstatSync(abs);
  } catch {
    throw new QualitySnapshotError("SNAPSHOT_ENTRY_DISAPPEARED", "Файл снимка исчез во время сканирования.");
  }
}

/**
 * Вычисляет хеш манифеста. Порядок входа не влияет на результат; дубликаты
 * путей отклоняются, чтобы один файл нельзя было учесть дважды.
 */
export function snapshotManifestHash(entries: readonly SnapshotEntry[]): string {
  const seen = new Set<string>();
  const normalized: SnapshotEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.path !== "string" || typeof entry.size !== "number" || typeof entry.sha256 !== "string") {
      throw new QualitySnapshotError("SNAPSHOT_MANIFEST_INVALID", "Запись манифеста снимка повреждена.");
    }
    const rel = validateRelativePath(entry.path);
    if (seen.has(rel)) {
      throw new QualitySnapshotError("SNAPSHOT_MANIFEST_DUPLICATE", "В манифесте снимка повторяется путь.");
    }
    seen.add(rel);
    if (!Number.isInteger(entry.size) || entry.size < 0 || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
      throw new QualitySnapshotError("SNAPSHOT_MANIFEST_INVALID", "Запись манифеста снимка повреждена.");
    }
    normalized.push({ path: rel, size: entry.size, sha256: entry.sha256.toLowerCase() });
  }
  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256Hex(canonicalJson({ schemaVersion: 1, entries: normalized }));
}

/** Сканирует каталог и возвращает его детерминированный снимок. */
export function scanWorkspaceSnapshot(root: string): WorkspaceSnapshot {
  const realRoot = realDirectory(root);
  const entries: SnapshotEntry[] = [];
  let totalBytes = 0;

  const walk = (absDir: string, relDir: string): void => {
    for (const child of sortedChildren(absDir)) {
      const abs = path.join(absDir, child.name);
      const rel = relDir === "" ? child.name : `${relDir}/${child.name}`;
      const stat = lstatEntry(abs);
      if (stat.isSymbolicLink()) {
        throw new QualitySnapshotError("SNAPSHOT_UNSAFE_ENTRY", "Символические ссылки не допускаются в снимке.");
      }
      if (stat.isDirectory()) {
        if (EXCLUDED_DIR_NAMES.has(child.name.toLowerCase())) continue;
        walk(abs, rel);
        continue;
      }
      if (!stat.isFile()) {
        throw new QualitySnapshotError("SNAPSHOT_UNSAFE_ENTRY", "Специальные файлы не допускаются в снимке.");
      }
      if (isExcludedFile(child.name)) continue;
      const normalized = validateRelativePath(rel);
      if (stat.size > SNAPSHOT_LIMITS.maxFileBytes) {
        throw new QualitySnapshotError("SNAPSHOT_LIMIT_EXCEEDED", "Файл превышает лимит снимка.");
      }
      totalBytes += stat.size;
      if (entries.length + 1 > SNAPSHOT_LIMITS.maxFiles || totalBytes > SNAPSHOT_LIMITS.maxTotalBytes) {
        throw new QualitySnapshotError("SNAPSHOT_LIMIT_EXCEEDED", "Рабочая область превышает лимиты снимка.");
      }
      const bytes = readRegularFile(abs);
      if (bytes.byteLength !== stat.size) {
        throw new QualitySnapshotError("SNAPSHOT_SOURCE_CHANGED", "Файл изменился во время сканирования снимка.");
      }
      entries.push({ path: normalized, size: bytes.byteLength, sha256: hashBytes(bytes) });
    }
  };

  walk(realRoot, "");
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { root: realRoot, entries, hash: snapshotManifestHash(entries) };
}

/**
 * Создаёт приватную временную копию разрешённых файлов. Проверки выполняются
 * только против этой копии; исходная рабочая область не монтируется в runner.
 */
export function createFrozenWorkspaceSnapshot(sourceDir: string): FrozenSnapshot {
  const realSource = realDirectory(sourceDir);
  const frozenRoot = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-quality-snapshot-"));
  const entries: SnapshotEntry[] = [];
  let totalBytes = 0;
  try {
    const walk = (absDir: string, relDir: string): void => {
      for (const child of sortedChildren(absDir)) {
        const abs = path.join(absDir, child.name);
        const rel = relDir === "" ? child.name : `${relDir}/${child.name}`;
        const stat = lstatEntry(abs);
        if (stat.isSymbolicLink()) {
          throw new QualitySnapshotError("SNAPSHOT_UNSAFE_ENTRY", "Символические ссылки не допускаются в снимке.");
        }
        if (stat.isDirectory()) {
          if (EXCLUDED_DIR_NAMES.has(child.name.toLowerCase())) continue;
          walk(abs, rel);
          continue;
        }
        if (!stat.isFile()) {
          throw new QualitySnapshotError("SNAPSHOT_UNSAFE_ENTRY", "Специальные файлы не допускаются в снимке.");
        }
        if (isExcludedFile(child.name)) continue;
        const normalized = validateRelativePath(rel);
        if (stat.size > SNAPSHOT_LIMITS.maxFileBytes) {
          throw new QualitySnapshotError("SNAPSHOT_LIMIT_EXCEEDED", "Файл превышает лимит снимка.");
        }
        totalBytes += stat.size;
        if (entries.length + 1 > SNAPSHOT_LIMITS.maxFiles || totalBytes > SNAPSHOT_LIMITS.maxTotalBytes) {
          throw new QualitySnapshotError("SNAPSHOT_LIMIT_EXCEEDED", "Рабочая область превышает лимиты снимка.");
        }
        const bytes = readRegularFile(abs);
        if (bytes.byteLength !== stat.size) {
          throw new QualitySnapshotError("SNAPSHOT_SOURCE_CHANGED", "Файл изменился во время создания снимка.");
        }
        const target = path.join(frozenRoot, ...normalized.split("/"));
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        try {
          fs.writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
        } catch {
          throw new QualitySnapshotError("SNAPSHOT_WRITE_FAILED", "Не удалось записать файл временного снимка.");
        }
        entries.push({ path: normalized, size: bytes.byteLength, sha256: hashBytes(bytes) });
      }
    };
    walk(realSource, "");
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const snapshot: WorkspaceSnapshot = {
      root: fs.realpathSync.native(frozenRoot),
      entries,
      hash: snapshotManifestHash(entries),
    };
    let cleaned = false;
    return {
      snapshot,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        try {
          fs.rmSync(frozenRoot, { recursive: true, force: true });
        } catch {
          // Временная копия не содержит секретов; ОС удалит её при очистке temp.
        }
      },
    };
  } catch (error) {
    try {
      fs.rmSync(frozenRoot, { recursive: true, force: true });
    } catch {
      // Игнорируем ошибку очистки, исходная ошибка важнее.
    }
    throw error;
  }
}
