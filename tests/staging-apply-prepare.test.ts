import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import { createOwner, createSession } from "../lib/auth";
import { getApproval, resolveApproval } from "../lib/approvals";
import { builtinJobHandlers } from "../lib/jobs/builtin-handlers";
import { createJob, getJob } from "../lib/jobs/queue";
import { runWorkerOnce } from "../lib/jobs/worker";
import {
  computeStagingDiff,
  createStagingSession,
  writeStagingFile,
} from "../lib/workspace/staging";

type Fixture = {
  temp: string;
  workspace: string;
  db: AppDatabase;
  sessionId: string;
  stagingId: string;
  cleanup: () => void;
};

function setup(): Fixture {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-staging-prepare-"));
  const dataDir = path.join(temp, "data");
  const workspace = path.join(temp, "workspace");
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "src", "app.txt"), "original\n");
  const db = openAppDatabase(dataDir);
  const owner = createOwner(db, { name: "Владелец", password: "Prepare-Staging-Password-2026!" });
  const session = createSession(db, owner);
  const staging = createStagingSession(db, { workspaceRoot: workspace });
  return {
    temp,
    workspace,
    db,
    sessionId: session.session.sessionId,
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

function enqueue(f: Fixture, input: unknown, kind: "agent" = "agent"): string {
  const { job } = createJob(f.db, {
    kind,
    input,
    idempotencyKey: `prepare-${crypto.randomUUID()}`,
    maxAttempts: 1,
    safeToReplay: false,
  });
  return job.id;
}

async function runAgent(f: Fixture) {
  return runWorkerOnce(f.db, {
    workerId: "worker-prepare-test",
    handlers: builtinJobHandlers,
    kinds: ["agent"],
  });
}

test("STAGING-PREPARE: worker создаёт pending approval и ждёт владельца; allow и apply завершают поток", async () => {
  const f = setup();
  try {
    writeStagingFile(f.db, { stagingId: f.stagingId, path: "src/app.txt", content: "approved via prepare\n" });
    const before = computeStagingDiff(f.db, f.stagingId);
    const prepareRunId = enqueue(f, {
      action: "workspace.prepare_apply",
      stagingId: f.stagingId,
      sessionId: f.sessionId,
    });
    const waiting = await runAgent(f);
    assert.ok(waiting);
    assert.equal(waiting.id, prepareRunId);
    assert.equal(waiting.status, "waiting_approval");
    assert.equal(waiting.errorCode, null);
    const prepared = waiting.result as {
      schemaVersion: number;
      kind: string;
      action: string;
      jobId: string;
      stagingId: string;
      approvalId: string;
      approvalCallId: string;
      status: string;
    };
    assert.equal(prepared.schemaVersion, 1);
    assert.equal(prepared.kind, "approved-tool-preparation");
    assert.equal(prepared.action, "workspace.prepare_apply");
    assert.equal(prepared.jobId, prepareRunId);
    assert.equal(prepared.stagingId, f.stagingId);
    assert.equal(prepared.status, "pending");
    assert.ok(prepared.approvalId.startsWith("apr_"));

    const pending = getApproval(f.db, prepared.approvalId);
    assert.ok(pending);
    assert.equal(pending.status, "pending");
    assert.equal(pending.runId, prepareRunId);
    assert.equal(pending.sessionId, f.sessionId);
    assert.equal(pending.toolId, "workspace.apply_staging");
    assert.equal(pending.action, "file.apply_patch");
    assert.equal(pending.toolCallId, prepared.approvalCallId);
    assert.deepEqual(pending.args, {
      stagingId: f.stagingId,
      workspaceRoot: before.workspaceRoot,
      diffHash: before.diffHash,
    });
    // Подготовка только читает staging и создаёт запись approvals.
    assert.equal(fs.readFileSync(path.join(f.workspace, "src", "app.txt"), "utf8"), "original\n");
    assert.equal(fs.existsSync(path.join(f.workspace, "src", "app.txt")), true);
    assert.equal(getJob(f.db, prepareRunId)?.status, "waiting_approval");

    const allowed = resolveApproval(f.db, {
      approvalId: prepared.approvalId,
      sessionId: f.sessionId,
      decision: "allow",
      expectedVersion: pending.version,
      expectedBindingHash: pending.bindingHash,
    });
    assert.equal(allowed.status, "approved");

    const applyRunId = enqueue(f, {
      action: "workspace.apply",
      stagingId: f.stagingId,
      approvalId: prepared.approvalId,
    });
    const applied = await runAgent(f);
    assert.ok(applied);
    assert.equal(applied.id, applyRunId);
    assert.equal(applied.status, "completed");
    assert.equal(fs.readFileSync(path.join(f.workspace, "src", "app.txt"), "utf8"), "approved via prepare\n");
    assert.equal(getApproval(f.db, prepared.approvalId)?.status, "consumed");
  } finally {
    f.cleanup();
  }
});

test("STAGING-PREPARE: нет изменений/сессии/валидной сессии — blocked без создания approval", async () => {
  const f = setup();
  try {
    const noChangesRun = enqueue(f, {
      action: "workspace.prepare_apply",
      stagingId: f.stagingId,
      sessionId: f.sessionId,
    });
    const noChanges = await runAgent(f);
    assert.ok(noChanges);
    assert.equal(noChanges.id, noChangesRun);
    assert.equal(noChanges.status, "blocked");
    assert.equal(noChanges.errorCode, "STAGING_NO_CHANGES");
    const approvalsForRun = f.db
      .prepare("SELECT COUNT(*) AS count FROM approvals WHERE run_id = ?")
      .get(noChangesRun) as { count: number };
    assert.equal(approvalsForRun.count, 0);

    writeStagingFile(f.db, { stagingId: f.stagingId, path: "src/new.txt", content: "new\n" });
    const missingRun = enqueue(f, {
      action: "workspace.prepare_apply",
      stagingId: "missing-staging-id",
      sessionId: f.sessionId,
    });
    const missing = await runAgent(f);
    assert.ok(missing);
    assert.equal(missing.id, missingRun);
    assert.equal(missing.status, "blocked");
    assert.equal(missing.errorCode, "STAGING_NOT_FOUND");

    const badSessionRun = enqueue(f, {
      action: "workspace.prepare_apply",
      stagingId: f.stagingId,
      sessionId: "00000000-0000-4000-8000-000000000000",
    });
    const badSession = await runAgent(f);
    assert.ok(badSession);
    assert.equal(badSession.id, badSessionRun);
    assert.equal(badSession.status, "blocked");
    assert.equal(badSession.errorCode, "APPROVAL_SESSION_REVOKED");
    assert.equal(
      (f.db.prepare("SELECT COUNT(*) AS count FROM approvals WHERE run_id = ?").get(badSessionRun) as { count: number }).count,
      0,
    );
  } finally {
    f.cleanup();
  }
});

test("STAGING-PREPARE: лишние поля и чужой runId отклоняются до создания approval", async () => {
  const f = setup();
  try {
    writeStagingFile(f.db, { stagingId: f.stagingId, path: "src/app.txt", content: "staged\n" });
    const invalidInputs = [
      { action: "workspace.prepare_apply", stagingId: f.stagingId, sessionId: f.sessionId, runId: "run_other" },
      { action: "workspace.prepare_apply", stagingId: f.stagingId, sessionId: f.sessionId, command: "whoami" },
      { action: "workspace.prepare_apply", stagingId: f.stagingId },
      { action: "workspace.prepare_apply", stagingId: "../escape", sessionId: f.sessionId },
    ];
    for (const input of invalidInputs) {
      const runId = enqueue(f, input);
      const job = await runAgent(f);
      assert.ok(job);
      assert.equal(job.id, runId);
      assert.equal(job.status, "blocked");
      assert.equal(job.errorCode, "TOOL_JOB_INPUT_INVALID");
      const count = (
        f.db.prepare("SELECT COUNT(*) AS count FROM approvals WHERE run_id = ?").get(runId) as { count: number }
      ).count;
      assert.equal(count, 0);
    }
  } finally {
    f.cleanup();
  }
});
