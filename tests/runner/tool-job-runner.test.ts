import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openAppDatabase } from "../../lib/app-db";
import { createOwner, createSession } from "../../lib/auth";
import { createJob } from "../../lib/jobs/queue";
import { builtinJobHandlers } from "../../lib/jobs/builtin-handlers";
import { runWorkerOnce } from "../../lib/jobs/worker";
import { resolveApproval } from "../../lib/approvals";
import {
  createStagingSession,
  requestStagingApplyApproval,
  writeStagingFile,
} from "../../lib/workspace/staging";
import { executeToolCall } from "../../lib/tools/registry";

const RUNNER_READY = process.platform === "win32";

type Fixture = {
  root: string;
  dataDir: string;
  workspaceDir: string;
  cleanup: () => void;
};

async function setup(t: test.TestContext): Promise<{
  f: Fixture;
  db: ReturnType<typeof openAppDatabase>;
  sessionId: string;
  runId: string;
  stagingId: string;
}> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tool-job-runner-"));
  const dataDir = path.join(root, "data");
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "app.txt"), "original\n", "utf8");
  const db = openAppDatabase(dataDir);
  t.after(() => {
    try {
      db.close();
    } catch {
      // Соединение уже закрыто.
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const owner = createOwner(db, { name: "Владелец", password: "Tool-Runner-Password-2026!" });
  const session = createSession(db, owner);
  // Активный run, к которому привязываются approval; worker выбирает только agent.
  const { job: runJob } = createJob(db, {
    kind: "chat",
    input: { fixture: "tool-runner-approval-run" },
    idempotencyKey: `tool-runner-run-${crypto.randomUUID()}`,
  });
  const staging = createStagingSession(db, { workspaceRoot: workspaceDir });
  return {
    f: { root, dataDir, workspaceDir, cleanup: () => {} },
    db,
    sessionId: session.session.sessionId,
    runId: runJob.id,
    stagingId: staging.id,
  };
}

test(
  "TOOL-JOB/worker: approval-backed workspace.apply реально применяет diff через worker",
  { skip: !RUNNER_READY, timeout: 90_000 },
  async (t) => {
    const { db, sessionId, runId, stagingId, f } = await setup(t);
    writeStagingFile(db, { stagingId, path: "app.txt", content: "approved through worker\n" });
    const approval = requestStagingApplyApproval(db, { stagingId, sessionId, runId });
    resolveApproval(db, {
      approvalId: approval.id,
      sessionId,
      decision: "allow",
      expectedVersion: approval.version,
      expectedBindingHash: approval.bindingHash,
    });
    const { job } = createJob(db, {
      kind: "agent",
      input: { action: "workspace.apply", stagingId, approvalId: approval.id },
      idempotencyKey: "real-tool-runner-apply",
      maxAttempts: 1,
      safeToReplay: false,
    });
    const done = await runWorkerOnce(db, {
      workerId: "real-tool-runner-apply-worker",
      handlers: builtinJobHandlers,
      kinds: ["agent"],
      leaseMs: 60_000,
    });
    assert.equal(done?.id, job.id);
    assert.equal(done?.status, "completed", `job error=${done?.errorCode} ${done?.errorMessage}`);
    assert.equal(done?.errorCode, null);
    assert.equal(fs.readFileSync(path.join(f.workspaceDir, "app.txt"), "utf8"), "approved through worker\n");
    const approvalRow = db.prepare("SELECT status FROM approvals WHERE id = ?").get(approval.id) as {
      status: string;
    };
    assert.equal(approvalRow.status, "consumed");
    const result = done?.result as { kind: string; action: string; output: { files: string[] } };
    assert.equal(result.kind, "approved-tool-execution");
    assert.equal(result.action, "workspace.apply");
    assert.deepEqual(result.output.files, ["app.txt"]);
  },
);

test(
  "TOOL-JOB/worker: approval-backed sandbox.execute реально проходит WSL2+bubblewrap",
  { skip: !RUNNER_READY, timeout: 90_000 },
  async (t) => {
    const previousBackend = process.env.AI_RUNNER_BACKEND;
    process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
    t.after(() => {
      if (previousBackend === undefined) delete process.env.AI_RUNNER_BACKEND;
      else process.env.AI_RUNNER_BACKEND = previousBackend;
    });
    const { db, sessionId, runId, stagingId, f } = await setup(t);
    const requested = await executeToolCall(
      db,
      { sessionId, runId, stagingId, policy: "sandbox" },
      {
        id: "call-real-sandbox-run",
        toolId: "sandbox.request_run",
        arguments: {
          executable: "/usr/bin/python3",
          args: ["-c", "import sys; print('worker-approved-ok'); print('err-line', file=sys.stderr)"],
          cwd: ".",
          timeoutMs: 15_000,
        },
      },
    );
    assert.equal(requested.status, "needs_approval");
    assert.ok(requested.approval);
    resolveApproval(db, {
      approvalId: requested.approval.approvalId,
      sessionId,
      decision: "allow",
      expectedVersion: requested.approval.version,
      expectedBindingHash: requested.approval.bindingHash,
    });
    const { job } = createJob(db, {
      kind: "agent",
      input: { action: "sandbox.execute", stagingId, approvalId: requested.approval.approvalId },
      idempotencyKey: "real-tool-runner-sandbox",
      maxAttempts: 1,
      safeToReplay: false,
    });
    const done = await runWorkerOnce(db, {
      workerId: "real-tool-runner-sandbox-worker",
      handlers: builtinJobHandlers,
      kinds: ["agent"],
      leaseMs: 60_000,
    });
    assert.equal(done?.id, job.id);
    assert.equal(done?.status, "completed", `job error=${done?.errorCode} ${done?.errorMessage}`);
    assert.equal(done?.errorCode, null);
    const result = done?.result as {
      output: {
        command: { executable: string; args: string[] };
        result: { backend: string; status: string; exitCode: number | null; stdout: string; stderr: string };
      };
    };
    assert.equal(result.output.command.executable, "/usr/bin/python3");
    assert.equal(result.output.result.backend, "wsl2-bwrap");
    assert.equal(result.output.result.status, "exited");
    assert.equal(result.output.result.exitCode, 0);
    assert.match(result.output.result.stdout, /worker-approved-ok/);
    assert.match(result.output.result.stderr, /err-line/);
    const approvalRow = db
      .prepare("SELECT status FROM approvals WHERE id = ?")
      .get(requested.approval.approvalId) as { status: string };
    assert.equal(approvalRow.status, "consumed");
    assert.equal(fs.readFileSync(path.join(f.workspaceDir, "app.txt"), "utf8"), "original\n");
  },
);
