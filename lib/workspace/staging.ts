import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../app-db";
import { writeAudit } from "../auth";
import { canonicalJson, sha256Hex } from "../canonical-json";
import { requestApproval, consumeApproval, type ApprovalRecord } from "../approvals";

/**
 * STAGE-3A: изолированная рабочая копия (staging) и её применение к
 * рабочей области только после одноразового approval.
 *
 * Изменяющие операции staging доступны через HTTP API, применение —
 * через worker только после одноразового approval. Все файловые операции
 * синхронные. Изменения staging-копии, apply и rollback выполняются под
 * немедленной транзакцией SQLite (`BEGIN IMMEDIATE`), поэтому операции
 * из разных соединений или процессов сериализуются самой БД; конфликт
 * базовой версии дополнительно обнаруживается до consume approval и
 * повторно перед каждой записью.
 */

export const STAGING_LIMITS = {
  maxFiles: 1000,
  maxTotalBytes: 16 * 1024 * 1024,
  maxFileBytes: 1024 * 1024,
  maxWriteBytes: 512 * 1024,
  maxDiffEntries: 100,
} as const;

const EXCLUDED_DIR_NAMES = new Set([".git", "node_modules", ".next", ".orchestrator"]);
const EXCLUDED_FILE_NAMES = new Set(["local-assistant.sqlite", "local-assistant.sqlite-wal", "local-assistant.sqlite-shm"]);
const EXCLUDED_FILE_SUFFIXES = [".sqlite", ".sqlite-wal", ".sqlite-shm", ".pem", ".key", ".pfx", ".p12"];
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_PATH_CHARS = 240;

export class StagingError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "StagingError";
  }
}

export type StagingStatus = "open" | "applied" | "discarded";

export type StagingManifestEntry = {
  path: string;
  size: number;
  sha256: string;
};

export type StagingSession = {
  id: string;
  workspaceRoot: string;
  status: StagingStatus;
  baseline: StagingManifestEntry[];
  createdAt: number;
  updatedAt: number;
  appliedAt: number | null;
};

export type StagingDiffEntry = {
  path: string;
  change: "added" | "modified" | "deleted";
  beforeSha256: string | null;
  afterSha256: string | null;
  beforeSize: number | null;
  afterSize: number | null;
};

export type StagingDiff = {
  stagingId: string;
  workspaceRoot: string;
  entries: StagingDiffEntry[];
  diffHash: string;
};

export type WorkspaceApply = {
  id: string;
  stagingId: string;
  approvalId: string;
  workspaceRoot: string;
  entries: StagingDiffEntry[];
  status: "applied" | "rolled_back";
  createdAt: number;
  rolledBackAt: number | null;
};

type StagingRow = {
  id: string;
  workspace_root: string;
  baseline_manifest_json: string;
  status: StagingStatus;
  created_at: number;
  updated_at: number;
  applied_at: number | null;
};

type ApplyRow = {
  id: string;
  staging_id: string;
  approval_id: string;
  workspace_root: string;
  entries_json: string;
  status: "applied" | "rolled_back";
  created_at: number;
  rolled_back_at: number | null;
};

type ApprovalBindings = {
  args: { stagingId: string; workspaceRoot: string; diffHash: string };
  payload: string;
  scope: { stagingId: string; workspaceRoot: string };
};

const TOOL_ID = "workspace.apply_staging";
const TOOL_VERSION = "0.1.0";

function dataDirOf(db: AppDatabase): string {
  const name = db.name;
  if (typeof name !== "string" || name.length === 0) {
    throw new StagingError("STAGING_STORAGE_UNAVAILABLE", "Не удалось определить каталог данных приложения.");
  }
  return path.dirname(path.resolve(name));
}

function stagingRootOf(db: AppDatabase): string {
  const root = path.join(dataDirOf(db), "staging");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new StagingError("STAGING_STORAGE_INVALID", "Каталог staging повреждён или является ссылкой.");
  }
  return root;
}

function appliesRootOf(db: AppDatabase): string {
  const root = path.join(dataDirOf(db), "applies");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new StagingError("STAGING_STORAGE_INVALID", "Каталог применений повреждён или является ссылкой.");
  }
  return root;
}

function treeDirOf(db: AppDatabase, stagingId: string): string {
  return path.join(stagingRootOf(db), stagingId, "tree");
}

function backupDirOf(db: AppDatabase, applyId: string): string {
  return path.join(appliesRootOf(db), applyId, "backup");
}

/** Проверяет относительный POSIX-путь и возвращает канонический вид. */
export function validateStagingPath(input: unknown): string {
  if (typeof input !== "string") throw new StagingError("STAGING_PATH_INVALID", "Путь должен быть строкой.");
  if (input.length === 0 || input.length > MAX_PATH_CHARS) {
    throw new StagingError("STAGING_PATH_INVALID", "Путь пустой или слишком длинный.");
  }
  if (input.includes("\\") || input.includes("\0") || input.startsWith("/") || input.endsWith("/")) {
    throw new StagingError("STAGING_PATH_INVALID", "Допустим только относительный путь без обратных слэшей.");
  }
  const segments = input.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new StagingError("STAGING_PATH_INVALID", "Путь не должен содержать пустые сегменты, '.' или '..'.");
  }
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment.length > 120 ||
      segment.includes(":") ||
      segment.endsWith(".") ||
      segment.endsWith(" ") ||
      WINDOWS_RESERVED.test(segment)
    ) {
      throw new StagingError("STAGING_PATH_INVALID", "Путь содержит недопустимый для Windows сегмент.");
    }
  }
  return segments.join("/");
}

function isExcludedFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (EXCLUDED_FILE_NAMES.has(lower)) return true;
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  return EXCLUDED_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isExcludedPath(relPath: string): boolean {
  const segments = relPath.split("/");
  if (segments.slice(0, -1).some((segment) => EXCLUDED_DIR_NAMES.has(segment.toLowerCase()))) return true;
  return isExcludedFile(segments[segments.length - 1] ?? "");
}

function assertStagingPathAllowed(input: unknown): string {
  const rel = validateStagingPath(input);
  if (isExcludedPath(rel)) {
    throw new StagingError("STAGING_PATH_EXCLUDED", "Служебные, секретные и бинарные файлы БД не участвуют в staging.");
  }
  return rel;
}

function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readRegularFile(file: string): Buffer {
  let fd: number | null = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(file, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new StagingError("STAGING_UNSAFE_ENTRY", "Допустимы только обычные файлы.");
    return fs.readFileSync(fd);
  } catch (error) {
    if (error instanceof StagingError) throw error;
    throw new StagingError("STAGING_FILE_READ_FAILED", "Не удалось прочитать обычный файл.");
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function lstatOptional(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new StagingError("STAGING_FILE_STAT_FAILED", "Не удалось проверить файл.");
  }
}

function realWorkspaceRoot(input: unknown): string {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new StagingError("STAGING_INPUT_INVALID", "Не указана рабочая область.");
  }
  let root: string;
  try {
    root = fs.realpathSync.native(path.resolve(input));
  } catch {
    throw new StagingError("STAGING_INPUT_INVALID", "Рабочая область не найдена.");
  }
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new StagingError("STAGING_INPUT_INVALID", "Рабочая область должна быть каталогом.");
  }
  if (root === path.parse(root).root) {
    throw new StagingError("STAGING_INPUT_INVALID", "Корень диска нельзя использовать как рабочую область staging.");
  }
  return root;
}

function assertNotInsideAppData(db: AppDatabase, workspaceRoot: string): void {
  const dataDir = dataDirOf(db);
  const rel = path.relative(dataDir, workspaceRoot);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    throw new StagingError("STAGING_INPUT_INVALID", "Рабочая область не может находиться внутри каталога данных приложения.");
  }
}

function copyWorkspaceToTree(
  workspaceRoot: string,
  treeDir: string,
): StagingManifestEntry[] {
  const entries: StagingManifestEntry[] = [];
  let totalBytes = 0;
  const walk = (absDir: string, relDir: string): void => {
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      throw new StagingError("STAGING_SOURCE_UNREADABLE", "Не удалось прочитать каталог рабочей области.");
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      const abs = path.join(absDir, child.name);
      const rel = relDir === "" ? child.name : `${relDir}/${child.name}`;
      const stat = lstatOptional(abs);
      if (!stat) throw new StagingError("STAGING_SOURCE_CHANGED", "Рабочая область изменилась во время снимка.");
      if (stat.isSymbolicLink()) {
        throw new StagingError("STAGING_UNSAFE_ENTRY", "Символические ссылки запрещены в рабочей области staging.");
      }
      if (stat.isDirectory()) {
        if (EXCLUDED_DIR_NAMES.has(child.name.toLowerCase())) continue;
        walk(abs, rel);
        continue;
      }
      if (!stat.isFile()) {
        throw new StagingError("STAGING_UNSAFE_ENTRY", "Специальные файлы запрещены в рабочей области staging.");
      }
      if (isExcludedFile(child.name)) continue;
      const normalized = assertStagingPathAllowed(rel);
      if (stat.size > STAGING_LIMITS.maxFileBytes) {
        throw new StagingError("STAGING_LIMIT_EXCEEDED", "Файл превышает лимит staging.");
      }
      totalBytes += stat.size;
      if (entries.length + 1 > STAGING_LIMITS.maxFiles || totalBytes > STAGING_LIMITS.maxTotalBytes) {
        throw new StagingError("STAGING_LIMIT_EXCEEDED", "Рабочая область превышает лимиты staging.");
      }
      const bytes = readRegularFile(abs);
      if (bytes.byteLength !== stat.size) {
        throw new StagingError("STAGING_SOURCE_CHANGED", "Файл изменился во время снимка.");
      }
      const target = path.join(treeDir, ...normalized.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
      entries.push({ path: normalized, size: bytes.byteLength, sha256: hashBytes(bytes) });
    }
  };
  walk(workspaceRoot, "");
  return entries;
}

/** Сканирует staging-дерево, отвергая ссылки, спецфайлы и выход за лимиты. */
function scanTree(treeDir: string): Map<string, StagingManifestEntry> {
  const result = new Map<string, StagingManifestEntry>();
  let totalBytes = 0;
  const walk = (absDir: string, relDir: string): void => {
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      throw new StagingError("STAGING_STORAGE_INVALID", "Не удалось прочитать staging-дерево.");
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      const abs = path.join(absDir, child.name);
      const rel = relDir === "" ? child.name : `${relDir}/${child.name}`;
      const stat = lstatOptional(abs);
      if (!stat) continue;
      if (stat.isSymbolicLink()) {
        throw new StagingError("STAGING_UNSAFE_ENTRY", "В staging обнаружена символическая ссылка.");
      }
      if (stat.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!stat.isFile()) {
        throw new StagingError("STAGING_UNSAFE_ENTRY", "В staging обнаружен специальный файл.");
      }
      const normalized = assertStagingPathAllowed(rel);
      if (stat.size > STAGING_LIMITS.maxFileBytes) {
        throw new StagingError("STAGING_LIMIT_EXCEEDED", "Файл staging превышает лимит.");
      }
      totalBytes += stat.size;
      if (result.size + 1 > STAGING_LIMITS.maxFiles || totalBytes > STAGING_LIMITS.maxTotalBytes) {
        throw new StagingError("STAGING_LIMIT_EXCEEDED", "Staging-дерево превышает лимиты.");
      }
      const bytes = readRegularFile(abs);
      result.set(normalized, { path: normalized, size: bytes.byteLength, sha256: hashBytes(bytes) });
    }
  };
  walk(treeDir, "");
  return result;
}

function ensureSafeParentDirs(root: string, relPath: string): string {
  const segments = relPath.split("/");
  let current = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]);
    const stat = lstatOptional(current);
    if (!stat) {
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch {
        throw new StagingError("STAGING_PATH_INVALID", "Не удалось создать каталог для файла.");
      }
      const created = lstatOptional(current);
      if (!created || created.isSymbolicLink() || !created.isDirectory()) {
        throw new StagingError("STAGING_PATH_INVALID", "Каталог для файла не прошёл проверку.");
      }
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new StagingError("STAGING_PATH_INVALID", "Родительский путь является ссылкой или не каталогом.");
    }
  }
  return path.join(root, ...segments);
}

function resolveExistingParentsOnly(root: string, relPath: string): { target: string; exists: boolean } {
  const segments = relPath.split("/");
  let current = root;
  for (let index = 0; index < segments.length - 1; index += 1) {
    current = path.join(current, segments[index]);
    const stat = lstatOptional(current);
    if (!stat) return { target: path.join(root, ...segments), exists: false };
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new StagingError("STAGING_PATH_INVALID", "Родительский путь является ссылкой или не каталогом.");
    }
  }
  const target = path.join(root, ...segments);
  const stat = lstatOptional(target);
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new StagingError("STAGING_UNSAFE_ENTRY", "Целевой путь не является обычным файлом.");
  }
  return { target, exists: stat !== null };
}

function atomicWriteFile(target: string, bytes: Uint8Array): void {
  const temp = path.join(path.dirname(target), `.local-ai-tmp-${randomBytes(8).toString("hex")}`);
  try {
    fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, target);
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Временный файл не содержит секретов и будет удалён ОС.
    }
    throw new StagingError("STAGING_WRITE_FAILED", "Не удалось атомарно записать файл.");
  }
}

function parseManifest(json: string): StagingManifestEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new StagingError("STAGING_INTEGRITY_FAILED", "Манифест staging повреждён.");
  }
  if (!Array.isArray(parsed)) throw new StagingError("STAGING_INTEGRITY_FAILED", "Манифест staging повреждён.");
  return parsed as StagingManifestEntry[];
}

function rowToSession(row: StagingRow): StagingSession {
  return {
    id: row.id,
    workspaceRoot: row.workspace_root,
    status: row.status,
    baseline: parseManifest(row.baseline_manifest_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    appliedAt: row.applied_at,
  };
}

function rowToApply(row: ApplyRow): WorkspaceApply {
  let entries: StagingDiffEntry[];
  try {
    const parsed = JSON.parse(row.entries_json) as unknown;
    if (!Array.isArray(parsed)) throw new Error("not array");
    entries = parsed as StagingDiffEntry[];
  } catch {
    throw new StagingError("STAGING_INTEGRITY_FAILED", "Манифест применения повреждён.");
  }
  return {
    id: row.id,
    stagingId: row.staging_id,
    approvalId: row.approval_id,
    workspaceRoot: row.workspace_root,
    entries,
    status: row.status,
    createdAt: row.created_at,
    rolledBackAt: row.rolled_back_at,
  };
}

function loadSessionRow(db: AppDatabase, stagingId: string): StagingRow {
  if (typeof stagingId !== "string" || stagingId.length === 0 || stagingId.length > 120) {
    throw new StagingError("STAGING_NOT_FOUND", "Сессия staging не найдена.");
  }
  const row = db.prepare("SELECT * FROM workspace_staging_sessions WHERE id = ?").get(stagingId) as
    | StagingRow
    | undefined;
  if (!row) throw new StagingError("STAGING_NOT_FOUND", "Сессия staging не найдена.");
  return row;
}

export function getStagingSession(db: AppDatabase, stagingId: string): StagingSession | null {
  if (typeof stagingId !== "string" || stagingId.length === 0 || stagingId.length > 120) return null;
  const row = db.prepare("SELECT * FROM workspace_staging_sessions WHERE id = ?").get(stagingId) as
    | StagingRow
    | undefined;
  return row ? rowToSession(row) : null;
}

/** Новые сессии первыми; используется только HTTP-слоем для обзора. */
export function listStagingSessions(db: AppDatabase, limit = 50): StagingSession[] {
  const bounded = Number.isInteger(limit) && limit >= 1 && limit <= 200 ? limit : 50;
  const rows = db
    .prepare("SELECT * FROM workspace_staging_sessions ORDER BY created_at DESC, id DESC LIMIT ?")
    .all(bounded) as StagingRow[];
  return rows.map(rowToSession);
}

/**
 * Возвращает реальный путь дерева открытой staging-сессии для независимой
 * проверки. helper используется только доверенными серверными handler'ами и
 * отвергает закрытые сессии, ссылки и пути вне каталога staging.
 */
export function getStagingTreeDirForVerification(db: AppDatabase, stagingId: string): string | null {
  if (typeof stagingId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(stagingId)) return null;
  const session = getStagingSession(db, stagingId);
  if (!session || session.status !== "open") return null;
  const root = stagingRootOf(db);
  const treeDir = path.join(root, stagingId, "tree");
  try {
    const stat = fs.lstatSync(treeDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const realRoot = fs.realpathSync.native(root);
    const realTree = fs.realpathSync.native(treeDir);
    const relative = path.relative(realRoot, realTree);
    const expected = path.join(stagingId, "tree");
    const same = process.platform === "win32" ? relative.toLowerCase() === expected.toLowerCase() : relative === expected;
    return same ? realTree : null;
  } catch {
    return null;
  }
}

/** Создаёт снимок рабочей области в отдельном каталоге данных приложения. */
export function createStagingSession(
  db: AppDatabase,
  input: { workspaceRoot: string; now?: number },
): StagingSession {
  const workspaceRoot = realWorkspaceRoot(input?.workspaceRoot);
  assertNotInsideAppData(db, workspaceRoot);
  const stagingId = randomUUID();
  const sessionDir = path.join(stagingRootOf(db), stagingId);
  const treeDir = path.join(sessionDir, "tree");
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(treeDir, { mode: 0o700 });
    const baseline = copyWorkspaceToTree(workspaceRoot, treeDir);
    const now = input?.now ?? Date.now();
    db.prepare(
      `INSERT INTO workspace_staging_sessions
        (id, workspace_root, baseline_manifest_json, status, created_at, updated_at)
       VALUES (?, ?, ?, 'open', ?, ?)`,
    ).run(stagingId, workspaceRoot, JSON.stringify(baseline), now, now);
    writeAudit(db, {
      actor: "system:staging",
      action: "workspace.staging_created",
      target: stagingId,
      result: "success",
      at: now,
      details: { files: baseline.length },
    });
    return getStagingSession(db, stagingId) as StagingSession;
  } catch (error) {
    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch {
      // Каталог staging мог не успеть создаться.
    }
    throw error;
  }
}

/** Записывает файл только в staging-копию; рабочая область не меняется. */
export function writeStagingFile(
  db: AppDatabase,
  input: { stagingId: string; path: string; content: string; now?: number },
): { path: string; size: number; sha256: string } {
  return withWorkspaceMutationLock(db, () => {
  const row = loadSessionRow(db, input?.stagingId);
  if (row.status !== "open") throw new StagingError("STAGING_NOT_OPEN", "Сессия staging уже закрыта.");
  const rel = assertStagingPathAllowed(input?.path);
  if (typeof input?.content !== "string") {
    throw new StagingError("STAGING_INPUT_INVALID", "Содержимое файла должно быть строкой.");
  }
  const bytes = Buffer.from(input.content, "utf8");
  if (bytes.byteLength > STAGING_LIMITS.maxWriteBytes) {
    throw new StagingError("STAGING_FILE_TOO_LARGE", "Записываемый файл превышает лимит.");
  }
  const treeDir = treeDirOf(db, row.id);
  const before = scanTree(treeDir);
  const existing = before.get(rel);
  const totalBytes = [...before.values()].reduce((sum, entry) => sum + entry.size, 0) - (existing?.size ?? 0) + bytes.byteLength;
  const fileCount = before.size + (existing ? 0 : 1);
  if (fileCount > STAGING_LIMITS.maxFiles || totalBytes > STAGING_LIMITS.maxTotalBytes) {
    throw new StagingError("STAGING_LIMIT_EXCEEDED", "Staging превышает лимиты файлов или размера.");
  }
  const target = ensureSafeParentDirs(treeDir, rel);
  atomicWriteFile(target, bytes);
  const now = input?.now ?? Date.now();
  db.prepare("UPDATE workspace_staging_sessions SET updated_at = ? WHERE id = ?").run(now, row.id);
  const sha256 = hashBytes(bytes);
  writeAudit(db, {
    actor: "system:staging",
    action: "workspace.staging_file_written",
    target: row.id,
    result: "success",
    at: now,
    details: { path: rel, size: bytes.byteLength },
  });
  return { path: rel, size: bytes.byteLength, sha256 };
  });
}

export function readStagingFile(
  db: AppDatabase,
  input: { stagingId: string; path: string },
): Buffer | null {
  const row = loadSessionRow(db, input?.stagingId);
  const rel = assertStagingPathAllowed(input?.path);
  const treeDir = treeDirOf(db, row.id);
  const { target, exists } = resolveExistingParentsOnly(treeDir, rel);
  return exists ? readRegularFile(target) : null;
}

/** Удаляет файл из staging-копии. */
export function deleteStagingFile(
  db: AppDatabase,
  input: { stagingId: string; path: string; now?: number },
): { path: string; deleted: boolean } {
  return withWorkspaceMutationLock(db, () => {
  const row = loadSessionRow(db, input?.stagingId);
  if (row.status !== "open") throw new StagingError("STAGING_NOT_OPEN", "Сессия staging уже закрыта.");
  const rel = assertStagingPathAllowed(input?.path);
  const treeDir = treeDirOf(db, row.id);
  const { target, exists } = resolveExistingParentsOnly(treeDir, rel);
  if (!exists) return { path: rel, deleted: false };
  try {
    fs.unlinkSync(target);
  } catch {
    throw new StagingError("STAGING_WRITE_FAILED", "Не удалось удалить файл из staging.");
  }
  const now = input?.now ?? Date.now();
  db.prepare("UPDATE workspace_staging_sessions SET updated_at = ? WHERE id = ?").run(now, row.id);
  writeAudit(db, {
    actor: "system:staging",
    action: "workspace.staging_file_deleted",
    target: row.id,
    result: "success",
    at: now,
    details: { path: rel },
  });
  return { path: rel, deleted: true };
  });
}

export function computeStagingDiff(db: AppDatabase, stagingId: string): StagingDiff {
  const session = getStagingSession(db, stagingId);
  if (!session) throw new StagingError("STAGING_NOT_FOUND", "Сессия staging не найдена.");
  if (session.status !== "open") throw new StagingError("STAGING_NOT_OPEN", "Дифферировать можно только открытую сессию staging.");
  const baseline = new Map(session.baseline.map((entry) => [entry.path, entry]));
  const staged = scanTree(treeDirOf(db, session.id));
  const paths = [...new Set([...baseline.keys(), ...staged.keys()])].sort();
  const entries: StagingDiffEntry[] = [];
  for (const rel of paths) {
    const before = baseline.get(rel);
    const after = staged.get(rel);
    if (before && after && before.sha256 === after.sha256 && before.size === after.size) continue;
    if (!before && after) {
      entries.push({ path: rel, change: "added", beforeSha256: null, afterSha256: after.sha256, beforeSize: null, afterSize: after.size });
    } else if (before && !after) {
      entries.push({ path: rel, change: "deleted", beforeSha256: before.sha256, afterSha256: null, beforeSize: before.size, afterSize: null });
    } else if (before && after) {
      entries.push({ path: rel, change: "modified", beforeSha256: before.sha256, afterSha256: after.sha256, beforeSize: before.size, afterSize: after.size });
    }
  }
  const diffHash = `sha256:${sha256Hex(canonicalJson({ stagingId: session.id, workspaceRoot: session.workspaceRoot, entries }))}`;
  return { stagingId: session.id, workspaceRoot: session.workspaceRoot, entries, diffHash };
}

/** Помечает сессию discarded и удаляет её staging-копию; рабочая область не затрагивается. */
export function discardStagingSession(db: AppDatabase, stagingId: string, now = Date.now()): StagingSession {
  return withWorkspaceMutationLock(db, () => {
  const row = loadSessionRow(db, stagingId);
  if (row.status === "applied") {
    throw new StagingError("STAGING_NOT_OPEN", "Применённую сессию нельзя удалить без отката.");
  }
  const sessionDir = path.join(stagingRootOf(db), row.id);
  try {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  } catch {
    throw new StagingError("STAGING_DISCARD_FAILED", "Не удалось удалить staging-копию.");
  }
  if (row.status === "open") {
    db.prepare("UPDATE workspace_staging_sessions SET status = 'discarded', updated_at = ? WHERE id = ?").run(now, row.id);
    writeAudit(db, { actor: "system:staging", action: "workspace.staging_discarded", target: row.id, result: "success", at: now });
  }
  return getStagingSession(db, row.id) as StagingSession;
  });
}

function approvalBindings(diff: StagingDiff): ApprovalBindings {
  return {
    args: { stagingId: diff.stagingId, workspaceRoot: diff.workspaceRoot, diffHash: diff.diffHash },
    payload: canonicalJson({
      stagingId: diff.stagingId,
      workspaceRoot: diff.workspaceRoot,
      diffHash: diff.diffHash,
      entries: diff.entries,
    }),
    scope: { stagingId: diff.stagingId, workspaceRoot: diff.workspaceRoot },
  };
}

function assertApplicableDiff(diff: StagingDiff): void {
  if (diff.entries.length === 0) throw new StagingError("STAGING_NO_CHANGES", "В staging нет изменений для применения.");
  if (diff.entries.length > STAGING_LIMITS.maxDiffEntries) {
    throw new StagingError("STAGING_DIFF_TOO_LARGE", "Слишком много изменённых файлов для одного применения.");
  }
}

/** Создаёт pending approval на точный diff. Меняет только таблицу approvals. */
export function requestStagingApplyApproval(
  db: AppDatabase,
  input: {
    stagingId: string;
    sessionId: string;
    runId: string;
    toolCallId?: string;
    toolId?: string;
    toolVersion?: string;
    ttlMs?: number;
    now?: number;
  },
): ApprovalRecord {
  const diff = computeStagingDiff(db, input?.stagingId);
  assertApplicableDiff(diff);
  const bindings = approvalBindings(diff);
  return requestApproval(db, {
    runId: input.runId,
    sessionId: input.sessionId,
    toolCallId: input.toolCallId ?? `staging-apply-${diff.stagingId}`,
    toolId: input.toolId ?? TOOL_ID,
    toolVersion: input.toolVersion ?? TOOL_VERSION,
    action: "file.apply_patch",
    args: bindings.args,
    payload: bindings.payload,
    scope: bindings.scope,
    consequences: [
      `К рабочей области ${diff.workspaceRoot} будут применены изменения из staging ${diff.stagingId}.`,
      "Перед изменением создаётся резервная копия; откат возможен, пока рабочая область не изменилась после применения.",
    ],
    affected: diff.entries.map((entry) => entry.path),
    ttlMs: input.ttlMs,
    now: input.now,
  });
}

function currentTargetState(root: string, relPath: string): { target: string; exists: boolean; sha256: string | null } {
  const { target, exists } = resolveExistingParentsOnly(root, relPath);
  if (!exists) return { target, exists: false, sha256: null };
  return { target, exists: true, sha256: hashBytes(readRegularFile(target)) };
}

function assertWorkspaceMatchesBaseline(workspaceRoot: string, entries: StagingDiffEntry[]): void {
  for (const entry of entries) {
    const actual = currentTargetState(workspaceRoot, entry.path);
    if (entry.change === "added") {
      if (actual.exists) throw new StagingError("WORKSPACE_CONFLICT", "Рабочая область уже содержит создаваемый файл.");
    } else if (!actual.exists || actual.sha256 !== entry.beforeSha256) {
      throw new StagingError("WORKSPACE_CONFLICT", "Рабочая область изменилась с момента снимка staging.");
    }
  }
}

function isSqliteBusy(error: unknown): boolean {
  const code =
    error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  return code.startsWith("SQLITE_BUSY") || (error instanceof Error && /database is locked/i.test(error.message));
}

const WORKSPACE_LOCK_BUSY_MESSAGE =
  "Staging или рабочая область заняты другой операцией изменения. Повторите операцию позже.";

/**
 * Сериализует изменения staging, apply и rollback между соединениями и
 * процессами: SQLite выдаёт блокировку записи на BEGIN IMMEDIATE и снимает
 * её при COMMIT, ROLLBACK или завершении процесса. Если операция уже
 * вызвана внутри транзакции вызывающего кода, новая блокировка не
 * начинается: вложенный BEGIN в SQLite невозможен, а владелец внешней
 * транзакции уже управляет её границами и блокировкой.
 *
 * При ошибке внутри операции транзакция всё равно фиксируется: расход
 * одноразового approval и запись аудита о неудаче должны сохраниться,
 * даже если применение файлов не удалось. Исключение пробрасывается
 * вызывающему коду после фиксации.
 */
function withWorkspaceMutationLock<T>(db: AppDatabase, operation: () => T): T {
  if (db.inTransaction) return operation();

  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    if (isSqliteBusy(error)) throw new StagingError("WORKSPACE_LOCK_BUSY", WORKSPACE_LOCK_BUSY_MESSAGE);
    throw error;
  }

  let result: T | undefined;
  let failure: unknown;
  let hasFailure = false;
  try {
    result = operation();
  } catch (error) {
    failure = error;
    hasFailure = true;
  }

  try {
    db.exec("COMMIT");
  } catch (commitError) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Если SQLite уже откатил транзакцию, повторный ROLLBACK не нужен.
    }
    if (hasFailure) throw failure;
    if (isSqliteBusy(commitError)) throw new StagingError("WORKSPACE_LOCK_BUSY", WORKSPACE_LOCK_BUSY_MESSAGE);
    throw new StagingError("WORKSPACE_APPLY_FAILED", "Не удалось зафиксировать состояние применения staging.");
  }

  if (hasFailure) throw failure;
  return result as T;
}

function cleanupEmptyParents(startDir: string, root: string): void {
  let current = startDir;
  while (current !== root) {
    const rel = path.relative(root, current);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return;
    try {
      if (fs.readdirSync(current).length !== 0) return;
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

function restoreAppliedEntries(
  entries: StagingDiffEntry[],
  workspaceRoot: string,
  backupDir: string,
): void {
  for (const entry of [...entries].reverse()) {
    const target = path.join(workspaceRoot, ...entry.path.split("/"));
    if (entry.change === "added") {
      const stat = lstatOptional(target);
      if (stat && stat.isFile() && !stat.isSymbolicLink()) {
        fs.unlinkSync(target);
        cleanupEmptyParents(path.dirname(target), workspaceRoot);
      }
      continue;
    }
    const backup = path.join(backupDir, ...entry.path.split("/"));
    if (!fs.existsSync(backup)) {
      throw new StagingError("WORKSPACE_ROLLBACK_FAILED", "Отсутствует резервная копия изменённого файла.");
    }
    ensureSafeParentDirs(workspaceRoot, entry.path);
    atomicWriteFile(target, readRegularFile(backup));
  }
}

function applyDiffEntries(
  diff: StagingDiff,
  treeDir: string,
  backupDir: string,
): void {
  const applied: StagingDiffEntry[] = [];
  try {
    for (const entry of diff.entries) {
      const actual = currentTargetState(diff.workspaceRoot, entry.path);
      if (entry.change === "added") {
        if (actual.exists) throw new StagingError("WORKSPACE_CONFLICT", "Файл уже существует перед применением.");
      } else if (!actual.exists || actual.sha256 !== entry.beforeSha256) {
        throw new StagingError("WORKSPACE_CONFLICT", "Файл изменился перед применением.");
      }
      if (entry.change !== "added") {
        const backup = path.join(backupDir, ...entry.path.split("/"));
        fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
        fs.copyFileSync(actual.target, backup, fs.constants.COPYFILE_EXCL);
      }
      if (entry.change === "deleted") {
        fs.unlinkSync(actual.target);
        applied.push(entry);
        continue;
      }
      const staged = path.join(treeDir, ...entry.path.split("/"));
      const bytes = readRegularFile(staged);
      if (hashBytes(bytes) !== entry.afterSha256) {
        throw new StagingError("STAGING_INTEGRITY_FAILED", "Содержимое staging не совпадает с diff.");
      }
      ensureSafeParentDirs(diff.workspaceRoot, entry.path);
      atomicWriteFile(actual.target, bytes);
      applied.push(entry);
    }
  } catch (error) {
    try {
      restoreAppliedEntries(applied, diff.workspaceRoot, backupDir);
    } catch {
      // Исходная ошибка важнее; backup остаётся на диске для ручного восстановления.
      throw new StagingError(
        "WORKSPACE_APPLY_FAILED",
        error instanceof StagingError ? `${error.code}:${error.message}` : "Не удалось применить изменения и восстановить копию.",
      );
    }
    throw error instanceof StagingError ? error : new StagingError("WORKSPACE_APPLY_FAILED", "Не удалось применить изменения.");
  }
}

/**
 * Применяет staging к рабочей области ровно при наличии действующего
 * одноразового approval, привязанного к тому же diff и workspace.
 */
export function applyStagingWithApproval(
  db: AppDatabase,
  input: {
    stagingId: string;
    approvalId: string;
    sessionId: string;
    runId: string;
    toolCallId?: string;
    toolId?: string;
    toolVersion?: string;
    now?: number;
  },
): WorkspaceApply {
  return withWorkspaceMutationLock(db, () => {
  const row = loadSessionRow(db, input?.stagingId);
  if (row.status !== "open") throw new StagingError("STAGING_NOT_OPEN", "Сессия staging уже закрыта.");
  const diff = computeStagingDiff(db, row.id);
  assertApplicableDiff(diff);
  assertWorkspaceMatchesBaseline(diff.workspaceRoot, diff.entries);
  const bindings = approvalBindings(diff);
  consumeApproval(db, {
    approvalId: input.approvalId,
    sessionId: input.sessionId,
    runId: input.runId,
    toolCallId: input.toolCallId ?? `staging-apply-${diff.stagingId}`,
    toolId: input.toolId ?? TOOL_ID,
    toolVersion: input.toolVersion ?? TOOL_VERSION,
    action: "file.apply_patch",
    args: bindings.args,
    payload: bindings.payload,
    scope: bindings.scope,
    now: input.now,
  });

  const now = input?.now ?? Date.now();
  const applyId = randomUUID();
  const applyDir = path.join(appliesRootOf(db), applyId);
  const backupDir = path.join(applyDir, "backup");
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const treeDir = treeDirOf(db, row.id);
  try {
    applyDiffEntries(diff, treeDir, backupDir);
    const insertApply = db.transaction(() => {
      db.prepare(
        `INSERT INTO workspace_applies
          (id, staging_id, approval_id, workspace_root, entries_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'applied', ?)`,
      ).run(applyId, row.id, input.approvalId, diff.workspaceRoot, JSON.stringify(diff.entries), now);
      db.prepare(
        "UPDATE workspace_staging_sessions SET status = 'applied', applied_at = ?, updated_at = ? WHERE id = ? AND status = 'open'",
      ).run(now, now, row.id);
      writeAudit(db, {
        actor: "system:staging",
        action: "workspace.apply_completed",
        target: row.id,
        result: "success",
        at: now,
        details: { applyId, approvalId: input.approvalId, files: diff.entries.length },
      });
    });
    insertApply();
  } catch (error) {
    try {
      restoreAppliedEntries(diff.entries, diff.workspaceRoot, backupDir);
    } catch {
      // Резервная копия остаётся для ручного восстановления.
    }
    try {
      fs.rmSync(applyDir, { recursive: true, force: true });
    } catch {
      // Каталог применения будет удалён ОС.
    }
    writeAudit(db, {
      actor: "system:staging",
      action: "workspace.apply_failed",
      target: row.id,
      result: "failure",
      at: now,
      details: { error: error instanceof StagingError ? error.code : "WORKSPACE_APPLY_FAILED" },
    });
    if (error instanceof StagingError) throw error;
    throw new StagingError("WORKSPACE_APPLY_FAILED", "Не удалось применить изменения.");
  }
  return getWorkspaceApply(db, applyId) as WorkspaceApply;
  });
}

export function getWorkspaceApply(db: AppDatabase, applyId: string): WorkspaceApply | null {
  if (typeof applyId !== "string" || applyId.length === 0 || applyId.length > 120) return null;
  const row = db.prepare("SELECT * FROM workspace_applies WHERE id = ?").get(applyId) as ApplyRow | undefined;
  return row ? rowToApply(row) : null;
}

/** Применения staging-сессии, новые первыми; только для доверенного HTTP-слоя. */
export function listWorkspaceApplies(db: AppDatabase, stagingId: string, limit = 20): WorkspaceApply[] {
  if (typeof stagingId !== "string" || stagingId.length === 0 || stagingId.length > 120) return [];
  const bounded = Number.isInteger(limit) && limit >= 1 && limit <= 100 ? limit : 20;
  const rows = db
    .prepare("SELECT * FROM workspace_applies WHERE staging_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
    .all(stagingId, bounded) as ApplyRow[];
  return rows.map(rowToApply);
}

/**
 * Откатывает применённые изменения, только если рабочая область всё ещё
 * совпадает с после-применённым состоянием. Резервная копия остаётся до
 * успешного отката; при откате изменяются только затронутые файлы.
 */
export function rollbackWorkspaceApply(
  db: AppDatabase,
  input: { applyId: string; sessionId?: string; now?: number },
): WorkspaceApply {
  return withWorkspaceMutationLock(db, () => {
  if (typeof input?.applyId !== "string" || input.applyId.length === 0 || input.applyId.length > 120) {
    throw new StagingError("STAGING_NOT_FOUND", "Применение staging не найдено.");
  }
  const row = db.prepare("SELECT * FROM workspace_applies WHERE id = ?").get(input.applyId) as ApplyRow | undefined;
  if (!row) throw new StagingError("STAGING_NOT_FOUND", "Применение staging не найдено.");
  if (input.sessionId) {
    const approvalRow = db.prepare("SELECT session_id FROM approvals WHERE id = ?").get(row.approval_id) as
      | { session_id: string }
      | undefined;
    if (!approvalRow || approvalRow.session_id !== input.sessionId) {
      throw new StagingError("STAGING_SESSION_MISMATCH", "Откат доступен только сессии, создавшей согласование.");
    }
  }
  if (row.status === "rolled_back") return rowToApply(row);
  const apply = rowToApply(row);
  for (const entry of apply.entries) {
    const actual = currentTargetState(row.workspace_root, entry.path);
    if (entry.change === "added") {
      if (!actual.exists || actual.sha256 !== entry.afterSha256) {
        throw new StagingError("WORKSPACE_ROLLBACK_CONFLICT", "Созданный файл был изменён после применения.");
      }
    } else if (entry.change === "deleted") {
      if (actual.exists) {
        throw new StagingError("WORKSPACE_ROLLBACK_CONFLICT", "Удалённый файл был создан заново после применения.");
      }
    } else if (!actual.exists || actual.sha256 !== entry.afterSha256) {
      throw new StagingError("WORKSPACE_ROLLBACK_CONFLICT", "Рабочая область изменилась после применения.");
    }
  }
  const backupDir = backupDirOf(db, row.id);
  try {
    restoreAppliedEntries(apply.entries, row.workspace_root, backupDir);
  } catch (error) {
    throw new StagingError(
      "WORKSPACE_ROLLBACK_FAILED",
      error instanceof StagingError ? `Откат не завершён: ${error.code}` : "Откат не завершён.",
    );
  }
  const now = input.now ?? Date.now();
  const markRolledBack = db.transaction(() => {
    db.prepare("UPDATE workspace_applies SET status = 'rolled_back', rolled_back_at = ? WHERE id = ? AND status = 'applied'").run(now, row.id);
    db.prepare("UPDATE workspace_staging_sessions SET status = 'open', applied_at = NULL, updated_at = ? WHERE id = ?").run(now, row.staging_id);
    writeAudit(db, {
      actor: "system:staging",
      action: "workspace.apply_rolled_back",
      target: row.staging_id,
      result: "success",
      at: now,
      details: { applyId: row.id, files: apply.entries.length },
    });
  });
  markRolledBack();
  return getWorkspaceApply(db, row.id) as WorkspaceApply;
  });
}
