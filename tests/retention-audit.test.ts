import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  RETENTION_AUDIT_MAX_REMOVED_NAMES,
  RETENTION_AUDIT_MAX_WARNINGS,
  auditRetentionRun,
} from "../lib/retention-audit";

type AuditRow = {
  at: number;
  actor: string;
  action: string;
  target: string | null;
  result: string;
  request_id: string | null;
  details_json: string | null;
};

function withDb(fn: (db: AppDatabase) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "local-ai-retention-audit-"));
  const db = openAppDatabase(dir);
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function readAuditRows(db: AppDatabase): AuditRow[] {
  return db
    .prepare(
      "SELECT at, actor, action, target, result, request_id, details_json FROM audit_log WHERE actor = 'system:retention' ORDER BY id",
    )
    .all() as AuditRow[];
}

test("RETENTION-AUDIT-01: успешный retention отчётов EVAL пишет счётчики и имена удалённых файлов", () => {
  withDb((db) => {
    const at = 1_700_000_000_000;
    const removed = [
      "eval_model-a_20260101T000000000Z.json",
      "eval_model-b_20260102T000000000Z.json",
    ];
    auditRetentionRun(db, {
      kind: "eval-reports",
      dryRun: false,
      scanned: 5,
      candidates: 3,
      removed,
      skippedYoung: 1,
      warnings: [],
      at,
    });
    const rows = readAuditRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].at, at);
    assert.equal(rows[0].actor, "system:retention");
    assert.equal(rows[0].action, "retention.eval_prune");
    assert.equal(rows[0].target, "eval-reports");
    assert.equal(rows[0].result, "success");
    assert.equal(rows[0].request_id, null);
    const details = JSON.parse(String(rows[0].details_json)) as Record<string, unknown>;
    assert.deepEqual(details, {
      kind: "eval-reports",
      dryRun: false,
      scanned: 5,
      candidates: 3,
      removedCount: 2,
      removedNames: removed,
      removedTruncated: false,
      skippedYoung: 1,
      warningsCount: 0,
      warnings: [],
      warningsTruncated: false,
    });
    assert.equal(Object.hasOwn(details, "directory"), false);
  });
});

test("RETENTION-AUDIT-02: dry-run и предупреждения отражаются в аудите, а не как успешное удаление", () => {
  withDb((db) => {
    const name = `qa_${"a".repeat(64)}.json`;
    const warning = `${name}: EACCES`;
    auditRetentionRun(db, {
      kind: "quality-artifacts",
      dryRun: true,
      scanned: 2,
      candidates: 0,
      removed: [],
      skippedYoung: 2,
      warnings: [warning],
      at: 123,
    });
    const rows = readAuditRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, "retention.quality_prune");
    assert.equal(rows[0].target, "quality-artifacts");
    assert.equal(rows[0].result, "failure");
    const details = JSON.parse(String(rows[0].details_json)) as Record<string, unknown>;
    assert.equal(details.dryRun, true);
    assert.equal(details.removedCount, 0);
    assert.deepEqual(details.removedNames, []);
    assert.equal(details.candidates, 0);
    assert.equal(details.skippedYoung, 2);
    assert.equal(details.warningsCount, 1);
    assert.deepEqual(details.warnings, [warning]);
    assert.equal(details.warningsTruncated, false);
    assert.equal(Object.hasOwn(details, "skippedApplied"), false);
  });
});

test("RETENTION-AUDIT-03: аудит backup-копий применений сохраняет skippedApplied и ограничивает размер списков", () => {
  withDb((db) => {
    const removed = Array.from(
      { length: RETENTION_AUDIT_MAX_REMOVED_NAMES + 5 },
      (_, index) => `apply-${String(index).padStart(3, "0")}`,
    );
    const warnings = Array.from(
      { length: RETENTION_AUDIT_MAX_WARNINGS + 3 },
      (_, index) => `warning-${index}`,
    );
    auditRetentionRun(db, {
      kind: "apply-backups",
      dryRun: false,
      scanned: 130,
      candidates: 120,
      removed,
      skippedYoung: 4,
      skippedApplied: 6,
      warnings,
      at: 456,
    });
    const rows = readAuditRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, "retention.applies_prune");
    assert.equal(rows[0].target, "apply-backups");
    assert.equal(rows[0].result, "failure");
    const details = JSON.parse(String(rows[0].details_json)) as {
      removedCount: number;
      removedNames: string[];
      removedTruncated: boolean;
      warningsCount: number;
      warnings: string[];
      warningsTruncated: boolean;
      skippedApplied: number;
    };
    assert.equal(details.removedCount, 105);
    assert.equal(details.removedNames.length, RETENTION_AUDIT_MAX_REMOVED_NAMES);
    assert.equal(details.removedNames[0], "apply-000");
    assert.equal(details.removedNames[99], "apply-099");
    assert.equal(details.removedTruncated, true);
    assert.equal(details.warningsCount, 23);
    assert.equal(details.warnings.length, RETENTION_AUDIT_MAX_WARNINGS);
    assert.equal(details.warningsTruncated, true);
    assert.equal(details.skippedApplied, 6);
  });
});
