import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  APPLY_RETENTION_KEEP_DEFAULT,
  APPLY_RETENTION_MIN_AGE_MS_DEFAULT,
  ApplyRetentionError,
  applyBackupsDir,
  pruneApplyBackups,
} from "../lib/workspace/apply-retention";

const NOW = 1_800_000_000_000;

function setup(t: test.TestContext): { dataDir: string; db: AppDatabase; stagingId: string } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-apply-retention-"));
  const db = openAppDatabase(dataDir);
  t.after(() => {
    try {
      db.close();
    } catch {
      // Соединение уже может быть закрыто.
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Временный каталог может остаться на Windows при ещё открытом файле.
    }
  });
  const stagingId = randomUUID();
  db.prepare(
    `INSERT INTO workspace_staging_sessions
       (id, workspace_root, baseline_manifest_json, status, created_at, updated_at, applied_at)
     VALUES (?, ?, '[]', 'applied', ?, ?, ?)`,
  ).run(stagingId, path.join(dataDir, "workspace"), NOW - 1_000_000, NOW - 1_000_000, NOW - 1_000_000);
  return { dataDir, db, stagingId };
}

function writeBackup(root: string, applyId: string): { applyDir: string; backupDir: string; backupFile: string } {
  const applyDir = path.join(root, applyId);
  const backupDir = path.join(applyDir, "backup");
  const backupFile = path.join(backupDir, "notes", "a.txt");
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  fs.writeFileSync(backupFile, "original\n");
  return { applyDir, backupDir, backupFile };
}

function insertApply(
  db: AppDatabase,
  stagingId: string,
  input: { id: string; status: "applied" | "rolled_back"; rolledBackAt: number | null; createdAt?: number },
): void {
  db.prepare(
    `INSERT INTO workspace_applies
       (id, staging_id, approval_id, workspace_root, entries_json, status, created_at, rolled_back_at)
     VALUES (?, ?, 'ap_test', 'C:/tmp/workspace', '[]', ?, ?, ?)`,
  ).run(
    input.id,
    stagingId,
    input.status,
    input.createdAt ?? input.rolledBackAt ?? NOW,
    input.rolledBackAt,
  );
}

function isApplyRetentionError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof ApplyRetentionError && error.code === code;
}

test("APPLY-RETENTION: отсутствующий каталог не создаётся и не считается ошибкой", (t) => {
  const { dataDir, db } = setup(t);
  const result = pruneApplyBackups(db, { now: NOW });
  assert.equal(result.scanned, 0);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.removed, []);
  assert.equal(result.skippedYoung, 0);
  assert.equal(result.skippedApplied, 0);
  assert.equal(result.directory, applyBackupsDir(dataDir));
  assert.equal(fs.existsSync(applyBackupsDir(dataDir)), false);
  assert.equal(APPLY_RETENTION_KEEP_DEFAULT, 20);
  assert.equal(APPLY_RETENTION_MIN_AGE_MS_DEFAULT, 60 * 60_000);
});

test("APPLY-RETENTION: dry-run показывает старые откатанные копии, реальный запуск удаляет только их", (t) => {
  const { dataDir, db, stagingId } = setup(t);
  const root = applyBackupsDir(dataDir);
  const agesMinutes = [300, 240, 180, 120, 10];
  const rolled = agesMinutes.map(() => randomUUID());
  for (let i = 0; i < rolled.length; i += 1) {
    writeBackup(root, rolled[i]);
    insertApply(db, stagingId, {
      id: rolled[i],
      status: "rolled_back",
      createdAt: NOW - agesMinutes[i] * 60_000 - 10_000,
      rolledBackAt: NOW - agesMinutes[i] * 60_000,
    });
  }
  const appliedId = randomUUID();
  writeBackup(root, appliedId);
  insertApply(db, stagingId, { id: appliedId, status: "applied", rolledBackAt: null, createdAt: NOW - 999_999_999 });

  const foreignDir = path.join(root, "foreign");
  fs.mkdirSync(foreignDir);
  fs.writeFileSync(path.join(foreignDir, "keep.txt"), "keep");
  const unknownId = randomUUID();
  writeBackup(root, unknownId);

  // 5 откатанных: keep=2 оставляет два самых свежих (120 и 10 минут).
  const dry = pruneApplyBackups(db, { keep: 2, now: NOW, dryRun: true });
  assert.equal(dry.scanned, 5);
  assert.equal(dry.skippedApplied, 1);
  assert.equal(dry.skippedYoung, 0);
  assert.deepEqual(dry.candidates, [rolled[0], rolled[1], rolled[2]]);
  assert.deepEqual(dry.removed, []);
  for (const id of rolled) assert.equal(fs.existsSync(path.join(root, id, "backup")), true);

  const real = pruneApplyBackups(db, { keep: 2, now: NOW });
  assert.equal(real.scanned, 5);
  assert.deepEqual(real.candidates, dry.candidates);
  assert.deepEqual(real.removed, dry.candidates);
  assert.deepEqual(real.warnings, []);
  for (const id of [rolled[0], rolled[1], rolled[2]]) {
    assert.equal(fs.existsSync(path.join(root, id)), false);
  }
  for (const id of [rolled[3], rolled[4]]) {
    assert.equal(fs.existsSync(path.join(root, id, "backup")), true);
  }
  // Активное применение и посторонние каталоги не затрагиваются.
  assert.equal(fs.existsSync(path.join(root, appliedId, "backup")), true);
  assert.equal(fs.existsSync(path.join(root, unknownId, "backup")), true);
  assert.equal(fs.readFileSync(path.join(foreignDir, "keep.txt"), "utf8"), "keep");
});

test("APPLY-RETENTION: копии моложе minAgeMs не удаляются даже сверх keep", (t) => {
  const { dataDir, db, stagingId } = setup(t);
  const root = applyBackupsDir(dataDir);
  const rolled = [30, 10, 5].map((minutes) => {
    const id = randomUUID();
    writeBackup(root, id);
    insertApply(db, stagingId, { id, status: "rolled_back", rolledBackAt: NOW - minutes * 60_000 });
    return id;
  });

  const guarded = pruneApplyBackups(db, { keep: 1, now: NOW, minAgeMs: 60 * 60_000 });
  assert.equal(guarded.scanned, 3);
  assert.deepEqual(guarded.candidates, []);
  assert.deepEqual(guarded.removed, []);
  assert.equal(guarded.skippedYoung, 2);
  assert.equal(fs.existsSync(path.join(root, rolled[0], "backup")), true);

  const forced = pruneApplyBackups(db, { keep: 1, now: NOW, minAgeMs: 0 });
  // Кандидаты перечисляются от старых к новым: 30 минут, затем 10 минут.
  assert.deepEqual(forced.candidates, [rolled[0], rolled[1]]);
  assert.deepEqual(forced.removed, [rolled[0], rolled[1]]);
  assert.deepEqual(fs.readdirSync(root), [rolled[2]]);
});

test("APPLY-RETENTION: посторонние файлы, неизвестные каталоги, активные применения и небезопасные id не затрагиваются", (t) => {
  const { dataDir, db, stagingId } = setup(t);
  const root = applyBackupsDir(dataDir);

  const extraId = randomUUID();
  const extra = writeBackup(root, extraId);
  fs.writeFileSync(path.join(extra.applyDir, "extra.txt"), "do not delete");
  insertApply(db, stagingId, { id: extraId, status: "rolled_back", rolledBackAt: NOW - 3 * 60 * 60_000 });

  const keptId = randomUUID();
  writeBackup(root, keptId);
  insertApply(db, stagingId, { id: keptId, status: "rolled_back", rolledBackAt: NOW - 1 * 60 * 60_000 });

  const appliedId = randomUUID();
  writeBackup(root, appliedId);
  insertApply(db, stagingId, { id: appliedId, status: "applied", rolledBackAt: null });

  const brokenId = randomUUID();
  const brokenDir = path.join(root, brokenId);
  fs.mkdirSync(brokenDir);
  fs.writeFileSync(path.join(brokenDir, "backup"), "not a directory");
  insertApply(db, stagingId, { id: brokenId, status: "rolled_back", rolledBackAt: NOW - 4 * 60 * 60_000 });

  const outsideDir = path.join(dataDir, "outside");
  fs.mkdirSync(path.join(outsideDir, "backup"), { recursive: true });
  fs.writeFileSync(path.join(outsideDir, "backup", "keep.txt"), "keep");
  db.prepare(
    `INSERT INTO workspace_applies
       (id, staging_id, approval_id, workspace_root, entries_json, status, created_at, rolled_back_at)
     VALUES ('../outside', ?, 'ap_test', 'C:/tmp/workspace', '[]', 'rolled_back', ?, ?)`,
  ).run(stagingId, NOW - 5 * 60 * 60_000, NOW - 5 * 60 * 60_000);

  const unknownId = randomUUID();
  writeBackup(root, unknownId);
  fs.writeFileSync(path.join(root, "README.txt"), "keep");

  const result = pruneApplyBackups(db, { keep: 1, now: NOW });
  assert.equal(result.scanned, 2);
  assert.equal(result.skippedApplied, 1);
  assert.deepEqual(result.candidates, [extraId]);
  assert.deepEqual(result.removed, [extraId]);

  // У extraId удалён только backup; посторонний файл в каталоге применения остался.
  assert.equal(fs.existsSync(extra.backupDir), false);
  assert.equal(fs.existsSync(path.join(extra.applyDir, "extra.txt")), true);
  assert.equal(fs.readFileSync(path.join(extra.applyDir, "extra.txt"), "utf8"), "do not delete");
  // Более свежая откатанная копия осталась в пределах keep.
  assert.equal(fs.existsSync(path.join(root, keptId, "backup")), true);
  // Активное применение не тронуто.
  assert.equal(fs.existsSync(path.join(root, appliedId, "backup")), true);
  // Повреждённая структура backup пропущена с предупреждением.
  assert.equal(fs.readFileSync(path.join(brokenDir, "backup"), "utf8"), "not a directory");
  assert.equal(result.warnings.some((warning) => warning.startsWith(`${brokenId}:`)), true);
  // Небезопасный id из БД и путь вне каталога применений не затрагиваются.
  assert.equal(fs.readFileSync(path.join(outsideDir, "backup", "keep.txt"), "utf8"), "keep");
  // Каталог без записи в БД и посторонний файл не тронуты.
  assert.equal(fs.existsSync(path.join(root, unknownId, "backup")), true);
  assert.equal(fs.readFileSync(path.join(root, "README.txt"), "utf8"), "keep");
});

test("APPLY-RETENTION: неверные параметры и путь-файл отклоняются до удаления", (t) => {
  const { dataDir, db, stagingId } = setup(t);
  const invalid = (options: Parameters<typeof pruneApplyBackups>[1]) =>
    assert.throws(() => pruneApplyBackups(db, options), isApplyRetentionError("APPLY_RETENTION_OPTIONS_INVALID"));
  invalid({ keep: 0 });
  invalid({ keep: 1.5 });
  invalid({ keep: 1001 });
  invalid({ minAgeMs: -1 });
  invalid({ minAgeMs: 30 * 24 * 60 * 60_000 + 1 });
  invalid({ now: Number.NaN });
  invalid({ now: -1 });

  const id = randomUUID();
  writeBackup(applyBackupsDir(dataDir), id);
  insertApply(db, stagingId, { id, status: "rolled_back", rolledBackAt: NOW - 10 * 60 * 60_000 });
  fs.rmSync(applyBackupsDir(dataDir), { recursive: true, force: true });
  fs.writeFileSync(applyBackupsDir(dataDir), "not a directory");
  assert.throws(
    () => pruneApplyBackups(db, { now: NOW, minAgeMs: 0 }),
    isApplyRetentionError("APPLY_RETENTION_DIR_INVALID"),
  );
  assert.equal(fs.readFileSync(applyBackupsDir(dataDir), "utf8"), "not a directory");
});
