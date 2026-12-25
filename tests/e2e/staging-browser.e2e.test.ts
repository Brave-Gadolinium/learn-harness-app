import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';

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

function browserExecutable(): string {
  const configured = process.env.E2E_BROWSER_PATH;
  if (configured && existsSync(configured)) return configured;
  const candidates = process.platform === 'win32'
    ? [
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Google/Chrome/Application/chrome.exe',
        'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      ]
    : [
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/microsoft-edge',
      ];
  const found = candidates.find((candidate) => existsSync(candidate));
  assert.ok(found, 'не найден установленный Chromium/Edge/Chrome; задайте E2E_BROWSER_PATH');
  return found;
}

async function poll<T>(
  check: () => Promise<T | false | null | undefined>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`${label}${lastError instanceof Error ? `: ${lastError.message}` : ''}`);
}

async function clickRefresh(page: Page): Promise<void> {
  const refresh = page.getByRole('button', { name: 'Обновить', exact: true });
  if (await refresh.isVisible().catch(() => false) && await refresh.isEnabled().catch(() => false)) {
    await refresh.click();
  }
}

test('E2E браузер: владелец настраивает вход, готовит staging-diff, разрешает и откатывает применение', { timeout: 300_000 }, async (t) => {
  assert.ok(process.env.NODE_ENV !== 'development', 'E2E запускает production build (`npm run build`)');
  assert.ok(existsSync(path.join(appRoot, '.next', 'BUILD_ID')), 'сначала выполните `npm run build`');

  const dataDir = await mkdtemp(path.join(tmpdir(), 'local-ai-e2e-data-'));
  const workspace = await mkdtemp(path.join(tmpdir(), 'local-ai-e2e-workspace-'));
  const original = 'original line\n';
  const changed = 'изменено через браузер\n';
  const target = path.join(workspace, 'notes', 'a.txt');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, original, 'utf8');

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const password = randomBytes(18).toString('base64url');
  const ownerName = 'Владелец E2E';
  let serverLogs = '';
  let workerLogs = '';
  let browser: Browser | null = null;
  let worker: ReturnType<typeof spawn> | null = null;
  const dialogs: string[] = [];
  const pageErrors: string[] = [];

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    APP_DATA_DIR: dataDir,
    AGENT_WORKSPACE_ROOTS: workspace,
    ALLOW_PRIVATE_LAN: 'false',
    ALLOW_HOST_EXECUTION: 'false',
  };

  const server = spawn(
    process.execPath,
    [nextCli, 'start', '--hostname', '127.0.0.1', '--port', String(port)],
    { cwd: appRoot, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  server.stdout.on('data', (chunk: Buffer) => { serverLogs += chunk.toString(); });
  server.stderr.on('data', (chunk: Buffer) => { serverLogs += chunk.toString(); });

  t.after(async () => {
    if (browser) await browser.close().catch(() => undefined);
    if (worker) await killTree(worker);
    await killTree(server);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    await rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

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
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.ok(ready, `Next.js сервер не поднялся на ${base}. Лог:\n${serverLogs.slice(-3000)}`);

  const workerProcess = spawn(process.execPath, ['--import', 'tsx', 'scripts/worker.ts'], {
    cwd: appRoot,
    env: { ...env, AI_WORKER_ID: 'browser-e2e-worker' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  worker = workerProcess;
  workerProcess.stdout?.on('data', (chunk: Buffer) => { workerLogs += chunk.toString(); });
  workerProcess.stderr?.on('data', (chunk: Buffer) => { workerLogs += chunk.toString(); });

  browser = await chromium.launch({ executablePath: browserExecutable(), headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'ru-RU' });
  const page = await context.newPage();
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });
  page.on('pageerror', (error) => { pageErrors.push(error.message); });

  const diagnostics = () => [
    `URL: ${page.url()}`,
    `server:\n${serverLogs.slice(-2000)}`,
    `worker:\n${workerLogs.slice(-2000)}`,
    `pageerrors: ${pageErrors.join(' | ')}`,
  ].join('\n');

  try {
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Настройка владельца' }).waitFor({ timeout: 30_000 });
    await page.getByLabel('Имя владельца').fill(ownerName);
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByLabel('Повторите пароль').fill(password);
    await page.getByRole('button', { name: 'Создать владельца и войти' }).click();
    await page.getByRole('button', { name: 'Staging', exact: true }).waitFor({ timeout: 30_000 });

    await page.getByRole('button', { name: 'Staging', exact: true }).click();
    await page.getByRole('heading', { name: 'Staging рабочей области' }).waitFor();
    await page.getByRole('button', { name: 'Создать staging' }).click();
    await page.getByText('Staging-копия создана. Рабочая область не изменена', { exact: false }).waitFor({ timeout: 20_000 });
    await page.getByLabel('Относительный путь в рабочей области').waitFor({ timeout: 20_000 });

    await page.getByLabel('Относительный путь в рабочей области').fill('notes/a.txt');
    await page.getByLabel('Содержимое файла (UTF-8)').fill(changed);
    await page.getByRole('button', { name: 'Записать в копию' }).click();
    await page.getByText('записан только в staging-копию', { exact: false }).waitFor({ timeout: 20_000 });
    await page.getByRole('list', { name: 'Изменённые файлы' }).getByRole('button', { name: /notes\/a\.txt/ }).waitFor();
    assert.equal(await readFile(target, 'utf8'), original, 'до approval и apply рабочая область не должна меняться');

    await page.getByRole('button', { name: 'Запросить применение' }).click();
    await page.getByText('Задание подготовки согласования поставлено в очередь', { exact: false }).waitFor({ timeout: 20_000 });
    await poll(async () => {
      await clickRefresh(page);
      return page.getByRole('button', { name: 'Открыть согласования' }).isVisible().catch(() => false);
    }, 40_000, `pending-согласование не появилось в панели. ${diagnostics()}`);
    assert.equal(await readFile(target, 'utf8'), original, 'pending approval сам по себе ничего не применяет');

    await page.getByRole('button', { name: 'Открыть согласования' }).click();
    await page.getByRole('heading', { name: 'Согласования действий' }).waitFor();
    await page.getByRole('button', { name: 'Разрешить' }).waitFor({ timeout: 20_000 });
    assert.match(await page.getByRole('status').filter({ hasText: 'Ожидают решения: 1' }).innerText(), /1/);
    await page.getByRole('button', { name: 'Разрешить' }).click();
    await page.getByText('Согласование разрешено. Операция ещё не выполнена', { exact: false }).waitFor({ timeout: 20_000 });
    assert.equal(await readFile(target, 'utf8'), original, 'одно разрешение без задания apply не меняет файл');

    await page.getByRole('button', { name: 'Staging', exact: true }).click();
    await page.getByRole('heading', { name: 'Staging рабочей области' }).waitFor();
    await page.getByRole('button', { name: 'Применить изменения' }).waitFor({ timeout: 20_000 });
    assert.equal(await readFile(target, 'utf8'), original, 'до задания apply файл остаётся исходным');
    await page.getByRole('button', { name: 'Применить изменения' }).click();
    await page.getByText('Задание применения поставлено в очередь', { exact: false }).waitFor({ timeout: 20_000 });
    await poll(async () => {
      await clickRefresh(page);
      return page.getByRole('button', { name: 'Откатить применение' }).isVisible().catch(() => false);
    }, 40_000, `worker не применил изменения. ${diagnostics()}`);
    assert.equal(await readFile(target, 'utf8'), changed, 'worker должен применить одобренный diff к рабочей области');

    const approvalsAfterApply = await page.evaluate(async () => {
      const response = await fetch('/api/approvals?limit=200');
      return response.json();
    }) as { approvals: Array<{ status: string; action: string }> };
    assert.equal(approvalsAfterApply.approvals.length, 1);
    assert.equal(approvalsAfterApply.approvals[0].status, 'consumed', 'apply расходует одноразовое согласование');
    assert.equal(approvalsAfterApply.approvals[0].action, 'file.apply_patch');

    await page.getByRole('button', { name: 'Откатить применение' }).click();
    await page.getByText('Применение откатено: рабочая область восстановлена, staging-сессия снова открыта.', { exact: false }).waitFor({ timeout: 20_000 });
    assert.equal(await readFile(target, 'utf8'), original, 'откат должен восстановить исходный файл');
    await page.getByRole('button', { name: 'Записать в копию' }).waitFor({ timeout: 20_000 });

    await page.getByRole('button', { name: 'Отменить staging' }).click();
    await page.getByText('Staging-сессия отменена, её копия удалена', { exact: false }).waitFor({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Записать в копию' }).waitFor({ state: 'detached', timeout: 20_000 });
    assert.equal(await readFile(target, 'utf8'), original, 'отмена staging не меняет рабочую область');
    assert.ok(dialogs.some((message) => message.includes('Применить текущий diff')), 'применение требует подтверждения владельца');
    assert.ok(dialogs.some((message) => message.includes('Откатить применённые изменения')), 'откат требует подтверждения владельца');
    assert.deepEqual(pageErrors, [], `в браузере были ошибки страницы: ${pageErrors.join(' | ')}`);

    await page.getByRole('button', { name: 'Выйти' }).click();
    await page.getByRole('heading', { name: 'Вход владельца' }).waitFor({ timeout: 20_000 });
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Войти' }).click();
    await page.getByRole('button', { name: 'Staging', exact: true }).waitFor({ timeout: 30_000 });
    assert.deepEqual(pageErrors, [], `в браузере были ошибки страницы: ${pageErrors.join(' | ')}`);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${diagnostics()}`);
  }
});
