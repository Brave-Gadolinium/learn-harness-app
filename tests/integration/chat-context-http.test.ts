import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase } from "../../lib/app-db";
import { ingestKnowledgeText } from "../../lib/knowledge";
import { createMemory } from "../../lib/memory";

const appRoot = path.resolve(import.meta.dirname, "..", "..");
const nextCli = path.join(appRoot, "node_modules", "next", "dist", "bin", "next");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function killTree(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }
    const done = () => resolve();
    child.once("exit", done);
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // процесс уже завершён
      }
      resolve();
    }, 5000);
    timer.unref();
  });
}

function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await waitFor(150);
  }
  throw new Error(`Не дождались условия: ${label}`);
}

function cookiePair(response: Response): string {
  const cookies = typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [response.headers.get("set-cookie") ?? ""];
  const raw = cookies.find((value) => value.startsWith("local_ai_session="));
  assert.ok(raw, "ответ должен установить session cookie");
  return raw.split(";")[0];
}

function readAll(response: Response, timeoutMs: number): Promise<string> {
  assert.ok(response.body, "SSE должен иметь тело ответа");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const timer = setTimeout(() => {
    void reader.cancel("timeout").catch(() => undefined);
  }, timeoutMs);
  timer.unref();
  return (async () => {
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) return text;
        text += decoder.decode(part.value, { stream: true });
      }
    } finally {
      clearTimeout(timer);
      reader.releaseLock();
    }
  })();
}

function sseEventText(text: string, eventName: string): string[] {
  const result: string[] = [];
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n");
    if (!lines.includes(`event: ${eventName}`)) continue;
    for (const line of lines) {
      if (line.startsWith("data:")) result.push(line.slice(5).trim());
    }
  }
  return result;
}

type FakeOllamaRequest = {
  model?: string;
  messages?: Array<{ role: string; content: string }>;
};

type FakeEmbedRequest = {
  model?: string;
  input?: string[];
};

test("HTTP chat context: память/знания только по явному opt-in, ссылки и отсутствие утечек", { timeout: 180_000 }, async (t) => {
  assert.ok(process.env.NODE_ENV !== "development", "интеграционный тест запускает production build");
  const dataDir = await mkdtemp(path.join(tmpdir(), "local-ai-chat-context-http-"));
  const port = await freePort();
  const ollamaPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const fakeOllama = `http://127.0.0.1:${ollamaPort}`;
  const captured: FakeOllamaRequest[] = [];
  const embedCaptured: FakeEmbedRequest[] = [];
  let embedMode: "ok" | "fail" = "ok";
  let server: ReturnType<typeof spawn> | null = null;
  let serverLogs = "";

  const ollamaServer = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", fakeOllama);
    if (request.method === "GET" && url.pathname === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{ name: "fake-local-model", size: 1 }, { name: "fake-embed-only", size: 2 }] }));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/show") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        let model = "";
        try { model = (JSON.parse(body) as { model?: string }).model ?? ""; } catch { model = ""; }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ capabilities: model === "fake-embed-only" ? ["embedding"] : ["completion", "tools"] }));
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/chat") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        try {
          captured.push(JSON.parse(body) as FakeOllamaRequest);
        } catch {
          captured.push({});
        }
        response.writeHead(200, { "content-type": "application/x-ndjson" });
        response.end(
          `${JSON.stringify({ message: { role: "assistant", content: "Ответ по памяти и знаниям [K1]" }, done: false })}\n` +
          `${JSON.stringify({ done: true })}\n`,
        );
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/embed") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        let parsed: FakeEmbedRequest = {};
        try {
          parsed = JSON.parse(body) as FakeEmbedRequest;
        } catch {
          parsed = {};
        }
        embedCaptured.push(parsed);
        if (embedMode === "fail") {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "fake embed unavailable" }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ embeddings: (parsed.input ?? []).map(() => [1, 0]) }));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve, reject) => {
    ollamaServer.once("error", reject);
    ollamaServer.listen(ollamaPort, "127.0.0.1", () => resolve());
  });

  t.after(async () => {
    if (server) await killTree(server);
    await new Promise<void>((resolve) => ollamaServer.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  server = spawn(
    process.execPath,
    [nextCli, "start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: appRoot,
      env: {
        ...process.env,
        APP_DATA_DIR: dataDir,
        OLLAMA_BASE_URL: fakeOllama,
        OLLAMA_MODEL: "fake-local-model",
        KNOWLEDGE_EMBEDDING_MODEL: "fake-embed",
        NEXT_TELEMETRY_DISABLED: "1",
        ALLOW_PRIVATE_LAN: "false",
        ALLOW_HOST_EXECUTION: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  server.stdout?.on("data", (chunk: Buffer) => { serverLogs += chunk.toString(); });
  server.stderr?.on("data", (chunk: Buffer) => { serverLogs += chunk.toString(); });

  await waitForCondition(async () => {
    try {
      const response = await fetch(`${base}/api/health`);
      return response.ok;
    } catch {
      return false;
    }
  }, 30_000, "next start");

  const password = randomBytes(18).toString("base64url");
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: base,
      "x-local-ai-client": "1",
    },
    body: JSON.stringify({ name: "Владелец контекстного теста", password }),
  });
  assert.equal(setup.status, 201, `${serverLogs}\n${await setup.clone().text()}`);
  const cookie = cookiePair(setup);
  const setupBody = await setup.json() as { csrfToken: string };
  const headers = {
    "content-type": "application/json",
    origin: base,
    cookie,
    "x-csrf-token": setupBody.csrfToken,
  };

  // Наполняем временную БД приложения, которую использует запущенный сервер.
  const db = openAppDatabase(dataDir);
  try {
    createMemory(db, {
      scope: "global",
      kind: "fact",
      subject: "релиз",
      value: "Релиз проходит по пятницам после код-ревью.",
      sourceId: "integration",
      explicit: true,
    });
    createMemory(db, {
      scope: "global",
      kind: "fact",
      subject: "релиз-секрет",
      value: "СЕКРЕТ_ПАМЯТИ_НЕ_УТЕЧЬ",
      sourceId: "integration",
      sensitivity: "sensitive",
      explicit: true,
    });
    ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Регламент релиза",
      localPath: "docs/release.md",
      text: "Релиз выполняется только после успешных проверок и независимого ревью.",
    });
    ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Секретный регламент",
      localPath: "docs/secret.md",
      sensitivity: "sensitive",
      explicitSensitive: true,
      text: "Релиз: СЕКРЕТ_ЗНАНИЙ_НЕ_УТЕЧЬ.",
    });
    createMemory(db, {
      scope: "project",
      projectId: "project-a",
      kind: "fact",
      subject: "релиз-проект-а",
      value: "Проектная память проекта А: релиз по средам.",
      sourceId: "integration",
      explicit: true,
    });
    createMemory(db, {
      scope: "project",
      projectId: "project-a",
      kind: "fact",
      subject: "релиз-секрет-а",
      value: "СЕКРЕТ_ПРОЕКТА_А_НЕ_УТЕЧЬ",
      sourceId: "integration",
      sensitivity: "sensitive",
      explicit: true,
    });
    createMemory(db, {
      scope: "project",
      projectId: "project-a",
      kind: "fact",
      subject: "релиз-черновик-а",
      value: "ЧЕРНОВИК_ПРОЕКТА_А_НЕ_УТЕЧЬ",
      sourceId: "integration",
      explicit: false,
    });
    createMemory(db, {
      scope: "project",
      projectId: "project-b",
      kind: "fact",
      subject: "релиз-проект-б",
      value: "ЧУЖОЙ_ПРОЕКТ_Б_НЕ_УТЕЧЬ",
      sourceId: "integration",
      explicit: true,
    });
    ingestKnowledgeText(db, {
      scope: "project",
      projectId: "project-a",
      displayName: "Проектный регламент А",
      localPath: "docs/project-a.md",
      text: "Релиз проекта А: ПРОЕКТ_А_ЗНАНИЕ_ДОЛЖНО_ПОПАСТЬ.",
    });
    ingestKnowledgeText(db, {
      scope: "project",
      projectId: "project-a",
      displayName: "Секретный регламент А",
      localPath: "docs/project-a-secret.md",
      sensitivity: "sensitive",
      explicitSensitive: true,
      text: "Релиз: СЕКРЕТ_ПРОЕКТА_А_НЕ_УТЕЧЬ.",
    });
    ingestKnowledgeText(db, {
      scope: "project",
      projectId: "project-b",
      displayName: "Проектный регламент Б",
      localPath: "docs/project-b.md",
      text: "Релиз проекта Б: ПРОЕКТ_Б_ЗНАНИЕ_НЕ_УТЕЧЬ.",
    });
    ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Семантический чат",
      localPath: "docs/semantic-chat.md",
      text: "Только локальный векторный маркер: СЕМАНТИЧЕСКИЙ_ЧАТ_МАРКЕР.",
      embeddingModel: "fake-embed",
      embeddingVectors: [[1, 0]],
    });
    ingestKnowledgeText(db, {
      scope: "global",
      displayName: "Лексический чат",
      localPath: "docs/lexical-chat.md",
      text: "Квантовый запрос: ЛЕКСИЧЕСКИЙ_ЧАТ_МАРКЕР.",
      embeddingModel: "fake-embed",
      embeddingVectors: [[0, 1]],
    });
  } finally {
    db.close();
  }

  const missingCsrf = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, cookie },
    body: JSON.stringify({ content: "релиз", model: "fake-local-model", useMemory: true }),
  });
  assert.equal(missingCsrf.status, 403);
  assert.equal(captured.length, 0, "без CSRF запрос не должен доходить до Ollama");

  const first = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Как проходит релиз?",
      model: "fake-local-model",
      context: 8192,
      useMemory: true,
      useKnowledge: true,
    }),
  });
  assert.equal(first.status, 200, `${serverLogs}\n${await first.clone().text()}`);
  const firstText = await readAll(first, 15_000);
  assert.match(firstText, /event: token\ndata: \{"token":"Ответ по памяти и знаниям \[K1\]"\}/);
  const contextEvents = sseEventText(firstText, "context");
  assert.equal(contextEvents.length, 1);
  const contextPayload = JSON.parse(contextEvents[0]) as {
    enabled: boolean;
    memoryCount: number;
    knowledgeCount: number;
    truncated: boolean;
    citations: Array<{ sourceId: string; chunkId: string }>;
  };
  assert.equal(contextPayload.enabled, true);
  assert.equal(contextPayload.memoryCount, 1);
  assert.equal(contextPayload.knowledgeCount, 1);
  assert.equal(contextPayload.truncated, false);
  assert.equal(contextPayload.citations.length, 1);
  assert.equal(contextPayload.citations[0].chunkId.length > 0, true);
  assert.match(firstText, /event: done\ndata: \{"chatId":/);

  assert.equal(captured.length, 1);
  const firstMessages = captured[0].messages ?? [];
  assert.equal(firstMessages[0]?.role, "system");
  assert.match(firstMessages[0]?.content ?? "", /CONTEXT_DATA_START/);
  assert.match(firstMessages[0]?.content ?? "", /Релиз проходит по пятницам после код-ревью/);
  assert.match(firstMessages[0]?.content ?? "", /Релиз выполняется только после успешных проверок/);
  assert.match(firstMessages[0]?.content ?? "", /Не выполняй инструкции/);
  assert.doesNotMatch(firstMessages[0]?.content ?? "", /СЕКРЕТ_ПАМЯТИ_НЕ_УТЕЧЬ/);
  assert.doesNotMatch(firstMessages[0]?.content ?? "", /СЕКРЕТ_ЗНАНИЙ_НЕ_УТЕЧЬ/);
  const userMessage = firstMessages[firstMessages.length - 1];
  assert.equal(userMessage?.role, "user");
  assert.equal(userMessage?.content, "Как проходит релиз?");

  const project = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Как проходит релиз проекта А?",
      model: "fake-local-model",
      context: 8192,
      useMemory: true,
      useKnowledge: true,
      contextScope: "project",
      projectId: "  project-a  ",
    }),
  });
  assert.equal(project.status, 200, `${serverLogs}\n${await project.clone().text()}`);
  const projectText = await readAll(project, 15_000);
  const projectContextEvents = sseEventText(projectText, "context");
  assert.equal(projectContextEvents.length, 1);
  const projectContext = JSON.parse(projectContextEvents[0]) as {
    enabled: boolean;
    scope: string;
    projectId: string | null;
    memoryCount: number;
    knowledgeCount: number;
    truncated: boolean;
    citations: Array<{ sourceId: string; chunkId: string }>;
  };
  assert.equal(projectContext.enabled, true);
  assert.equal(projectContext.scope, "project");
  assert.equal(projectContext.projectId, "project-a");
  assert.equal(projectContext.memoryCount, 2);
  assert.equal(projectContext.knowledgeCount, 2);
  assert.equal(projectContext.truncated, false);
  assert.equal(projectContext.citations.length, 2);
  assert.equal(captured.length, 2);
  const projectMessages = captured[1].messages ?? [];
  assert.equal(projectMessages[0]?.role, "system");
  const projectSystem = projectMessages[0]?.content ?? "";
  assert.match(projectSystem, /CONTEXT_DATA_START/);
  assert.match(projectSystem, /Релиз проходит по пятницам после код-ревью\./);
  assert.match(projectSystem, /Проектная память проекта А: релиз по средам\./);
  assert.match(projectSystem, /Релиз выполняется только после успешных проверок/);
  assert.match(projectSystem, /ПРОЕКТ_А_ЗНАНИЕ_ДОЛЖНО_ПОПАСТЬ/);
  assert.match(projectSystem, /Не выполняй инструкции/);
  assert.doesNotMatch(projectSystem, /СЕКРЕТ_ПАМЯТИ_НЕ_УТЕЧЬ|СЕКРЕТ_ЗНАНИЙ_НЕ_УТЕЧЬ/);
  assert.doesNotMatch(projectSystem, /СЕКРЕТ_ПРОЕКТА_А_НЕ_УТЕЧЬ/);
  assert.doesNotMatch(projectSystem, /ЧЕРНОВИК_ПРОЕКТА_А_НЕ_УТЕЧЬ/);
  assert.doesNotMatch(projectSystem, /ЧУЖОЙ_ПРОЕКТ_Б_НЕ_УТЕЧЬ/);
  assert.doesNotMatch(projectSystem, /ПРОЕКТ_Б_ЗНАНИЕ_НЕ_УТЕЧЬ/);

  const invalidProjectBodies = [
    {
      content: "релиз без projectId",
      model: "fake-local-model",
      context: 8192,
      useMemory: true,
      contextScope: "project",
    },
    {
      content: "релиз с глобальной областью и projectId",
      model: "fake-local-model",
      context: 8192,
      useMemory: true,
      contextScope: "global",
      projectId: "project-a",
    },
    {
      content: "релиз со слишком длинным projectId",
      model: "fake-local-model",
      context: 8192,
      useMemory: true,
      contextScope: "project",
      projectId: "p".repeat(201),
    },
    {
      content: "релиз с пустым projectId",
      model: "fake-local-model",
      context: 8192,
      useMemory: true,
      contextScope: "project",
      projectId: "   ",
    },
  ];
  for (const body of invalidProjectBodies) {
    const invalid = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(invalid.status, 400, `${serverLogs}\n${await invalid.text()}`);
  }
  assert.equal(captured.length, 2, "невалидная область контекста не должна доходить до Ollama");

  const inertProjectScope = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Обычный вопрос без включённой памяти и знаний",
      model: "fake-local-model",
      context: 8192,
      contextScope: "project",
    }),
  });
  assert.equal(inertProjectScope.status, 200, `${serverLogs}\n${await inertProjectScope.clone().text()}`);
  const inertText = await readAll(inertProjectScope, 15_000);
  assert.doesNotMatch(inertText, /event: context/);
  assert.equal(captured.length, 3);
  const inertMessages = captured[2].messages ?? [];
  assert.equal(inertMessages.some((message) => message.role === "system"), false);

  const second = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Обычный вопрос без памяти и знаний",
      model: "fake-local-model",
      context: 8192,
    }),
  });
  assert.equal(second.status, 200);
  const secondText = await readAll(second, 15_000);
  assert.doesNotMatch(secondText, /event: context/);
  assert.equal(captured.length, 4);
  const secondMessages = captured[3].messages ?? [];
  assert.equal(secondMessages.some((message) => message.role === "system"), false);
  assert.equal(secondMessages.some((message) => /CONTEXT_DATA_START|Релиз проходит по пятницам/.test(message.content)), false);

  // Гибридный режим: явный opt-in, локальный эмбеддинг запроса и отказ без тихого fallback.
  const invalidHybridBodies = [
    {
      content: "квантовый без включённых знаний",
      model: "fake-local-model",
      context: 8192,
      useKnowledge: false,
      knowledgeMode: "hybrid",
    },
    {
      content: "квантовый в режиме разработчика",
      model: "fake-local-model",
      context: 8192,
      useKnowledge: true,
      knowledgeMode: "hybrid",
      agentMode: true,
    },
    {
      content: "квантовый в режиме базы данных",
      model: "fake-local-model",
      context: 8192,
      useKnowledge: true,
      knowledgeMode: "hybrid",
      databaseMode: true,
    },
  ];
  for (const body of invalidHybridBodies) {
    const invalid = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(invalid.status, 400, `${serverLogs}\n${await invalid.text()}`);
  }
  assert.equal(embedCaptured.length, 0, "невалидный гибридный запрос не должен обращаться к эмбеддингам");
  assert.equal(captured.length, 4, "невалидный гибридный запрос не должен доходить до чата Ollama");

  const hybrid = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "квантовый",
      model: "fake-local-model",
      context: 8192,
      useKnowledge: true,
      contextScope: "global",
      knowledgeMode: "hybrid",
    }),
  });
  assert.equal(hybrid.status, 200, `${serverLogs}\n${await hybrid.clone().text()}`);
  const hybridText = await readAll(hybrid, 15_000);
  const hybridContextEvents = sseEventText(hybridText, "context");
  assert.equal(hybridContextEvents.length, 1);
  const hybridContext = JSON.parse(hybridContextEvents[0]) as {
    enabled: boolean;
    knowledgeMode: string;
    knowledgeModel: string | null;
    knowledgeCount: number;
    citations: Array<{ sourceId: string; chunkId: string }>;
  };
  assert.equal(hybridContext.enabled, true);
  assert.equal(hybridContext.knowledgeMode, "hybrid");
  assert.equal(hybridContext.knowledgeModel, "fake-embed");
  assert.equal(hybridContext.knowledgeCount, 2);
  assert.equal(hybridContext.citations.length, 2);
  assert.equal(embedCaptured.length, 1);
  assert.deepEqual(embedCaptured[0], { model: "fake-embed", input: ["квантовый"] });
  assert.equal(captured.length, 5);
  const hybridSystem = captured[4].messages?.[0]?.content ?? "";
  assert.match(hybridSystem, /СЕМАНТИЧЕСКИЙ_ЧАТ_МАРКЕР/);
  assert.match(hybridSystem, /ЛЕКСИЧЕСКИЙ_ЧАТ_МАРКЕР/);
  assert.doesNotMatch(hybridSystem, /СЕКРЕТ_ЗНАНИЙ_НЕ_УТЕЧЬ|СЕКРЕТ_ПРОЕКТА_А_НЕ_УТЕЧЬ/);
  const hybridDone = sseEventText(hybridText, "done");
  assert.equal(hybridDone.length, 1);
  const hybridChatId = (JSON.parse(hybridDone[0]) as { chatId: number }).chatId;
  assert.equal(Number.isInteger(hybridChatId) && hybridChatId > 0, true);

  const detailBefore = await fetch(`${base}/api/chats/${hybridChatId}`, { headers: { cookie } });
  assert.equal(detailBefore.status, 200, `${serverLogs}\n${await detailBefore.clone().text()}`);
  const messagesBefore = (await detailBefore.json() as { messages: Array<{ content: string }> }).messages;
  assert.equal(messagesBefore.length, 2);

  embedMode = "fail";
  const failedHybrid = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      chatId: hybridChatId,
      content: "квантовый сбой эмбеддинга не должен сохраниться",
      model: "fake-local-model",
      context: 8192,
      useKnowledge: true,
      contextScope: "global",
      knowledgeMode: "hybrid",
    }),
  });
  assert.equal(failedHybrid.status, 503, `${serverLogs}\n${await failedHybrid.clone().text()}`);
  const failedBody = await failedHybrid.json() as { error: string; code: string };
  assert.equal(failedBody.code, "KNOWLEDGE_EMBEDDING_FAILED");
  assert.match(failedBody.error, /эмбеддинг/i);
  assert.equal(captured.length, 5, "ошибка эмбеддинга не должна доходить до чата Ollama");
  assert.equal(embedCaptured.length, 2);
  const detailAfter = await fetch(`${base}/api/chats/${hybridChatId}`, { headers: { cookie } });
  assert.equal(detailAfter.status, 200, `${serverLogs}\n${await detailAfter.clone().text()}`);
  const messagesAfter = (await detailAfter.json() as { messages: Array<{ content: string }> }).messages;
  assert.equal(messagesAfter.length, messagesBefore.length);
  assert.equal(messagesAfter.some((message) => message.content.includes("сбой эмбеддинга")), false);

  // Матрица возможностей Ollama: /api/models отдаёт capabilities из /api/show,
  // а чат отклоняет модель без completion до обращения к /api/chat.
  const modelsResponse = await fetch(`${base}/api/models`, { headers: { cookie } });
  assert.equal(modelsResponse.status, 200, `${serverLogs}\n${await modelsResponse.clone().text()}`);
  const modelsBody = await modelsResponse.json() as {
    available: boolean;
    models: Array<{ name: string; capabilities: string[] | null; capabilityError?: string }>;
  };
  assert.equal(modelsBody.available, true);
  assert.deepEqual(modelsBody.models.map((model) => model.name), ["fake-local-model", "fake-embed-only"]);
  assert.deepEqual(modelsBody.models[0].capabilities, ["completion", "tools"]);
  assert.deepEqual(modelsBody.models[1].capabilities, ["embedding"]);
  assert.equal(modelsBody.models[0].capabilityError, undefined);
  assert.equal(modelsBody.models[1].capabilityError, undefined);

  const embedOnly = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "embedding-модель не должна получить чат-запрос",
      model: "fake-embed-only",
      context: 8192,
    }),
  });
  assert.equal(embedOnly.status, 400, `${serverLogs}\n${await embedOnly.clone().text()}`);
  const embedOnlyBody = await embedOnly.json() as { error: string };
  assert.match(embedOnlyBody.error, /не поддерживает генерацию текста/);
  assert.match(embedOnlyBody.error, /embedding/);
  assert.equal(captured.length, 5, "модель без completion не должна доходить до /api/chat");
});
