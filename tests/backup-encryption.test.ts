import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  BACKUP_ENCRYPTION_FORMAT,
  BackupError,
  backupDirOf,
  createBackup,
  restoreBackup,
} from "../lib/backup";

const SQLITE_HEADER = "SQLite format 3\0";
const PASSPHRASE = "local backup secret phrase";

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-backup-enc-"));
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

function readTitles(file: string): string[] {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return (db.prepare("SELECT title FROM chats ORDER BY id").all() as Array<{ title: string }>).map(
      (row) => row.title,
    );
  } finally {
    db.close();
  }
}

function isBackupError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof BackupError && error.code === code;
}

test("BACKUP-ENC-01: зашифрованная копия скрывает данные, восстанавливается и шифрует страховую копию", async (t) => {
  const dir = tempDir(t);
  const db = openAppDatabase(dir);
  try {
    addChat(db, "секретный заголовок");
  } finally {
    db.close();
  }

  const backup = await createBackup(dir, { keep: null, passphrase: PASSPHRASE });
  assert.ok(backup.manifest.encryption);
  assert.equal(backup.manifest.encryption.format, BACKUP_ENCRYPTION_FORMAT);
  assert.equal(backup.manifest.encryption.algorithm, "aes-256-gcm");
  assert.equal(backup.manifest.encryption.kdf, "scrypt");
  assert.match(backup.manifest.sha256, /^[0-9a-f]{64}$/);
  assert.match(backup.manifest.cipherSha256 ?? "", /^[0-9a-f]{64}$/);
  assert.equal(backup.manifest.cipherSizeBytes, fs.statSync(backup.path).size);
  const manifestOnDisk = JSON.parse(fs.readFileSync(backup.manifestPath, "utf8")) as typeof backup.manifest;
  assert.deepEqual(manifestOnDisk, backup.manifest);

  const cipherBytes = fs.readFileSync(backup.path);
  assert.notEqual(cipherBytes.subarray(0, 16).toString("latin1"), SQLITE_HEADER);
  assert.equal(cipherBytes.includes(Buffer.from("секретный заголовок", "utf8")), false);
  assert.equal(cipherBytes.includes(Buffer.from(SQLITE_HEADER, "latin1")), false);

  const writer = openAppDatabase(dir);
  try {
    addChat(writer, "новое состояние после копии");
  } finally {
    writer.close();
  }

  const restored = await restoreBackup(backup.path, { dataDir: dir, passphrase: PASSPHRASE });
  assert.equal(restored.schemaVersion, backup.manifest.schemaVersion);
  assert.ok(restored.safetyBackup);
  assert.deepEqual(readTitles(restored.targetPath), ["секретный заголовок"]);

  const safetyManifest = JSON.parse(
    fs.readFileSync(`${restored.safetyBackup}.json`, "utf8"),
  ) as { encryption?: unknown };
  assert.ok(safetyManifest.encryption);
  const safetyBytes = fs.readFileSync(restored.safetyBackup!);
  assert.equal(safetyBytes.includes(Buffer.from("новое состояние после копии", "utf8")), false);
  const safetyRestoreDir = tempDir(t);
  const safetyRestored = await restoreBackup(restored.safetyBackup!, {
    dataDir: safetyRestoreDir,
    passphrase: PASSPHRASE,
  });
  assert.deepEqual(readTitles(safetyRestored.targetPath), [
    "секретный заголовок",
    "новое состояние после копии",
  ]);
  assert.equal(fs.readdirSync(dir).some((name) => name.includes(".restore-decrypt-")), false);
});

test("BACKUP-ENC-02: без фразы и с неверной фразой восстановление отклоняется, подмена шифртекста не проходит", async (t) => {
  const dir = tempDir(t);
  const db = openAppDatabase(dir);
  try {
    addChat(db, "состояние для копии");
  } finally {
    db.close();
  }
  const backup = await createBackup(dir, { keep: null, passphrase: PASSPHRASE });
  const writer = openAppDatabase(dir);
  try {
    addChat(writer, "текущее состояние");
  } finally {
    writer.close();
  }

  await assert.rejects(
    restoreBackup(backup.path, { dataDir: dir }),
    isBackupError("BACKUP_PASSPHRASE_REQUIRED"),
  );
  await assert.rejects(
    restoreBackup(backup.path, { dataDir: dir, passphrase: "неверная фраза для копии" }),
    isBackupError("BACKUP_DECRYPT_FAILED"),
  );
  assert.deepEqual(readTitles(path.join(dir, "local-assistant.sqlite")), [
    "состояние для копии",
    "текущее состояние",
  ]);

  const bytes = fs.readFileSync(backup.path);
  bytes[bytes.length - 1] = bytes[bytes.length - 1] ^ 0xff;
  fs.writeFileSync(backup.path, bytes);
  await assert.rejects(
    restoreBackup(backup.path, { dataDir: dir, passphrase: PASSPHRASE }),
    isBackupError("BACKUP_HASH_MISMATCH"),
  );
  assert.deepEqual(readTitles(path.join(dir, "local-assistant.sqlite")), [
    "состояние для копии",
    "текущее состояние",
  ]);
  assert.equal(fs.readdirSync(dir).some((name) => name.includes(".restore-decrypt-")), false);
});

test("BACKUP-ENC-03: пустая, короткая, пробельная, слишком длинная или с NUL фраза отклоняются до создания файлов", async (t) => {
  const dir = tempDir(t);
  const db = openAppDatabase(dir);
  db.close();
  for (const bad of ["", "short", "           ", "a".repeat(1025), "bad\0passphrase!!"]) {
    await assert.rejects(
      createBackup(dir, { keep: null, passphrase: bad }),
      isBackupError("BACKUP_PASSPHRASE_INVALID"),
    );
  }
  const backups = backupDirOf(dir);
  assert.ok(!fs.existsSync(backups) || fs.readdirSync(backups).length === 0);

  const minimal = await createBackup(dir, { keep: null, passphrase: "a".repeat(12) });
  assert.ok(minimal.manifest.encryption);
  assert.deepEqual(readTitles(await restoreBackup(minimal.path, { dataDir: dir, passphrase: "a".repeat(12) }).then((r) => r.targetPath)), []);
});

test("BACKUP-ENC-04: открытая копия и её восстановление без фразы работают как прежде", async (t) => {
  const dir = tempDir(t);
  const db = openAppDatabase(dir);
  try {
    addChat(db, "открытое состояние");
  } finally {
    db.close();
  }
  const backup = await createBackup(dir, { keep: null });
  assert.equal(backup.manifest.encryption, undefined);
  assert.equal(backup.manifest.cipherSha256, undefined);
  assert.equal(backup.manifest.cipherSizeBytes, undefined);
  assert.equal(
    fs.readFileSync(backup.path).subarray(0, 16).toString("latin1"),
    SQLITE_HEADER,
  );
  const writer = openAppDatabase(dir);
  try {
    addChat(writer, "более новое состояние");
  } finally {
    writer.close();
  }
  const restored = await restoreBackup(backup.path, { dataDir: dir });
  assert.ok(restored.safetyBackup);
  const safetyManifest = JSON.parse(
    fs.readFileSync(`${restored.safetyBackup}.json`, "utf8"),
  ) as { encryption?: unknown; cipherSha256?: unknown };
  assert.equal(safetyManifest.encryption, undefined);
  assert.equal(safetyManifest.cipherSha256, undefined);
  assert.equal(
    fs.readFileSync(restored.safetyBackup!).subarray(0, 16).toString("latin1"),
    SQLITE_HEADER,
  );
  assert.deepEqual(readTitles(restored.targetPath), ["открытое состояние"]);
});

test("BACKUP-ENC-05: подмена authTag в манифесте даёт ошибку расшифрования, а неполные поля шифрования — неверный манифест", async (t) => {
  const dir = tempDir(t);
  const db = openAppDatabase(dir);
  db.close();
  const backup = await createBackup(dir, { keep: null, passphrase: PASSPHRASE });
  const original = fs.readFileSync(backup.manifestPath, "utf8");

  const tampered = JSON.parse(original) as {
    encryption: { authTag: string };
  };
  tampered.encryption.authTag = Buffer.alloc(16, 7).toString("base64");
  fs.writeFileSync(backup.manifestPath, JSON.stringify(tampered));
  await assert.rejects(
    restoreBackup(backup.path, { dataDir: dir, passphrase: PASSPHRASE }),
    isBackupError("BACKUP_DECRYPT_FAILED"),
  );

  const incomplete = JSON.parse(original) as { cipherSha256?: string };
  delete incomplete.cipherSha256;
  fs.writeFileSync(backup.manifestPath, JSON.stringify(incomplete));
  await assert.rejects(
    restoreBackup(backup.path, { dataDir: dir, passphrase: PASSPHRASE }),
    isBackupError("BACKUP_MANIFEST_INVALID"),
  );
  assert.equal(fs.readdirSync(dir).some((name) => name.includes(".restore-decrypt-")), false);
});
