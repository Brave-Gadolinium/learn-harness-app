import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getRunnerBackendStatus,
  runInWslSandbox,
  runRunnerSelfTest,
  toWslPath,
  type SandboxResult,
} from "../../lib/execution/wsl-sandbox";
import { openAppDatabase } from "../../lib/app-db";
import { createOwner, createSession } from "../../lib/auth";
import { createJob } from "../../lib/jobs/queue";
import { resolveApproval } from "../../lib/approvals";
import { createStagingSession } from "../../lib/workspace/staging";
import { executeToolCall } from "../../lib/tools/registry";

const RUNNER_READY = process.platform === "win32";

function makeWorkspace(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-workspace-"));
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  return dir;
}

function cleanupWorkspace(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function wsl(args: string[], timeout = 15000) {
  return spawnSync("wsl.exe", ["-d", "Ubuntu", "-u", "root", "--", ...args], {
    encoding: "utf8",
    timeout,
    env: { ...process.env, WSL_UTF8: "1" },
  });
}

function assertRunnerClean(result: SandboxResult): void {
  const unit = `ai-runner-${result.runId}.service`;
  const check = wsl([
    "/usr/bin/python3",
    "-c",
    [
      "import os,sys",
      "unit=sys.argv[1]",
      "work='/tmp/local-ai-runner/work-'+sys.argv[2]",
      "print('work_exists='+str(os.path.exists(work)))",
    ].join("\n"),
    unit,
    result.runId,
  ]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /work_exists=False/);
  const show = wsl(["systemctl", "show", "-p", "LoadState", "-p", "ActiveState", unit]);
  assert.equal(show.status, 0, show.stderr);
  assert.match(show.stdout, /LoadState=not-found/);
}

test("SPIKE-001: backend выключен без явной конфигурации владельца", { skip: !RUNNER_READY }, () => {
  const previous = process.env.AI_RUNNER_BACKEND;
  delete process.env.AI_RUNNER_BACKEND;
  try {
    const status = getRunnerBackendStatus();
    assert.equal(status.configured, false);
    assert.equal(status.available, false);
  } finally {
    if (previous !== undefined) process.env.AI_RUNNER_BACKEND = previous;
  }
});

test("SPIKE-001: WSL2+bubblewrap self-test и реальные границы изоляции", { skip: !RUNNER_READY }, async () => {
  process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
  const status = getRunnerBackendStatus();
  assert.equal(status.configured, true);
  if (!status.configured) return;
  const selfTest = await runRunnerSelfTest();
  assert.equal(selfTest.ok, true, selfTest.reason);

  const workspace = makeWorkspace({ "input.txt": "host-content" });
  const sentinelName = `runner-host-sentinel-${Date.now()}`;
  const windowsSentinel = path.join(os.tmpdir(), sentinelName);
  fs.writeFileSync(windowsSentinel, "HOST-SENTINEL", "utf8");
  const hostTmpSentinelName = `${sentinelName}-tmp`;
  const prep = wsl(["/bin/bash", "-c", `printf SENTINEL > /tmp/${hostTmpSentinelName}`]);
  assert.equal(prep.status, 0, prep.stderr);

  try {
    const script = [
      "import os,socket,sys",
      "assert open('input.txt','r',encoding='utf-8').read() == 'host-content'",
      "open('input.txt','w',encoding='utf-8').write('changed-inside')",
      "open('new.txt','w',encoding='utf-8').write('new-inside')",
      "print('uid='+str(os.getuid()))",
      "print('mnt_exists='+str(os.path.exists('/mnt')))",
      "print('windows_sentinel_exists='+str(os.path.exists('/workspace/../' + sys.argv[1])))",
      "print('host_tmp_sentinel_exists='+str(os.path.exists('/tmp/' + sys.argv[2])))",
      "s=socket.socket(); s.settimeout(1)",
      "print('ollama_connect='+str(s.connect_ex(('127.0.0.1',11434))))",
      "try:",
      "    socket.create_connection(('172.19.0.1',80),1); print('gateway=reachable')",
      "except OSError as e: print('gateway=unreachable')",
      "print('write_ok')",
    ].join("\n");
    const result = await runInWslSandbox({
      workspaceDir: workspace,
      command: { executable: "/usr/bin/python3", args: ["-c", script, sentinelName, hostTmpSentinelName] },
      timeoutMs: 6000,
      limits: { memoryMb: 128, pids: 24 },
    });
    assert.equal(result.status, "exited", JSON.stringify(result));
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /uid=65534/);
    assert.match(result.stdout, /mnt_exists=False/);
    assert.match(result.stdout, /windows_sentinel_exists=False/);
    assert.match(result.stdout, /host_tmp_sentinel_exists=False/);
    assert.match(result.stdout, /ollama_connect=(?!0\b)\d+/);
    assert.match(result.stdout, /gateway=unreachable/);
    assert.match(result.stdout, /write_ok/);
    // Изменения остаются только в одноразовой копии и не попадают в исходный workspace.
    assert.equal(fs.readFileSync(path.join(workspace, "input.txt"), "utf8"), "host-content");
    assert.equal(fs.existsSync(path.join(workspace, "new.txt")), false);
    // Windows sentinel и host /tmp sentinel не изменены.
    assert.equal(fs.readFileSync(windowsSentinel, "utf8"), "HOST-SENTINEL");
    assertRunnerClean(result);
  } finally {
    fs.rmSync(windowsSentinel, { force: true });
    wsl(["/bin/rm", "-f", `/tmp/${hostTmpSentinelName}`]);
    cleanupWorkspace(workspace);
  }
});

test("SPIKE-001: exit code и stderr передаются без подмены успехом", { skip: !RUNNER_READY }, async () => {
  process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
  const workspace = makeWorkspace();
  try {
    const result = await runInWslSandbox({
      workspaceDir: workspace,
      command: {
        executable: "/usr/bin/python3",
        args: ["-c", "import sys; print('actual-out'); print('actual-err', file=sys.stderr); sys.exit(7)"],
      },
      timeoutMs: 5000,
      limits: { maxOutputBytes: 2048 },
    });
    assert.equal(result.status, "exited", JSON.stringify(result));
    assert.equal(result.exitCode, 7);
    assert.match(result.stdout, /actual-out/);
    assert.match(result.stderr, /actual-err/);
    assertRunnerClean(result);
  } finally {
    cleanupWorkspace(workspace);
  }
});

test("SPIKE-001: вывод ограничивается по размеру с признаком truncated", { skip: !RUNNER_READY }, async () => {
  process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
  const workspace = makeWorkspace();
  try {
    const result = await runInWslSandbox({
      workspaceDir: workspace,
      command: {
        executable: "/usr/bin/python3",
        args: ["-c", "print('A' * 200000)"],
      },
      timeoutMs: 5000,
      limits: { maxOutputBytes: 512 },
    });
    assert.equal(result.status, "exited", JSON.stringify(result));
    assert.equal(result.exitCode, 0);
    assert.equal(result.truncated, true);
    assert.ok(result.stdout.length <= 512);
  } finally {
    cleanupWorkspace(workspace);
  }
});

test("SPIKE-001: MemoryMax убивает превысивший лимит процесс", { skip: !RUNNER_READY }, async () => {
  process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
  const workspace = makeWorkspace();
  try {
    const result = await runInWslSandbox({
      workspaceDir: workspace,
      command: {
        executable: "/usr/bin/python3",
        args: ["-c", "x = bytearray(220 * 1024 * 1024); print('allocated', len(x))"],
      },
      timeoutMs: 5000,
      limits: { memoryMb: 64, pids: 16 },
    });
    assert.notEqual(result.status === "exited" && result.exitCode === 0, true, JSON.stringify(result));
    assert.equal(result.stdout.includes("allocated"), false);
    assertRunnerClean(result);
  } finally {
    cleanupWorkspace(workspace);
  }
});

test("SPIKE-001: таймаут останавливает дерево процессов и подтверждает очистку", { skip: !RUNNER_READY }, async () => {
  process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
  const workspace = makeWorkspace();
  const marker = `probe-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    const result = await runInWslSandbox({
      workspaceDir: workspace,
      command: {
        executable: "/bin/bash",
        args: [
          "-c",
          `(exec -a ${marker} sleep 30) & echo started; wait`,
        ],
      },
      timeoutMs: 900,
      limits: { memoryMb: 128, pids: 32 },
    });
    assert.equal(result.status, "timeout", JSON.stringify(result));
    assert.match(result.stdout, /started/);
    assert.ok(result.durationMs < 5000, `duration=${result.durationMs}`);
    assertRunnerClean(result);
    const scan = wsl([
      "/usr/bin/python3",
      "-c",
      [
        "import os,sys",
        "marker=sys.argv[1]; found=[]",
        "for pid in os.listdir('/proc'):",
        "    if not pid.isdigit() or int(pid)==os.getpid(): continue",
        "    try:",
        "        cmd=open('/proc/'+pid+'/cmdline','rb').read().replace(b'\\x00', b' ').decode('utf-8','replace')",
        "        if marker in cmd: found.append(pid)",
        "    except OSError: pass",
        "print('leftover='+','.join(found))",
      ].join("\n"),
      marker,
    ]);
    assert.equal(scan.status, 0, scan.stderr);
    assert.match(scan.stdout, /leftover=\s*$/);
  } finally {
    cleanupWorkspace(workspace);
  }
});

test("SPIKE-001: AbortSignal отменяет выполнение и не оставляет процессов", { skip: !RUNNER_READY }, async () => {
  process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
  const workspace = makeWorkspace();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 350);
  try {
    const result = await runInWslSandbox({
      workspaceDir: workspace,
      command: {
        executable: "/usr/bin/python3",
        args: ["-c", "import time; print('running', flush=True); time.sleep(20)"],
      },
      timeoutMs: 15000,
      limits: { memoryMb: 128, pids: 16 },
      signal: controller.signal,
    });
    assert.equal(result.status, "cancelled", JSON.stringify(result));
    assert.equal(result.error, "RUNNER_CANCELLED");
    assert.ok(result.durationMs < 6000, `duration=${result.durationMs}`);
    assertRunnerClean(result);
  } finally {
    clearTimeout(timer);
    cleanupWorkspace(workspace);
  }
});

test("SPIKE-001: запрещённый executable и недопустимый cwd отклоняются до запуска", { skip: !RUNNER_READY }, async () => {
  process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
  const workspace = makeWorkspace();
  try {
    await assert.rejects(
      () =>
        runInWslSandbox({
          workspaceDir: workspace,
          // @ts-expect-error проверяем runtime-валидацию недоверенного значения
          command: { executable: "/bin/rm", args: ["-rf", "/"] },
          timeoutMs: 1000,
        }),
      /RUNNER_EXECUTABLE_NOT_ALLOWED/,
    );
    await assert.rejects(
      () =>
        runInWslSandbox({
          workspaceDir: workspace,
          command: { executable: "/bin/sh", args: ["-c", "echo ok"] },
          cwd: "../../mnt",
          timeoutMs: 1000,
        }),
      /RUNNER_CWD_INVALID/,
    );
  } finally {
    cleanupWorkspace(workspace);
  }
});

test("SPIKE-001: toWslPath принимает только локальный буквенный диск", () => {
  if (process.platform === "win32") {
    assert.equal(toWslPath("D:\\work dir\\repo"), "/mnt/d/work dir/repo");
    assert.throws(() => toWslPath("\\\\server\\share\\x"), /RUNNER_PATH_NOT_LOCAL_DRIVE/);
  }
});

test("TOOLS+RUNNER: stage -> approval -> apply -> sandbox.execute в реальном WSL2+bubblewrap", { skip: !RUNNER_READY }, async () => {
  const previousBackend = process.env.AI_RUNNER_BACKEND;
  process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "runner-tools-"));
  const workspace = path.join(root, "workspace");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "src", "app.txt"), "before\n");
  const db = openAppDatabase(dataDir);
  try {
    const owner = createOwner(db, { name: "Владелец", password: "Runner-Tools-Password-2026!" });
    const session = createSession(db, owner);
    const { job } = createJob(db, {
      kind: "system",
      input: { action: "runner-tools-test" },
      idempotencyKey: `runner-tools-${crypto.randomUUID()}`,
    });
    const staging = createStagingSession(db, { workspaceRoot: workspace });
    const grant = {
      sessionId: session.session.sessionId,
      runId: job.id,
      stagingId: staging.id,
    };
    const write = await executeToolCall(db, { ...grant, policy: "staging" }, {
      id: "runner-tools-write",
      toolId: "workspace.write",
      arguments: { path: "src/app.txt", content: "applied-through-approval\n" },
    });
    assert.equal(write.status, "ok", JSON.stringify(write.error));

    const requestApply = await executeToolCall(db, { ...grant, policy: "staging" }, {
      id: "runner-tools-request-apply",
      toolId: "workspace.request_apply",
      arguments: {},
    });
    assert.equal(requestApply.status, "needs_approval");
    assert.ok(requestApply.approval);
    assert.equal(requestApply.approval.action, "file.apply_patch");
    resolveApproval(db, {
      approvalId: requestApply.approval.approvalId,
      sessionId: grant.sessionId,
      decision: "allow",
      expectedVersion: requestApply.approval.version,
      expectedBindingHash: requestApply.approval.bindingHash,
    });
    const applied = await executeToolCall(db, { ...grant, policy: "apply" }, {
      id: "runner-tools-apply",
      toolId: "workspace.apply",
      arguments: {
        approvalId: requestApply.approval.approvalId,
        approvalCallId: "runner-tools-request-apply",
      },
    });
    assert.equal(applied.status, "ok", JSON.stringify(applied.error));
    assert.equal(fs.readFileSync(path.join(workspace, "src", "app.txt"), "utf8"), "applied-through-approval\n");
    assert.equal(fs.existsSync(path.join(workspace, "src", "app.txt.new")), false);

    const script = [
      "import os,sys",
      "print('uid='+str(os.getuid()))",
      "print('arg='+sys.argv[1])",
      "open('from-sandbox.txt','w',encoding='utf-8').write('sandbox-only')",
      "print('mnt_exists='+str(os.path.exists('/mnt')))",
    ].join("\n");
    const command = {
      executable: "/usr/bin/python3",
      args: ["-c", script, "hello-runner"],
      cwd: "src",
      timeoutMs: 8000,
    };
    const requestRun = await executeToolCall(db, { ...grant, policy: "sandbox" }, {
      id: "runner-tools-request-run",
      toolId: "sandbox.request_run",
      arguments: command,
    });
    assert.equal(requestRun.status, "needs_approval", JSON.stringify(requestRun.error));
    assert.ok(requestRun.approval);
    assert.equal(requestRun.approval.action, "command.run");
    resolveApproval(db, {
      approvalId: requestRun.approval.approvalId,
      sessionId: grant.sessionId,
      decision: "allow",
      expectedVersion: requestRun.approval.version,
      expectedBindingHash: requestRun.approval.bindingHash,
    });

    const executed = await executeToolCall(db, { ...grant, policy: "sandbox" }, {
      id: "runner-tools-execute",
      toolId: "sandbox.execute",
      arguments: {
        ...command,
        approvalId: requestRun.approval.approvalId,
        approvalCallId: "runner-tools-request-run",
      },
    });
    assert.equal(executed.status, "ok", JSON.stringify(executed.error));
    const output = executed.output as { stagingId: string; result: SandboxResult };
    assert.equal(output.stagingId, staging.id);
    assert.equal(output.result.status, "exited", JSON.stringify(output.result));
    assert.equal(output.result.exitCode, 0, output.result.stderr);
    assert.match(output.result.stdout, /uid=65534/);
    assert.match(output.result.stdout, /arg=hello-runner/);
    assert.match(output.result.stdout, /mnt_exists=False/);
    assertRunnerClean(output.result);
    // Песочница работала с эфемерной копией дерева staging и не изменила ни её, ни рабочую область.
    assert.equal(fs.existsSync(path.join(dataDir, "staging", staging.id, "tree", "src", "from-sandbox.txt")), false);
    assert.equal(fs.existsSync(path.join(workspace, "src", "from-sandbox.txt")), false);
    assert.equal(fs.readFileSync(path.join(workspace, "src", "app.txt"), "utf8"), "applied-through-approval\n");

    const consumed = db.prepare("SELECT status FROM approvals WHERE id = ?").get(requestRun.approval.approvalId) as {
      status: string;
    };
    assert.equal(consumed.status, "consumed");
  } finally {
    try {
      db.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      if (previousBackend === undefined) delete process.env.AI_RUNNER_BACKEND;
      else process.env.AI_RUNNER_BACKEND = previousBackend;
    }
  }
});
