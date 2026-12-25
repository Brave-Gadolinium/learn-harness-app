import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  authenticateOwner,
  clearLoginFailures,
  createOwner,
  createSession,
  deriveCsrfToken,
  getLoginThrottle,
  getOwner,
  hashPassword,
  hashSessionToken,
  isOwnerInitialized,
  listAudit,
  passwordPolicyError,
  registerLoginFailure,
  revokeAllSessions,
  revokeSessionById,
  revokeSessionByToken,
  sessionTimeoutPolicy,
  validateSessionToken,
  verifyCsrfToken,
  verifyPassword,
  writeAudit,
} from "../lib/auth";

const PASSWORD = "Корректный-длинный-пароль-2026!";
const NOW = 1_800_000_000_000;

function withDb(fn: (db: AppDatabase, dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-auth-"));
  const db = openAppDatabase(dir);
  try {
    fn(db, dir);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("app-db: существующая история сохраняется, миграции аддитивны и идемпотентны", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-legacy-"));
  const file = path.join(dir, "local-assistant.sqlite");
  try {
    const legacy = new Database(file);
    legacy.pragma("journal_mode = WAL");
    legacy.exec(`
      CREATE TABLE chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, model TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
        content TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX messages_chat_time ON messages(chat_id, created_at, id);
      INSERT INTO chats (title, model, created_at, updated_at) VALUES ('Legacy', 'qwen3:8b', '2026-01-01', '2026-01-01');
      INSERT INTO messages (chat_id, role, content, model, created_at) VALUES (1, 'user', 'старое сообщение', NULL, '2026-01-01');
    `);
    legacy.close();

    const migrated = openAppDatabase(dir);
    assert.equal((migrated.prepare("SELECT COUNT(*) AS c FROM chats").get() as { c: number }).c, 1);
    assert.equal((migrated.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c, 1);
    assert.equal((migrated.prepare("SELECT content FROM messages WHERE id = 1").get() as { content: string }).content, "старое сообщение");
    assert.equal((migrated.prepare("SELECT COUNT(*) AS c FROM schema_migrations").get() as { c: number }).c, 10);
    assert.equal(migrated.pragma("user_version", { simple: true }), 10);
    migrated.close();

    const reopened = openAppDatabase(dir);
    assert.equal((reopened.prepare("SELECT COUNT(*) AS c FROM schema_migrations").get() as { c: number }).c, 10);
    assert.equal((reopened.prepare("SELECT COUNT(*) AS c FROM chats").get() as { c: number }).c, 1);
    assert.equal(isOwnerInitialized(reopened), false);
    reopened.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("пароль: политика, соленый scrypt-хеш и проверка", () => {
  assert.ok(passwordPolicyError("short"));
  assert.ok(passwordPolicyError("aaaaaaaaaaaaaaaa"));
  assert.ok(passwordPolicyError("123456789012"));
  assert.equal(passwordPolicyError(PASSWORD), null);

  const first = hashPassword(PASSWORD);
  const second = hashPassword(PASSWORD);
  assert.match(first, /^scrypt\$32768\$8\$1\$/);
  assert.notEqual(first, second);
  assert.equal(first.includes(PASSWORD), false);
  assert.equal(verifyPassword(PASSWORD, first), true);
  assert.equal(verifyPassword(`${PASSWORD}x`, first), false);
  assert.equal(verifyPassword(PASSWORD, "plain-text"), false);
  assert.equal(verifyPassword(PASSWORD, "scrypt$1$1$1$bad$bad"), false);
});

test("владелец один; пароль в БД не хранится открытым текстом", () => {
  withDb((db) => {
    assert.equal(isOwnerInitialized(db), false);
    assert.equal(getOwner(db), null);
    const owner = createOwner(db, { name: "  Владелец  ", password: PASSWORD }, NOW);
    assert.equal(owner.name, "Владелец");
    assert.equal(isOwnerInitialized(db), true);
    assert.equal(getOwner(db)?.passwordHash.includes(PASSWORD), false);
    const raw = db.prepare("SELECT password_hash FROM owner WHERE id = 1").get() as { password_hash: string };
    assert.equal(raw.password_hash.includes(PASSWORD), false);
    assert.throws(() => createOwner(db, { name: "Второй", password: "Ещё-один-длинный-пароль-2026!" }), /OWNER_ALREADY_INITIALIZED/);
    assert.equal(authenticateOwner(db, "неверный")?.id, undefined);
    assert.equal(authenticateOwner(db, PASSWORD)?.name, "Владелец");
  });
});

test("сессия: случайный токен, в БД только hash, CSRF привязан к токену", () => {
  withDb((db) => {
    const owner = createOwner(db, { name: "Владелец", password: PASSWORD }, NOW);
    const a = createSession(db, owner, { now: NOW, ttlMs: 10_000, idleMs: 5_000 });
    const b = createSession(db, owner, { now: NOW, ttlMs: 10_000, idleMs: 5_000 });
    assert.notEqual(a.token, b.token);
    assert.ok(a.token.length >= 43);
    assert.equal(a.session.tokenHash, hashSessionToken(a.token));
    assert.notEqual(a.session.tokenHash, a.token);
    assert.equal(a.csrfToken, deriveCsrfToken(a.token));
    assert.notEqual(a.csrfToken, b.csrfToken);
    const raw = db.prepare("SELECT token_hash FROM sessions WHERE id = ?").get(a.session.sessionId) as { token_hash: string };
    assert.equal(raw.token_hash, hashSessionToken(a.token));
    assert.equal(raw.token_hash.includes(a.token), false);

    const ctx = validateSessionToken(db, a.token, NOW + 100, { ttlMs: 10_000, idleMs: 5_000 });
    assert.ok(ctx);
    assert.equal(ctx?.sessionId, a.session.sessionId);
    assert.equal(verifyCsrfToken(ctx!, a.csrfToken), true);
    assert.equal(verifyCsrfToken(ctx!, b.csrfToken), false);
    assert.equal(verifyCsrfToken(ctx!, null), false);
    assert.equal(verifyCsrfToken(ctx!, a.csrfToken.slice(0, -1)), false);
    assert.equal(validateSessionToken(db, "not-a-real-token".repeat(4), NOW), null);
  });
});

test("сессия: absolute expiry, idle expiry, sliding renewal и отзыв", () => {
  withDb((db) => {
    const owner = createOwner(db, { name: "Владелец", password: PASSWORD }, NOW);
    const policy = { ttlMs: 10_000, idleMs: 2_000 };
    const absolutePolicy = { ttlMs: 10_000, idleMs: 50_000 };

    const expiring = createSession(db, owner, { now: NOW, ...absolutePolicy });
    assert.equal(validateSessionToken(db, expiring.token, NOW + 9_999, absolutePolicy) !== null, true);
    assert.equal(validateSessionToken(db, expiring.token, NOW + 10_000, absolutePolicy), null);

    const idle = createSession(db, owner, { now: NOW, ...policy });
    assert.equal(validateSessionToken(db, idle.token, NOW + 2_000, policy), null);

    const sliding = createSession(db, owner, { now: NOW, ttlMs: 10_000, idleMs: 2_000 });
    const first = validateSessionToken(db, sliding.token, NOW + 1_500, policy);
    assert.ok(first);
    assert.equal(first?.idleExpiresAt, NOW + 3_500);
    const second = validateSessionToken(db, sliding.token, NOW + 3_000, policy);
    assert.ok(second, "скользящее окно продлено после активности");
    assert.equal(second?.idleExpiresAt, Math.min(NOW + 5_000, NOW + 10_000));
    assert.equal(validateSessionToken(db, sliding.token, NOW + 10_001, policy), null);

    const byToken = createSession(db, owner, { now: NOW, ...policy });
    assert.equal(revokeSessionByToken(db, byToken.token, NOW + 1), true);
    assert.equal(revokeSessionByToken(db, byToken.token, NOW + 2), false);
    assert.equal(validateSessionToken(db, byToken.token, NOW + 10, policy), null);

    const byId = createSession(db, owner, { now: NOW, ...policy });
    assert.equal(validateSessionToken(db, byId.token, NOW + 10, policy) !== null, true);
    assert.equal(revokeSessionById(db, byId.session.sessionId, NOW + 20), true);
    assert.equal(validateSessionToken(db, byId.token, NOW + 30, policy), null);

    const one = createSession(db, owner, { now: NOW, ...policy });
    const two = createSession(db, owner, { now: NOW, ...policy });
    assert.equal(revokeAllSessions(db, 1, NOW + 40) >= 2, true);
    assert.equal(validateSessionToken(db, one.token, NOW + 50, policy), null);
    assert.equal(validateSessionToken(db, two.token, NOW + 50, policy), null);
  });
});

test("политика таймаутов сессии ограничена безопасными диапазонами", () => {
  assert.deepEqual(sessionTimeoutPolicy({}), { ttlMs: 12 * 3600_000, idleMs: 3600_000 });
  assert.deepEqual(sessionTimeoutPolicy({ SESSION_TTL_HOURS: "24", SESSION_IDLE_MINUTES: "15" }), { ttlMs: 24 * 3600_000, idleMs: 15 * 60_000 });
  assert.deepEqual(sessionTimeoutPolicy({ SESSION_TTL_HOURS: "9999", SESSION_IDLE_MINUTES: "-1" }), { ttlMs: 12 * 3600_000, idleMs: 3600_000 });
});

test("throttle: пятая ошибка блокирует, блокировка истекает, успех очищает счетчик", () => {
  withDb((db) => {
    assert.equal(getLoginThrottle(db, NOW).allowed, true);
    for (let i = 0; i < 4; i += 1) {
      const state = registerLoginFailure(db, NOW + i);
      assert.equal(state.allowed, true);
      assert.equal(state.failures, i + 1);
    }
    const locked = registerLoginFailure(db, NOW + 10);
    assert.equal(locked.allowed, false);
    assert.equal(locked.failures, 5);
    assert.equal(locked.retryAfterSeconds, 15 * 60);
    const blocked = getLoginThrottle(db, NOW + 10);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds > 0);
    assert.equal(getLoginThrottle(db, NOW + 10 + 15 * 60_000 - 1).allowed, false);
    assert.equal(getLoginThrottle(db, NOW + 10 + 15 * 60_000).allowed, true);

    const afterLock = registerLoginFailure(db, NOW + 10 + 15 * 60_000);
    assert.equal(afterLock.allowed, true);
    assert.equal(afterLock.failures, 1);
    clearLoginFailures(db);
    assert.equal(getLoginThrottle(db, NOW + 20).failures, 0);
  });
});

test("audit: структурированная запись без паролей и токенов", () => {
  withDb((db) => {
    writeAudit(db, { action: "auth.login", result: "failure", actor: "anonymous", target: "owner", details: { reason: "invalid_credentials" }, at: NOW });
    writeAudit(db, { action: "auth.logout", result: "success", actor: "owner", at: NOW + 1 });
    const rows = listAudit(db, 10);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].action, "auth.logout");
    assert.equal(rows[1].result, "failure");
    assert.deepEqual(rows[1].details, { reason: "invalid_credentials" });
    const serialized = JSON.stringify(rows);
    assert.equal(serialized.includes(PASSWORD), false);
  });
});
