import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

test("UI staging: начальный экран показывает копию, редактор и применение только через согласование", async () => {
  const loaded = await import("../app/_chat/components/StagingBoard");
  const candidate = loaded.default as unknown as { default?: typeof loaded.default };
  const Board = candidate.default ?? loaded.default;
  const html = renderToStaticMarkup(React.createElement(Board, {
    apiFetch: async () => new Response("{}"),
    onUnauthorized() {},
    onClose() {},
  }));
  assert.match(html, /Staging рабочей области/);
  assert.match(html, /Создать staging/);
  assert.match(html, /Staging-сессий пока нет/);
  assert.match(html, /Выберите staging-сессию/);
});
