import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

const deniedNames = new Set(['.git', 'node_modules', '.next']);
const deniedFilePatterns = [/^\.env(?:\.|$)/i, /\.pem$/i, /\.key$/i, /\.pfx$/i, /^id_rsa/i, /\.sqlite(?:3)?$/i];
const blockedCommands = [/remove-item/i, /(?:^|[;&|])\s*(?:del|erase|rmdir|rd)\b/i, /format-volume/i, /clear-disk/i, /shutdown/i, /restart-computer/i, /stop-computer/i, /(?:new|set)-netfirewallrule/i, /diskpart/i, /git\s+reset\s+--hard/i, /git\s+clean\s+-f/i, /start-process/i, /invoke-expression/i, /\biex\b/i];
const allowedCommands = new Set(['git', 'npm', 'npx', 'node', 'python', 'python3', 'py', 'dotnet', 'cargo', 'go', 'rg', 'where', 'powershell', 'pwsh', 'msbuild', 'dir', 'type', 'findstr', 'echo', 'get-childitem', 'get-content', 'select-string', 'test-path']);

export type AgentFile = { path: string; type: 'file' | 'directory'; size?: number };

function configuredRoots() {
  const raw = process.env.AGENT_WORKSPACE_ROOTS?.trim();
  const roots = (raw ? raw.split(';') : [process.cwd()]).map((item) => path.resolve(item.trim())).filter(Boolean);
  return [...new Set(roots)];
}

function isWithin(root: string, candidate: string) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function isDeniedPath(candidate: string) {
  return candidate.split(path.sep).some((part) => deniedNames.has(part.toLowerCase()) || deniedFilePatterns.some((pattern) => pattern.test(part)));
}

export function allowedRoots() { return configuredRoots(); }

export function resolveAgentPath(input: string | undefined, mustExist = false) {
  const requested = (input || '.').trim();
  if (requested.length > 500) throw new Error('Путь слишком длинный');
  const roots = configuredRoots();
  const primaryRoot = roots[0];
  const normalized = requested.replace(/^\.[\\/]/, '');
  const parts = normalized.split(/[\\/]+/).filter(Boolean);
  const relativeParts = parts[0]?.toLowerCase() === path.basename(primaryRoot).toLowerCase() ? parts.slice(1) : parts;
  const candidate = path.isAbsolute(requested) ? path.resolve(requested) : path.resolve(primaryRoot, ...relativeParts);
  const root = roots.find((item) => isWithin(item, candidate));
  if (!root || isDeniedPath(candidate)) throw new Error('Путь находится вне разрешённых папок или запрещён политикой безопасности');
  if (mustExist) return fs.access(candidate).then(() => candidate);
  return Promise.resolve(candidate);
}

export function verifyAgentToken(candidate: string | undefined) {
  const expected = process.env.LOCAL_AGENT_TOKEN?.trim();
  if (!expected || !candidate) return false;
  const actualBuffer = Buffer.from(candidate);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

export async function listAgentFiles(inputPath: string | undefined, depth = 2): Promise<{ root: string; files: AgentFile[] }> {
  const root = await resolveAgentPath(inputPath, true);
  const maxDepth = Math.max(0, Math.min(4, Math.trunc(depth)));
  const files: AgentFile[] = [];
  async function visit(directory: string, level: number) {
    if (files.length >= 400) return;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= 400 || deniedNames.has(entry.name.toLowerCase()) || deniedFilePatterns.some((pattern) => pattern.test(entry.name))) continue;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        files.push({ path: path.relative(root, fullPath) || '.', type: 'directory' });
        if (level < maxDepth) await visit(fullPath, level + 1);
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        files.push({ path: path.relative(root, fullPath), type: 'file', size: stat.size });
      }
    }
  }
  await visit(root, 0);
  return { root, files };
}

export async function readAgentFile(inputPath: string) {
  const fullPath = await resolveAgentPath(inputPath, true);
  const stat = await fs.stat(fullPath);
  if (!stat.isFile()) throw new Error('Можно читать только файл');
  if (stat.size > 1_000_000) throw new Error('Файл больше 1 МБ: прочитайте его частями через специализированный инструмент');
  return { path: fullPath, content: await fs.readFile(fullPath, 'utf8') };
}

export async function writeAgentFile(inputPath: string, content: string) {
  if (!content.trim()) throw new Error('Содержимое файла не может быть пустым');
  if (/[\\/]$/.test(inputPath.trim())) throw new Error('Путь записи должен указывать на файл, а не на каталог');
  const fullPath = await resolveAgentPath(inputPath);
  if (content.length > 1_000_000) throw new Error('Размер файла ограничен 1 МБ');
  const parent = path.dirname(fullPath);
  await fs.mkdir(parent, { recursive: true });
  await fs.writeFile(fullPath, content, 'utf8');
  return { path: fullPath, bytes: Buffer.byteLength(content, 'utf8') };
}

function commandName(command: string) {
  const first = command.trim().split(/\s+/)[0]?.replace(/^['"]|['"]$/g, '') || '';
  return path.basename(first).replace(/\.(?:exe|cmd)$/i, '').toLowerCase();
}

export async function runAgentCommand(command: string, cwd: string | undefined, timeoutMs = 900_000, signal?: AbortSignal) {
  if (!command.trim() || command.length > 2_000) throw new Error('Команда пуста или слишком длинная');
  if (blockedCommands.some((pattern) => pattern.test(command))) throw new Error('Команда заблокирована политикой безопасности');
  if (!allowedCommands.has(commandName(command))) throw new Error(`Команда «${commandName(command)}» не входит в разрешённый список`);
  const workingDirectory = await resolveAgentPath(cwd, true);
  const boundedTimeout = Math.max(1_000, Math.min(900_000, Math.trunc(timeoutMs)));
  if (/^(npm(?:\.cmd)?\s+(?:run\s+)?(?:dev|start|preview)|next\s+dev|vite(?:\s|$)|python(?:3)?\s+-m\s+http\.server)/i.test(command.trim())) {
    if (signal?.aborted) throw new Error('Команда отменена до запуска');
    const backgroundProcess = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: workingDirectory, windowsHide: true, detached: true, stdio: 'ignore' });
    backgroundProcess.unref();
    return { cwd: workingDirectory, command, exitCode: 0, stdout: `Запущен фоновый процесс PID ${backgroundProcess.pid}.`, stderr: '', timedOut: false, detached: true };
  }
  return new Promise<{ cwd: string; command: string; exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
    const terminateProcessTree = () => {
      if (!commandProcess?.pid) return;
      execFile('taskkill.exe', ['/PID', String(commandProcess.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    };
    const onAbort = () => terminateProcessTree();
    const commandProcess = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: workingDirectory, timeout: boundedTimeout, maxBuffer: 300_000, windowsHide: true }, (error, stdout, stderr) => {
      signal?.removeEventListener('abort', onAbort);
      const timedOut = Boolean(error && (error as NodeJS.ErrnoException & { killed?: boolean }).killed && !signal?.aborted);
      if (timedOut) terminateProcessTree();
      resolve({ cwd: workingDirectory, command, exitCode: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout: stdout.slice(0, 100_000), stderr: stderr.slice(0, 100_000), timedOut });
    });
    if (signal?.aborted) terminateProcessTree();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}
