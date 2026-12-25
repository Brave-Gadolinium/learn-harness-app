import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * SPIKE-001: исполнение недоверенной команды в WSL2 (Ubuntu) через
 * bubblewrap + transient systemd cgroup. Модуль не подключён к HTTP API и
 * недоступен модели. Включается только явной конфигурацией владельца:
 *   AI_RUNNER_BACKEND=wsl2-bwrap
 *   AI_RUNNER_WSL_DISTRO=Ubuntu (необязательно)
 * Без явной конфигурации или вне Windows backend считается недоступным;
 * никакого fallback на host shell нет.
 */

export const RUNNER_BACKEND_ID = "wsl2-bwrap" as const;

export const RUNNER_EXECUTABLES = [
  "/bin/bash",
  "/usr/bin/bash",
  "/bin/sh",
  "/usr/bin/python3",
] as const;

export type RunnerExecutable = (typeof RUNNER_EXECUTABLES)[number];

export type SandboxLimits = {
  memoryMb: number;
  cpuPercent: number;
  pids: number;
  maxOutputBytes: number;
};

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  memoryMb: 256,
  cpuPercent: 100,
  pids: 48,
  maxOutputBytes: 64 * 1024,
};

export type SandboxRequest = {
  /** Абсолютный путь к выделенной временной рабочей копии на Windows. */
  workspaceDir: string;
  command: { executable: RunnerExecutable; args: string[] };
  /** Относительный cwd внутри workspace; по умолчанию корень. */
  cwd?: string;
  timeoutMs: number;
  limits?: Partial<SandboxLimits>;
  signal?: AbortSignal;
};

export type SandboxResult = {
  runId: string;
  backend: typeof RUNNER_BACKEND_ID;
  status: "exited" | "timeout" | "cancelled" | "error";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  error?: string;
  isolation: {
    vm: "wsl2";
    sandbox: "bubblewrap";
    network: "none";
    hostFilesystem: "hidden";
    cgroupLimits: SandboxLimits;
  };
};

export type RunnerBackendStatus =
  | { configured: false; available: false; reason: string }
  | {
      configured: true;
      available: boolean;
      backend: typeof RUNNER_BACKEND_ID;
      distro: string;
      scriptPath: string;
    };

const MAX_TIMEOUT_MS = 60_000;
const MAX_ARGS = 256;
const MAX_ARG_LENGTH = 8192;
const MAX_WRAPPER_OUTPUT = 64 * 1024;
const WSL_BIN = "wsl.exe";
const DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function normalizeLimits(input?: Partial<SandboxLimits>): SandboxLimits {
  return {
    memoryMb: clampInt(input?.memoryMb, 32, 4096, DEFAULT_SANDBOX_LIMITS.memoryMb),
    cpuPercent: clampInt(input?.cpuPercent, 5, 400, DEFAULT_SANDBOX_LIMITS.cpuPercent),
    pids: clampInt(input?.pids, 4, 512, DEFAULT_SANDBOX_LIMITS.pids),
    maxOutputBytes: clampInt(
      input?.maxOutputBytes,
      256,
      256 * 1024,
      DEFAULT_SANDBOX_LIMITS.maxOutputBytes,
    ),
  };
}

/** Преобразует только буквенный Windows-диск в /mnt/<drive>/...; UNC запрещён. */
export function toWslPath(winPath: string): string {
  if (typeof winPath !== "string" || winPath.includes("\0")) {
    throw new Error("RUNNER_PATH_INVALID");
  }
  const absolute = path.win32.resolve(winPath);
  const match = /^([A-Za-z]):\\(.*)$/.exec(absolute);
  if (!match) throw new Error("RUNNER_PATH_NOT_LOCAL_DRIVE");
  return `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, "/")}`;
}

function runnerConfig(): { distro: string; scriptPath: string } | null {
  if (process.platform !== "win32") return null;
  if (process.env.AI_RUNNER_BACKEND !== RUNNER_BACKEND_ID) return null;
  const distro = (process.env.AI_RUNNER_WSL_DISTRO ?? "Ubuntu").trim();
  if (!DISTRO_RE.test(distro)) return null;
  const scriptPath = path.resolve(process.cwd(), "scripts", "wsl-sandbox-runner.py");
  if (!fs.existsSync(scriptPath)) return null;
  return { distro, scriptPath };
}

/**
 * Конфигурационная доступность backend. Это НЕ подтверждение self-test:
 * перед включением возможностей worker обязан выполнить реальный self-test.
 */
export function getRunnerBackendStatus(): RunnerBackendStatus {
  if (process.platform !== "win32") {
    return { configured: false, available: false, reason: "Требуется Windows-хост с WSL2." };
  }
  if (process.env.AI_RUNNER_BACKEND !== RUNNER_BACKEND_ID) {
    return {
      configured: false,
      available: false,
      reason: "Backend изоляции не выбран владельцем (AI_RUNNER_BACKEND=wsl2-bwrap).",
    };
  }
  const config = runnerConfig();
  if (!config) {
    return {
      configured: false,
      available: false,
      reason: "Некорректная конфигурация WSL2 backend или отсутствует runner-скрипт.",
    };
  }
  return {
    configured: true,
    available: true,
    backend: RUNNER_BACKEND_ID,
    distro: config.distro,
    scriptPath: config.scriptPath,
  };
}

function spawnCapture(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const append = (current: string, chunk: Buffer) => {
      if (current.length >= MAX_WRAPPER_OUTPUT) return current;
      return (current + chunk.toString("utf8")).slice(0, MAX_WRAPPER_OUTPUT);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${error.message}`.trim(), timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function wslRootArgs(distro: string, command: string[]): string[] {
  return ["-d", distro, "-u", "root", "--", ...command];
}

function validateRequest(request: SandboxRequest): SandboxLimits {
  if (!request || typeof request !== "object") throw new Error("RUNNER_REQUEST_INVALID");
  if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 100 || request.timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error("RUNNER_TIMEOUT_INVALID");
  }
  if (!RUNNER_EXECUTABLES.includes(request.command?.executable)) {
    throw new Error("RUNNER_EXECUTABLE_NOT_ALLOWED");
  }
  if (
    !Array.isArray(request.command.args) ||
    request.command.args.length > MAX_ARGS ||
    request.command.args.some(
      (arg) => typeof arg !== "string" || arg.includes("\0") || arg.length > MAX_ARG_LENGTH,
    )
  ) {
    throw new Error("RUNNER_ARGS_INVALID");
  }
  if (
    request.cwd !== undefined &&
    (typeof request.cwd !== "string" ||
      request.cwd.length === 0 ||
      request.cwd.startsWith("/") ||
      request.cwd.includes("\\") ||
      request.cwd.includes("\0") ||
      request.cwd.split("/").some((part) => part === "" || part === "." || part === ".."))
  ) {
    throw new Error("RUNNER_CWD_INVALID");
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(request.workspaceDir);
  } catch {
    throw new Error("RUNNER_WORKSPACE_NOT_FOUND");
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("RUNNER_WORKSPACE_INVALID");
  return normalizeLimits(request.limits);
}

/**
 * Запускает команду внутри изолированного WSL2 workspace. Отмена/таймаут
 * останавливает transient service (всё дерево процессов в cgroup), а не только
 * дочерний wsl.exe, и возвращает статус после подтверждённой остановки.
 */
export async function runInWslSandbox(request: SandboxRequest): Promise<SandboxResult> {
  const config = runnerConfig();
  if (!config) throw new Error("RUNNER_BACKEND_UNAVAILABLE");
  const limits = validateRequest(request);
  const runId = randomBytes(8).toString("hex");
  const isolation: SandboxResult["isolation"] = {
    vm: "wsl2",
    sandbox: "bubblewrap",
    network: "none",
    hostFilesystem: "hidden",
    cgroupLimits: limits,
  };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-runner-"));
  const requestFile = path.join(tempDir, "request.json");
  const resultFile = path.join(tempDir, "result.json");
  const scriptWsl = toWslPath(config.scriptPath);
  const requestWsl = toWslPath(requestFile);
  const resultWsl = toWslPath(resultFile);
  const workspaceWsl = toWslPath(path.resolve(request.workspaceDir));
  fs.writeFileSync(
    requestFile,
    JSON.stringify({
      runId,
      workspace: workspaceWsl,
      command: { executable: request.command.executable, args: request.command.args },
      cwd: request.cwd ?? ".",
      timeoutMs: request.timeoutMs,
      limits,
    }),
    { encoding: "utf8", flag: "wx" },
  );
  const started = Date.now();
  const baseResult: SandboxResult = {
    runId,
    backend: RUNNER_BACKEND_ID,
    status: "error",
    exitCode: null,
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 0,
    isolation,
  };
  try {
    const child = spawn(
      WSL_BIN,
      wslRootArgs(config.distro, ["/usr/bin/python3", scriptWsl, requestWsl, resultWsl]),
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WSL_UTF8: "1" } },
    );
    let wrapperOut = "";
    let wrapperErr = "";
    const append = (current: string, chunk: Buffer) => {
      if (current.length >= MAX_WRAPPER_OUTPUT) return current;
      return (current + chunk.toString("utf8")).slice(0, MAX_WRAPPER_OUTPUT);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      wrapperOut = append(wrapperOut, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      wrapperErr = append(wrapperErr, chunk);
    });

    let timedOut = false;
    let aborted = false;
    let cancelPromise: Promise<void> | null = null;
    const cancelRemote = () => {
      if (!cancelPromise) {
        cancelPromise = spawnCapture(
          WSL_BIN,
          wslRootArgs(config.distro, [
            "/usr/bin/python3",
            scriptWsl,
            "--cancel",
            runId,
          ]),
          6000,
        ).then(() => undefined);
      }
      return cancelPromise;
    };
    const onAbort = () => {
      aborted = true;
      void cancelRemote();
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    if (request.signal?.aborted) onAbort();

    const timer = setTimeout(() => {
      timedOut = true;
      void cancelRemote();
    }, request.timeoutMs);

    const closed = new Promise<{ code: number | null; error?: Error }>((resolve) => {
      child.once("error", (error) => resolve({ code: null, error }));
      child.once("close", (code) => resolve({ code }));
    });
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const closeDeadline = new Promise<null>((resolve) => {
      closeTimer = setTimeout(() => resolve(null), request.timeoutMs + 6500);
      closeTimer.unref?.();
    });
    let closeResult = await Promise.race([closed, closeDeadline]);
    if (closeTimer) clearTimeout(closeTimer);
    if (closeResult === null) {
      // Процесс-обёртка не завершился даже после остановки unit: убиваем wrapper
      // и обязательно подтверждаем удалённую остановку.
      await cancelRemote();
      child.kill();
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const killDeadline = new Promise<{ code: null; error: Error }>((resolve) => {
        killTimer = setTimeout(() => resolve({ code: null, error: new Error("RUNNER_WRAPPER_TIMEOUT") }), 3000);
        killTimer.unref?.();
      });
      closeResult = await Promise.race([closed, killDeadline]);
      if (killTimer) clearTimeout(killTimer);
    }
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", onAbort);
    baseResult.durationMs = Date.now() - started;

    if (cancelPromise) await cancelPromise;
    const wrapperCode = closeResult.code;
    if (wrapperCode !== 0 && !timedOut && !aborted) {
      return {
        ...baseResult,
        status: "error",
        error: "RUNNER_WRAPPER_FAILED",
        stderr: [wrapperErr, wrapperOut].filter(Boolean).join("\n").slice(0, MAX_WRAPPER_OUTPUT),
      };
    }

    let remote: Record<string, unknown> | null = null;
    try {
      remote = JSON.parse(fs.readFileSync(resultFile, "utf8")) as Record<string, unknown>;
    } catch {
      remote = null;
    }
    if (!remote) {
      return {
        ...baseResult,
        status: aborted ? "cancelled" : timedOut ? "timeout" : "error",
        error: timedOut ? "RUNNER_TIMEOUT" : aborted ? "RUNNER_CANCELLED" : "RUNNER_RESULT_MISSING",
        stderr: wrapperErr.slice(0, MAX_WRAPPER_OUTPUT),
      };
    }
    const remoteStatus = remote.status;
    const remoteError = typeof remote.error === "string" ? remote.error : undefined;
    let status: SandboxResult["status"];
    if (aborted) status = "cancelled";
    else if (timedOut) status = "timeout";
    else if (remoteStatus === "exited") status = "exited";
    else if (remoteStatus === "timeout") status = "timeout";
    else status = "error";
    return {
      ...baseResult,
      status,
      exitCode: typeof remote.exitCode === "number" ? remote.exitCode : null,
      stdout: typeof remote.stdout === "string" ? remote.stdout : "",
      stderr: typeof remote.stderr === "string" ? remote.stderr : wrapperErr,
      truncated: remote.truncated === true,
      durationMs: Date.now() - started,
      error:
        status === "cancelled"
          ? "RUNNER_CANCELLED"
          : status === "timeout"
            ? remoteError ?? "RUNNER_TIMEOUT"
            : status === "error"
              ? remoteError ?? "RUNNER_ERROR"
              : undefined,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Временный каталог запроса не содержит секретов и будет удалён ОС.
    }
  }
}

/**
 * Минимальный фактический self-test backend (не доказывает все границы —
 * полный набор находится в tests/runner/wsl-sandbox.test.ts).
 */
export async function runRunnerSelfTest(): Promise<{ ok: boolean; reason: string }> {
  if (!runnerConfig()) return { ok: false, reason: "RUNNER_BACKEND_UNAVAILABLE" };
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-selftest-"));
  try {
    const result = await runInWslSandbox({
      workspaceDir: workspace,
      command: {
        executable: "/usr/bin/python3",
        args: ["-c", "print('runner-self-test-ok')"],
      },
      timeoutMs: 5000,
      limits: { memoryMb: 128, pids: 16 },
    });
    if (result.status !== "exited" || result.exitCode !== 0) {
      return { ok: false, reason: result.error ?? `RUNNER_EXIT_${result.exitCode}` };
    }
    return result.stdout.includes("runner-self-test-ok")
      ? { ok: true, reason: "ok" }
      : { ok: false, reason: "RUNNER_SELFTEST_OUTPUT_MISMATCH" };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "RUNNER_SELFTEST_FAILED" };
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}
