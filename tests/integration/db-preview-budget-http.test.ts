import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { openAppDatabase } from "../../lib/app-db";
import { listAudit } from "../../lib/auth";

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
    child.once("exit", () => resolve());
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* процесс уже завершён */ }
      resolve();
    }, 5000);
    timer.unref();
  });
}

function cookiePair(response: Response): string {
  const raw = (response.headers.getSetCookie?.() ?? []).find((value) => value.startsWith("local_ai_session="));
  assert.ok(raw, "ответ должен установить session cookie");
  return raw.split(";")[0]!;
}

async function readAll(response: Response, timeoutMs: number): Promise<string> {
  assert.ok(response.body, "SSE должен иметь тело ответа");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const timer = setTimeout(() => { void reader.cancel("timeout").catch(() => undefined); }, timeoutMs);
  timer.unref();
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
}

type FakeRequest = { messages?: Array<{ role?: string; content?: string }> };

test("HTTP DB preview: 10 db_query выполняются, 11-й отклоняется бюджетом, аудит не хранит SQL/литералы", { timeout: 180_000 }, async (t) => {
  assert.ok(process.env.NODE_ENV !== "development", "интеграционный тест запускает production build");
  const dataDir = await mkdtemp(path.join(tmpdir(), "local-ai-db-budget-http-"));
  const appPort = await freePort();
  const base = `http://127.0.0.1:${appPort}`;
  // Закрытый локальный порт: mysql2 сразу получает отказ соединения, не выходя в сеть.
  const closedMysqlPort = await freePort();
  const password = randomBytes(18).toString("base64url");
  let logs = "";
  let child: ReturnType<typeof spawn> | null = null;
  let chatRequests = 0;
  const toolResults: string[] = [];
  const requestedSql: string[] = [];

  const fakeOllama = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method === "GET" && request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{ name: "fake-db-model", size: 1 }] }));
      return;
    }
    if (request.method === "POST" && request.url === "/api/chat") {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        chatRequests += 1;
        const parsed = JSON.parse(body) as FakeRequest;
        const lastTool = [...(parsed.messages ?? [])].reverse().find((message) => message.role === "tool");
        if (lastTool?.content) toolResults.push(lastTool.content);
        if (chatRequests <= 11) {
          const sql = `SELECT ${chatRequests} AS attempt, 'СЕКРЕТ_ЛИТЕРАЛ_${chatRequests}' AS secret FROM private_clients`;
          requestedSql.push(sql);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{ function: { name: "db_query", arguments: { server: "local", database: "testdb", sql } } }],
            },
          }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: { role: "assistant", content: "Готово: лимит db_query исчерпан." } }));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    fakeOllama.once("error", reject);
    fakeOllama.listen(0, "127.0.0.1", () => resolve());
  });
  const ollamaAddress = fakeOllama.address();
  assert.ok(ollamaAddress && typeof ollamaAddress === "object");
  const fakeOllamaUrl = `http://127.0.0.1:${ollamaAddress.port}`;

  t.after(async () => {
    if (child) await killTree(child);
    await new Promise<void>((resolve) => fakeOllama.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    APP_DATA_DIR: dataDir,
    OLLAMA_BASE_URL: fakeOllamaUrl,
    OLLAMA_MODEL: "fake-db-model",
    OLLAMA_REQUEST_ATTEMPTS: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    ALLOW_PRIVATE_LAN: "false",
    ALLOW_HOST_EXECUTION: "false",
    AI_DB_LOCAL_READONLY_PREVIEW: "true",
    AI_DB_LOCAL_HOST: "127.0.0.1",
    AI_DB_LOCAL_PORT: String(closedMysqlPort),
    AI_DB_LOCAL_USER: "readonly_preview",
    AI_DB_LOCAL_PASSWORD: "test-only-placeholder",
    AI_DB_LOCAL_DATABASES: "testdb",
  };
  delete env.AI_DB_LOCAL_LABEL;
  child = spawn(
    process.execPath,
    [nextCli, "start", "--hostname", "127.0.0.1", "--port", String(appPort)],
    { cwd: appRoot, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  child.stdout?.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) { ready = true; break; }
    } catch { /* сервер ещё стартует */ }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.ok(ready, `Next.js сервер не поднялся. Лог:\n${logs.slice(-3000)}`);

  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, "x-local-ai-client": "1" },
    body: JSON.stringify({ name: "Владелец DB guard теста", password }),
  });
  assert.equal(setup.status, 201, `${logs}\n${await setup.clone().text()}`);
  const cookie = cookiePair(setup);
  const setupBody = await setup.json() as { csrfToken: string };
  const chat = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, cookie, "x-csrf-token": setupBody.csrfToken },
    body: JSON.stringify({ content: "Сделай несколько запросов и подведи итог", model: "fake-db-model", databaseMode: true }),
  });
  assert.equal(chat.status, 200, `${logs}\n${await chat.clone().text()}`);
  const text = await readAll(chat, 60_000);
  assert.equal(chatRequests, 12, `модель должна получить 11 результатов инструмента и сделать финальный шаг. SSE:\n${text.slice(-3000)}`);
  assert.equal(toolResults.length, 11);
  for (let index = 0; index < 10; index += 1) {
    assert.equal(toolResults[index]!.includes("DB_QUERY_BUDGET_EXCEEDED"), false, `попытка ${index + 1} должна дойти до MySQL`);
    assert.match(toolResults[index]!, /error/i);
  }
  assert.match(toolResults[10]!, /DB_QUERY_BUDGET_EXCEEDED/);
  assert.match(toolResults[10]!, /Превышен лимит 10 вызовов db_query/);
  assert.match(text, /Готово: лимит db_query исчерпан\./);
  assert.match(text, /event: done/);
  assert.equal(requestedSql.length, 11);

  const db = openAppDatabase(dataDir);
  try {
    const audits = listAudit(db, 100)
      .filter((entry) => entry.action === "db.db_query")
      .reverse();
    assert.equal(audits.length, 11, "каждая попытка db_query должна иметь запись аудита");
    for (const [index, entry] of audits.entries()) {
      assert.equal(entry.actor, "system:db-preview");
      assert.equal(entry.target, "mysql-preview");
      assert.equal(entry.result, index === 10 ? "denied" : "failure");
      const details = entry.details as Record<string, unknown>;
      assert.equal(details.tool, "db_query");
      assert.equal(details.server, "local");
      assert.equal(details.outcome, index === 10 ? "budget_exceeded" : "error");
      assert.equal(details.sqlSha256, createHash("sha256").update(requestedSql[index]!, "utf8").digest("hex"));
      assert.equal(details.sqlChars, requestedSql[index]!.length);
      assert.ok(typeof details.durationMs === "number" && details.durationMs >= 0);
    }
    const serialized = JSON.stringify(audits);
    for (const secret of ["СЕКРЕТ_ЛИТЕРАЛ_", "SELECT 1", "private_clients", "testdb", "readonly_preview"]) {
      assert.equal(serialized.includes(secret), false, `аудит не должен содержать ${secret}`);
    }
  } finally {
    db.close();
  }
});
