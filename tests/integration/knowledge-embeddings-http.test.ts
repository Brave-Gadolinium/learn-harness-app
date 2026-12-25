import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SESSION_COOKIE } from '../../lib/auth';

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
  return raw.split(';')[0]!;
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

test('HTTP RAG embeddings: гибридный режим, импорт с локальным /api/embed, 503 без модели и при сбое', { timeout: 180_000 }, async (t) => {
  assert.ok(process.env.NODE_ENV !== 'development', 'интеграционный тест запускает production build');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'local-ai-knowledge-embeddings-http-'));
  const password = randomBytes(18).toString('base64url');
  let logs = '';
  let currentChild: ReturnType<typeof spawn> | null = null;
  let fakeEmbed: ReturnType<typeof createHttpServer> | null = null;

  t.after(async () => {
    if (currentChild) await killTree(currentChild);
    if (fakeEmbed) await new Promise<void>((resolve) => fakeEmbed!.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  async function startApp(extraEnv: Record<string, string | undefined>): Promise<{ base: string; child: ReturnType<typeof spawn> }> {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'production',
      APP_DATA_DIR: dataDir,
      ALLOW_PRIVATE_LAN: 'false',
      ALLOW_HOST_EXECUTION: 'false',
    };
    delete env.KNOWLEDGE_EMBEDDING_MODEL;
    Object.assign(env, extraEnv);
    const child = spawn(
      process.execPath,
      [nextCli, 'start', '--hostname', '127.0.0.1', '--port', String(port)],
      { cwd: appRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    currentChild = child;
    child.stdout.on('data', (chunk: Buffer) => { logs += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { logs += chunk.toString(); });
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
    return { base, child };
  }

  let base = '';
  let cookie = '';
  let csrf = '';

  async function request(
    pathname: string,
    options: { method?: 'GET' | 'POST'; body?: unknown; csrf?: 'valid' | 'missing' } = {},
  ): Promise<Response> {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = { origin: base, cookie };
    if (method !== 'GET' && options.csrf === 'valid') headers['x-csrf-token'] = csrf;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    return fetch(`${base}${pathname}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  }

  const first = await startApp({});
  base = first.base;
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, 'x-local-ai-client': '1' },
    body: JSON.stringify({ name: 'Тест гибридного поиска', password }),
  });
  assert.equal(setup.status, 201, `setup: ${await setup.clone().text()}`);
  const setupBody = await setup.json() as { csrfToken: string };
  cookie = sessionPair(setup);
  csrf = setupBody.csrfToken;

  const noModel = await request('/api/knowledge?scope=global&mode=hybrid&q=' + encodeURIComponent('тонизирующий'));
  assert.equal(noModel.status, 503);
  const noModelBody = await noModel.json() as { code: string; error: string };
  assert.equal(noModelBody.code, 'KNOWLEDGE_EMBEDDING_UNAVAILABLE');
  assert.match(noModelBody.error, /не настроена модель эмбеддингов/);

  const badMode = await request('/api/knowledge?scope=global&mode=semantic&q=' + encodeURIComponent('слово'));
  assert.equal(badMode.status, 400);
  assert.equal((await badMode.json() as { code: string }).code, 'KNOWLEDGE_QUERY_INVALID');

  await killTree(first.child);
  currentChild = null;

  const embedRequests: Array<{ model: string; input: string[] }> = [];
  let failNextEmbed = false;
  fakeEmbed = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/api/embed') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }
      try {
        const payload = JSON.parse(raw) as { model?: unknown; input?: unknown };
        if (failNextEmbed) {
          failNextEmbed = false;
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'embedding backend exploded: секретный текст' }));
          return;
        }
        const model = typeof payload.model === 'string' ? payload.model : '';
        const input = Array.isArray(payload.input) ? payload.input.map((item) => String(item)) : [];
        embedRequests.push({ model, input });
        const embeddings = input.map((text) => {
          const normalized = text.toLowerCase();
          return normalized.includes('эспрессо') || normalized.includes('тонизирующий') ? [1, 0, 0] : [0, 1, 0];
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ embeddings }));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad json' }));
      }
    });
  });
  await new Promise<void>((resolve) => fakeEmbed!.listen(0, '127.0.0.1', () => resolve()));
  const fakeAddress = fakeEmbed.address();
  assert.ok(fakeAddress && typeof fakeAddress === 'object');
  const fakeBase = `http://127.0.0.1:${fakeAddress.port}`;

  const second = await startApp({ OLLAMA_BASE_URL: fakeBase, KNOWLEDGE_EMBEDDING_MODEL: 'test-embed' });
  base = second.base;

  const docText = 'Эспрессо — крепкий утренний напиток, который помогает проснуться.';
  const createBody = {
    sourceId: 'src-http-embed',
    scope: 'global',
    displayName: 'Кофейный регламент',
    localPath: 'docs/coffee.md',
    text: docText,
  };
  const created = await request('/api/knowledge', { method: 'POST', csrf: 'valid', body: createBody });
  assert.equal(created.status, 201, `import: ${await created.clone().text()}`);
  const createdBody = await created.json() as { result: { sourceId: string; version: number; unchanged: boolean; chunkCount: number } };
  assert.equal(createdBody.result.sourceId, 'src-http-embed');
  assert.equal(createdBody.result.version, 1);
  assert.equal(createdBody.result.unchanged, false);
  assert.equal(embedRequests.length, 1);
  assert.equal(embedRequests[0]!.model, 'test-embed');
  assert.equal(embedRequests[0]!.input.length, 1);
  assert.match(embedRequests[0]!.input[0]!, /эспрессо/i);

  const duplicate = await request('/api/knowledge', {
    method: 'POST',
    csrf: 'valid',
    body: { ...createBody, expectedVersion: 1 },
  });
  assert.equal(duplicate.status, 200);
  const duplicateBody = await duplicate.json() as { result: { unchanged: boolean; version: number } };
  assert.equal(duplicateBody.result.unchanged, true);
  assert.equal(duplicateBody.result.version, 1);
  assert.equal(embedRequests.length, 2, 'повторный POST вычисляет эмбеддинги до проверки unchanged; новую версию ingest не создаёт');

  const query = 'тонизирующий';
  const lexical = await request(`/api/knowledge?scope=global&mode=lexical&q=${encodeURIComponent(query)}`);
  assert.equal(lexical.status, 200);
  assert.deepEqual((await lexical.json() as { results: unknown[] }).results, []);

  const hybrid = await request(`/api/knowledge?scope=global&mode=hybrid&q=${encodeURIComponent(query)}`);
  assert.equal(hybrid.status, 200, await hybrid.clone().text());
  const hybridBody = await hybrid.json() as {
    results: Array<{ sourceId: string; sourceVersion: number; score: number; citation: { sourceId: string; version: number } }>;
    retrieval: { mode: string; model: string; lexicalCandidates: number; semanticCandidateLimit: number; minCosine: number; rrfK: number };
  };
  assert.equal(hybridBody.retrieval.mode, 'hybrid');
  assert.equal(hybridBody.retrieval.model, 'test-embed');
  assert.equal(hybridBody.retrieval.lexicalCandidates, 50);
  assert.equal(hybridBody.retrieval.semanticCandidateLimit, 1000);
  assert.equal(hybridBody.retrieval.minCosine, 0.2);
  assert.equal(hybridBody.retrieval.rrfK, 60);
  assert.equal(hybridBody.results.length, 1);
  assert.equal(hybridBody.results[0]!.sourceId, 'src-http-embed');
  assert.equal(hybridBody.results[0]!.sourceVersion, 1);
  assert.equal(hybridBody.results[0]!.citation.version, 1);
  assert.ok(hybridBody.results[0]!.score > 0);
  assert.deepEqual(embedRequests.at(-1)!.input, [query]);

  const tooLong = await request('/api/knowledge?scope=global&mode=hybrid&q=' + 'x'.repeat(4001));
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json() as { code: string }).code, 'KNOWLEDGE_QUERY_INVALID');

  failNextEmbed = true;
  const failed = await request(`/api/knowledge?scope=global&mode=hybrid&q=${encodeURIComponent(query)}`);
  assert.equal(failed.status, 503);
  const failedText = await failed.text();
  const failedBody = JSON.parse(failedText) as { code: string; error: string };
  assert.equal(failedBody.code, 'KNOWLEDGE_EMBEDDING_FAILED');
  assert.match(failedBody.error, /сервис эмбеддингов недоступен/);
  assert.equal(failedText.includes(query), false, 'ошибка не должна содержать текст запроса');
  assert.equal(failedText.includes('секретный текст'), false, 'ошибка не должна содержать тело ответа Ollama');

  const lexicalStillWorks = await request('/api/knowledge?scope=global&q=' + encodeURIComponent('эспрессо'));
  assert.equal(lexicalStillWorks.status, 200);
  assert.ok((await lexicalStillWorks.json() as { results: unknown[] }).results.length >= 1);
});
