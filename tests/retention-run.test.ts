import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import { listAudit } from "../lib/auth";
import { verifyAuditChain } from "../lib/audit-chain";
import { evalReportsDir, EvalRetentionError } from "../lib/eval-retention";
import { qualityArtifactsDir, QualityRetentionError } from "../lib/quality/artifact-retention";
import { applyBackupsDir } from "../lib/workspace/apply-retention";
import { runRetention } from "../lib/retention-run";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

function setup(t: test.TestContext): { dataDir: string; db: AppDatabase; stagingId: string } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-retention-run-"));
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

function stampFor(ageMs: number): string {
  return new Date(NOW - ageMs).toISOString().replace(/[-:]/g, "").replace(".", "");
}

function writeOldFile(dir: string, name: string, ageMs: number): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify({ name }), { mode: 0o600 });
  const stamp = new Date(NOW - ageMs);
  fs.utimesSync(file, stamp, stamp);
  return file;
}

function writeBackup(root: string, applyId: string): void {
  const file = path.join(root, applyId, "backup", "notes", "a.txt");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "original\n");
}

function insertApply(
  db: AppDatabase,
  stagingId: string,
  input: { id: string; status: "applied" | "rolled_back"; rolledBackAt: number | null },
): void {
  db.prepare(
    `INSERT INTO workspace_applies
       (id, staging_id, approval_id, workspace_root, entries_json, status, created_at, rolled_back_at)
     VALUES (?, ?, 'ap_test', 'C:/tmp/workspace', '[]', ?, ?, ?)`,
  ).run(
    input.id,
    stagingId,
    input.status,
    input.rolledBackAt ?? NOW,
    input.rolledBackAt,
  );
}

test("RETENTION-RUN-01: единый dry-run и реальный проход по трём видам данных с аудитом в audit_log", (t) => {
  const { dataDir, db, stagingId } = setup(t);
  const evalDir = evalReportsDir(dataDir);
  const evalNames = [96, 72, 48].map((hours, index) => `eval_model${index + 1}_${stampFor(hours * HOUR)}.json`);
  for (let i = 0; i < evalNames.length; i += 1) writeOldFile(evalDir, evalNames[i], [96, 72, 48][i] * HOUR);
  const evalKeep = writeOldFile(evalDir, "keep-me.txt", 200 * HOUR);

  const qualityDir = qualityArtifactsDir(dataDir);
  const qualityNames = [10, 8, 6].map((hours, index) => `qa_${(index + 1).toString(16).padStart(2, "0").repeat(32)}.json`);
  for (let i = 0; i < qualityNames.length; i += 1) writeOldFile(qualityDir, qualityNames[i], [10, 8, 6][i] * HOUR);
  const qualityKeep = writeOldFile(qualityDir, "keep-me.txt", 200 * HOUR);

  const applyRoot = applyBackupsDir(dataDir);
  const oldApply = randomUUID();
  const freshApply = randomUUID();
  const activeApply = randomUUID();
  for (const id of [oldApply, freshApply, activeApply]) writeBackup(applyRoot, id);
  insertApply(db, stagingId, { id: oldApply, status: "rolled_back", rolledBackAt: NOW - 5 * HOUR });
  insertApply(db, stagingId, { id: freshApply, status: "rolled_back", rolledBackAt: NOW - 3 * HOUR });
  insertApply(db, stagingId, { id: activeApply, status: "applied", rolledBackAt: null });

  const options = {
    dataDir,
    now: NOW,
    keepEvalReports: 1,
    keepQualityArtifacts: 1,
    keepApplyBackups: 1,
  };

  const dry = runRetention(db, { ...options, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.entries.map((entry) => entry.kind), ["eval-reports", "quality-artifacts", "apply-backups"]);
  assert.deepEqual(dry.entries.map((entry) => entry.scanned), [3, 3, 2]);
  assert.deepEqual(dry.entries.map((entry) => entry.candidates), [2, 2, 1]);
  assert.deepEqual(dry.entries.map((entry) => entry.removed), [[], [], []]);
  assert.equal(dry.entries[2]?.skippedApplied, 1);
  for (const name of evalNames) assert.equal(fs.existsSync(path.join(evalDir, name)), true);
  for (const name of qualityNames) assert.equal(fs.existsSync(path.join(qualityDir, name)), true);
  assert.equal(fs.existsSync(path.join(applyRoot, oldApply, "backup")), true);

  let audit = listAudit(db, 20);
  assert.equal(audit.length, 3);
  assert.deepEqual(audit.map((row) => row.action), [
    "retention.applies_prune",
    "retention.quality_prune",
    "retention.eval_prune",
  ]);
  assert.equal(audit.every((row) => row.actor === "system:retention" && row.result === "success"), true);
  assert.equal(audit.every((row) => (row.details as { dryRun?: boolean }).dryRun === true), true);

  const real = runRetention(db, options);
  assert.equal(real.dryRun, false);
  assert.deepEqual(real.entries.map((entry) => entry.removed.length), [2, 2, 1]);
  assert.equal(real.entries[0]?.removed.includes(evalNames[0] ?? ""), true);
  assert.equal(fs.existsSync(path.join(evalDir, evalNames[0] ?? "")), false);
  assert.equal(fs.existsSync(path.join(evalDir, evalNames[1] ?? "")), false);
  assert.equal(fs.existsSync(path.join(evalDir, evalNames[2] ?? "")), true);
  assert.equal(fs.existsSync(evalKeep), true);
  assert.equal(fs.existsSync(path.join(qualityDir, qualityNames[0] ?? "")), false);
  assert.equal(fs.existsSync(path.join(qualityDir, qualityNames[1] ?? "")), false);
  assert.equal(fs.existsSync(path.join(qualityDir, qualityNames[2] ?? "")), true);
  assert.equal(fs.existsSync(qualityKeep), true);
  assert.equal(fs.existsSync(path.join(applyRoot, oldApply)), false);
  assert.equal(fs.existsSync(path.join(applyRoot, freshApply, "backup")), true);
  assert.equal(fs.existsSync(path.join(applyRoot, activeApply, "backup")), true);

  audit = listAudit(db, 20);
  assert.equal(audit.length, 6);
  assert.deepEqual(audit.slice(0, 3).map((row) => row.action), [
    "retention.applies_prune",
    "retention.quality_prune",
    "retention.eval_prune",
  ]);
  assert.equal(audit.slice(0, 3).every((row) => (row.details as { dryRun?: boolean }).dryRun === false), true);
  assert.equal(audit.slice(0, 3).every((row) => row.result === "success"), true);
  const chain = verifyAuditChain(db);
  assert.equal(chain.ok, true);
  if (chain.ok) assert.equal(chain.checked, 6);
});

test("RETENTION-RUN-02: неверный keep первого прохода отклоняется до удаления и аудита", (t) => {
  const { dataDir, db } = setup(t);
  const evalDir = evalReportsDir(dataDir);
  const names = [96, 72, 48].map((hours, index) => `eval_model${index + 1}_${stampFor(hours * HOUR)}.json`);
  for (let i = 0; i < names.length; i += 1) writeOldFile(evalDir, names[i], [96, 72, 48][i] * HOUR);

  assert.throws(
    () => runRetention(db, { dataDir, now: NOW, keepEvalReports: 0 }),
    (error: unknown) => error instanceof EvalRetentionError && error.code === "EVAL_RETENTION_OPTIONS_INVALID",
  );
  for (const name of names) assert.equal(fs.existsSync(path.join(evalDir, name)), true);
  assert.equal(listAudit(db, 20).length, 0);
});

test("RETENTION-RUN-03: ошибка второго прохода останавливает следующие, уже выполненный проход остаётся в аудите", (t) => {
  const { dataDir, db, stagingId } = setup(t);
  const evalDir = evalReportsDir(dataDir);
  const names = [96, 72, 48].map((hours, index) => `eval_model${index + 1}_${stampFor(hours * HOUR)}.json`);
  for (let i = 0; i < names.length; i += 1) writeOldFile(evalDir, names[i], [96, 72, 48][i] * HOUR);
  // Путь артефактов quality занят обычным файлом — второй проход должен упасть.
  fs.writeFileSync(qualityArtifactsDir(dataDir), "not a directory");
  const applyRoot = applyBackupsDir(dataDir);
  const applyId = randomUUID();
  writeBackup(applyRoot, applyId);
  insertApply(db, stagingId, { id: applyId, status: "rolled_back", rolledBackAt: NOW - 5 * HOUR });

  assert.throws(
    () => runRetention(db, { dataDir, now: NOW, keepEvalReports: 1, keepQualityArtifacts: 1, keepApplyBackups: 1 }),
    (error: unknown) => error instanceof QualityRetentionError && error.code === "QUALITY_ARTIFACT_DIR_INVALID",
  );
  // Первый проход уже выполнен и аудирован.
  assert.equal(fs.existsSync(path.join(evalDir, names[0] ?? "")), false);
  assert.equal(fs.existsSync(path.join(evalDir, names[1] ?? "")), false);
  assert.equal(fs.existsSync(path.join(evalDir, names[2] ?? "")), true);
  let audit = listAudit(db, 20);
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.action, "retention.eval_prune");
  // Третий проход не запускался, его копия и запись аудита отсутствуют.
  assert.equal(fs.existsSync(path.join(applyRoot, applyId, "backup")), true);
  audit = listAudit(db, 20);
  assert.equal(audit.length, 1);
});
