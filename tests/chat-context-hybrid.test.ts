import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import { buildChatContextAsync, ChatContextError } from "../lib/chat-context";
import { ingestKnowledgeText, KnowledgeError } from "../lib/knowledge";

async function withDb(run: (db: AppDatabase) => Promise<void>) {
  const dir = mkdtempSync(path.join(tmpdir(), "local-ai-chat-context-hybrid-"));
  const db = openAppDatabase(dir);
  try {
    await run(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function seedEmbeddedKnowledge(db: AppDatabase) {
  const semanticGlobal = ingestKnowledgeText(db, {
    scope: "global",
    displayName: "Облачный регламент",
    localPath: "docs/cloud.md",
    text: "Облачный сервис не используется: только локальная обработка.",
    embeddingModel: "test-embed",
    embeddingVectors: [[1, 0]],
  });
  const lexicalGlobal = ingestKnowledgeText(db, {
    scope: "global",
    displayName: "Глобальный лексический",
    localPath: "docs/global-lexical.md",
    text: "Деплой глобальный выполняется по средам: ГЛОБАЛЬНЫЙ_ЛЕКСИЧЕСКИЙ_МАРКЕР.",
    embeddingModel: "test-embed",
    embeddingVectors: [[0, 1]],
  });
  const lexicalProject = ingestKnowledgeText(db, {
    scope: "project",
    projectId: "project-a",
    displayName: "Проектный лексический",
    localPath: "docs/project-lexical.md",
    text: "Деплой проекта А выполняется по пятницам: ПРОЕКТ_ЛЕКСИЧЕСКИЙ_МАРКЕР.",
    embeddingModel: "test-embed",
    embeddingVectors: [[0, 1]],
  });
  const semanticProject = ingestKnowledgeText(db, {
    scope: "project",
    projectId: "project-a",
    displayName: "Проектный семантический",
    localPath: "docs/project-semantic.md",
    text: "Проектный семантический маркер: локальная обработка без внешних сервисов.",
    embeddingModel: "test-embed",
    embeddingVectors: [[1, 0]],
  });
  ingestKnowledgeText(db, {
    scope: "project",
    projectId: "project-b",
    displayName: "Чужой проект",
    localPath: "docs/project-b.md",
    text: "Деплой проекта Б: ЧУЖОЙ_ПРОЕКТ_НЕ_ДОЛЖЕН_ПОПАСТЬ.",
    embeddingModel: "test-embed",
    embeddingVectors: [[1, 0]],
  });
  ingestKnowledgeText(db, {
    scope: "project",
    projectId: "project-a",
    displayName: "Секретный проект",
    localPath: "docs/project-secret.md",
    sensitivity: "sensitive",
    explicitSensitive: true,
    text: "Деплой проекта А: СЕКРЕТ_НЕ_ДОЛЖЕН_ПОПАСТЬ.",
    embeddingModel: "test-embed",
    embeddingVectors: [[1, 0]],
  });
  return { semanticGlobal, lexicalGlobal, lexicalProject, semanticProject };
}

test("CHAT-HYBRID-01: лексический режим не обращается к сервису эмбеддингов", async () => {
  await withDb(async (db) => {
    const seeded = seedEmbeddedKnowledge(db);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      throw new Error("эмбеддинги не должны запрашиваться в лексическом режиме");
    }) as unknown as typeof fetch;
    const result = await buildChatContextAsync(
      db,
      {
        query: "деплой",
        useMemory: false,
        useKnowledge: true,
        knowledgeMode: "lexical",
        contextWindow: 8192,
      },
      { model: "test-embed", fetchImpl },
    );
    assert.equal(calls, 0);
    assert.equal(result.info.knowledgeMode, "lexical");
    assert.equal(result.info.knowledgeModel, null);
    assert.equal(result.info.knowledgeCount, 1);
    assert.ok(result.info.citations.some((citation) => citation.sourceId === seeded.lexicalGlobal.sourceId));
    assert.ok(!result.info.citations.some((citation) => citation.sourceId === seeded.lexicalProject.sourceId));
    assert.ok(!result.info.citations.some((citation) => citation.sourceId === seeded.semanticGlobal.sourceId));
  });
});

test("CHAT-HYBRID-02: гибридный режим добавляет семантический фрагмент по локальному эмбеддингу запроса", async () => {
  await withDb(async (db) => {
    const seeded = seedEmbeddedKnowledge(db);
    let requestedUrl = "";
    let requestedBody: unknown;
    let calls = 0;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      requestedUrl = String(url);
      requestedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ embeddings: [[1, 0]] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const result = await buildChatContextAsync(
      db,
      {
        query: "деплой",
        useMemory: false,
        useKnowledge: true,
        knowledgeMode: "hybrid",
        contextWindow: 8192,
      },
      { model: "test-embed", fetchImpl },
    );
    assert.equal(calls, 1);
    assert.match(requestedUrl, /\/api\/embed$/);
    assert.deepEqual(requestedBody, { model: "test-embed", input: ["деплой"] });
    assert.equal(result.info.knowledgeMode, "hybrid");
    assert.equal(result.info.knowledgeModel, "test-embed");
    assert.equal(result.info.knowledgeCount, 2);
    assert.ok(result.info.citations.some((citation) => citation.sourceId === seeded.semanticGlobal.sourceId));
    assert.ok(result.info.citations.some((citation) => citation.sourceId === seeded.lexicalGlobal.sourceId));
    assert.ok(!result.info.citations.some((citation) => citation.sourceId === seeded.lexicalProject.sourceId));
    assert.match(result.systemPrompt ?? "", /только локальная обработка/);
    assert.match(result.systemPrompt ?? "", /ГЛОБАЛЬНЫЙ_ЛЕКСИЧЕСКИЙ_МАРКЕР/);
  });
});

test("CHAT-HYBRID-03: гибридный контекст проектной области не смешивает чужие проекты и sensitive", async () => {
  await withDb(async (db) => {
    const seeded = seedEmbeddedKnowledge(db);
    const fetchImpl = (async () => new Response(JSON.stringify({ embeddings: [[1, 0]] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
    const result = await buildChatContextAsync(
      db,
      {
        query: "деплой",
        useMemory: false,
        useKnowledge: true,
        knowledgeMode: "hybrid",
        contextWindow: 8192,
        scope: "project",
        projectId: "project-a",
      },
      { model: "test-embed", fetchImpl },
    );
    assert.equal(result.info.scope, "project");
    assert.equal(result.info.projectId, "project-a");
    assert.equal(result.info.knowledgeCount, 4);
    assert.ok(result.info.citations.some((citation) => citation.sourceId === seeded.semanticGlobal.sourceId));
    assert.ok(result.info.citations.some((citation) => citation.sourceId === seeded.lexicalGlobal.sourceId));
    assert.ok(result.info.citations.some((citation) => citation.sourceId === seeded.lexicalProject.sourceId));
    assert.ok(result.info.citations.some((citation) => citation.sourceId === seeded.semanticProject.sourceId));
    const prompt = result.systemPrompt ?? "";
    assert.match(prompt, /ПРОЕКТ_ЛЕКСИЧЕСКИЙ_МАРКЕР/);
    assert.doesNotMatch(prompt, /ЧУЖОЙ_ПРОЕКТ_НЕ_ДОЛЖЕН_ПОПАСТЬ/);
    assert.doesNotMatch(prompt, /СЕКРЕТ_НЕ_ДОЛЖЕН_ПОПАСТЬ/);
    assert.match(prompt, /Проектный семантический маркер/);
    assert.match(prompt, /Облачный сервис не используется/);
  });
});

test("CHAT-HYBRID-04: без настроенной модели гибридный режим честно завершается ошибкой и не вызывает сеть", async () => {
  await withDb(async (db) => {
    seedEmbeddedKnowledge(db);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      throw new Error("сеть не должна вызываться без модели");
    }) as unknown as typeof fetch;
    await assert.rejects(
      () => buildChatContextAsync(
        db,
        {
          query: "деплой",
          useMemory: false,
          useKnowledge: true,
          knowledgeMode: "hybrid",
          contextWindow: 8192,
        },
        { model: null, fetchImpl },
      ),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_EMBEDDING_UNAVAILABLE",
    );
    assert.equal(calls, 0);
  });
});

test("CHAT-HYBRID-05: ошибка локального сервиса эмбеддингов не понижается до лексического поиска", async () => {
  await withDb(async (db) => {
    seedEmbeddedKnowledge(db);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("unavailable", { status: 503 });
    }) as unknown as typeof fetch;
    await assert.rejects(
      () => buildChatContextAsync(
        db,
        {
          query: "деплой",
          useMemory: false,
          useKnowledge: true,
          knowledgeMode: "hybrid",
          contextWindow: 8192,
        },
        { model: "test-embed", fetchImpl },
      ),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_EMBEDDING_FAILED",
    );
    assert.equal(calls, 1);
  });
});

test("CHAT-HYBRID-06: некорректная проектная область отклоняется до запроса эмбеддинга", async () => {
  await withDb(async (db) => {
    seedEmbeddedKnowledge(db);
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      throw new Error("сеть не должна вызываться при неверной области");
    }) as unknown as typeof fetch;
    await assert.rejects(
      () => buildChatContextAsync(
        db,
        {
          query: "деплой",
          useMemory: false,
          useKnowledge: true,
          knowledgeMode: "hybrid",
          contextWindow: 8192,
          scope: "project",
          projectId: "   ",
        },
        { model: "test-embed", fetchImpl },
      ),
      (error: unknown) => error instanceof ChatContextError && error.code === "CONTEXT_SCOPE_INVALID",
    );
    assert.equal(calls, 0);
  });
});
