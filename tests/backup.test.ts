import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { getAppDbPath, openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  BACKUP_FORMAT,
  BackupError,
  backupDirOf,
  createBackup,
  pruneBackups,
  restoreBackup,
} from "../lib/backup";

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-backup-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Временный каталог может остаться на Windows при ещё открытом файле.
    }
  });
  return dir;
}

function addChat(db: AppDatabase, title: string): void {
  const now = new Date().toISOString();
  db.prepare("INSERT INTO chats (title, model, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
    title,
    "test-model",
    now,
    now,
  );
}

function chatTitles(db: AppDatabase): string[] {
  return (db.prepare("SELECT title FROM chats ORDER BY id").all() as Array<{ title: string }>).map(
    (row) => row.title,
  );
}

function titlesOfFile(file: string): string[] {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return chatTitles(db);
  } finally {
    db.close();
  }
}

function isBackupError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof BackupError && error.code === code;
}

test("BACKUP: online-копия содержит незачекпойнченные данные WAL и валидный манифест", async (t) => {
  const dir = tempDir(t);
  const db = openAppDatabase(dir);
  try {
    addChat(db, "до резервной копии");
    const result = await createBackup(dir, { keep: 2 });
    assert.equal(result.manifest.format, BACKUP_FORMAT);
    assert.match(result.manifest.sha256, /^[0-9a-f]{64}$/);
    assert.ok(result.manifest.sizeBytes > 0);
    assert.ok(result.manifest.schemaVersion >= 1);
    assert.equal(result.manifest.sourceFileName, "local-assistant.sqlite");
    assert.equal(fs.statSync(result.path).size, result.manifest.sizeBytes);
    assert.deepEqual(titlesOfFile(result.path), ["до резервной копии"]);
    const manifestOnDisk = JSON.parse(fs.readFileSync(result.manifestPath, "utf8")) as typeof result.manifest;
    assert.deepEqual(manifestOnDisk, result.manifest);

    addChat(db, "после резервной копии");
    assert.deepEqual(chatTitles(db), ["до резервной копии", "после резервной копии"]);
    assert.deepEqual(titlesOfFile(result.path), ["до резервной копии"]);

    const second = await createBackup(dir, {
      keep: 1,
      now: () => Date.UTC(2030, 0, 1, 12, 0, 0, 123),
    });
    assert.match(
      path.basename(second.path),
      /^local-assistant-20300101-120000-123-[0-9a-f]{8}\.sqlite$/,
    );
    assert.ok(second.removedBackups.includes(path.basename(result.path)));
    assert.ok(!fs.existsSync(result.path));
    assert.ok(!fs.existsSync(result.manifestPath));
    assert.deepEqual(
      fs.readdirSync(backupDirOf(dir)).filter((name) => name.endsWith(".sqlite")),
      [path.basename(second.path)],
    );
  } finally {
    db.close();
  }
});

test("BACKUP: retention удаляет только старые копии этого модуля вместе с манифестами", (t) => {
  const dir = tempDir(t);
  const backupDir = path.join(dir, "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const names = [
    "local-assistant-20260101-000000-000-0000000a.sqlite",
    "local-assistant-20260102-000000-000-0000000b.sqlite",
    "local-assistant-20260103-000000-000-0000000c.sqlite",
    "local-assistant-20260104-000000-000-0000000d.sqlite",
  ];
  for (const name of names) {
    fs.writeFileSync(path.join(backupDir, name), "sqlite");
    fs.writeFileSync(path.join(backupDir, `${name}.json`), "{}");
  }
  fs.writeFileSync(path.join(backupDir, "unrelated.sqlite"), "keep");
  fs.writeFileSync(path.join(backupDir, "local-assistant-not-a-backup.sqlite"), "keep");
  const result = pruneBackups(backupDir, 2);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.removed.sort(), [names[0], names[1]]);
  for (const name of names.slice(2)) {
    assert.ok(fs.existsSync(path.join(backupDir, name)));
    assert.ok(fs.existsSync(path.join(backupDir, `${name}.json`)));
  }
  assert.ok(!fs.existsSync(path.join(backupDir, names[0])));
  assert.ok(!fs.existsSync(path.join(backupDir, `${names[0]}.json`)));
  assert.ok(fs.existsSync(path.join(backupDir, "unrelated.sqlite")));
  assert.ok(fs.existsSync(path.join(backupDir, "local-assistant-not-a-backup.sqlite")));
});

test("BACKUP: отсутствие БД и неверный retention отклоняются без создания файлов", async (t) => {
  const dir = tempDir(t);
  await assert.rejects(createBackup(dir), isBackupError("BACKUP_SOURCE_NOT_FOUND"));
  const db = openAppDatabase(dir);
  db.close();
  await assert.rejects(createBackup(dir, { keep: 0 }), isBackupError("BACKUP_OPTIONS_INVALID"));
  await assert.rejects(createBackup(dir, { keep: 101 }), isBackupError("BACKUP_OPTIONS_INVALID"));
  const backups = backupDirOf(dir);
  assert.ok(!fs.existsSync(backups) || fs.readdirSync(backups).length === 0);
});

test("BACKUP: восстановление заменяет БД, открывает прежнее состояние и сохраняет страховую копию", async (t) => {
  const dir = tempDir(t);
  let db = openAppDatabase(dir);
  addChat(db, "исходное состояние");
  db.close();

  const backup = await createBackup(dir, { keep: null });
  db = openAppDatabase(dir);
  addChat(db, "более новое состояние");
  db.close();

  const restored = await restoreBackup(backup.path, { dataDir: dir });
  assert.equal(restored.restoredFrom, path.resolve(backup.path));
  assert.equal(restored.targetPath, getAppDbPath(dir));
  assert.equal(restored.schemaVersion, backup.manifest.schemaVersion);
  assert.ok(restored.safetyBackup);
  assert.ok(fs.existsSync(restored.safetyBackup!));

  db = openAppDatabase(dir);
  try {
    assert.deepEqual(chatTitles(db), ["исходное состояние"]);
  } finally {
    db.close();
  }
  assert.deepEqual(titlesOfFile(restored.safetyBackup!), [
    "исходное состояние",
    "более новое состояние",
  ]);
});

test("BACKUP: восстановление отказывается, пока БД открыта (WAL/SHM на месте)", async (t) => {
  const dir = tempDir(t);
  const db = openAppDatabase(dir);
  try {
    addChat(db, "открытая БД");
    const result = await createBackup(dir, { keep: null });
    await assert.rejects(restoreBackup(result.path, { dataDir: dir }), isBackupError("RESTORE_DB_IN_USE"));
    addChat(db, "после отказа");
    assert.deepEqual(chatTitles(db), ["открытая БД", "после отказа"]);
  } finally {
    db.close();
  }
});

test("BACKUP: подмена файла копии отклоняется до изменения целевой БД", async (t) => {
  const dir = tempDir(t);
  let db = openAppDatabase(dir);
  addChat(db, "состояние для копии");
  db.close();
  const backup = await createBackup(dir, { keep: null });
  db = openAppDatabase(dir);
  addChat(db, "текущее состояние");
  db.close();

  const bytes = fs.readFileSync(backup.path);
  bytes[bytes.length - 1] = bytes[bytes.length - 1] ^ 0xff;
  fs.writeFileSync(backup.path, bytes);
  await assert.rejects(restoreBackup(backup.path, { dataDir: dir }), isBackupError("BACKUP_HASH_MISMATCH"));

  db = openAppDatabase(dir);
  try {
    assert.deepEqual(chatTitles(db), ["состояние для копии", "текущее состояние"]);
  } finally {
    db.close();
  }
});
