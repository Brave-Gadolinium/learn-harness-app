import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import { listAudit } from "../lib/auth";
import {
  DB_QUERY_BUDGET_PER_RUN,
  auditDbToolCall,
  consumeDbQueryBudget,
  createDbQueryBudget,
  fingerprintDbQuerySql,
} from "../lib/db-guard";

function withDb(fn: (db: AppDatabase) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "local-ai-db-guard-"));
  const db = openAppDatabase(dir);
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("DB-GUARD-01: бюджет разрешает ровно 10 db_query на запуск и не переносится между запусками", () => {
  assert.equal(DB_QUERY_BUDGET_PER_RUN, 10);
  const first = createDbQueryBudget();
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    assert.equal(consumeDbQueryBudget(first), true, `попытка ${attempt} должна укладываться в лимит`);
  }
  assert.equal(first.used, 10);
  assert.equal(consumeDbQueryBudget(first), false);
  assert.equal(consumeDbQueryBudget(first), false);
  assert.equal(first.used, 10, "отклонённые попытки не увеличивают счётчик");

  const second = createDbQueryBudget();
  assert.equal(second.used, 0, "новый ответ получает собственный бюджет");
  assert.equal(consumeDbQueryBudget(second), true);
  const custom = createDbQueryBudget(2);
  assert.equal(consumeDbQueryBudget(custom), true);
  assert.equal(consumeDbQueryBudget(custom), true);
  assert.equal(consumeDbQueryBudget(custom), false);
  for (const invalid of [0, -1, 1.5, 101, Number.NaN]) {
    assert.throws(() => createDbQueryBudget(invalid), /DB_QUERY_BUDGET_INVALID/);
  }
});

test("DB-GUARD-02: аудит db_query хранит только хэш/длину SQL и метаданные, но не текст запроса и не ошибку", () => {
  withDb((db) => {
    const sql = "SELECT 42 AS answer, 'СЕКРЕТ_ЛИТЕРАЛ_123' AS secret, email FROM private_clients";
    const at = 1_700_000_000_000;
    assert.equal(
      auditDbToolCall(db, {
        tool: "db_query",
        args: { server: "local", database: "secret_schema", sql },
        outcome: "ok",
        durationMs: 12.6,
        result: { rows: [{ answer: 42, secret: "СЕКРЕТ_ЯЧЕЙКИ_456" }], returnedRows: 1, truncated: true },
        at,
      }),
      true,
    );
    auditDbToolCall(db, {
      tool: "db_query",
      args: { server: "local", database: "secret_schema", sql },
      outcome: "error",
      durationMs: -3,
      at: at + 1,
    });
    auditDbToolCall(db, {
      tool: "db_query",
      args: { server: "local", database: "secret_schema", sql },
      outcome: "budget_exceeded",
      durationMs: 0,
      at: at + 2,
    });

    const entries = listAudit(db, 10);
    assert.equal(entries.length, 3);
    const [denied, failed, success] = entries;
    assert.equal(success!.action, "db.db_query");
    assert.equal(success!.target, "mysql-preview");
    assert.equal(success!.actor, "system:db-preview");
    assert.equal(success!.result, "success");
    assert.equal(success!.at, at);
    assert.equal(failed!.result, "failure");
    assert.equal(denied!.result, "denied");
    const expectedHash = createHash("sha256").update(sql, "utf8").digest("hex");
    assert.deepEqual(success!.details, {
      tool: "db_query",
      outcome: "ok",
      durationMs: 13,
      server: "local",
      sqlSha256: expectedHash,
      sqlChars: sql.length,
      returnedRows: 1,
      truncated: true,
    });
    assert.deepEqual(failed!.details, {
      tool: "db_query",
      outcome: "error",
      durationMs: 0,
      server: "local",
      sqlSha256: expectedHash,
      sqlChars: sql.length,
    });
    assert.deepEqual(denied!.details, {
      tool: "db_query",
      outcome: "budget_exceeded",
      durationMs: 0,
      server: "local",
      sqlSha256: expectedHash,
      sqlChars: sql.length,
    });
    const serialized = JSON.stringify(entries);
    for (const secret of ["СЕКРЕТ_ЛИТЕРАЛ_123", "СЕКРЕТ_ЯЧЕЙКИ_456", "private_clients", "secret_schema", "SELECT 42"]) {
      assert.equal(serialized.includes(secret), false, `аудит не должен содержать ${secret}`);
    }
    assert.deepEqual(fingerprintDbQuerySql(sql), { sqlSha256: expectedHash, sqlChars: sql.length });
    assert.deepEqual(fingerprintDbQuerySql(undefined), {
      sqlSha256: createHash("sha256").update("", "utf8").digest("hex"),
      sqlChars: 0,
    });
  });
});

test("DB-GUARD-03: метаданные не получают SQL-поля, неизвестный инструмент не пишется в аудит", () => {
  withDb((db) => {
    auditDbToolCall(db, {
      tool: "db_list_tables",
      args: { server: "remote", database: "shop", sql: "SELECT не_должен_логироваться" },
      outcome: "ok",
      durationMs: 5,
      result: { tables: [{ name: "orders" }] },
    });
    assert.equal(
      auditDbToolCall(db, {
        tool: "db_query_evil",
        args: { server: "local", sql: "SELECT секрет" },
        outcome: "ok",
        durationMs: 1,
      }),
      false,
    );
    assert.equal(
      auditDbToolCall(db, {
        tool: "db_list_databases",
        args: {},
        outcome: "ok",
        durationMs: 1,
        result: { servers: [] },
      }),
      true,
    );
    const entries = listAudit(db, 10);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]!.action, "db.db_list_databases");
    assert.equal(entries[1]!.action, "db.db_list_tables");
    const details = entries[1]!.details as Record<string, unknown>;
    assert.equal(details.server, "remote");
    assert.equal("sqlSha256" in details, false);
    assert.equal("sqlChars" in details, false);
    assert.equal(JSON.stringify(entries).includes("не_должен_логироваться"), false);
    assert.equal(JSON.stringify(entries).includes("orders"), false, "имена таблиц и результаты не логируются");
  });
});
