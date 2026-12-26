import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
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

function sessionPair(response: Response): string {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''];
  const raw = cookies.find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(raw, 'ответ должен установить session cookie');
  const pair = raw.split(';')[0];
  assert.ok(pair.length > SESSION_COOKIE.length + 1, 'cookie не должно быть пустым');
  return pair;
}

function cookieAttributes(response: Response): string {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''];
  return cookies.find((value) => value.startsWith(`${SESSION_COOKIE}=`)) ?? '';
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

test('HTTP auth: реальный Next.js сервер закрывает API, проверяет CSRF и отзыв сессии', { timeout: 180_000 }, async (t) => {
  assert.ok(process.env.NODE_ENV !== 'development', 'интеграционный тест запускает production build');
  const dataDir = await mkdtemp(path.join(tmpdir(), 'local-ai-auth-http-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const password = randomBytes(18).toString('base64url');
  const ownerName = 'Владелец интеграционного теста';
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
        AI_DEVELOPER_MODE_ENABLED: 'false',
        AI_ORCHESTRATOR_ENABLED: 'false',
        AI_DB_LOCAL_READONLY_PREVIEW: 'false',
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
        const health = await response.json() as Record<string, unknown>;
        assert.equal(health.ok, true);
        ready = true;
        break;
      }
    } catch {
      // Сервер ещё стартует.
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.ok(ready, `Next.js сервер не поднялся на ${base}. Лог:\n${logs.slice(-3000)}`);
  const health = await (await fetch(`${base}/api/health`)).json() as {
    ok: boolean; service: string; capabilities: { releaseStage: string };
  };
  assert.equal(health.ok, true);
  assert.equal(health.service, 'local-ai-assistant');
  assert.equal(health.capabilities.releaseStage, '0.9-safety-preview');

  const jsonHeaders = { 'content-type': 'application/json', origin: base };

  const initialSession = await fetch(`${base}/api/auth/session`);
  assert.equal(initialSession.status, 200);
  const initial = await initialSession.json() as {
    initialized: boolean; authenticated: boolean; capabilities: Record<string, boolean>;
  };
  assert.equal(initial.initialized, false);
  assert.equal(initial.authenticated, false);
  assert.equal(initial.capabilities.developerMode, false);
  assert.equal(initial.capabilities.orchestratorExecution, false);
  assert.equal(initial.capabilities.lanAccess, false);

  for (const endpoint of ['/api/chats', '/api/models', '/api/orchestrate/runs']) {
    const denied = await fetch(`${base}${endpoint}`);
    assert.equal(denied.status, 401, `${endpoint} без cookie должен вернуть 401`);
    const payload = await denied.json() as { code: string };
    assert.equal(payload.code, 'UNAUTHENTICATED');
  }
  const deniedChat = await fetch(`${base}/api/chats`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ title: 'чужой' }) });
  assert.equal([401, 403].includes(deniedChat.status), true);
  assert.notEqual(deniedChat.status, 201);
  const healthText = await (await fetch(`${base}/api/health`)).text();
  assert.equal(/token|password|secret|sqlite/i.test(healthText), false, 'health не должен раскрывать секреты или внутренние пути');

  // Настройка первого запуска.
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'x-local-ai-client': '1' },
    body: JSON.stringify({ name: ownerName, password }),
  });
  assert.equal(setup.status, 201, `setup: ${await setup.clone().text()}`);
  const setupAttrs = cookieAttributes(setup);
  assert.match(setupAttrs, /HttpOnly/i);
  assert.match(setupAttrs, /SameSite=Strict/i);
  assert.match(setupAttrs, /Path=\//i);
  const setupBody = await setup.json() as { authenticated: boolean; csrfToken: string };
  assert.equal(setupBody.authenticated, true);
  assert.ok(setupBody.csrfToken.length >= 32);
  const firstPair = sessionPair(setup);

  const repeatSetup = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'x-local-ai-client': '1' },
    body: JSON.stringify({ name: 'Второй владелец', password: randomBytes(18).toString('base64url') }),
  });
  assert.equal(repeatSetup.status, 409);

  const withSession = await fetch(`${base}/api/auth/session`, { headers: { cookie: firstPair } });
  const session = await withSession.json() as { authenticated: boolean; csrfToken: string; capabilities: Record<string, boolean> };
  assert.equal(session.authenticated, true);
  assert.equal(session.csrfToken, setupBody.csrfToken);
  assert.equal(session.capabilities.developerMode, false);

  const chats = await fetch(`${base}/api/chats`, { headers: { cookie: firstPair } });
  assert.equal(chats.status, 200, 'аутентифицированный GET /api/chats должен работать');
  const chatList = await chats.json() as { chats: unknown[] };
  assert.equal(Array.isArray(chatList.chats), true);

  const badOrigin = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example', cookie: firstPair, 'x-csrf-token': setupBody.csrfToken },
    body: JSON.stringify({ title: 'CSRF origin' }),
  });
  assert.equal(badOrigin.status, 403);
  assert.equal((await badOrigin.json() as { code: string }).code, 'ORIGIN_NOT_ALLOWED');

  const missingCsrf = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { ...jsonHeaders, cookie: firstPair },
    body: JSON.stringify({ title: 'CSRF missing' }),
  });
  assert.equal(missingCsrf.status, 403);
  assert.equal((await missingCsrf.json() as { code: string }).code, 'CSRF_FAILED');

  const wrongCsrf = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { ...jsonHeaders, cookie: firstPair, 'x-csrf-token': 'A'.repeat(setupBody.csrfToken.length) },
    body: JSON.stringify({ title: 'CSRF wrong' }),
  });
  assert.equal(wrongCsrf.status, 403);

  const createChat = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { ...jsonHeaders, cookie: firstPair, 'x-csrf-token': setupBody.csrfToken },
    body: JSON.stringify({ title: 'Интеграционный чат' }),
  });
  assert.ok([200, 201].includes(createChat.status), `создание чата: ${await createChat.clone().text()}`);
  const created = await createChat.json() as { chat?: { id: number }; id?: number };
  const createdId = created.chat?.id ?? created.id;
  assert.ok(createdId, 'созданный чат должен иметь id');

  const deniedAgent = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { ...jsonHeaders, cookie: firstPair, 'x-csrf-token': setupBody.csrfToken },
    body: JSON.stringify({ chatId: createdId, content: 'проверка', model: 'qwen3:8b', agentMode: true }),
  });
  assert.equal(deniedAgent.status, 403, 'режим разработчика должен быть выключен сервером');
  const deniedAgentBody = await deniedAgent.json() as { code?: string; error?: string };
  assert.equal(deniedAgentBody.code, 'FEATURE_DISABLED', JSON.stringify(deniedAgentBody));

  // Строгий gate завершения не включает опасный оркестратор: сервер по-прежнему
  // отклоняет запуск до появления изолированного runtime и утверждённых проверок.
  const deniedOrchestrator = await fetch(`${base}/api/orchestrate`, {
    method: 'POST',
    headers: { ...jsonHeaders, cookie: firstPair, 'x-csrf-token': setupBody.csrfToken },
    body: JSON.stringify({ content: 'проверка', model: 'qwen3:8b' }),
  });
  assert.equal(deniedOrchestrator.status, 403, 'оркестратор должен быть выключен сервером');
  const deniedOrchestratorBody = await deniedOrchestrator.json() as { code?: string; error?: string };
  assert.equal(deniedOrchestratorBody.code, 'FEATURE_DISABLED', JSON.stringify(deniedOrchestratorBody));
  assert.match(deniedOrchestratorBody.error ?? '', /отключён/);

  // Logout отзывает серверную сессию, а не только удаляет cookie в браузере.
  const logout = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { ...jsonHeaders, cookie: firstPair, 'x-csrf-token': setupBody.csrfToken },
  });
  assert.equal(logout.status, 200);
  assert.match(cookieAttributes(logout), /Max-Age=0/i);

  const afterLogout = await fetch(`${base}/api/chats`, { headers: { cookie: firstPair } });
  assert.equal(afterLogout.status, 401);
  assert.equal((await afterLogout.json() as { code: string }).code, 'SESSION_INVALID');
  const certAfterLogout = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { ...jsonHeaders, cookie: firstPair, 'x-csrf-token': setupBody.csrfToken },
    body: JSON.stringify({ title: 'повтор после logout' }),
  });
  assert.equal(certAfterLogout.status, 401, 'повторный CSRF-запрос со старым cookie не должен проходить');

  const wrongPassword = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'x-local-ai-client': '1' },
    body: JSON.stringify({ password: randomBytes(18).toString('base64url') }),
  });
  assert.equal(wrongPassword.status, 401);
  assert.equal((await wrongPassword.json() as { code: string }).code, 'INVALID_CREDENTIALS');

  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { ...jsonHeaders, 'x-local-ai-client': '1' },
    body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const loginBody = await login.json() as { csrfToken: string; authenticated: boolean };
  assert.equal(loginBody.authenticated, true);
  assert.notEqual(loginBody.csrfToken, setupBody.csrfToken, 'новая сессия должна иметь новый CSRF-токен');
  const secondPair = sessionPair(login);
  assert.notEqual(secondPair, firstPair);
  const newSession = await fetch(`${base}/api/auth/session`, { headers: { cookie: secondPair } });
  assert.equal((await newSession.json() as { authenticated: boolean }).authenticated, true);

  // Публичный logout-all не должен работать без сессии.
  const anonymousLogoutAll = await fetch(`${base}/api/auth/logout-all`, { method: 'POST', headers: jsonHeaders });
  assert.equal(anonymousLogoutAll.status, 401);
});
