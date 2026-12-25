import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMemoryConfirmBody,
  findMemoryConflicts,
  type MemoryConflictCandidate,
} from "../lib/memory-ui";

function record(overrides: Partial<MemoryConflictCandidate> & { id: string }): MemoryConflictCandidate {
  return {
    scope: "global",
    projectId: null,
    kind: "fact",
    subject: "стиль-ответов",
    value: "коротко",
    status: "active",
    expiresAt: null,
    ...overrides,
  };
}

const target = {
  id: "new",
  scope: "global",
  projectId: null,
  kind: "fact",
  subject: "стиль-ответов",
};

test("findMemoryConflicts: только та же область/проект/вид/subject и active или confirmed", () => {
  const memories: MemoryConflictCandidate[] = [
    record({ id: "active" }),
    record({ id: "confirmed", status: "confirmed" }),
    record({ id: "other-subject", subject: "другая-тема" }),
    record({ id: "project", scope: "project", projectId: "p1" }),
    record({ id: "other-kind", kind: "preference" }),
    record({ id: "expired", expiresAt: 1_000 }),
    record({ id: "expires-now", expiresAt: 2_000 }),
    record({ id: "future", expiresAt: 2_001 }),
    record({ id: "superseded", status: "superseded" }),
    record({ id: "deleted", status: "deleted" }),
    record({ id: "proposed", status: "proposed" }),
    record({ id: "new", status: "proposed" }),
  ];
  assert.deepEqual(
    findMemoryConflicts(memories, target, 2_000).map((item) => item.id),
    ["active", "confirmed", "future"],
  );
});

test("findMemoryConflicts: проектная область изолирована от глобальной", () => {
  const memories: MemoryConflictCandidate[] = [
    record({ id: "global" }),
    record({ id: "p1", scope: "project", projectId: "p1" }),
    record({ id: "p2", scope: "project", projectId: "p2" }),
    record({ id: "p1-null-expiry", scope: "project", projectId: "p1", expiresAt: null }),
  ];
  const projectTarget = { id: "new", scope: "project", projectId: "p1", kind: "fact", subject: "стиль-ответов" };
  assert.deepEqual(
    findMemoryConflicts(memories, projectTarget, 500).map((item) => item.id),
    ["p1", "p1-null-expiry"],
  );
  assert.deepEqual(findMemoryConflicts(memories, target, 500).map((item) => item.id), ["global"]);
});

test("buildMemoryConfirmBody: без конфликтов не отправляет разрешение на замещение", () => {
  const body = buildMemoryConfirmBody(3);
  assert.deepEqual(body, { action: "confirm", expectedVersion: 3 });
  assert.equal(Object.hasOwn(body, "supersedeConflictIds"), false);
  assert.deepEqual(buildMemoryConfirmBody(3, []), { action: "confirm", expectedVersion: 3 });
});

test("buildMemoryConfirmBody: очищает, дедуплицирует и сохраняет порядок явного списка", () => {
  const ids = [" mem_b ", "mem_a", "mem_b", "  ", "mem_a"];
  const snapshot = [...ids];
  const body = buildMemoryConfirmBody(7, ids);
  assert.deepEqual(body, {
    action: "confirm",
    expectedVersion: 7,
    supersedeConflictIds: ["mem_b", "mem_a"],
  });
  assert.deepEqual(ids, snapshot);
});
