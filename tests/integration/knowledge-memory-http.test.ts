import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SESSION_COOKIE } from '../../lib/auth';
import { makeDocxFixture, makeTextPdfFixture, makeXlsxFixture } from '../helpers/knowledge-files';

const appRoot = path.resolve(import.meta.dirname, '..', '..');
const nextCli = path.join(appRoot, 'node_modules', 'next', 'dist', 'bin', 'next');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function sessionPair(response: Response): string {
  const raw = response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(raw, 'ответ должен установить session cookie');
  return raw.split(';')[0];
}

function killTree(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* процесс уже завершён */ }
      resolve();
    }, 5000);
    timer.unref();
  });
}

type KnowledgeResult = {
  sourceId: string;
  version: number;
  previousVersion: number | null;
  chunkCount: number;
  unchanged: boolean;
};

type MemoryPayload = {
  id: string;
  scope: 'global' | 'project';
  projectId: string | null;
  status: string;
  version: number;
  supersededBy: string | null;
};

test('HTTP knowledge/memory: сессия, CSRF, версии, поиск, подтверждение и забывание', { timeout: 180_000 }, async (t) => {
  assert.ok(process.env.NODE_ENV !== 'development', 'интеграционный тест запускает production build');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'local-ai-knowledge-memory-http-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const password = randomBytes(18).toString('base64url');
  let logs = '';
  const child = spawn(
    process.execPath,
    [nextCli, 'start', '--hostname', '127.0.0.1', '--port', String(port)],
    {
      cwd: appRoot,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        APP_DATA_DIR: dataDir,
        ALLOW_PRIVATE_LAN: 'false',
        ALLOW_HOST_EXECUTION: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout.on('data', (chunk: Buffer) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { logs += chunk.toString(); });
  t.after(async () => {
    await killTree(child);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // Сервер ещё стартует.
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.ok(ready, `Next.js сервер не поднялся на ${base}. Лог:\n${logs.slice(-3000)}`);

  let cookie = '';
  let csrf = '';

  async function request(
    pathname: string,
    options: {
      method?: "GET" | "POST" | "PATCH" | "DELETE";
      body?: unknown;
      withAuth?: boolean;
      csrf?: "valid" | "missing" | "wrong";
    } = {},
  ): Promise<Response> {
    const method = options.method ?? "GET";
    const headers: Record<string, string> = { origin: base };
    if (options.withAuth !== false) {
      headers.cookie = cookie;
      if (method !== "GET") {
        headers["x-csrf-token"] = options.csrf === "valid" ? csrf : options.csrf === "wrong" ? "A".repeat(48) : "";
        if (!headers["x-csrf-token"]) delete headers["x-csrf-token"];
      }
    }
    if (options.body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${base}${pathname}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  }

  for (const pathname of ["/api/knowledge?scope=global", "/api/knowledge/kn_missing", "/api/memory?scope=global", "/api/memory/mem_missing"]) {
    const denied = await request(pathname, { withAuth: false });
    assert.equal(denied.status, 401, `${pathname} без cookie должен вернуть 401`);
    assert.equal((await denied.json() as { code: string }).code, "UNAUTHENTICATED");
  }
  const deniedPost = await request("/api/knowledge", {
    method: "POST",
    body: { scope: "global" },
    withAuth: false,
  });
  assert.equal(deniedPost.status, 401);

  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, "x-local-ai-client": "1" },
    body: JSON.stringify({ name: "Тест знаний и памяти", password }),
  });
  assert.equal(setup.status, 201, `setup: ${await setup.clone().text()}`);
  const setupBody = await setup.json() as { csrfToken: string };
  cookie = sessionPair(setup);
  csrf = setupBody.csrfToken;

  const importBody = {
    sourceId: "src-http-label",
    scope: "global",
    displayName: "Регламент маркировки",
    localPath: "docs/labeling.md",
    text: "Маркировка товаров включает штрихкод. Для возврата нужен чек.",
  };
  const noCsrf = await request("/api/knowledge", { method: "POST", body: importBody });
  assert.equal(noCsrf.status, 403);
  assert.equal((await noCsrf.json() as { code: string }).code, "CSRF_FAILED");

  const badShape = await request("/api/knowledge", {
    method: "POST",
    csrf: "valid",
    body: { ...importBody, now: 12345 },
  });
  assert.equal(badShape.status, 400);
  assert.equal((await badShape.json() as { code: string }).code, "KNOWLEDGE_INVALID_INPUT");

  const created = await request("/api/knowledge", { method: "POST", csrf: "valid", body: importBody });
  assert.equal(created.status, 201, `import: ${await created.clone().text()}`);
  const first = (await created.json() as { result: KnowledgeResult }).result;
  assert.equal(first.sourceId, "src-http-label");
  assert.equal(first.version, 1);
  assert.equal(first.unchanged, false);
  assert.ok(first.chunkCount >= 1);

  const duplicate = await request("/api/knowledge", {
    method: "POST",
    csrf: "valid",
    body: { ...importBody, expectedVersion: 1 },
  });
  assert.equal(duplicate.status, 200);
  const duplicateResult = (await duplicate.json() as { result: KnowledgeResult }).result;
  assert.equal(duplicateResult.unchanged, true);
  assert.equal(duplicateResult.version, 1);

  const sourceResponse = await request("/api/knowledge/src-http-label");
  assert.equal(sourceResponse.status, 200);
  const source = (await sourceResponse.json() as { source: { status: string; activeVersion: number } }).source;
  assert.equal(source.status, "ready");
  assert.equal(source.activeVersion, 1);

  const list = await request("/api/knowledge?scope=global");
  assert.equal(list.status, 200);
  const sources = (await list.json() as { sources: Array<{ id: string }> }).sources;
  assert.equal(sources.some((item) => item.id === "src-http-label"), true);

  const search = await request("/api/knowledge?scope=global&q=" + encodeURIComponent("маркировка"));
  assert.equal(search.status, 200);
  const results = (await search.json() as { results: Array<{ sourceId: string; sourceVersion: number; citation: { sourceId: string; version: number } }> }).results;
  assert.ok(results.length >= 1);
  assert.equal(results[0].sourceId, "src-http-label");
  assert.equal(results[0].sourceVersion, 1);
  assert.equal(results[0].citation.version, 1);

  for (const badQuery of ["q=%3F%3F%3F&scope=global", "q=" + encodeURIComponent("чек") + "&scope=global&limit=0", "q=" + encodeURIComponent("чек") + "&scope=project"]) {
    const bad = await request(`/api/knowledge?${badQuery}`);
    assert.equal(bad.status, 400, badQuery);
  }

  const updateBody = {
    ...importBody,
    text: "Маркировка партий включает QR-код. Для приёмки нужен акт.",
    expectedVersion: 1,
  };
  const staleUpdate = await request("/api/knowledge", { method: "POST", csrf: "valid", body: updateBody });
  assert.equal(staleUpdate.status, 201, `update: ${await staleUpdate.clone().text()}`);
  const second = (await staleUpdate.json() as { result: KnowledgeResult }).result;
  assert.equal(second.version, 2);
  assert.equal(second.previousVersion, 1);

  const oldWord = await request("/api/knowledge?scope=global&q=" + encodeURIComponent("чек"));
  assert.equal(oldWord.status, 200);
  assert.deepEqual((await oldWord.json() as { results: unknown[] }).results, []);

  const conflict = await request("/api/knowledge", {
    method: "POST",
    csrf: "valid",
    body: { ...updateBody, text: "Ещё один текст без нужной версии.", expectedVersion: 1 },
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as { code: string }).code, "KNOWLEDGE_VERSION_CONFLICT");

  const stale = await request("/api/knowledge/src-http-label", { method: "PATCH", csrf: "valid", body: { action: "mark_stale" } });
  assert.equal(stale.status, 200);
  const staleBody = await stale.json() as { updated: boolean; source: { status: string } };
  assert.equal(staleBody.updated, true);
  assert.equal(staleBody.source.status, "stale");

  const afterStale = await request("/api/knowledge?scope=global&q=" + encodeURIComponent("маркировка"));
  const staleResults = (await afterStale.json() as { results: Array<{ stale: boolean; sourceVersion: number }> }).results;
  assert.ok(staleResults.length >= 1);
  assert.equal(staleResults[0].stale, true);
  assert.equal(staleResults[0].sourceVersion, 2);

  const sensitiveBody = {
    sourceId: "src-http-secret",
    scope: "global",
    displayName: "Секретный документ",
    localPath: "docs/secret.md",
    sensitivity: "sensitive",
    text: "Секретный регламент охраны объекта.",
    expectedVersion: 0,
  };
  const sensitiveDenied = await request("/api/knowledge", { method: "POST", csrf: "valid", body: sensitiveBody });
  assert.equal(sensitiveDenied.status, 409);
  assert.equal((await sensitiveDenied.json() as { code: string }).code, "KNOWLEDGE_SENSITIVE_REQUIRES_EXPLICIT");
  const sensitiveCreated = await request("/api/knowledge", {
    method: "POST",
    csrf: "valid",
    body: { ...sensitiveBody, explicitSensitive: true },
  });
  assert.equal(sensitiveCreated.status, 201, `sensitive import: ${await sensitiveCreated.clone().text()}`);

  const secretNormal = await request("/api/knowledge?scope=global&q=" + encodeURIComponent("секретный"));
  assert.deepEqual((await secretNormal.json() as { results: unknown[] }).results, []);
  const secretAllowed = await request("/api/knowledge?scope=global&allowSensitive=1&q=" + encodeURIComponent("секретный"));
  const allowedResults = (await secretAllowed.json() as { results: Array<{ sourceId: string; sensitivity: string }> }).results;
  assert.equal(allowedResults.length, 1);
  assert.equal(allowedResults[0].sourceId, "src-http-secret");
  assert.equal(allowedResults[0].sensitivity, "sensitive");

  const deleteNoCsrf = await request("/api/knowledge/src-http-label", { method: "DELETE" });
  assert.equal(deleteNoCsrf.status, 403);
  const deleted = await request("/api/knowledge/src-http-label", { method: "DELETE", csrf: "valid" });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json() as { deleted: boolean }).deleted, true);
  const gone = await request("/api/knowledge/src-http-label");
  assert.equal(gone.status, 404);
  assert.equal((await gone.json() as { code: string }).code, "KNOWLEDGE_NOT_FOUND");
  const noResults = await request("/api/knowledge?scope=global&q=" + encodeURIComponent("маркировка"));
  assert.deepEqual((await noResults.json() as { results: unknown[] }).results, []);

  // Память: предложение факта, явное подтверждение, разрешение конфликта, отказ и forget.
  const memoryNoCsrf = await request("/api/memory", {
    method: "POST",
    body: { scope: "global", kind: "fact", subject: "тест", value: "значение", sourceId: "chat:http" },
  });
  assert.equal(memoryNoCsrf.status, 403);

  const sensitiveMemory = await request("/api/memory", {
    method: "POST",
    csrf: "valid",
    body: { scope: "global", kind: "fact", subject: "код_доступа", value: "Секретное значение", sourceId: "chat:http", sensitivity: "sensitive" },
  });
  assert.equal(sensitiveMemory.status, 400);
  assert.equal((await sensitiveMemory.json() as { code: string }).code, "MEMORY_SENSITIVE_REQUIRES_EXPLICIT");

  const proposedResponse = await request("/api/memory", {
    method: "POST",
    csrf: "valid",
    body: { scope: "global", kind: "preference", subject: "формат_ответа", value: "Короткие ответы без воды", sourceId: "chat:http" },
  });
  assert.equal(proposedResponse.status, 201, `memory create: ${await proposedResponse.clone().text()}`);
  const proposed = (await proposedResponse.json() as { memory: MemoryPayload }).memory;
  assert.equal(proposed.status, "proposed");
  assert.equal(proposed.version, 1);
  const proposedDetail = await request(`/api/memory/${proposed.id}`);
  assert.equal(proposedDetail.status, 200);
  assert.equal((await proposedDetail.json() as { memory: MemoryPayload }).memory.id, proposed.id);

  const listProposed = await request("/api/memory?scope=global&status=proposed");
  assert.equal(listProposed.status, 200);
  const proposedList = await listProposed.json() as { memories: MemoryPayload[]; mode: string };
  assert.equal(proposedList.mode, "list");
  assert.equal(proposedList.memories.some((item) => item.id === proposed.id), true);

  const beforeConfirm = await request("/api/memory?scope=global&q=" + encodeURIComponent("формат"));
  assert.equal(beforeConfirm.status, 200);
  assert.deepEqual((await beforeConfirm.json() as { memories: MemoryPayload[] }).memories, []);

  const confirmNoCsrf = await request(`/api/memory/${proposed.id}`, {
    method: "PATCH",
    body: { action: "confirm", expectedVersion: 1 },
  });
  assert.equal(confirmNoCsrf.status, 403);

  const confirmedResponse = await request(`/api/memory/${proposed.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "confirm", expectedVersion: 1 },
  });
  assert.equal(confirmedResponse.status, 200);
  const confirmed = (await confirmedResponse.json() as { memory: MemoryPayload }).memory;
  assert.equal(confirmed.status, "active");
  assert.equal(confirmed.version, 2);

  const afterConfirm = await request("/api/memory?scope=global&q=" + encodeURIComponent("формат"));
  const retrieved = await afterConfirm.json() as { memories: MemoryPayload[]; mode: string };
  assert.equal(retrieved.mode, "retrieve");
  assert.equal(retrieved.memories.some((item) => item.id === proposed.id), true);

  const versionConflict = await request(`/api/memory/${proposed.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "confirm", expectedVersion: 1 },
  });
  assert.equal(versionConflict.status, 409);
  assert.equal((await versionConflict.json() as { code: string }).code, "MEMORY_VERSION_CONFLICT");

  const conflictingResponse = await request("/api/memory", {
    method: "POST",
    csrf: "valid",
    body: { scope: "global", kind: "preference", subject: "формат_ответа", value: "Подробные ответы с примерами", sourceId: "chat:http" },
  });
  assert.equal(conflictingResponse.status, 201);
  const conflicting = await conflictingResponse.json() as { memory: MemoryPayload; conflicts: Array<{ memory: MemoryPayload; reason: string }> };
  assert.equal(conflicting.memory.status, "proposed");
  assert.equal(conflicting.conflicts.length, 1);
  assert.equal(conflicting.conflicts[0].memory.id, proposed.id);
  assert.equal(conflicting.conflicts[0].reason, "different_value");

  const unresolved = await request(`/api/memory/${conflicting.memory.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "confirm", expectedVersion: 1 },
  });
  assert.equal(unresolved.status, 409);
  assert.equal((await unresolved.json() as { code: string }).code, "MEMORY_CONFLICT_UNRESOLVED");

  const superseded = await request(`/api/memory/${conflicting.memory.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "confirm", expectedVersion: 1, supersedeConflictIds: [proposed.id] },
  });
  assert.equal(superseded.status, 200, `supersede: ${await superseded.clone().text()}`);
  const newActive = (await superseded.json() as { memory: MemoryPayload }).memory;
  assert.equal(newActive.status, "active");

  const retrieveAfterSupersede = await request("/api/memory?scope=global&q=" + encodeURIComponent("ответы"));
  const activeMemories = (await retrieveAfterSupersede.json() as { memories: MemoryPayload[] }).memories;
  assert.equal(activeMemories.some((item) => item.id === proposed.id), false);
  assert.equal(activeMemories.some((item) => item.id === newActive.id), true);

  const rejectCandidateResponse = await request("/api/memory", {
    method: "POST",
    csrf: "valid",
    body: { scope: "global", kind: "term", subject: "временный_термин", value: "Значение для отклонения", sourceId: "chat:http" },
  });
  assert.equal(rejectCandidateResponse.status, 201);
  const rejectCandidate = (await rejectCandidateResponse.json() as { memory: MemoryPayload }).memory;
  const rejected = await request(`/api/memory/${rejectCandidate.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "reject", expectedVersion: 1 },
  });
  assert.equal(rejected.status, 200);
  const rejectedMemory = (await rejected.json() as { memory: MemoryPayload }).memory;
  assert.equal(rejectedMemory.status, "deleted");
  assert.equal(rejectedMemory.version, 2);

  const invalidVersion = await request("/api/memory", {
    method: "POST",
    csrf: "valid",
    body: { scope: "global", kind: "fact", subject: "версия", value: "значение", sourceId: "chat:http", expectedVersion: 5 },
  });
  assert.equal(invalidVersion.status, 400);
  assert.equal((await invalidVersion.json() as { code: string }).code, "MEMORY_INVALID_INPUT");

  const forgetNoCsrf = await request(`/api/memory/${newActive.id}`, { method: "DELETE" });
  assert.equal(forgetNoCsrf.status, 403);
  const forgotten = await request(`/api/memory/${newActive.id}`, { method: "DELETE", csrf: "valid" });
  assert.equal(forgotten.status, 200);
  assert.equal((await forgotten.json() as { deleted: boolean }).deleted, true);
  const forgetAgain = await request(`/api/memory/${newActive.id}`, { method: "DELETE", csrf: "valid" });
  assert.equal(forgetAgain.status, 404);
  assert.equal((await forgetAgain.json() as { code: string }).code, "MEMORY_NOT_FOUND");
  const forgottenDetail = await request(`/api/memory/${newActive.id}`);
  assert.equal(forgottenDetail.status, 404);
  assert.equal((await forgottenDetail.json() as { code: string }).code, "MEMORY_NOT_FOUND");

  const finalRetrieve = await request("/api/memory?scope=global&q=" + encodeURIComponent("ответы"));
  assert.deepEqual((await finalRetrieve.json() as { memories: MemoryPayload[] }).memories, []);

  // projectId длиной 121..200 принимается библиотеками; HTTP-выдача не должна
  // отклонять созданные через API ресурсы из-за старого лимита 120.
  const longProjectId = "p".repeat(150);
  const projectMemoryResponse = await request("/api/memory", {
    method: "POST",
    csrf: "valid",
    body: {
      scope: "project",
      projectId: longProjectId,
      kind: "fact",
      subject: "проектный_факт",
      value: "Локальный карбюратор проекта.",
      sourceId: "chat:http-project",
    },
  });
  assert.equal(projectMemoryResponse.status, 201, `project memory: ${await projectMemoryResponse.clone().text()}`);
  const projectMemory = (await projectMemoryResponse.json() as { memory: MemoryPayload }).memory;
  assert.equal(projectMemory.scope, "project");
  assert.equal(projectMemory.projectId, longProjectId);
  assert.equal(projectMemory.status, "proposed");

  const projectMemoryList = await request(
    `/api/memory?scope=project&projectId=${longProjectId}&status=proposed`,
  );
  assert.equal(projectMemoryList.status, 200, `project memory list: ${await projectMemoryList.clone().text()}`);
  const listedProjectMemories = (await projectMemoryList.json() as { memories: MemoryPayload[] }).memories;
  assert.equal(listedProjectMemories.some((item) => item.id === projectMemory.id), true);
  assert.equal(listedProjectMemories.some((item) => item.id === proposed.id), false);

  const projectConfirm = await request(`/api/memory/${projectMemory.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "confirm", expectedVersion: 1 },
  });
  assert.equal(projectConfirm.status, 200);

  const projectMemoryRetrieve = await request(
    `/api/memory?scope=project&projectId=${longProjectId}&q=${encodeURIComponent("карбюратор")}`,
  );
  assert.equal(projectMemoryRetrieve.status, 200, `project memory retrieve: ${await projectMemoryRetrieve.clone().text()}`);
  const projectRetrieved = (await projectMemoryRetrieve.json() as { memories: MemoryPayload[] }).memories;
  assert.equal(projectRetrieved.some((item) => item.id === projectMemory.id), true);
  const globalMemoryRetrieve = await request(
    `/api/memory?scope=global&q=${encodeURIComponent("карбюратор")}`,
  );
  assert.equal(globalMemoryRetrieve.status, 200);
  assert.deepEqual((await globalMemoryRetrieve.json() as { memories: MemoryPayload[] }).memories, []);

  const projectKnowledgeResponse = await request("/api/knowledge", {
    method: "POST",
    csrf: "valid",
    body: {
      sourceId: "src-http-project",
      scope: "project",
      projectId: longProjectId,
      displayName: "Проектный регламент",
      localPath: "docs/project.md",
      text: "Проектный регламент описывает карбюратор.",
    },
  });
  assert.equal(projectKnowledgeResponse.status, 201, `project knowledge: ${await projectKnowledgeResponse.clone().text()}`);

  const projectKnowledgeList = await request(`/api/knowledge?scope=project&projectId=${longProjectId}`);
  assert.equal(projectKnowledgeList.status, 200, `project knowledge list: ${await projectKnowledgeList.clone().text()}`);
  const projectSources = (await projectKnowledgeList.json() as { sources: Array<{ id: string }> }).sources;
  assert.equal(projectSources.some((item) => item.id === "src-http-project"), true);
  assert.equal(projectSources.some((item) => item.id === "src-http-label"), false);

  const projectKnowledgeSearch = await request(
    `/api/knowledge?scope=project&projectId=${longProjectId}&q=${encodeURIComponent("карбюратор")}`,
  );
  assert.equal(projectKnowledgeSearch.status, 200, `project knowledge search: ${await projectKnowledgeSearch.clone().text()}`);
  const projectResults = (await projectKnowledgeSearch.json() as { results: Array<{ sourceId: string }> }).results;
  assert.equal(projectResults.some((item) => item.sourceId === "src-http-project"), true);
  const globalKnowledgeSearch = await request(
    `/api/knowledge?scope=global&q=${encodeURIComponent("карбюратор")}`,
  );
  assert.equal(globalKnowledgeSearch.status, 200);
  assert.deepEqual((await globalKnowledgeSearch.json() as { results: unknown[] }).results, []);

  const importText = "Импорт файла содержит уникальное слово фотоаппарат.";
  const importBodyText = {
    scope: "global",
    displayName: "Руководство по фотоаппарату",
    filename: "manual.txt",
    contentBase64: Buffer.from(importText, "utf8").toString("base64"),
  };
  const importDenied = await request("/api/knowledge/import", { method: "POST", body: importBodyText, withAuth: false });
  assert.equal(importDenied.status, 401);
  const importNoCsrf = await request("/api/knowledge/import", { method: "POST", body: importBodyText });
  assert.equal(importNoCsrf.status, 403);
  const importExtra = await request("/api/knowledge/import", {
    method: "POST",
    csrf: "valid",
    body: { ...importBodyText, localPath: "C:/secret.txt" },
  });
  assert.equal(importExtra.status, 400);
  assert.equal((await importExtra.json() as { code: string }).code, "KNOWLEDGE_INVALID_INPUT");
  const importBadBase64 = await request("/api/knowledge/import", {
    method: "POST",
    csrf: "valid",
    body: { ...importBodyText, contentBase64: "not-base64!" },
  });
  assert.equal(importBadBase64.status, 400);
  const importUnsupported = await request("/api/knowledge/import", {
    method: "POST",
    csrf: "valid",
    body: { ...importBodyText, filename: "program.exe" },
  });
  assert.equal(importUnsupported.status, 415);
  assert.equal((await importUnsupported.json() as { code: string }).code, "KNOWLEDGE_UNSUPPORTED_FORMAT");
  const importPath = await request("/api/knowledge/import", {
    method: "POST",
    csrf: "valid",
    body: { ...importBodyText, filename: "../secret.txt" },
  });
  assert.equal(importPath.status, 400);

  const imported = await request("/api/knowledge/import", { method: "POST", csrf: "valid", body: importBodyText });
  assert.equal(imported.status, 201, `file import: ${await imported.clone().text()}`);
  const importedData = await imported.json() as {
    result: KnowledgeResult;
    imported: { filename: string; format: string; parserVersion: string; bytes: number; extractedChars: number };
  };
  assert.equal(importedData.result.version, 1);
  assert.equal(importedData.result.unchanged, false);
  assert.equal(importedData.imported.filename, "manual.txt");
  assert.equal(importedData.imported.format, "text");
  assert.equal(importedData.imported.parserVersion, "text-v1");
  assert.equal(importedData.imported.bytes, Buffer.byteLength(importText, "utf8"));
  assert.equal(importedData.imported.extractedChars, importText.length);
  assert.ok(importedData.result.chunkCount >= 1);
  const importedSearch = await request(
    `/api/knowledge?scope=global&q=${encodeURIComponent("фотоаппарат")}`,
  );
  assert.equal(importedSearch.status, 200);
  const importedResults = (await importedSearch.json() as { results: Array<{ sourceId: string }> }).results;
  assert.equal(importedResults.some((item) => item.sourceId === importedData.result.sourceId), true);
  const importedSource = await request(`/api/knowledge/${importedData.result.sourceId}`);
  assert.equal(importedSource.status, 200);
  const sourceDetail = (await importedSource.json() as { source: { localPath: string } }).source;
  assert.match(sourceDetail.localPath, /^upload:\/\/[0-9a-f]{32}\/manual\.txt$/);

  const sensitiveImport = await request("/api/knowledge/import", {
    method: "POST",
    csrf: "valid",
    body: {
      scope: "global",
      displayName: "Чувствительный импорт",
      filename: "secret.md",
      contentBase64: Buffer.from("Секретное слово канифоль.", "utf8").toString("base64"),
      sensitivity: "sensitive",
    },
  });
  assert.equal(sensitiveImport.status, 409);
  assert.equal((await sensitiveImport.json() as { code: string }).code, "KNOWLEDGE_SENSITIVE_REQUIRES_EXPLICIT");
  const sensitiveSearch = await request(`/api/knowledge?scope=global&q=${encodeURIComponent("канифоль")}`);
  assert.equal(sensitiveSearch.status, 200);
  assert.deepEqual((await sensitiveSearch.json() as { results: unknown[] }).results, []);

  const docxImport = await request("/api/knowledge/import", {
    method: "POST",
    csrf: "valid",
    body: {
      scope: "project",
      projectId: longProjectId,
      displayName: "Регламент DOCX",
      filename: "reglament.docx",
      contentBase64: Buffer.from(await makeDocxFixture(["Уникальное слово docxbinary про регламент."])).toString("base64"),
    },
  });
  assert.equal(docxImport.status, 201, `docx import: ${await docxImport.clone().text()}`);
  assert.equal((await docxImport.json() as { imported: { format: string; parserVersion: string } }).imported.format, "docx");

  const xlsxImport = await request("/api/knowledge/import", {
    method: "POST",
    csrf: "valid",
    body: {
      scope: "global",
      displayName: "Склад XLSX",
      filename: "sklad.xlsx",
      contentBase64: Buffer.from(await makeXlsxFixture("Данные", [["Уникальное слово xlsxbinary", 42]])).toString("base64"),
    },
  });
  assert.equal(xlsxImport.status, 201, `xlsx import: ${await xlsxImport.clone().text()}`);
  assert.equal((await xlsxImport.json() as { imported: { format: string; parserVersion: string } }).imported.format, "xlsx");

  const pdfImport = await request("/api/knowledge/import", {
    method: "POST",
    csrf: "valid",
    body: {
      scope: "global",
      displayName: "PDF checklist",
      filename: "checklist.pdf",
      contentBase64: Buffer.from(makeTextPdfFixture("Unique pdfbinary launch checklist")).toString("base64"),
    },
  });
  assert.equal(pdfImport.status, 201, `pdf import: ${await pdfImport.clone().text()}`);
  assert.equal((await pdfImport.json() as { imported: { format: string; parserVersion: string } }).imported.format, "pdf");
  for (const [word, scope, extra] of [
    ["docxbinary", "project", `&projectId=${longProjectId}`],
    ["xlsxbinary", "global", ""],
    ["pdfbinary", "global", ""],
  ] as const) {
    const response = await request(`/api/knowledge?scope=${scope}${extra}&q=${encodeURIComponent(word)}`);
    assert.equal(response.status, 200);
    const results = (await response.json() as { results: unknown[] }).results;
    assert.equal(results.length >= 1, true, `импортированный ${word} должен находиться FTS`);
  }

  const logout = await request("/api/auth/logout", { method: "POST", csrf: "valid" });
  assert.equal(logout.status, 200);
  for (const pathname of ["/api/knowledge?scope=global", "/api/memory?scope=global"]) {
    const expired = await request(pathname);
    assert.equal(expired.status, 401, `${pathname} после logout должен вернуть 401`);
  }
});
