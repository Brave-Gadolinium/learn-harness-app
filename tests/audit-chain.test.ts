import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  AUDIT_CHAIN_HMAC_KEY_FILE_ENV,
  AUDIT_CHAIN_HMAC_KEY_ENV,
  AUDIT_CHAIN_GENESIS,
  AuditChainKeyError,
  appendAuditEntry,
  auditEntryHash,
  ensureAuditChain,
  normalizeAuditChainKey,
  verifyAuditChain,
  type AuditChainRecord,
} from "../lib/audit-chain";
import { listAudit, writeAudit } from "../lib/auth";
import { protectDpapiSecret, serializeDpapiEnvelope } from "../lib/dpapi";

function withDb(fn: (db: AppDatabase, dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "local-ai-audit-chain-"));
  const db = openAppDatabase(dir);
  try {
    fn(db, dir);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedAudit(db: AppDatabase, count: number): void {
  for (let i = 1; i <= count; i += 1) {
    writeAudit(db, {
      at: 1_700_000_000_000 + i,
      actor: "owner",
      action: `audit.test_${i}`,
      target: `target-${i}`,
      result: "success",
      requestId: `request-${i}`,
      details: { step: i, note: "тест" },
    });
  }
}

function rows(db: AppDatabase): Array<{
  id: number;
  prev_hash: string | null;
  entry_hash: string | null;
}> {
  return db
    .prepare("SELECT id, prev_hash, entry_hash FROM audit_log ORDER BY id")
    .all() as Array<{ id: number; prev_hash: string | null; entry_hash: string | null }>;
}

test("AUDIT-CHAIN-01: записи аудита образуют цепочку, head обновляется, listAudit не изменился", () => {
  withDb((db) => {
    const empty = verifyAuditChain(db);
    assert.deepEqual(empty, { ok: true, checked: 0, lastId: null, lastHash: AUDIT_CHAIN_GENESIS });
    const head = db.prepare("SELECT last_id, last_hash FROM audit_chain_head WHERE id = 1").get() as {
      last_id: number;
      last_hash: string;
    };
    assert.deepEqual(head, { last_id: 0, last_hash: AUDIT_CHAIN_GENESIS });

    db.transaction(() => {
      writeAudit(db, {
        at: 1_700_000_000_001,
        actor: "owner",
        action: "audit.first",
        target: "t1",
        result: "success",
        requestId: "req-1",
        details: { b: 2, a: 1 },
      });
      writeAudit(db, {
        at: 1_700_000_000_002,
        actor: "anonymous",
        action: "audit.second",
        result: "denied",
      });
    })();
    writeAudit(db, {
      at: 1_700_000_000_003,
      actor: "system:retention",
      action: "audit.third",
      target: "t3",
      result: "failure",
      details: { nested: { ok: false }, count: 123 },
    });

    const all = rows(db);
    assert.equal(all.length, 3);
    assert.equal(all[0].prev_hash, AUDIT_CHAIN_GENESIS);
    assert.match(all[0].entry_hash ?? "", /^[a-f0-9]{64}$/);
    assert.equal(all[1].prev_hash, all[0].entry_hash);
    assert.equal(all[2].prev_hash, all[1].entry_hash);
    assert.equal(new Set(all.map((row) => row.entry_hash)).size, 3);

    const verified = verifyAuditChain(db);
    assert.equal(verified.ok, true);
    if (verified.ok) {
      assert.equal(verified.checked, 3);
      assert.equal(verified.lastId, all[2].id);
      assert.equal(verified.lastHash, all[2].entry_hash);
    }
    const updatedHead = db.prepare("SELECT last_id, last_hash FROM audit_chain_head WHERE id = 1").get() as {
      last_id: number;
      last_hash: string;
    };
    assert.equal(updatedHead.last_id, all[2].id);
    assert.equal(updatedHead.last_hash, all[2].entry_hash);

    const listed = listAudit(db, 10);
    assert.equal(listed.length, 3);
    assert.equal(listed[0].action, "audit.third");
    assert.deepEqual(listed[0].details, { nested: { ok: false }, count: 123 });
    assert.deepEqual(listed[2].details, { a: 1, b: 2 });
  });
});

test("AUDIT-CHAIN-02: миграция v8→v10 достраивает цепочку существующих записей", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "local-ai-audit-chain-legacy-"));
  try {
    const legacy = new Database(path.join(dir, "local-assistant.sqlite"));
    legacy.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations (version, name, applied_at) VALUES
        (1, 'core_chat_history', '2026-01-01T00:00:00.000Z'),
        (2, 'owner_sessions_audit', '2026-01-01T00:00:00.000Z'),
        (3, 'durable_jobs_queue', '2026-01-01T00:00:00.000Z'),
        (4, 'approval_epoch_and_bindings', '2026-01-01T00:00:00.000Z'),
        (5, 'managed_memories', '2026-01-01T00:00:00.000Z'),
        (6, 'knowledge_fts5_index', '2026-01-01T00:00:00.000Z'),
        (7, 'workspace_staging_and_apply', '2026-01-01T00:00:00.000Z'),
        (8, 'knowledge_chunk_embeddings', '2026-01-01T00:00:00.000Z');
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        result TEXT NOT NULL,
        request_id TEXT,
        details_json TEXT
      );
      INSERT INTO audit_log (at, actor, action, target, result, request_id, details_json)
      VALUES (1700000000001, 'owner', 'legacy.one', 't1', 'success', 'r1', '{"step":1}');
      INSERT INTO audit_log (at, actor, action, target, result, request_id, details_json)
      VALUES (1700000000002, 'owner', 'legacy.two', NULL, 'denied', NULL, NULL);
    `);
    legacy.pragma("user_version = 8");
    legacy.close();

    const db = openAppDatabase(dir);
    try {
      const count = db.prepare("SELECT COUNT(*) AS c FROM schema_migrations").get() as { c: number };
      assert.equal(count.c, 10);
      assert.equal(db.pragma("user_version", { simple: true }), 10);
      const all = rows(db);
      assert.equal(all.length, 2);
      assert.equal(all[0].prev_hash, AUDIT_CHAIN_GENESIS);
      assert.match(all[0].entry_hash ?? "", /^[a-f0-9]{64}$/);
      assert.equal(all[1].prev_hash, all[0].entry_hash);
      const verified = verifyAuditChain(db);
      assert.equal(verified.ok, true);
      if (verified.ok) {
        assert.equal(verified.checked, 2);
        assert.equal(verified.lastId, all[1].id);
      }
      const head = db.prepare("SELECT last_id, last_hash FROM audit_chain_head WHERE id = 1").get() as {
        last_id: number;
        last_hash: string;
      };
      assert.equal(head.last_id, all[1].id);
      assert.equal(head.last_hash, all[1].entry_hash);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AUDIT-CHAIN-03: изменение содержимого или удаление строки обнаруживается", () => {
  withDb((db) => {
    seedAudit(db, 4);
    const all = rows(db);

    db.prepare("UPDATE audit_log SET actor = 'attacker' WHERE id = ?").run(all[1].id);
    const contentTamper = verifyAuditChain(db);
    assert.equal(contentTamper.ok, false);
    if (!contentTamper.ok) {
      assert.equal(contentTamper.reason, "AUDIT_CHAIN_ENTRY_HASH_MISMATCH");
      assert.equal(contentTamper.brokenAtId, all[1].id);
      assert.equal(contentTamper.checked, 1);
    }
  });
  withDb((db) => {
    seedAudit(db, 4);
    const all = rows(db);
    db.prepare("DELETE FROM audit_log WHERE id = ?").run(all[1].id);
    const middleDelete = verifyAuditChain(db);
    assert.equal(middleDelete.ok, false);
    if (!middleDelete.ok) {
      assert.equal(middleDelete.reason, "AUDIT_CHAIN_PREV_MISMATCH");
      assert.equal(middleDelete.brokenAtId, all[2].id);
    }
  });
  withDb((db) => {
    seedAudit(db, 4);
    const all = rows(db);
    db.prepare("DELETE FROM audit_log WHERE id = ?").run(all[3].id);
    const tailDelete = verifyAuditChain(db);
    assert.equal(tailDelete.ok, false);
    if (!tailDelete.ok) {
      assert.equal(tailDelete.reason, "AUDIT_CHAIN_HEAD_MISMATCH");
      assert.equal(tailDelete.checked, 3);
    }
  });
  withDb((db) => {
    seedAudit(db, 2);
    const all = rows(db);
    db.prepare("UPDATE audit_log SET entry_hash = NULL WHERE id = ?").run(all[1].id);
    const missing = verifyAuditChain(db);
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.reason, "AUDIT_CHAIN_ROW_HASH_MISSING");
  });
});

test("AUDIT-CHAIN-04: ensureAuditChain достраивает только NULL-хеши, не исправляя подмену", () => {
  withDb((db) => {
    seedAudit(db, 2);
    db.prepare(
      `INSERT INTO audit_log (at, actor, action, target, result, request_id, details_json)
       VALUES (1700000000010, 'legacy', 'legacy.after', NULL, 'success', NULL, '{"x":1}')`,
    ).run();
    const before = verifyAuditChain(db);
    assert.equal(before.ok, false);
    if (!before.ok) {
      assert.equal(before.reason, "AUDIT_CHAIN_ROW_HASH_MISSING");
      assert.equal(before.brokenAtId, 3);
    }
    ensureAuditChain(db);
    assert.equal(verifyAuditChain(db).ok, true);

    db.prepare("UPDATE audit_log SET result = 'failure' WHERE id = 1").run();
    ensureAuditChain(db);
    const afterTamper = verifyAuditChain(db);
    assert.equal(afterTamper.ok, false);
    if (!afterTamper.ok) assert.equal(afterTamper.reason, "AUDIT_CHAIN_ENTRY_HASH_MISMATCH");
  });
});

test("AUDIT-CHAIN-05: два соединения с БД последовательно продолжают общую цепочку", () => {
  withDb((db, dir) => {
    const second = openAppDatabase(dir);
    try {
      for (let i = 1; i <= 10; i += 1) {
        writeAudit(db, {
          at: 1_700_000_100_000 + i,
          actor: "owner",
          action: `concurrent.a_${i}`,
          result: "success",
        });
        writeAudit(second, {
          at: 1_700_000_100_000 + i,
          actor: "system:worker",
          action: `concurrent.b_${i}`,
          result: "success",
        });
      }
      const verified = verifyAuditChain(db);
      assert.equal(verified.ok, true);
      if (verified.ok) assert.equal(verified.checked, 20);
    } finally {
      second.close();
    }
  });
});

const HMAC_KEY = "audit-chain-hmac-key-0123456789abcdef";
const OTHER_HMAC_KEY = "other-audit-chain-key-fedcba9876543210";

function hmacRecord(index: number): AuditChainRecord {
  return {
    at: 1_700_000_200_000 + index,
    actor: "owner",
    action: `hmac.audit_${index}`,
    target: "sensitive-target",
    result: "success",
    requestId: `hmac-request-${index}`,
    detailsJson: JSON.stringify({ step: index, note: "секрет" }),
  };
}

test("AUDIT-CHAIN-06: opt-in HMAC защищает новые записи и запрещает переход назад к sha256", () => {
  withDb((db) => {
    appendAuditEntry(db, hmacRecord(1));
    appendAuditEntry(db, hmacRecord(2), { hmacKey: HMAC_KEY });
    appendAuditEntry(db, hmacRecord(3), { hmacKey: HMAC_KEY });
    const algorithms = db
      .prepare("SELECT hash_alg FROM audit_log ORDER BY id")
      .all() as Array<{ hash_alg: string }>;
    assert.deepEqual(
      algorithms.map((row) => row.hash_alg),
      ["sha256", "hmac-sha256", "hmac-sha256"],
    );

    const verified = verifyAuditChain(db, { hmacKey: HMAC_KEY });
    assert.equal(verified.ok, true);
    if (verified.ok) assert.equal(verified.checked, 3);

    const withoutKey = verifyAuditChain(db, { hmacKey: null });
    assert.equal(withoutKey.ok, false);
    if (!withoutKey.ok) {
      assert.equal(withoutKey.reason, "AUDIT_CHAIN_KEY_REQUIRED");
      assert.equal(withoutKey.checked, 1);
      assert.equal(withoutKey.brokenAtId, 2);
    }

    const wrongKey = verifyAuditChain(db, { hmacKey: OTHER_HMAC_KEY });
    assert.equal(wrongKey.ok, false);
    if (!wrongKey.ok) {
      assert.equal(wrongKey.reason, "AUDIT_CHAIN_ENTRY_HASH_MISMATCH");
      assert.equal(wrongKey.checked, 1);
      assert.equal(wrongKey.brokenAtId, 2);
    }

    db.prepare("UPDATE audit_log SET actor = 'attacker' WHERE id = 3").run();
    const tampered = verifyAuditChain(db, { hmacKey: HMAC_KEY });
    assert.equal(tampered.ok, false);
    if (!tampered.ok) {
      assert.equal(tampered.reason, "AUDIT_CHAIN_ENTRY_HASH_MISMATCH");
      assert.equal(tampered.checked, 2);
      assert.equal(tampered.brokenAtId, 3);
    }
  });
});

test("AUDIT-CHAIN-07: подмена алгоритма/head обнаруживается при проверке с ключом", () => {
  withDb((db) => {
    appendAuditEntry(db, hmacRecord(1), { hmacKey: HMAC_KEY });
    appendAuditEntry(db, hmacRecord(2), { hmacKey: HMAC_KEY });
    const stored = db
      .prepare(
        `SELECT id, at, actor, action, target, result, request_id, details_json, prev_hash, entry_hash
           FROM audit_log ORDER BY id`,
      )
      .all() as Array<{
      id: number;
      at: number;
      actor: string;
      action: string;
      target: string | null;
      result: string;
      request_id: string | null;
      details_json: string | null;
      prev_hash: string;
      entry_hash: string;
    }>;
    const second = stored[1];
    const plainHash = auditEntryHash(stored[0].entry_hash, {
      at: second.at,
      actor: second.actor,
      action: second.action,
      target: second.target,
      result: second.result,
      requestId: second.request_id,
      detailsJson: second.details_json,
    });
    db.prepare("UPDATE audit_log SET hash_alg = 'sha256', entry_hash = ? WHERE id = ?").run(
      plainHash,
      second.id,
    );
    db.prepare("UPDATE audit_chain_head SET last_hash = ?, hash_alg = 'sha256' WHERE id = 1").run(plainHash);
    const downgraded = verifyAuditChain(db, { hmacKey: HMAC_KEY });
    assert.equal(downgraded.ok, false);
    if (!downgraded.ok) {
      assert.equal(downgraded.reason, "AUDIT_CHAIN_ALGORITHM_DOWNGRADE");
      assert.equal(downgraded.checked, 1);
      assert.equal(downgraded.brokenAtId, second.id);
    }
  });
  withDb((db) => {
    appendAuditEntry(db, hmacRecord(1), { hmacKey: HMAC_KEY });
    appendAuditEntry(db, hmacRecord(2), { hmacKey: HMAC_KEY });
    db.prepare("UPDATE audit_chain_head SET hash_alg = 'sha256' WHERE id = 1").run();
    const headTamper = verifyAuditChain(db, { hmacKey: HMAC_KEY });
    assert.equal(headTamper.ok, false);
    if (!headTamper.ok) {
      assert.equal(headTamper.reason, "AUDIT_CHAIN_HEAD_MISMATCH");
      assert.equal(headTamper.checked, 2);
    }
  });
});

test("AUDIT-CHAIN-08: ключ проверяется до записи, а env AUDIT_CHAIN_HMAC_KEY включает HMAC для writeAudit", () => {
  assert.equal(normalizeAuditChainKey(""), null);
  assert.equal(normalizeAuditChainKey(undefined), null);
  for (const bad of ["short", " ".repeat(40), "a".repeat(1025), `${"a".repeat(32)}\0`]) {
    assert.throws(() => normalizeAuditChainKey(bad), AuditChainKeyError);
  }
  assert.equal(normalizeAuditChainKey(HMAC_KEY), HMAC_KEY);

  withDb((db) => {
    assert.throws(
      () => appendAuditEntry(db, hmacRecord(1), { hmacKey: "short" }),
      AuditChainKeyError,
    );
    assert.equal((db.prepare("SELECT COUNT(*) AS c FROM audit_log").get() as { c: number }).c, 0);

    const previous = process.env[AUDIT_CHAIN_HMAC_KEY_ENV];
    process.env[AUDIT_CHAIN_HMAC_KEY_ENV] = HMAC_KEY;
    try {
      writeAudit(db, {
        at: 1_700_000_300_001,
        actor: "owner",
        action: "hmac.from_env",
        result: "success",
      });
      const stored = db.prepare("SELECT hash_alg FROM audit_log ORDER BY id DESC LIMIT 1").get() as {
        hash_alg: string;
      };
      assert.equal(stored.hash_alg, "hmac-sha256");
      assert.equal(verifyAuditChain(db).ok, true);
      const explicitOff = verifyAuditChain(db, { hmacKey: null });
      assert.equal(explicitOff.ok, false);
      if (!explicitOff.ok) assert.equal(explicitOff.reason, "AUDIT_CHAIN_KEY_REQUIRED");
    } finally {
      if (previous === undefined) delete process.env[AUDIT_CHAIN_HMAC_KEY_ENV];
      else process.env[AUDIT_CHAIN_HMAC_KEY_ENV] = previous;
    }
  });
});

test("AUDIT-CHAIN-09: при заданном ключе полностью открытая цепочка отклоняется, пока нет HMAC-записей", () => {
  withDb((db) => {
    assert.equal(verifyAuditChain(db, { hmacKey: HMAC_KEY }).ok, true);
    appendAuditEntry(db, hmacRecord(1), { hmacKey: null });
    const plainOnly = verifyAuditChain(db, { hmacKey: HMAC_KEY });
    assert.equal(plainOnly.ok, false);
    if (!plainOnly.ok) {
      assert.equal(plainOnly.reason, "AUDIT_CHAIN_KEY_UNUSED");
      assert.equal(plainOnly.checked, 1);
      assert.equal(plainOnly.brokenAtId, 1);
    }
    appendAuditEntry(db, hmacRecord(2), { hmacKey: HMAC_KEY });
    const transitioned = verifyAuditChain(db, { hmacKey: HMAC_KEY });
    assert.equal(transitioned.ok, true);
    if (transitioned.ok) assert.equal(transitioned.checked, 2);
  });
});

test("AUDIT-CHAIN-10: ключ читается из файла, env имеет приоритет, некорректный файл отклоняется до записи", () => {
  const keyDir = mkdtempSync(path.join(os.tmpdir(), "local-ai-audit-key-file-"));
  const keyFile = path.join(keyDir, "audit.key");
  const previousKey = process.env[AUDIT_CHAIN_HMAC_KEY_ENV];
  const previousFile = process.env[AUDIT_CHAIN_HMAC_KEY_FILE_ENV];
  try {
    writeFileSync(keyFile, `${HMAC_KEY}\n`, "utf8");
    delete process.env[AUDIT_CHAIN_HMAC_KEY_ENV];
    process.env[AUDIT_CHAIN_HMAC_KEY_FILE_ENV] = keyFile;

    withDb((db) => {
      writeAudit(db, {
        at: 1_700_000_400_001,
        actor: "owner",
        action: "hmac.key_file",
        result: "success",
      });
      const stored = db.prepare("SELECT hash_alg FROM audit_log ORDER BY id DESC LIMIT 1").get() as {
        hash_alg: string;
      };
      assert.equal(stored.hash_alg, "hmac-sha256");
      const verified = verifyAuditChain(db);
      assert.equal(verified.ok, true);
      if (verified.ok) assert.equal(verified.checked, 1);
      const explicitOff = verifyAuditChain(db, { hmacKey: null });
      assert.equal(explicitOff.ok, false);
      if (!explicitOff.ok) assert.equal(explicitOff.reason, "AUDIT_CHAIN_KEY_REQUIRED");
    });

    // Непустая env-переменная ключа важнее файла.
    process.env[AUDIT_CHAIN_HMAC_KEY_ENV] = OTHER_HMAC_KEY;
    withDb((db) => {
      writeAudit(db, {
        at: 1_700_000_400_002,
        actor: "owner",
        action: "hmac.env_precedence",
        result: "success",
      });
      assert.equal(verifyAuditChain(db, { hmacKey: OTHER_HMAC_KEY }).ok, true);
      const fileKeyMismatch = verifyAuditChain(db, { hmacKey: HMAC_KEY });
      assert.equal(fileKeyMismatch.ok, false);
      if (!fileKeyMismatch.ok) assert.equal(fileKeyMismatch.reason, "AUDIT_CHAIN_ENTRY_HASH_MISMATCH");
    });

    delete process.env[AUDIT_CHAIN_HMAC_KEY_ENV];
    writeFileSync(keyFile, "short\n", "utf8");
    withDb((db) => {
      assert.throws(
        () =>
          writeAudit(db, {
            at: 1_700_000_400_003,
            actor: "owner",
            action: "hmac.bad_key_file",
            result: "success",
          }),
        AuditChainKeyError,
      );
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM audit_log").get() as { c: number }).c, 0);
    });

    rmSync(keyFile, { force: true });
    withDb((db) => {
      assert.throws(
        () =>
          writeAudit(db, {
            at: 1_700_000_400_004,
            actor: "owner",
            action: "hmac.missing_key_file",
            result: "success",
          }),
        AuditChainKeyError,
      );
      assert.equal((db.prepare("SELECT COUNT(*) AS c FROM audit_log").get() as { c: number }).c, 0);
    });
  } finally {
    if (previousKey === undefined) delete process.env[AUDIT_CHAIN_HMAC_KEY_ENV];
    else process.env[AUDIT_CHAIN_HMAC_KEY_ENV] = previousKey;
    if (previousFile === undefined) delete process.env[AUDIT_CHAIN_HMAC_KEY_FILE_ENV];
    else process.env[AUDIT_CHAIN_HMAC_KEY_FILE_ENV] = previousFile;
    rmSync(keyDir, { recursive: true, force: true });
  }
});

test(
  "AUDIT-CHAIN-11: ключ в DPAPI-конверте расшифровывается для записи и проверки, повреждённый конверт отклоняется",
  { skip: process.platform !== "win32" },
  () => {
    const keyDir = mkdtempSync(path.join(os.tmpdir(), "local-ai-audit-dpapi-"));
    const keyFile = path.join(keyDir, "audit.dpapi");
    const previousKey = process.env[AUDIT_CHAIN_HMAC_KEY_ENV];
    const previousFile = process.env[AUDIT_CHAIN_HMAC_KEY_FILE_ENV];
    try {
      const envelope = protectDpapiSecret(HMAC_KEY);
      const serialized = serializeDpapiEnvelope(envelope);
      assert.equal(serialized.includes(HMAC_KEY), false);
      assert.equal(serialized.startsWith("dpapi-current-user/v1:"), true);
      writeFileSync(keyFile, serialized, "utf8");
      delete process.env[AUDIT_CHAIN_HMAC_KEY_ENV];
      process.env[AUDIT_CHAIN_HMAC_KEY_FILE_ENV] = keyFile;

      withDb((db) => {
        writeAudit(db, {
          at: 1_700_000_500_001,
          actor: "owner",
          action: "hmac.dpapi_first",
          result: "success",
        });
        writeAudit(db, {
          at: 1_700_000_500_002,
          actor: "owner",
          action: "hmac.dpapi_second",
          result: "success",
        });
        const verified = verifyAuditChain(db, { hmacKey: HMAC_KEY });
        assert.equal(verified.ok, true);
        if (verified.ok) assert.equal(verified.checked, 2);
        const noKey = verifyAuditChain(db, { hmacKey: null });
        assert.equal(noKey.ok, false);
        if (!noKey.ok) assert.equal(noKey.reason, "AUDIT_CHAIN_KEY_REQUIRED");

        // Повреждённый конверт с тем же префиксом не должен трактоваться как
        // открытый ключ и не должен добавлять запись в audit_log.
        writeFileSync(keyFile, "dpapi-current-user/v1:@@@\n", "utf8");
        assert.throws(
          () =>
            writeAudit(db, {
              at: 1_700_000_500_003,
              actor: "owner",
              action: "hmac.dpapi_corrupt",
              result: "success",
            }),
          AuditChainKeyError,
        );
        assert.equal((db.prepare("SELECT COUNT(*) AS c FROM audit_log").get() as { c: number }).c, 2);
      });

      // Валидный base64, но подменённый шифртекст: DPAPI не расшифрует его,
      // ошибка остаётся AuditChainKeyError без утечки значения.
      const tamperedBytes = Buffer.from(envelope.ciphertext, "base64");
      tamperedBytes[Math.floor(tamperedBytes.length / 2)] ^= 0xff;
      const tampered = tamperedBytes.toString("base64");
      writeFileSync(keyFile, `dpapi-current-user/v1:${tampered}\n`, "utf8");
      withDb((db) => {
        assert.throws(
          () =>
            writeAudit(db, {
              at: 1_700_000_500_004,
              actor: "owner",
              action: "hmac.dpapi_tampered",
              result: "success",
            }),
          (error: unknown) =>
            error instanceof AuditChainKeyError && !error.message.includes(HMAC_KEY),
        );
        assert.equal((db.prepare("SELECT COUNT(*) AS c FROM audit_log").get() as { c: number }).c, 0);
      });
    } finally {
      if (previousKey === undefined) delete process.env[AUDIT_CHAIN_HMAC_KEY_ENV];
      else process.env[AUDIT_CHAIN_HMAC_KEY_ENV] = previousKey;
      if (previousFile === undefined) delete process.env[AUDIT_CHAIN_HMAC_KEY_FILE_ENV];
      else process.env[AUDIT_CHAIN_HMAC_KEY_FILE_ENV] = previousFile;
      rmSync(keyDir, { recursive: true, force: true });
    }
  },
);
