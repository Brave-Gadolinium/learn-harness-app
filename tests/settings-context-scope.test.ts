import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SettingsPanel from "../app/_chat/components/SettingsPanel";

function render(overrides: Partial<Parameters<typeof SettingsPanel>[0]> = {}) {
  return renderToStaticMarkup(
    React.createElement(SettingsPanel, {
      models: [],
      selectedModel: "fake-model",
      onModelChange() {},
      temperature: 0.7,
      onTemperatureChange() {},
      context: 8192,
      onContextChange() {},
      streaming: false,
      orchestratorMode: false,
      onOrchestratorModeChange() {},
      agentMode: false,
      onAgentModeChange() {},
      databaseMode: false,
      onDatabaseModeChange() {},
      useMemory: true,
      onUseMemoryChange() {},
      useKnowledge: false,
      onUseKnowledgeChange() {},
      knowledgeMode: "lexical",
      onKnowledgeModeChange() {},
      contextScope: "global",
      onContextScopeChange() {},
      contextProjectId: "",
      onContextProjectIdChange() {},
      capabilities: {
        releaseStage: "0.9-safety-preview",
        authRequired: true,
        developerMode: false,
        orchestratorExecution: false,
        databaseReadOnly: false,
        lanAccess: false,
      },
      agentStepCount: 0,
      agentElapsedMs: 0,
      agentStatus: "",
      ...overrides,
    }),
  );
}

test("UI настроек: глобальная область не показывает поле ID проекта", () => {
  const html = render();
  assert.match(html, /Область памяти и знаний/);
  assert.match(html, /Глобальная/);
  assert.match(html, /Проект \(\+ глобальные\)/);
  assert.match(html, /Память в ответах \(глобальная\)/);
  assert.match(html, /только глобальные записи/);
  assert.doesNotMatch(html, /ID проекта/);
});

test("UI настроек: проектная область показывает ручной ввод ID проекта", () => {
  const html = render({
    contextScope: "project",
    contextProjectId: "project-a",
    useKnowledge: true,
  });
  assert.match(html, /Память в ответах \(проект \+ глобальные\)/);
  assert.match(html, /ID проекта/);
  assert.match(html, /value="project-a"/);
  assert.match(html, /только глобальные записи и записи указанного проекта/);
  assert.match(html, /maxLength="200"|maxlength="200"/);
});

test("UI настроек: без включённых источников выбор области недоступен", () => {
  const html = render({ useMemory: false, useKnowledge: false });
  assert.match(html, /Сначала включите память или поиск по знаниям/);
  assert.match(html, /<select[^>]*disabled/);
});

test("UI настроек: гибридный режим знаний показывается отдельно и честно предупреждает о зависимости от Ollama", () => {
  const html = render({ useKnowledge: true, knowledgeMode: "hybrid" });
  assert.match(html, /Режим поиска знаний в чате/);
  assert.match(html, /Лексический \(FTS5\)/);
  assert.match(html, /Гибридный \(FTS5 \+ локальные эмбеддинги\)/);
  assert.match(html, /KNOWLEDGE_EMBEDDING_MODEL/);
  assert.match(html, /сообщение не отправляется/);
  assert.match(html, /тихого перехода на лексический поиск нет/);
});

test("UI настроек: возможности выбранной модели из Ollama /api/show показываются, embedding-only предупреждается", () => {
  const chatModel = render({
    models: [{ name: "fake-model", size: 1, capabilities: ["completion", "tools"] }],
  });
  assert.match(chatModel, /Возможности \(Ollama \/api\/show\): completion, tools\./);
  assert.doesNotMatch(chatModel, /будет отклонён/);

  const embedModel = render({
    models: [{ name: "fake-model", size: 1, capabilities: ["embedding"] }],
  });
  assert.match(embedModel, /Возможности \(Ollama \/api\/show\): embedding\./);
  assert.match(embedModel, /Генерация текста \(completion\) не заявлена — чат с этой моделью будет отклонён/);
});

test("UI настроек: при недоступном /api/show возможности помечаются как неподтверждённые", () => {
  const html = render({
    models: [{ name: "fake-model", size: 1, capabilities: null, capabilityError: "Ollama /api/show вернул HTTP 404" }],
  });
  assert.match(html, /Возможности модели не определены: Ollama \/api\/show вернул HTTP 404\. Чат не блокируется, совместимость не подтверждена\./);
});
