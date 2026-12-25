import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  KnowledgeError,
  cosineSimilarity,
  deleteKnowledgeSource,
  ingestKnowledgeText,
  searchKnowledge,
} from "../lib/knowledge";
import {
  embedKnowledgeTexts,
  getKnowledgeEmbeddingModel,
} from "../lib/knowledge-embeddings";

function withDb(fn: (db: AppDatabase) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "local-ai-knowledge-embeddings-"));
  const db = openAppDatabase(dir);
  try {
    fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function expectKnowledgeCode(code: string, fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => error instanceof KnowledgeError && error.code === code);
}

function countEmbeddings(db: AppDatabase, model?: string): number {
  const row = (
    model
      ? (db.prepare("SELECT COUNT(*) AS c FROM knowledge_chunk_embeddings WHERE model = ?").get(model) as { c: number })
      : (db.prepare("SELECT COUNT(*) AS c FROM knowledge_chunk_embeddings").get() as { c: number })
  );
  return row.c;
}

test("RAG embeddings: ingest хранит векторы, гибридный поиск находит семантику без лексического совпадения, соблюдает область и sensitivity", () => {
  withDb((db) => {
    const a = ingestKnowledgeText(db, {
      sourceId: "emb_global_a",
      scope: "global",
      displayName: "Глобальный обычный",
      localPath: "emb/a.txt",
      text: "Регламент склада: приёмка товара и маркировка коробов.",
      embeddingModel: "test-embed",
      embeddingVectors: [[1, 0, 0]],
    });
    const b = ingestKnowledgeText(db, {
      sourceId: "emb_global_secret",
      scope: "global",
      displayName: "Глобальный секретный",
      localPath: "emb/b.txt",
      text: "Секретный допуск склада: закрытая зона хранения.",
      sensitivity: "sensitive",
      explicitSensitive: true,
      embeddingModel: "test-embed",
      embeddingVectors: [[0.99, 0.01, 0]],
    });
    const c = ingestKnowledgeText(db, {
      sourceId: "emb_project_a",
      scope: "project",
      projectId: "project-a",
      displayName: "Проект А",
      localPath: "emb/c.txt",
      text: "Поставка для проекта А: график разгрузки и ответственный кладовщик.",
      embeddingModel: "test-embed",
      embeddingVectors: [[0.98, 0.02, 0]],
    });
    ingestKnowledgeText(db, {
      sourceId: "emb_project_b",
      scope: "project",
      projectId: "project-b",
      displayName: "Проект Б",
      localPath: "emb/d.txt",
      text: "Поставка для проекта Б: другой график разгрузки.",
      embeddingModel: "test-embed",
      embeddingVectors: [[1, 0, 0]],
    });
    assert.equal(countEmbeddings(db, "test-embed"), 4);

    // Лексического совпадения с «совпадение» нет ни в одном документе:
    // результат даёт только семантическая ветка гибридного поиска.
    const globalSafe = searchKnowledge(db, {
      query: "совпадение",
      scope: "global",
      allowSensitive: false,
      embeddingModel: "test-embed",
      queryEmbedding: [1, 0, 0],
    });
    assert.deepEqual(globalSafe.map((item) => item.sourceId), [a.sourceId]);
    assert.ok(globalSafe[0]!.score > 0);

    const globalWithSecret = searchKnowledge(db, {
      query: "совпадение",
      scope: "global",
      allowSensitive: true,
      embeddingModel: "test-embed",
      queryEmbedding: [1, 0, 0],
    });
    assert.deepEqual(globalWithSecret.map((item) => item.sourceId).sort(), [a.sourceId, b.sourceId].sort());

    const projectSafe = searchKnowledge(db, {
      query: "совпадение",
      scope: "project",
      projectId: "project-a",
      allowSensitive: false,
      embeddingModel: "test-embed",
      queryEmbedding: [1, 0, 0],
    });
    assert.deepEqual(projectSafe.map((item) => item.sourceId).sort(), [a.sourceId, c.sourceId].sort());
    assert.equal(projectSafe.some((item) => item.sourceId === "emb_project_b"), false);
    assert.equal(projectSafe.some((item) => item.sensitivity === "sensitive"), false);

    deleteKnowledgeSource(db, "emb_global_a");
    assert.equal(countEmbeddings(db, "test-embed"), 3);
    const afterDelete = searchKnowledge(db, {
      query: "совпадение",
      scope: "global",
      embeddingModel: "test-embed",
      queryEmbedding: [1, 0, 0],
    });
    assert.equal(afterDelete.some((item) => item.sourceId === "emb_global_a"), false);
  });
});

test("RAG embeddings: строгая проверка векторов, unchanged-повтор и новая версия при смене модели", () => {
  withDb((db) => {
    const base = {
      sourceId: "emb_versioned",
      scope: "global" as const,
      displayName: "Версионируемый документ",
      localPath: "emb/versioned.txt",
      text: "Текст для проверки версий эмбеддингов склада.",
      embeddingModel: "model-v1",
      embeddingVectors: [[1, 0]],
    };
    const first = ingestKnowledgeText(db, base);
    assert.equal(first.version, 1);
    assert.equal(first.unchanged, false);
    const repeat = ingestKnowledgeText(db, { ...base, expectedVersion: 1 });
    assert.equal(repeat.unchanged, true);
    assert.equal(repeat.version, 1);
    assert.equal(countEmbeddings(db), 1);

    expectKnowledgeCode("KNOWLEDGE_INVALID_INPUT", () =>
      ingestKnowledgeText(db, { ...base, expectedVersion: 1, embeddingVectors: [] }),
    );
    expectKnowledgeCode("KNOWLEDGE_INVALID_INPUT", () =>
      ingestKnowledgeText(db, { ...base, embeddingModel: undefined }),
    );
    expectKnowledgeCode("KNOWLEDGE_INVALID_INPUT", () =>
      ingestKnowledgeText(db, { ...base, embeddingVectors: undefined }),
    );
    expectKnowledgeCode("KNOWLEDGE_INVALID_INPUT", () =>
      ingestKnowledgeText(db, { ...base, embeddingVectors: [[Number.NaN, 0]] }),
    );
    expectKnowledgeCode("KNOWLEDGE_INVALID_INPUT", () =>
      ingestKnowledgeText(db, { ...base, embeddingVectors: [[1], [2, 3]] }),
    );
    expectKnowledgeCode("KNOWLEDGE_INVALID_INPUT", () =>
      ingestKnowledgeText(db, { ...base, expectedVersion: 1, embeddingVectors: [] }),
    );

    const next = ingestKnowledgeText(db, {
      ...base,
      expectedVersion: 1,
      embeddingModel: "model-v2",
      embeddingVectors: [[0, 1, 0]],
    });
    assert.equal(next.version, 2);
    assert.equal(next.unchanged, false);
    assert.equal(countEmbeddings(db, "model-v1"), 1);
    assert.equal(countEmbeddings(db, "model-v2"), 1);
    const oldModelQuery = searchKnowledge(db, {
      query: "склада",
      scope: "global",
      embeddingModel: "model-v1",
      queryEmbedding: [1, 0],
    });
    // Старая версия superseded: даже при наличии её вектора модель v1 не видит активную версию v2.
    assert.equal(oldModelQuery.some((item) => item.sourceVersion === 1), false);
    const newModelQuery = searchKnowledge(db, {
      query: "совпадение",
      scope: "global",
      embeddingModel: "model-v2",
      queryEmbedding: [0, 1, 0],
    });
    assert.equal(newModelQuery.length, 1);
    assert.equal(newModelQuery[0]!.sourceVersion, 2);
    expectKnowledgeCode("KNOWLEDGE_INVALID_INPUT", () =>
      searchKnowledge(db, { query: "склада", scope: "global", embeddingModel: "model-v1" }),
    );
    expectKnowledgeCode("KNOWLEDGE_INVALID_INPUT", () =>
      searchKnowledge(db, { query: "склада", scope: "global", queryEmbedding: [1, 0] }),
    );
  });
});

test("RAG embeddings: косинус и RRF объединяют лексические и семантические кандидаты, отсекая далёкие векторы", () => {
  withDb((db) => {
    ingestKnowledgeText(db, {
      sourceId: "hybrid_lexical_only",
      scope: "global",
      displayName: "Только лексика",
      localPath: "hybrid/lex.txt",
      text: "Уникальное слово альфа для полнотекстовой ветки.",
    });
    ingestKnowledgeText(db, {
      sourceId: "hybrid_semantic_only",
      scope: "global",
      displayName: "Только семантика",
      localPath: "hybrid/sem.txt",
      text: "Совершенно иной текст без общих токенов.",
      embeddingModel: "test-embed",
      embeddingVectors: [[1, 0]],
    });
    ingestKnowledgeText(db, {
      sourceId: "hybrid_orthogonal",
      scope: "global",
      displayName: "Ортогональный",
      localPath: "hybrid/ortho.txt",
      text: "Ещё один текст без общих токенов.",
      embeddingModel: "test-embed",
      embeddingVectors: [[0, 1]],
    });
    const results = searchKnowledge(db, {
      query: "уникальное",
      scope: "global",
      embeddingModel: "test-embed",
      queryEmbedding: [1, 0],
    });
    const ids = results.map((item) => item.sourceId);
    assert.ok(ids.includes("hybrid_lexical_only"));
    assert.ok(ids.includes("hybrid_semantic_only"));
    assert.equal(ids.includes("hybrid_orthogonal"), false);
    assert.deepEqual(results.map((item) => item.rank), results.map((_, index) => index + 1));
    assert.ok(results.every((item) => item.score > 0 && item.score <= 2 / (60 + 1)));
    assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 1]) - Math.SQRT1_2) < 1e-9);
    assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
    assert.equal(cosineSimilarity([1, 0], [1]), 0);
  });
});

test("RAG embeddings: локальный Ollama /api/embed пакетируется, проверяется и не утекает текст в ошибки", async () => {
  const previous = process.env.KNOWLEDGE_EMBEDDING_MODEL;
  const requests: Array<{ url: string; body: { model: string; input: string[] } }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = JSON.parse(String(init?.body)) as { model: string; input: string[] };
    requests.push({ url, body });
    return new Response(
      JSON.stringify({ embeddings: body.input.map((text) => [text.length, 1, 2]) }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  try {
    delete process.env.KNOWLEDGE_EMBEDDING_MODEL;
    assert.equal(getKnowledgeEmbeddingModel(), null);
    process.env.KNOWLEDGE_EMBEDDING_MODEL = "  local-embed-model  ";
    assert.equal(getKnowledgeEmbeddingModel(), "local-embed-model");
    const texts = Array.from({ length: 33 }, (_, index) => `фрагмент-${index}-секрет`);
    const vectors = await embedKnowledgeTexts(texts, {
      model: "local-embed-model",
      baseUrl: "http://127.0.0.1:11434/",
      fetchImpl: fakeFetch,
    });
    assert.equal(vectors.length, 33);
    assert.deepEqual(vectors[0], [texts[0]!.length, 1, 2]);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.url, "http://127.0.0.1:11434/api/embed");
    assert.equal(requests[0]!.body.model, "local-embed-model");
    assert.equal(requests[0]!.body.input.length, 32);
    assert.equal(requests[1]!.body.input.length, 1);
    assert.equal(requests[1]!.body.input[0], texts[32]);
    assert.deepEqual(await embedKnowledgeTexts([], { model: "m", fetchImpl: fakeFetch }), []);

    await assert.rejects(
      embedKnowledgeTexts(["секретный текст утечка"], {
        model: "m",
        fetchImpl: async () => new Response("down", { status: 500 }),
      }),
      (error: unknown) =>
        error instanceof KnowledgeError &&
        error.code === "KNOWLEDGE_EMBEDDING_FAILED" &&
        !error.message.includes("утечка") &&
        !error.message.includes("секретный"),
    );
    await assert.rejects(
      embedKnowledgeTexts(["текст"], {
        model: "m",
        fetchImpl: async () => new Response(JSON.stringify({ embeddings: [[1, 2], [3, 4]] })),
      }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_EMBEDDING_FAILED",
    );
    await assert.rejects(
      embedKnowledgeTexts(["текст"], {
        model: "m",
        fetchImpl: async () => new Response(JSON.stringify({ embeddings: [[1, Number.NaN]] })),
      }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_EMBEDDING_FAILED",
    );
    await assert.rejects(
      embedKnowledgeTexts(["текст"], {
        model: "m",
        fetchImpl: async () => {
          throw new Error("connection refused");
        },
      }),
      (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_EMBEDDING_FAILED",
    );
  } finally {
    if (previous === undefined) delete process.env.KNOWLEDGE_EMBEDDING_MODEL;
    else process.env.KNOWLEDGE_EMBEDDING_MODEL = previous;
  }
});
