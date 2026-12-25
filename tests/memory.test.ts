import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  MemoryError,
  confirmMemory,
  createMemory,
  expireMemories,
  forgetMemory,
  listMemories,
  rejectMemory,
  retrieveMemories,
} from "../lib/memory";

const NOW = 1_700_000_000_000;
const dir = mkdtempSync(path.join(tmpdir(), "local-ai-memory-"));
const db: AppDatabase = openAppDatabase(dir);

after(() => {
  if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

function expectError(code: string, fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => error instanceof MemoryError && error.code === code);
}

function insertActive(overrides: Partial<Parameters<typeof createMemory>[1]> = {}) {
  return createMemory(db, {
    scope: "global",
    kind: "preference",
    subject: `pref_${Math.random().toString(36).slice(2)}`,
    value: "Отвечать по-русски",
    sourceId: "message:1",
    explicit: true,
    now: NOW,
    ...overrides,
  }).memory;
}

test("MEM: автоматически создаётся только proposed; явное действие активирует запись", () => {
  const proposed = createMemory(db, {
    scope: "global",
    kind: "fact",
    subject: "Company_Name",
    value: "  Обувная   компания  ",
    sourceId: "message:10",
    now: NOW,
  });
  assert.equal(proposed.memory.status, "proposed");
  assert.equal(proposed.memory.value, "Обувная компания");
  assert.equal(proposed.memory.subject, "company_name");
  assert.equal(proposed.memory.version, 1);
  assert.equal(proposed.memory.lastConfirmedAt, null);
  assert.equal(proposed.conflicts.length, 0);

  const explicit = createMemory(db, {
    scope: "project",
    projectId: "bestportal",
    kind: "decision",
    subject: "package_manager",
    value: "npm",
    sourceId: "message:11",
    explicit: true,
    now: NOW + 1,
  });
  assert.equal(explicit.memory.status, "active");
  assert.equal(explicit.memory.projectId, "bestportal");
  assert.equal(explicit.memory.lastConfirmedAt, NOW + 1);

  assert.equal(retrieveMemories(db, { scope: "global", now: NOW }).some((m) => m.id === proposed.memory.id), false);
  assert.equal(
    retrieveMemories(db, { scope: "project", projectId: "bestportal", now: NOW }).some(
      (m) => m.id === explicit.memory.id,
    ),
    true,
  );
});

test("MEM: чувствительные данные требуют явного согласия, а аудит не содержит value", () => {
  const secretValue = "СЕКРЕТНОЕ_ЗНАЧЕНИЕ_ДЛЯ_ПРОВЕРКИ_123";
  expectError("MEMORY_SENSITIVE_REQUIRES_EXPLICIT", () =>
    createMemory(db, {
      scope: "global",
      kind: "fact",
      subject: "private_note",
      value: secretValue,
      sourceId: "message:20",
      sensitivity: "sensitive",
      now: NOW,
    }),
  );

  const saved = createMemory(db, {
    scope: "global",
    kind: "fact",
    subject: "private_note",
    value: secretValue,
    sourceId: "message:21",
    sensitivity: "sensitive",
    explicit: true,
    now: NOW,
  });
  assert.equal(saved.memory.status, "active");

  const audit = db.prepare("SELECT details_json FROM audit_log WHERE target = ?").all(saved.memory.id) as Array<{
    details_json: string | null;
  }>;
  assert.ok(audit.length >= 1);
  for (const row of audit) assert.equal(String(row.details_json ?? "").includes(secretValue), false);

  forgetMemory(db, saved.memory.id);
});

test("MEM: валидация scope, subject, value, source и expiresAt", () => {
  expectError("MEMORY_INVALID_INPUT", () =>
    createMemory(db, {
      scope: "global",
      projectId: "unexpected",
      kind: "fact",
      subject: "valid_subject",
      value: "x",
      sourceId: "s",
      now: NOW,
    }),
  );
  expectError("MEMORY_INVALID_INPUT", () =>
    createMemory(db, {
      scope: "project",
      kind: "fact",
      subject: "valid_subject",
      value: "x",
      sourceId: "s",
      now: NOW,
    }),
  );
  expectError("MEMORY_INVALID_INPUT", () =>
    createMemory(db, {
      scope: "global",
      kind: "fact",
      subject: "плохой субъект",
      value: "x",
      sourceId: "s",
      now: NOW,
    }),
  );
  expectError("MEMORY_INVALID_INPUT", () =>
    createMemory(db, {
      scope: "global",
      kind: "fact",
      subject: "valid_subject",
      value: "   ",
      sourceId: "s",
      now: NOW,
    }),
  );
  expectError("MEMORY_INVALID_INPUT", () =>
    createMemory(db, {
      scope: "global",
      kind: "fact",
      subject: "valid_subject",
      value: "x".repeat(8001),
      sourceId: "s",
      now: NOW,
    }),
  );
  expectError("MEMORY_INVALID_INPUT", () =>
    createMemory(db, {
      scope: "global",
      kind: "fact",
      subject: "valid_subject",
      value: "x",
      sourceId: "s",
      expiresAt: NOW,
      now: NOW,
    }),
  );
});

test("MEM: confirm требует актуальную версию, переводит proposed -> active и повышает версию", () => {
  const created = createMemory(db, {
    scope: "global",
    kind: "term",
    subject: "остаток",
    value: "Количество на складе",
    sourceId: "doc:glossary:1",
    now: NOW,
  }).memory;
  assert.equal(created.status, "proposed");

  assert.throws(
    () => confirmMemory(db, { id: created.id, expectedVersion: created.version + 1, now: NOW + 10 }),
    (error: unknown) => error instanceof MemoryError && error.code === "MEMORY_VERSION_CONFLICT",
  );

  const confirmed = confirmMemory(db, { id: created.id, expectedVersion: created.version, now: NOW + 10 });
  assert.equal(confirmed.status, "active");
  assert.equal(confirmed.version, 2);
  assert.equal(confirmed.lastConfirmedAt, NOW + 10);

  expectError("MEMORY_STATE_INVALID", () =>
    confirmMemory(db, { id: created.id, expectedVersion: confirmed.version, now: NOW + 20 }),
  );
  assert.equal(forgetMemory(db, created.id), true);
  assert.equal(forgetMemory(db, created.id), false);
});

test("MEM: конфликт не перезаписывается молча и требует явного supersede", () => {
  const old = insertActive({
    scope: "project",
    projectId: "bestportal",
    kind: "preference",
    subject: "preferred_editor",
    value: "VS Code",
  });

  const duplicate = createMemory(db, {
    scope: "project",
    projectId: "bestportal",
    kind: "preference",
    subject: "preferred_editor",
    value: "VS Code",
    sourceId: "message:31",
    explicit: true,
    now: NOW + 1,
  });
  assert.equal(duplicate.memory.status, "proposed");
  assert.equal(duplicate.conflicts.length, 1);
  assert.equal(duplicate.conflicts[0].reason, "duplicate_value");
  expectError("MEMORY_CONFLICT_UNRESOLVED", () =>
    confirmMemory(db, { id: duplicate.memory.id, expectedVersion: 1, now: NOW + 2 }),
  );

  const replacement = createMemory(db, {
    scope: "project",
    projectId: "bestportal",
    kind: "preference",
    subject: "preferred_editor",
    value: "Neovim",
    sourceId: "message:32",
    explicit: true,
    now: NOW + 3,
  });
  assert.equal(replacement.memory.status, "proposed");
  assert.equal(replacement.conflicts[0].reason, "different_value");

  expectError("MEMORY_SUPERSEDE_INVALID", () =>
    confirmMemory(db, {
      id: replacement.memory.id,
      expectedVersion: 1,
      supersedeConflictIds: [duplicate.memory.id],
      now: NOW + 4,
    }),
  );

  const activated = confirmMemory(db, {
    id: replacement.memory.id,
    expectedVersion: 1,
    supersedeConflictIds: [old.id],
    now: NOW + 5,
  });
  assert.equal(activated.status, "active");

  const oldAfter = listMemories(db, { status: "superseded" }).find((m) => m.id === old.id);
  assert.ok(oldAfter);
  assert.equal(oldAfter.supersededBy, replacement.memory.id);
  assert.equal(oldAfter.version, 2);

  const active = retrieveMemories(db, {
    scope: "project",
    projectId: "bestportal",
    query: "editor",
    now: NOW + 6,
  });
  assert.deepEqual(active.map((m) => m.id), [replacement.memory.id]);

  forgetMemory(db, replacement.memory.id);
  const oldDetached = listMemories(db, { status: "superseded" }).find((m) => m.id === old.id);
  assert.ok(oldDetached);
  assert.equal(oldDetached.supersededBy, null);
  forgetMemory(db, old.id);
});

test("MEM: reject/expire/forget удаляют запись из retrieval, но не стирают историю молча", () => {
  const proposed = insertActive({
    subject: "reject_me",
    explicit: false,
    now: NOW,
  });
  const rejected = rejectMemory(db, { id: proposed.id, expectedVersion: 1, now: NOW + 1 });
  assert.equal(rejected.status, "deleted");
  assert.equal(rejected.version, 2);
  assert.equal(retrieveMemories(db, { scope: "global", query: "reject_me", now: NOW + 2 }).length, 0);

  const active = insertActive({ subject: "reject_active" });
  expectError("MEMORY_STATE_INVALID", () =>
    rejectMemory(db, { id: active.id, expectedVersion: active.version, now: NOW + 1 }),
  );

  const expiring = insertActive({
    subject: "expiring_fact",
    value: "временный факт",
    expiresAt: NOW + 100,
    now: NOW,
  });
  assert.equal(expireMemories(db, NOW + 50), 0);
  assert.equal(retrieveMemories(db, { scope: "global", query: "временный", now: NOW + 50 }).length, 1);
  assert.equal(expireMemories(db, NOW + 100), 1);
  assert.equal(listMemories(db, { status: "expired" }).some((m) => m.id === expiring.id), true);
  expectError("MEMORY_EXPIRED", () => {
    const expiredProposed = insertActive({ subject: "will_expire_proposed", explicit: false, expiresAt: NOW + 200 });
    confirmMemory(db, { id: expiredProposed.id, expectedVersion: 1, now: NOW + 200 });
  });

  assert.equal(forgetMemory(db, expiring.id), true);
  assert.equal(listMemories(db, {}).some((m) => m.id === expiring.id), false);
  forgetMemory(db, rejected.id);
  forgetMemory(db, active.id);
});

test("MEM: project retrieval видит global + свой project, но не чужой scope", () => {
  const global = insertActive({ subject: "global_language", value: "русский язык" });
  const alpha = insertActive({
    scope: "project",
    projectId: "alpha",
    kind: "fact",
    subject: "alpha_port",
    value: "порт 3010",
  });
  const beta = insertActive({
    scope: "project",
    projectId: "beta",
    kind: "fact",
    subject: "beta_port",
    value: "порт 3011",
  });

  const alphaIds = retrieveMemories(db, { scope: "project", projectId: "alpha", now: NOW }).map((m) => m.id);
  assert.ok(alphaIds.includes(global.id));
  assert.ok(alphaIds.includes(alpha.id));
  assert.equal(alphaIds.includes(beta.id), false);

  const globalIds = retrieveMemories(db, { scope: "global", now: NOW }).map((m) => m.id);
  assert.ok(globalIds.includes(global.id));
  assert.equal(globalIds.includes(alpha.id), false);

  expectError("MEMORY_INVALID_INPUT", () => retrieveMemories(db, { scope: "global", projectId: "alpha", now: NOW }));

  for (const id of [global.id, alpha.id, beta.id]) forgetMemory(db, id);
});

test("MEM: retrieval ранжирует лексические совпадения и соблюдает limit", () => {
  const first = insertActive({ subject: "sql_style", value: "SELECT only, lower case keywords", kind: "preference" });
  const second = insertActive({ subject: "report_style", value: "Краткие отчёты по продажам", kind: "preference" });
  const third = insertActive({ subject: "sql_ru", value: "По-русски объяснять SQL", kind: "preference" });

  const hits = retrieveMemories(db, { scope: "global", query: "SQL", now: NOW + 1 });
  assert.equal(hits[0].id, third.id);
  assert.ok(hits.some((m) => m.id === first.id));
  assert.equal(hits.some((m) => m.id === second.id), false);
  assert.equal(retrieveMemories(db, { scope: "global", query: "SQL", now: NOW + 1, limit: 1 }).length, 1);
  assert.equal(retrieveMemories(db, { scope: "global", query: "несуществующийтермин", now: NOW + 1 }).length, 0);

  for (const id of [first.id, second.id, third.id]) forgetMemory(db, id);
});
