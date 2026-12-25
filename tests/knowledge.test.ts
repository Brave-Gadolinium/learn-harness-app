import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  KnowledgeError,
  buildKnowledgeFtsQuery,
  chunkText,
  deleteKnowledgeSource,
  getKnowledgeSource,
  ingestKnowledgeText,
  listKnowledgeSources,
  markKnowledgeSourceStale,
  searchKnowledge,
  validateKnowledgeCitation,
} from "../lib/knowledge";

function withDb(fn: (db: AppDatabase) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "local-ai-knowledge-"));
  const db = openAppDatabase(dir);
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("RAG: FTS5 доступен, миграция v6 создает индекс и таблицы", () => {
  withDb((db) => {
    const version = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
    assert.equal(version.v, 10);
    const ftsMigration = db.prepare("SELECT name FROM schema_migrations WHERE version = 6").get() as
      | { name: string }
      | undefined;
    assert.equal(ftsMigration?.name, "knowledge_fts5_index");
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table','trigger') AND name LIKE 'knowledge_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    assert.ok(tables.some((row) => row.name === "knowledge_chunks_fts"));
    assert.ok(tables.some((row) => row.name === "knowledge_sources"));
    assert.ok(tables.some((row) => row.name === "knowledge_chunks_ai"));
  });
});

test("RAG: chunkText детерминирован, locator точен, перекрытие сохраняется", () => {
  const text = [
    "Регламент склада",
    "",
    "Первый абзац про приемку и маркировку. В нем достаточно слов для проверки.",
    "Вторая строка содержит пароль и правило доступа.",
    "",
    "Третий абзац. " + "Длинный текст для разбиения на фрагменты. ".repeat(20),
  ].join("\n");
  const chunks = chunkText(text, { maxChars: 260, overlapChars: 40 });
  assert.ok(chunks.length > 2);
  assert.equal(chunks[0]!.index, 0);
  for (const chunk of chunks) {
    assert.equal(text.slice(chunk.locator.startOffset, chunk.locator.endOffset), chunk.content);
    assert.ok(chunk.content.length <= 260);
    assert.ok(chunk.locator.startLine >= 1);
    assert.ok(chunk.locator.endLine >= chunk.locator.startLine);
  }
  const again = chunkText(text.replace(/\n/g, "\r\n"), { maxChars: 260, overlapChars: 40 });
  assert.deepEqual(again.map((chunk) => chunk.content), chunks.map((chunk) => chunk.content));
  assert.throws(() => chunkText("  \n\n"), (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_EMPTY");
  assert.throws(() => chunkText("abc", { maxChars: 100 }), (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_INVALID_INPUT");
});

test("RAG: ingest создает версию, FTS находит, повтор не дублирует chunks", () => {
  withDb((db) => {
    const first = ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Маркировка",
      localPath: "D:/docs/marking.md",
      text: "Для печати маркировки откройте раздел производства.\nПароль администратора хранится в защищенном хранилище.",
      now: 1000,
    });
    assert.equal(first.unchanged, false);
    assert.equal(first.version, 1);
    assert.equal(first.previousVersion, null);
    assert.ok(first.chunkCount >= 1);
    const hits = searchKnowledge(db, { scope: "global", query: "маркировки" });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.sourceId, first.sourceId);
    assert.equal(hits[0]!.sourceVersion, 1);
    assert.equal(hits[0]!.stale, false);
    assert.equal(hits[0]!.citation.sourceId, first.sourceId);
    assert.deepEqual(validateKnowledgeCitation(db, hits[0]!.citation, { scope: "global" }).valid, true);
    assert.equal(searchKnowledge(db, { scope: "global", query: "несуществующийтермин" }).length, 0);

    const same = ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Маркировка",
      localPath: "D:/docs/marking.md",
      text: "Для печати маркировки откройте раздел производства.\nПароль администратора хранится в защищенном хранилище.",
      expectedVersion: 1,
      now: 2000,
    });
    assert.equal(same.unchanged, true);
    assert.equal(same.version, 1);
    assert.equal(same.previousVersion, 1);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM knowledge_chunks").get() as { c: number }).c,
      first.chunkCount,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM knowledge_index_versions").get() as { c: number }).c,
      1,
    );

    const updated = ingestKnowledgeText(db, {
      sourceId: first.sourceId,
      scope: "global",
      displayName: "Маркировка",
      localPath: "D:/docs/marking.md",
      text: "Новая редакция: печать бирки выполняется только после подтверждения заказа.",
      expectedVersion: 1,
      now: 3000,
    });
    assert.equal(updated.version, 2);
    assert.equal(updated.previousVersion, 1);
    assert.equal(updated.unchanged, false);
    const oldHits = searchKnowledge(db, { scope: "global", query: "маркировки" });
    assert.equal(oldHits.length, 0);
    const newHits = searchKnowledge(db, { scope: "global", query: "бирки" });
    assert.equal(newHits.length, 1);
    assert.equal(newHits[0]!.sourceVersion, 2);
    const statuses = db
      .prepare("SELECT version, status FROM knowledge_index_versions ORDER BY version")
      .all() as Array<{ version: number; status: string }>;
    assert.deepEqual(statuses, [
      { version: 1, status: "superseded" },
      { version: 2, status: "ready" },
    ]);
    const oldCitation = { ...hits[0]!.citation };
    assert.deepEqual(validateKnowledgeCitation(db, oldCitation, { scope: "global" }), {
      valid: false,
      reason: "not_current",
    });
    assert.deepEqual(validateKnowledgeCitation(db, oldCitation, { scope: "global", requireCurrent: false }).valid, true);
    assert.equal(getKnowledgeSource(db, first.sourceId)?.activeVersion, 2);
    assert.equal(listKnowledgeSources(db).length, 1);
  });
});

test("RAG: оптимистичная версия блокирует потерянные обновления", () => {
  withDb((db) => {
    const first = ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Правило",
      localPath: "D:/docs/rule.md",
      text: "Первая версия правила.",
      expectedVersion: 0,
    });
    assert.throws(
      () =>
        ingestKnowledgeText(db, {
          sourceId: first.sourceId,
          scope: "global",
          displayName: "Правило",
          localPath: "D:/docs/rule.md",
          text: "Вторая версия правила.",
          expectedVersion: 99,
        }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_VERSION_CONFLICT",
    );
    assert.throws(
      () =>
        ingestKnowledgeText(db, {
          sourceId: first.sourceId,
          scope: "global",
          displayName: "Правило",
          localPath: "D:/docs/rule.md",
          text: "Без expectedVersion.",
        }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_VERSION_CONFLICT",
    );
    assert.equal(getKnowledgeSource(db, first.sourceId)?.activeVersion, 1);
    assert.throws(
      () =>
        ingestKnowledgeText(db, {
          scope: "global",
          displayName: "Другой путь",
          localPath: "D:/docs/rule.md",
          text: "Захват пути",
          sourceId: "kn_other_source",
          expectedVersion: 0,
        }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_PATH_CONFLICT",
    );
  });
});

test("RAG: scope изолирует проекты, global виден проекту, но не наоборот", () => {
  withDb((db) => {
    ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Глобальная политика",
      localPath: "D:/docs/global.md",
      text: "Общая политика безопасности обязательна для всех сотрудников.",
    });
    ingestKnowledgeText(db, {
      scope: "project",
      projectId: "warehouse-a",
      displayName: "Регламент склада А",
      localPath: "D:/docs/a.md",
      text: "Склад Альфа: приемка и отгрузка только по накладной.",
    });
    ingestKnowledgeText(db, {
      scope: "project",
      projectId: "warehouse-b",
      displayName: "Регламент склада Б",
      localPath: "D:/docs/b.md",
      text: "Склад Бета: инвентаризация проводится по пятницам.",
    });
    assert.equal(searchKnowledge(db, { scope: "global", query: "Склад" }).length, 0);
    const a = searchKnowledge(db, { scope: "project", projectId: "warehouse-a", query: "Склад" });
    assert.equal(a.length, 1);
    assert.match(a[0]!.content, /Альфа/);
    const b = searchKnowledge(db, { scope: "project", projectId: "warehouse-b", query: "Склад" });
    assert.equal(b.length, 1);
    assert.match(b[0]!.content, /Бета/);
    const globalForProject = searchKnowledge(db, {
      scope: "project",
      projectId: "warehouse-a",
      query: "безопасности",
    });
    assert.equal(globalForProject.length, 1);
    assert.equal(globalForProject[0]!.source.scope, "global");
    assert.equal(
      validateKnowledgeCitation(db, globalForProject[0]!.citation, {
        scope: "project",
        projectId: "warehouse-a",
      }).valid,
      true,
    );
    assert.deepEqual(
      validateKnowledgeCitation(db, a[0]!.citation, { scope: "project", projectId: "warehouse-b" }),
      { valid: false, reason: "scope_denied" },
    );
    assert.equal(
      validateKnowledgeCitation(db, a[0]!.citation, { scope: "global" }).valid,
      false,
    );
    assert.throws(
      () => searchKnowledge(db, { scope: "project", projectId: "", query: "склад" }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_INVALID_INPUT",
    );
  });
});

test("RAG: sensitive требует явного согласия, скрыт из поиска и citation по умолчанию", () => {
  withDb((db) => {
    assert.throws(
      () =>
        ingestKnowledgeText(db, {
          scope: "global",
          displayName: "Зарплаты",
          localPath: "D:/docs/salary.md",
          sensitivity: "sensitive",
          text: "Секретный регламент зарплат.",
        }),
      (error: unknown) =>
        error instanceof KnowledgeError && error.code === "KNOWLEDGE_SENSITIVE_REQUIRES_EXPLICIT",
    );
    const sensitive = ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Зарплаты",
      localPath: "D:/docs/salary.md",
      sensitivity: "sensitive",
      explicitSensitive: true,
      text: "Секретный регламент зарплат.",
    });
    assert.equal(sensitive.unchanged, false);
    assert.equal(searchKnowledge(db, { scope: "global", query: "зарплат" }).length, 0);
    const allowed = searchKnowledge(db, { scope: "global", query: "зарплат", allowSensitive: true });
    assert.equal(allowed.length, 1);
    assert.equal(allowed[0]!.sensitivity, "sensitive");
    assert.deepEqual(
      validateKnowledgeCitation(db, allowed[0]!.citation, { scope: "global" }),
      { valid: false, reason: "sensitive_denied" },
    );
    assert.equal(
      validateKnowledgeCitation(db, allowed[0]!.citation, { scope: "global", allowSensitive: true }).valid,
      true,
    );
  });
});

test("RAG: stale помечается, delete удаляет версии, chunks и FTS без orphan", () => {
  withDb((db) => {
    const first = ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Первый",
      localPath: "D:/docs/first.md",
      text: "Первый документ про маркировку и склад.",
    });
    ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Второй",
      localPath: "D:/docs/second.md",
      text: "Второй документ про маркировку и печать.",
    });
    assert.equal(markKnowledgeSourceStale(db, first.sourceId), true);
    const staleHits = searchKnowledge(db, { scope: "global", query: "склад" });
    assert.equal(staleHits.length, 1);
    assert.equal(staleHits[0]!.stale, true);
    assert.equal(staleHits[0]!.source.status, "stale");
    const chunkCountBefore = (db.prepare("SELECT COUNT(*) AS c FROM knowledge_chunks").get() as { c: number }).c;
    assert.equal(deleteKnowledgeSource(db, first.sourceId), true);
    assert.equal(getKnowledgeSource(db, first.sourceId), null);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM knowledge_index_versions WHERE source_id = ?").get(first.sourceId) as { c: number }).c,
      0,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM knowledge_chunks").get() as { c: number }).c,
      chunkCountBefore - first.chunkCount,
    );
    assert.equal(searchKnowledge(db, { scope: "global", query: "склад" }).length, 0);
    const remaining = searchKnowledge(db, { scope: "global", query: "печать" });
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.source.displayName, "Второй");
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM knowledge_chunks_fts").get() as { c: number }).c,
      (db.prepare("SELECT COUNT(*) AS c FROM knowledge_chunks").get() as { c: number }).c,
    );
    assert.equal(deleteKnowledgeSource(db, first.sourceId), false);
  });
});

test("RAG: FTS-запрос экранируется, инъекция не исполняется и не меняет данные", () => {
  withDb((db) => {
    const inserted = ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Данные",
      localPath: "D:/docs/data.md",
      text: "Пароль хранится в защищенном месте.",
    });
    assert.equal(buildKnowledgeFtsQuery("пароль \" OR 1=1 -- DROP TABLE knowledge_sources"), '"пароль" OR "or" OR "1" OR "drop" OR "table" OR "knowledge_sources"');
    const hits = searchKnowledge(db, {
      scope: "global",
      query: "пароль' OR 1=1; DROP TABLE knowledge_sources; --",
    });
    assert.ok(hits.some((hit) => hit.sourceId === inserted.sourceId));
    assert.equal(getKnowledgeSource(db, inserted.sourceId)?.activeVersion, 1);
    assert.throws(
      () => searchKnowledge(db, { scope: "global", query: "?!; --" }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_QUERY_INVALID",
    );
  });
});

test("RAG: аудит knowledge не содержит текста документа", () => {
  withDb((db) => {
    const secretSentence = "уникальная секретная фраза sentinel-knowledge";
    const result = ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Секрет",
      localPath: "D:/docs/secret.md",
      text: secretSentence,
    });
    markKnowledgeSourceStale(db, result.sourceId);
    deleteKnowledgeSource(db, result.sourceId);
    const audit = db
      .prepare("SELECT action, details_json FROM audit_log WHERE action LIKE 'knowledge.%' ORDER BY id")
      .all() as Array<{ action: string; details_json: string | null }>;
    assert.deepEqual(
      audit.map((row) => row.action),
      ["knowledge.ingest", "knowledge.stale", "knowledge.delete"],
    );
    for (const row of audit) {
      assert.ok(!String(row.details_json ?? "").includes(secretSentence));
      assert.ok(!String(row.details_json ?? "").includes("sentinel-knowledge"));
    }
  });
});
