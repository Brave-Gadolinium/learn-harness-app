import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

test("UI памяти: начальный экран рендерит выбор области global/project", async () => {
  const loaded = await import("../app/_chat/components/MemoryKnowledgeBoard");
  const candidate = loaded.default as unknown as { default?: typeof loaded.default };
  const Board = candidate.default ?? loaded.default;
  const html = renderToStaticMarkup(React.createElement(Board, {
    apiFetch: async () => new Response("{}"),
    onUnauthorized() {},
    onClose() {},
  }));
  assert.match(html, /Память и знания/);
  assert.match(html, /Область/);
  assert.match(html, /Глобальная/);
  assert.match(html, /Проект/);
  assert.match(html, /API с scope=project/);
});

test("UI знаний: вкладка импорта предлагает локальный файл и объясняет ограничения", async () => {
  const loaded = await import("../app/_chat/components/MemoryKnowledgeBoard");
  const candidate = loaded.default as unknown as { default?: typeof loaded.default };
  const Board = candidate.default ?? loaded.default;
  const html = renderToStaticMarkup(React.createElement(Board, {
    apiFetch: async () => new Response("{}"),
    onUnauthorized() {},
    onClose() {},
    initialTab: "knowledge",
  }));
  assert.match(html, /Импорт текста в знания/);
  assert.match(html, /type="file"/);
  assert.match(html, /TXT, MD, CSV, код, DOCX, XLSX, текстовый PDF/);
  assert.match(html, /accept="[^"]*\.docx[^"]*\.xlsx[^"]*\.pdf[^"]*"/);
  assert.match(html, /до 1,5 МБ/);
  assert.match(html, /без исполнения макросов и ссылок/);
  assert.match(html, /Режим поиска/);
  assert.match(html, /Лексический \(FTS5\)/);
  assert.match(html, /Гибридный \(FTS5 \+ локальные embeddings\)/);
  assert.match(html, /Лексический режим ищет по словам через FTS5/);
  assert.equal(html.includes("Выбран файл"), false);
});
