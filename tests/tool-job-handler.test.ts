import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppDatabase } from "../lib/app-db";
import { openAppDatabase } from "../lib/app-db";
import { createOwner, createSession } from "../lib/auth";
import { createJob } from "../lib/jobs/queue";
import { builtinJobHandlers } from "../lib/jobs/builtin-handlers";
import { runWorkerOnce } from "../lib/jobs/worker";
import { resolveApproval, type ApprovalRecord } from "../lib/approvals";
import { createStagingSession, requestStagingApplyApproval, writeStagingFile } from "../lib/workspace/staging";
import { executeToolCall, type SandboxRunner } from "../lib/tools/registry";
import { createApprovedToolHandler } from "../lib/tools/job-handler";
import type { SandboxResult } from "../lib/execution/wsl-sandbox";

type Fixture = {
  temp: string;
  dataDir: string;
  workspace: string;
  db: AppDatabase;
  sessionId: string;
  runId: string;
  stagingId: string;
  cleanup: () => void;
};

function write(root: string, rel: string, content: string): void {
  const target = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function setup(): Fixture {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-tool-job-"));
  const dataDir = path.join(temp, "data");
  const workspace = path.join(temp, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  write(workspace, "src/app.txt", "original\n");
  const db = openAppDatabase(dataDir);
  const owner = createOwner(db, { name: "Владелец", password: "Tools-Job-Password-2026!" });
  const session = createSession(db, owner);
  const { job } = createJob(db, {
    kind: "chat",
    input: { fixture: "approval-run" },
    idempotencyKey: `approval-run-${crypto.randomUUID()}`,
  });
  const staging = createStagingSession(db, { workspaceRoot: workspace });
  return {
    temp,
    dataDir,
    workspace,
    db,
    sessionId: session.session.sessionId,
    runId: job.id,
    stagingId: staging.id,
    cleanup: () => {
      try {
        db.close();
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    },
  };
}

function allow(
  f: Fixture,
  approval: { id?: string; approvalId?: string; version: number; bindingHash: string },
): void {
  resolveApproval(f.db, {
    approvalId: approval.approvalId ?? approval.id ?? "",
    sessionId: f.sessionId,
    decision: "allow",
    expectedVersion: approval.version,
    expectedBindingHash: approval.bindingHash,
  });
}

function enqueueToolJob(
  f: Fixture,
  input: unknown,
  overrides: { maxAttempts?: number; safeToReplay?: boolean } = {},
): string {
  const { job } = createJob(f.db, {
    kind: "agent",
    input,
    idempotencyKey: `tool-job-${crypto.randomUUID()}`,
    maxAttempts: overrides.maxAttempts ?? 1,
    safeToReplay: overrides.safeToReplay ?? false,
  });
  return job.id;
}

async function runToolJob(f: Fixture, runner?: SandboxRunner) {
  const handlers = runner
    ? { ...builtinJobHandlers, agent: createApprovedToolHandler({ runner }) }
    : builtinJobHandlers;
  return runWorkerOnce(f.db, { workerId: "worker-tool-test", handlers, kinds: ["agent"] });
}

function approvalWithPrepare(f: Fixture, pathName = "src/app.txt", content = "approved change\n"): ApprovalRecord {
  writeStagingFile(f.db, { stagingId: f.stagingId, path: pathName, content });
  const approval = requestStagingApplyApproval(f.db, {
    stagingId: f.stagingId,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  allow(f, approval);
  return approval;
}

function fakeRunner(captured: unknown[], result: Partial<SandboxResult> = {}): SandboxRunner {
  return async (request) => {
    captured.push(request);
    return {
      runId: "fake-run",
      backend: "wsl2-bwrap",
      status: "exited",
      exitCode: 0,
      stdout: "sandbox-ok\n",
      stderr: "",
      truncated: false,
      durationMs: 5,
      isolation: {
        vm: "wsl2",
        sandbox: "bubblewrap",
        network: "none",
        hostFilesystem: "hidden",
        cgroupLimits: {
          memoryMb: 256,
          cpuPercent: 100,
          pids: 48,
          maxOutputBytes: 64 * 1024,
        },
      },
      ...result,
    };
  };
}

async function requestSandboxApproval(f: Fixture, callId: string) {
  const requested = await executeToolCall(
    f.db,
    { sessionId: f.sessionId, runId: f.runId, stagingId: f.stagingId, policy: "sandbox" },
    {
      id: callId,
      toolId: "sandbox.request_run",
      arguments: {
        executable: "/usr/bin/python3",
        args: ["-c", "print('approved')"],
        cwd: ".",
        timeoutMs: 5000,
      },
    },
  );
  assert.equal(requested.status, "needs_approval");
  assert.ok(requested.approval);
  return requested.approval;
}

test("TOOL-JOB: строгий вход отвергает команды, sessionId и лишние поля до обращения к approval", async () => {
  const f = setup();
  try {
    const approval = approvalWithPrepare(f);
    const invalidInputs = [
      { action: "workspace.apply", stagingId: f.stagingId, approvalId: approval.id, command: "whoami" },
      { action: "workspace.apply", stagingId: f.stagingId, approvalId: approval.id, sessionId: f.sessionId },
      { action: "workspace.write", stagingId: f.stagingId, approvalId: approval.id },
      { action: "workspace.apply", stagingId: "../escape", approvalId: approval.id },
      { action: "sandbox.execute", stagingId: f.stagingId, approvalId: approval.id, cwd: "/" },
      { action: "workspace.apply", stagingId: f.stagingId, approvalId: "bad id" },
    ];
    for (const input of invalidInputs) {
      enqueueToolJob(f, input);
      const job = await runToolJob(f);
      assert.ok(job);
      assert.equal(job.status, "blocked");
      assert.equal(job.errorCode, "TOOL_JOB_INPUT_INVALID");
      const status = f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approval.id) as {
        status: string;
      };
      assert.equal(status.status, "approved");
    }
    assert.equal(fs.readFileSync(path.join(f.workspace, "src/app.txt"), "utf8"), "original\n");
  } finally {
    f.cleanup();
  }
});

test("TOOL-JOB: approval-backed workspace.apply применяет diff один раз и completed", async () => {
  const f = setup();
  try {
    const approval = approvalWithPrepare(f);
    enqueueToolJob(f, { action: "workspace.apply", stagingId: f.stagingId, approvalId: approval.id });
    const job = await runToolJob(f);
    assert.ok(job);
    assert.equal(job.status, "completed");
    assert.equal(job.errorCode, null);
    assert.equal(fs.readFileSync(path.join(f.workspace, "src/app.txt"), "utf8"), "approved change\n");
    const record = job.result as {
      kind: string;
      action: string;
      approvalId: string;
      output: { applyId: string; stagingId: string; status: string; files: string[] };
    };
    assert.equal(record.kind, "approved-tool-execution");
    assert.equal(record.action, "workspace.apply");
    assert.equal(record.approvalId, approval.id);
    assert.equal(record.output.stagingId, f.stagingId);
    assert.deepEqual(record.output.files, ["src/app.txt"]);
    const approvalRow = f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approval.id) as {
      status: string;
    };
    assert.equal(approvalRow.status, "consumed");
    const stage = f.db
      .prepare("SELECT status FROM job_stages WHERE run_id = ? AND stage_id = 'approved-tool'")
      .get(job.id) as { status: string };
    assert.equal(stage.status, "passed");

    // Повторное задание с тем же approval не меняет рабочую область повторно.
    enqueueToolJob(f, { action: "workspace.apply", stagingId: f.stagingId, approvalId: approval.id });
    const replay = await runToolJob(f);
    assert.ok(replay);
    assert.notEqual(replay.id, job.id);
    assert.equal(replay.status, "blocked");
    assert.equal(replay.errorCode, "TOOL_APPROVAL_NOT_READY");
    assert.equal(fs.readFileSync(path.join(f.workspace, "src/app.txt"), "utf8"), "approved change\n");
    const count = f.db
      .prepare("SELECT COUNT(*) AS c FROM workspace_applies WHERE staging_id = ?")
      .get(f.stagingId) as { c: number };
    assert.equal(count.c, 1);
  } finally {
    f.cleanup();
  }
});

test("TOOL-JOB: pending, отсутствующий и повреждённый approval блокируются без эффекта", async () => {
  const f = setup();
  try {
    writeStagingFile(f.db, { stagingId: f.stagingId, path: "src/app.txt", content: "pending change\n" });
    const pending = requestStagingApplyApproval(f.db, {
      stagingId: f.stagingId,
      sessionId: f.sessionId,
      runId: f.runId,
    });

    enqueueToolJob(f, { action: "workspace.apply", stagingId: f.stagingId, approvalId: pending.id });
    let job = await runToolJob(f);
    assert.ok(job);
    assert.equal(job.status, "blocked");
    assert.equal(job.errorCode, "TOOL_APPROVAL_NOT_READY");
    assert.equal(fs.readFileSync(path.join(f.workspace, "src/app.txt"), "utf8"), "original\n");

    enqueueToolJob(f, {
      action: "workspace.apply",
      stagingId: f.stagingId,
      approvalId: `apr_${crypto.randomUUID()}`,
    });
    job = await runToolJob(f);
    assert.ok(job);
    assert.equal(job.status, "blocked");
    assert.equal(job.errorCode, "TOOL_APPROVAL_NOT_FOUND");

    // Подмена args_json должна ловиться проверкой целостности до исполнения.
    f.db.prepare("UPDATE approvals SET args_json = ? WHERE id = ?").run("{}", pending.id);
    enqueueToolJob(f, { action: "workspace.apply", stagingId: f.stagingId, approvalId: pending.id });
    job = await runToolJob(f);
    assert.ok(job);
    assert.equal(job.status, "blocked");
    assert.equal(job.errorCode, "TOOL_APPROVAL_INTEGRITY_INVALID");
    assert.equal(fs.readFileSync(path.join(f.workspace, "src/app.txt"), "utf8"), "original\n");
  } finally {
    f.cleanup();
  }
});

test("TOOL-JOB: согласование другого инструмента/действия отклоняется как несовпадение", async () => {
  const f = setup();
  try {
    const approval = approvalWithPrepare(f);
    const captured: unknown[] = [];
    const runner = fakeRunner(captured);
    enqueueToolJob(f, { action: "sandbox.execute", stagingId: f.stagingId, approvalId: approval.id });
    const job = await runToolJob(f, runner);
    assert.ok(job);
    assert.equal(job.status, "blocked");
    assert.equal(job.errorCode, "TOOL_APPROVAL_MISMATCH");
    assert.equal(captured.length, 0);
    assert.equal(fs.readFileSync(path.join(f.workspace, "src/app.txt"), "utf8"), "original\n");
  } finally {
    f.cleanup();
  }
});

test("TOOL-JOB: sandbox.execute восстанавливает одобренную команду из approvals и проходит через runner", async () => {
  const f = setup();
  try {
    const summary = await requestSandboxApproval(f, "call-run-1");
    allow(f, summary);
    const captured: Array<{ command?: unknown; cwd?: unknown; timeoutMs?: unknown }> = [];
    const runner = fakeRunner(captured, { stdout: "approved-output\n", exitCode: 0 });
    enqueueToolJob(f, { action: "sandbox.execute", stagingId: f.stagingId, approvalId: summary.approvalId });
    const job = await runToolJob(f, runner);
    assert.ok(job);
    assert.equal(job.status, "completed");
    assert.equal(job.errorCode, null);
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0].command, {
      executable: "/usr/bin/python3",
      args: ["-c", "print('approved')"],
    });
    // Корневой cwd канонизирован в approval как ".", но runner принимает
    // отсутствие cwd как корень и отклоняет ".".
    assert.equal(captured[0].cwd, undefined);
    assert.equal(captured[0].timeoutMs, 5000);
    const result = job.result as {
      output: { command: { executable: string; args: string[]; cwd: string; timeoutMs: number }; result: { stdout: string; exitCode: number } };
    };
    assert.equal(result.output.result.stdout, "approved-output\n");
    assert.equal(result.output.result.exitCode, 0);
    assert.equal(result.output.command.executable, "/usr/bin/python3");
    const approvalRow = f.db
      .prepare("SELECT status FROM approvals WHERE id = ?")
      .get(summary.approvalId) as { status: string };
    assert.equal(approvalRow.status, "consumed");

    // Уже использованное согласование не запускает runner повторно.
    enqueueToolJob(f, { action: "sandbox.execute", stagingId: f.stagingId, approvalId: summary.approvalId });
    const replay = await runToolJob(f, runner);
    assert.ok(replay);
    assert.equal(replay.status, "blocked");
    assert.equal(replay.errorCode, "TOOL_APPROVAL_NOT_READY");
    assert.equal(captured.length, 1);
  } finally {
    f.cleanup();
  }
});

test("TOOL-JOB: ненулевой exit code → failed, timeout → blocked, pending approval runner не вызывает", async () => {
  const f = setup();
  try {
    const pending = await requestSandboxApproval(f, "call-pending");
    const captured: unknown[] = [];
    const runner = fakeRunner(captured);
    enqueueToolJob(f, { action: "sandbox.execute", stagingId: f.stagingId, approvalId: pending.approvalId });
    let job = await runToolJob(f, runner);
    assert.ok(job);
    assert.equal(job.status, "blocked");
    assert.equal(job.errorCode, "TOOL_APPROVAL_NOT_READY");
    assert.equal(captured.length, 0);

    allow(f, pending);
    const failedRunner = fakeRunner([], { exitCode: 7, stdout: "", stderr: "boom\n" });
    enqueueToolJob(f, { action: "sandbox.execute", stagingId: f.stagingId, approvalId: pending.approvalId });
    job = await runToolJob(f, failedRunner);
    assert.ok(job);
    assert.equal(job.status, "failed");
    assert.equal(job.errorCode, "TOOL_COMMAND_FAILED");
    assert.match(String(job.errorMessage), /exit code 7/);
    assert.equal((job.result as { output: { result: { stderr: string } } }).output.result.stderr, "boom\n");

    const timeoutApproval = await requestSandboxApproval(f, "call-timeout");
    allow(f, timeoutApproval);
    const timeoutRunner = fakeRunner([], { status: "timeout", exitCode: null, stdout: "", stderr: "" });
    enqueueToolJob(f, {
      action: "sandbox.execute",
      stagingId: f.stagingId,
      approvalId: timeoutApproval.approvalId,
    });
    job = await runToolJob(f, timeoutRunner);
    assert.ok(job);
    assert.equal(job.status, "blocked");
    assert.equal(job.errorCode, "TOOL_COMMAND_TIMEOUT");
    const approvalRow = f.db
      .prepare("SELECT status FROM approvals WHERE id = ?")
      .get(timeoutApproval.approvalId) as { status: string };
    assert.equal(approvalRow.status, "consumed");
  } finally {
    f.cleanup();
  }
});
