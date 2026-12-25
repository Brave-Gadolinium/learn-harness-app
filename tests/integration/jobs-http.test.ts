import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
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

function cookiePair(response: Response): string {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''];
  const raw = cookies.find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(raw, 'ответ должен установить session cookie');
  return raw.split(';')[0];
}

function killTree(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }
    const done = () => resolve();
    child.once('exit', done);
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

function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('timeout'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new Error('timeout'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForCondition(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await waitFor(150);
  }
  throw new Error(`Не дождались условия: ${label}`);
}

async function readAllWithTimeout(response: Response, timeoutMs: number): Promise<string> {
  assert.ok(response.body, 'SSE должен иметь тело ответа');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const abort = new AbortController();
  let text = '';
  try {
    while (true) {
      const result = await Promise.race([
        reader.read(),
        waitFor(timeoutMs, abort.signal).then(() => ({ timeout: true as const })),
      ]);
      if ('timeout' in result) throw new Error('SSE не завершился за отведённое время');
      if (result.done) return text;
      text += decoder.decode(result.value, { stream: true });
    }
  } finally {
    abort.abort();
    reader.releaseLock();
  }
}

type JobPayload = {
  id: string;
  kind: string;
  status: string;
  maxAttempts: number;
  safeToReplay: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  result: { ok?: boolean } | null;
};

type JobEventPayload = {
  eventId: number;
  kind: string;
  payload: Record<string, unknown>;
};

test('HTTP jobs: auth/CSRF, Idempotency-Key, worker, SSE replay и отзыв сессии', { timeout: 180_000 }, async (t) => {
  assert.ok(process.env.NODE_ENV !== 'development', 'интеграционный тест запускает production build');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'local-ai-jobs-http-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const password = randomBytes(18).toString('base64url');
  const ownerName = 'Владелец интеграционного теста очереди';
  let serverLogs = '';
  let workerLogs = '';
  let server: ReturnType<typeof spawn> | null = null;
  let worker: ReturnType<typeof spawn> | null = null;

  t.after(async () => {
    if (worker) await killTree(worker);
    if (server) await killTree(server);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  server = spawn(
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
  server.stdout?.on('data', (chunk: Buffer) => { serverLogs += chunk.toString(); });
  server.stderr?.on('data', (chunk: Buffer) => { serverLogs += chunk.toString(); });

  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (server.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // Сервер ещё стартует.
    }
    await waitFor(400);
  }
  assert.ok(ready, `Next.js сервер не поднялся на ${base}. Лог:\n${serverLogs.slice(-3000)}`);

  const jsonHeaders = { 'content-type': 'application/json', origin: base };
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'x-local-ai-client': '1' },
    body: JSON.stringify({ name: ownerName, password }),
  });
  assert.equal(setup.status, 201, `setup: ${await setup.clone().text()}`);
  const setupBody = await setup.json() as { csrfToken: string };
  const cookie = cookiePair(setup);
  const authHeaders = { cookie, 'x-csrf-token': setupBody.csrfToken, origin: base };

  // Без сессии очередь и SSE закрыты.
  for (const endpoint of ['/api/jobs', '/api/jobs/run_missing/events']) {
    const denied = await fetch(`${base}${endpoint}`);
    assert.equal(denied.status, 401, `${endpoint} без cookie должен вернуть 401`);
    assert.equal((await denied.json() as { code: string }).code, 'UNAUTHENTICATED');
  }

  // Мутация без CSRF отклоняется и не создаёт задачу.
  const noCsrf = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { ...jsonHeaders, cookie, 'idempotency-key': randomUUID() },
    body: JSON.stringify({ kind: 'system', input: { action: 'healthcheck' } }),
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((await noCsrf.json() as { code: string }).code, 'CSRF_FAILED');

  // Без Idempotency-Key запрос не создаёт задачу.
  const noKey = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...authHeaders },
    body: JSON.stringify({ kind: 'system', input: { action: 'healthcheck' } }),
  });
  assert.equal(noKey.status, 400);
  assert.equal((await noKey.json() as { code: string }).code, 'IDEMPOTENCY_KEY_REQUIRED');

  // Произвольный kind/input не принимается API.
  const arbitrary = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...authHeaders, 'idempotency-key': randomUUID() },
    body: JSON.stringify({ kind: 'system', input: { action: 'shell', command: 'whoami' } }),
  });
  assert.equal(arbitrary.status, 422);
  const emptyList = await (await fetch(`${base}/api/jobs`, { headers: { cookie } })).json() as { jobs: unknown[] };
  assert.equal(emptyList.jobs.length, 0, 'отклонённые запросы не должны создавать задания');

  // API evaluation принимает только серверный allowlist профиля и строгий stagingId,
  // не принимая команду, cwd или ревью из тела.
  const invalidEvaluationBodies = [
    { kind: 'evaluation', input: { action: 'verify-staging', stagingId: '../escape', profileId: 'python-unittest' } },
    { kind: 'evaluation', input: { action: 'verify-staging', stagingId: randomUUID(), profileId: 'python-unittest', command: 'id' } },
    { kind: 'evaluation', input: { action: 'verify-staging', stagingId: randomUUID(), profileId: 'arbitrary' } },
    { kind: 'evaluation', input: { action: 'verify-staging', stagingId: randomUUID(), profileId: 'python-unittest', review: { verdict: 'PASS' } } },
  ];
  for (const invalidBody of invalidEvaluationBodies) {
    const rejected = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { ...jsonHeaders, ...authHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify(invalidBody),
    });
    assert.equal(rejected.status, 422, JSON.stringify(invalidBody));
    assert.equal((await rejected.json() as { code: string }).code, 'JOB_REQUEST_INVALID');
  }
  const evaluationResponse = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...authHeaders, 'idempotency-key': randomUUID() },
    body: JSON.stringify({
      kind: 'evaluation',
      input: { action: 'verify-staging', stagingId: randomUUID(), profileId: 'python-unittest' },
    }),
  });
  assert.equal(evaluationResponse.status, 201, await evaluationResponse.clone().text());
  const evaluationJob = await evaluationResponse.json() as { job: JobPayload; created: boolean };
  assert.equal(evaluationJob.created, true);
  assert.equal(evaluationJob.job.kind, 'evaluation');
  assert.equal(evaluationJob.job.status, 'queued');
  assert.equal(evaluationJob.job.maxAttempts, 2);
  const cancelEvaluation = await fetch(`${base}/api/jobs/${evaluationJob.job.id}`, {
    method: 'PATCH',
    headers: { ...jsonHeaders, ...authHeaders },
    body: JSON.stringify({ action: 'cancel' }),
  });
  assert.equal(cancelEvaluation.status, 200);
  assert.equal((await cancelEvaluation.json() as { job: JobPayload }).job.status, 'cancelled');

  // API исполнения одобренных инструментов принимает только ссылки
  // action+stagingId+approvalId; команда, cwd и чужие сессия/run отклоняются.
  const invalidToolBodies = [
    { kind: 'agent', input: { action: 'workspace.apply', stagingId: randomUUID(), approvalId: `apr_${randomUUID()}`, command: 'whoami' } },
    { kind: 'agent', input: { action: 'workspace.write', stagingId: randomUUID(), approvalId: `apr_${randomUUID()}` } },
    { kind: 'agent', input: { action: 'sandbox.execute', stagingId: '../escape', approvalId: `apr_${randomUUID()}` } },
    { kind: 'agent', input: { action: 'sandbox.execute', stagingId: randomUUID(), approvalId: 'apr_bad/id' } },
    { kind: 'agent', input: { action: 'sandbox.execute', stagingId: randomUUID(), approvalId: `apr_${randomUUID()}`, sessionId: 'session-other' } },
  ];
  for (const invalidBody of invalidToolBodies) {
    const rejected = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { ...jsonHeaders, ...authHeaders, 'idempotency-key': randomUUID() },
      body: JSON.stringify(invalidBody),
    });
    assert.equal(rejected.status, 422, JSON.stringify(invalidBody));
    assert.equal((await rejected.json() as { code: string }).code, 'JOB_REQUEST_INVALID');
  }
  const toolResponse = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...authHeaders, 'idempotency-key': randomUUID() },
    body: JSON.stringify({
      kind: 'agent',
      input: { action: 'sandbox.execute', stagingId: randomUUID(), approvalId: `apr_${randomUUID()}` },
    }),
  });
  assert.equal(toolResponse.status, 201, await toolResponse.clone().text());
  const toolJob = await toolResponse.json() as { job: JobPayload; created: boolean };
  assert.equal(toolJob.created, true);
  assert.equal(toolJob.job.kind, 'agent');
  assert.equal(toolJob.job.status, 'queued');
  assert.equal(toolJob.job.maxAttempts, 1);
  assert.equal(toolJob.job.safeToReplay, false);
  const cancelTool = await fetch(`${base}/api/jobs/${toolJob.job.id}`, {
    method: 'PATCH',
    headers: { ...jsonHeaders, ...authHeaders },
    body: JSON.stringify({ action: 'cancel' }),
  });
  assert.equal(cancelTool.status, 200);
  assert.equal((await cancelTool.json() as { job: JobPayload }).job.status, 'cancelled');

  // Создание, повтор с тем же ключом и отмена из очереди.
  const createKey = randomUUID();
  const createHeaders = { ...jsonHeaders, ...authHeaders, 'idempotency-key': createKey };
  const createBody = JSON.stringify({ kind: 'system', input: { action: 'healthcheck' } });
  const createdResponse = await fetch(`${base}/api/jobs`, { method: 'POST', headers: createHeaders, body: createBody });
  assert.equal(createdResponse.status, 201, await createdResponse.clone().text());
  const created = await createdResponse.json() as { job: JobPayload; created: boolean };
  assert.equal(created.created, true);
  assert.equal(created.job.status, 'queued');
  const duplicateResponse = await fetch(`${base}/api/jobs`, { method: 'POST', headers: createHeaders, body: createBody });
  assert.equal(duplicateResponse.status, 200);
  const duplicate = await duplicateResponse.json() as { job: JobPayload; created: boolean };
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.job.id, created.job.id);

  const cancelledResponse = await fetch(`${base}/api/jobs/${created.job.id}`, {
    method: 'PATCH',
    headers: { ...jsonHeaders, ...authHeaders },
    body: JSON.stringify({ action: 'cancel' }),
  });
  assert.equal(cancelledResponse.status, 200, await cancelledResponse.clone().text());
  const cancelled = await cancelledResponse.json() as { job: JobPayload; pending: boolean; alreadyTerminal: boolean };
  assert.equal(cancelled.pending, false);
  assert.equal(cancelled.job.status, 'cancelled');

  // Новая задача: PATCH без CSRF не меняет состояние.
  const secondResponse = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...authHeaders, 'idempotency-key': randomUUID() },
    body: createBody,
  });
  assert.equal(secondResponse.status, 201);
  const second = await secondResponse.json() as { job: JobPayload };
  const cancelNoCsrf = await fetch(`${base}/api/jobs/${second.job.id}`, {
    method: 'PATCH',
    headers: { ...jsonHeaders, cookie, origin: base },
    body: JSON.stringify({ action: 'cancel' }),
  });
  assert.equal(cancelNoCsrf.status, 403);
  const stillQueued = await (await fetch(`${base}/api/jobs/${second.job.id}`, { headers: { cookie } })).json() as { job: JobPayload };
  assert.equal(stillQueued.job.status, 'queued');

  // Запускаем реальный worker на той же БД: он забирает задачу и завершает её.
  worker = spawn(process.execPath, ['--import', 'tsx', 'scripts/worker.ts'], {
    cwd: appRoot,
    env: { ...process.env, APP_DATA_DIR: dataDir, AI_WORKER_ID: 'http-test-worker' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  worker.stdout?.on('data', (chunk: Buffer) => { workerLogs += chunk.toString(); });
  worker.stderr?.on('data', (chunk: Buffer) => { workerLogs += chunk.toString(); });

  const completedJobs: JobPayload[] = [];
  await waitForCondition(async () => {
    const response = await fetch(`${base}/api/jobs/${second.job.id}`, { headers: { cookie } });
    if (!response.ok) return false;
    const data = await response.json() as { job: JobPayload };
    if (data.job.status === 'failed' || data.job.status === 'cancelled') {
      throw new Error(`worker завершил задачу неожиданно: ${JSON.stringify(data.job)}\n${workerLogs.slice(-3000)}`);
    }
    if (data.job.status === 'completed') {
      completedJobs.push(data.job);
      return true;
    }
    return false;
  }, 20_000, 'worker должен завершить healthcheck');
  assert.equal(completedJobs[0]?.status, 'completed');
  assert.equal(completedJobs[0]?.result?.ok, true);

  // Последовательность событий монотонна, done несёт completed.
  const detail = await (await fetch(`${base}/api/jobs/${second.job.id}?limit=500`, { headers: { cookie } })).json() as {
    job: JobPayload; events: JobEventPayload[];
  };
  assert.ok(detail.events.length >= 3, `ожидались события queued/stage/done, получено ${detail.events.length}`);
  const ids = detail.events.map((event) => event.eventId);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  assert.equal(new Set(ids).size, ids.length);
  const done = detail.events.find((event) => event.kind === 'done');
  assert.ok(done, 'должно быть событие done');
  assert.equal(done.payload.status, 'completed');

  // SSE replay сLast-Event-ID завершается сам и отдаёт done; повтор после done пуст.
  const replay = await fetch(`${base}/api/jobs/${second.job.id}/events`, {
    headers: { cookie, 'last-event-id': '0' },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(replay.status, 200);
  assert.match(replay.headers.get('content-type') ?? '', /text\/event-stream/);
  const replayText = await readAllWithTimeout(replay, 8000);
  const dataLines = replayText.split('\n').filter((line) => line.startsWith('data: '));
  assert.equal(dataLines.length, detail.events.length, 'SSE replay должен содержать все события задания');
  assert.match(replayText, /"kind":"done"/);
  assert.match(replayText, /"status":"completed"/);
  const replayAfter = await fetch(`${base}/api/jobs/${second.job.id}/events`, {
    headers: { cookie, 'last-event-id': String(done.eventId) },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(replayAfter.status, 200);
  const afterText = await readAllWithTimeout(replayAfter, 8000);
  assert.equal(afterText.includes('event: job'), false, 'после Last-Event-ID не должно быть старых событий');

  // Останавливаем worker, создаём queued задачу и проверяем, что отзыв сессии закрывает SSE.
  await killTree(worker);
  worker = null;
  const thirdResponse = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...authHeaders, 'idempotency-key': randomUUID() },
    body: createBody,
  });
  assert.equal(thirdResponse.status, 201);
  const third = await thirdResponse.json() as { job: JobPayload };
  const live = await fetch(`${base}/api/jobs/${third.job.id}/events`, { headers: { cookie } });
  assert.equal(live.status, 200);
  assert.ok(live.body);
  const reader = live.body.getReader();
  const decoder = new TextDecoder();
  const firstChunk = await Promise.race([
    reader.read(),
    waitFor(3000, AbortSignal.timeout(3000)).then(() => ({ timeout: true as const })),
  ]);
  assert.ok(!('timeout' in firstChunk) && !firstChunk.done, 'SSE должен сразу отдать начальный комментарий retry');
  assert.match(decoder.decode(firstChunk.value), /retry: 2000/);

  const logout = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { ...jsonHeaders, ...authHeaders },
  });
  assert.equal(logout.status, 200);

  let closed = false;
  try {
    while (true) {
      const next = await Promise.race([
        reader.read(),
        waitFor(3500, AbortSignal.timeout(3500)).then(() => ({ timeout: true as const })),
      ]);
      if ('timeout' in next) break;
      if (next.done) {
        closed = true;
        break;
      }
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  assert.equal(closed, true, 'отозванная сессия должна закрыть открытый SSE в пределах 3.5 c');
  assert.equal((await fetch(`${base}/api/jobs`, { headers: { cookie } })).status, 401);
  assert.equal((await fetch(`${base}/api/jobs/${third.job.id}`, { headers: { cookie } })).status, 401);
});
