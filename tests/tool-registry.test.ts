import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppDatabase } from "../lib/app-db";
import { openAppDatabase } from "../lib/app-db";
import { createOwner, createSession } from "../lib/auth";
import { createJob } from "../lib/jobs/queue";
import { resolveApproval } from "../lib/approvals";
import { createStagingSession } from "../lib/workspace/staging";
import type { SandboxRequest, SandboxResult } from "../lib/execution/wsl-sandbox";
import {
  executeToolCall,
  TOOL_POLICIES,
  type ToolApprovalSummary,
  type ToolGrant,
  type ToolPolicyName,
} from "../lib/tools/registry";

type Fixture = {
  temp: string;
  dataDir: string;
  workspace: string;
  db: AppDatabase;
  sessionId: string;
  otherSessionId: string;
  runId: string;
  stagingId: string;
  grant: (policy: ToolPolicyName, overrides?: Partial<ToolGrant>) => ToolGrant;
  cleanup: () => void;
};

function write(root: string, rel: string, content: string): void {
  const target = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function read(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
}

function setup(): Fixture {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-tools-"));
  const dataDir = path.join(temp, "data");
  const workspace = path.join(temp, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  write(workspace, "src/app.txt", "original\n");
  write(workspace, "old.txt", "to delete\n");
  const db = openAppDatabase(dataDir);
  const owner = createOwner(db, { name: "Владелец", password: "Tools-Test-Password-2026!" });
  const first = createSession(db, owner);
  const second = createSession(db, owner);
  const { job } = createJob(db, {
    kind: "system",
    input: { action: "tool-registry-test" },
    idempotencyKey: `tools-test-${crypto.randomUUID()}`,
  });
  const staging = createStagingSession(db, { workspaceRoot: workspace });
  const base = {
    sessionId: first.session.sessionId,
    otherSessionId: second.session.sessionId,
    runId: job.id,
    stagingId: staging.id,
  };
  return {
    temp,
    dataDir,
    workspace,
    db,
    sessionId: base.sessionId,
    otherSessionId: base.otherSessionId,
    runId: base.runId,
    stagingId: base.stagingId,
    grant: (policy, overrides = {}) => ({
      sessionId: base.sessionId,
      runId: base.runId,
      stagingId: base.stagingId,
      policy,
      ...overrides,
    }),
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
  approval: ToolApprovalSummary,
  sessionId = f.sessionId,
): void {
  resolveApproval(f.db, {
    approvalId: approval.approvalId,
    sessionId,
    decision: "allow",
    expectedVersion: approval.version,
    expectedBindingHash: approval.bindingHash,
  });
}

function approvalStatus(f: Fixture, approvalId: string): string {
  return (
    f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approvalId) as { status: string }
  ).status;
}

function fakeRunner(captured: SandboxRequest[]): (request: SandboxRequest) => Promise<SandboxResult> {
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
    };
  };
}

test("TOOLS: readonly видит снимок и diff, но не может писать или запускать команды", async (t) => {
  const f = setup();
  t.after(f.cleanup);
  const readonly = f.grant("readonly");

  const list = await executeToolCall(f.db, readonly, { id: "call-list", toolId: "workspace.list", arguments: {} });
  assert.equal(list.status, "ok");
  const listOut = list.output as { files: string[]; changes: unknown[] };
  assert.deepEqual(listOut.files, ["old.txt", "src/app.txt"]);
  assert.equal(listOut.changes.length, 0);

  const readResult = await executeToolCall(f.db, readonly, {
    id: "call-read",
    toolId: "workspace.read",
    arguments: { path: "src/app.txt" },
  });
  assert.equal(readResult.status, "ok");
  assert.equal((readResult.output as { content: string }).content, "original\n");

  const diff = await executeToolCall(f.db, readonly, { id: "call-diff", toolId: "workspace.diff", arguments: {} });
  assert.equal(diff.status, "ok");
  assert.match((diff.output as { diffHash: string }).diffHash, /^sha256:[a-f0-9]{64}$/);

  const writeDenied = await executeToolCall(f.db, readonly, {
    id: "call-write-denied",
    toolId: "workspace.write",
    arguments: { path: "new.txt", content: "no" },
  });
  assert.equal(writeDenied.status, "error");
  assert.equal(writeDenied.error?.code, "TOOL_FORBIDDEN");
  assert.equal(fs.existsSync(path.join(f.workspace, "new.txt")), false);

  const sandboxDenied = await executeToolCall(f.db, readonly, {
    id: "call-sbx-denied",
    toolId: "sandbox.request_run",
    arguments: { executable: "/usr/bin/python3", args: ["-c", "print(1)"] },
  });
  assert.equal(sandboxDenied.error?.code, "TOOL_FORBIDDEN");

  const policyReadonly = TOOL_POLICIES.readonly as readonly string[];
  assert.equal(policyReadonly.includes("workspace.apply"), false);
  const audit = f.db.prepare("SELECT result, details_json FROM audit_log WHERE action = 'tool.call' ORDER BY id").all() as Array<{
    result: string;
    details_json: string;
  }>;
  const deniedRows = audit.filter((row) => row.details_json.includes("TOOL_FORBIDDEN"));
  assert.equal(deniedRows.length, 2);
  assert.equal(deniedRows.every((row) => row.result === "failure"), true);
});

test("TOOLS: неизвестный инструмент, плохой grant и нестрогие аргументы отклоняются", async (t) => {
  const f = setup();
  t.after(f.cleanup);
  const readonly = f.grant("readonly");

  const unknown = await executeToolCall(f.db, readonly, { id: "call-unknown", toolId: "shell.run", arguments: {} });
  assert.equal(unknown.error?.code, "TOOL_NOT_FOUND");
  const badCall = await executeToolCall(f.db, readonly, { id: "bad id", toolId: "workspace.list", arguments: {} });
  assert.equal(badCall.error?.code, "TOOL_CALL_INVALID");
  const badGrant = await executeToolCall(
    f.db,
    { ...readonly, policy: "root" as ToolPolicyName },
    { id: "call-grant", toolId: "workspace.list", arguments: {} },
  );
  assert.equal(badGrant.error?.code, "TOOL_GRANT_INVALID");

  const staging = f.grant("staging");
  const extra = await executeToolCall(f.db, staging, {
    id: "call-extra",
    toolId: "workspace.write",
    arguments: { path: "a.txt", content: "x", extra: true },
  });
  assert.equal(extra.error?.code, "TOOL_INPUT_INVALID");
  const traversal = await executeToolCall(f.db, staging, {
    id: "call-traversal",
    toolId: "workspace.write",
    arguments: { path: "../escape.txt", content: "x" },
  });
  assert.equal(traversal.error?.code, "STAGING_PATH_INVALID");
  const secret = await executeToolCall(f.db, staging, {
    id: "call-secret",
    toolId: "workspace.read",
    arguments: { path: ".env" },
  });
  assert.equal(secret.error?.code, "STAGING_PATH_EXCLUDED");
  assert.equal(fs.existsSync(path.join(f.temp, "escape.txt")), false);
});

test("TOOLS: staging write/delete/diff -> approval -> apply -> rollback", async (t) => {
  const f = setup();
  t.after(f.cleanup);
  const staging = f.grant("staging");
  const apply = f.grant("apply");

  const written = await executeToolCall(f.db, staging, {
    id: "call-write",
    toolId: "workspace.write",
    arguments: { path: "src/new.txt", content: "new file\n" },
  });
  assert.equal(written.status, "ok");
  const deleted = await executeToolCall(f.db, staging, {
    id: "call-delete",
    toolId: "workspace.delete",
    arguments: { path: "old.txt" },
  });
  assert.equal((deleted.output as { deleted: boolean }).deleted, true);
  assert.equal(read(f.workspace, "src/app.txt"), "original\n");
  assert.equal(fs.existsSync(path.join(f.workspace, "src/new.txt")), false);

  const diff = await executeToolCall(f.db, staging, { id: "call-diff", toolId: "workspace.diff", arguments: {} });
  const diffOut = diff.output as { diffHash: string; entries: Array<{ path: string; change: string }> };
  assert.equal(diffOut.entries.length, 2);
  assert.match(diffOut.diffHash, /^sha256:[a-f0-9]{64}$/);

  const requested = await executeToolCall(f.db, staging, {
    id: "call-request-apply",
    toolId: "workspace.request_apply",
    arguments: {},
  });
  assert.equal(requested.status, "needs_approval");
  const approval = requested.approval;
  assert.ok(approval);
  assert.equal(approval.action, "file.apply_patch");
  assert.equal(approval.status, "pending");
  assert.deepEqual(approval.affected, ["old.txt", "src/new.txt"]);

  const beforeAllow = await executeToolCall(f.db, apply, {
    id: "call-apply-early",
    toolId: "workspace.apply",
    arguments: { approvalId: approval.approvalId, approvalCallId: "call-request-apply" },
  });
  assert.equal(beforeAllow.status, "error");
  assert.equal(beforeAllow.error?.code, "APPROVAL_NOT_APPROVED");
  assert.equal(fs.existsSync(path.join(f.workspace, "src/new.txt")), false);

  allow(f, approval);
  const applied = await executeToolCall(f.db, apply, {
    id: "call-apply",
    toolId: "workspace.apply",
    arguments: { approvalId: approval.approvalId, approvalCallId: "call-request-apply" },
  });
  assert.equal(applied.status, "ok");
  const appliedOut = applied.output as { applyId: string; status: string; files: string[] };
  assert.equal(appliedOut.status, "applied");
  assert.deepEqual(appliedOut.files, ["old.txt", "src/new.txt"]);
  assert.equal(read(f.workspace, "src/new.txt"), "new file\n");
  assert.equal(fs.existsSync(path.join(f.workspace, "old.txt")), false);
  assert.equal(approvalStatus(f, approval.approvalId), "consumed");

  const again = await executeToolCall(f.db, apply, {
    id: "call-apply-again",
    toolId: "workspace.apply",
    arguments: { approvalId: approval.approvalId, approvalCallId: "call-request-apply" },
  });
  assert.equal(again.status, "error");
  assert.equal(again.error?.code, "STAGING_NOT_OPEN");

  const rolledBack = await executeToolCall(f.db, apply, {
    id: "call-rollback",
    toolId: "workspace.rollback",
    arguments: { applyId: appliedOut.applyId },
  });
  assert.equal(rolledBack.status, "ok", JSON.stringify(rolledBack.error));
  assert.equal((rolledBack.output as { status: string }).status, "rolled_back");
  assert.equal(read(f.workspace, "src/app.txt"), "original\n");
  assert.equal(read(f.workspace, "old.txt"), "to delete\n");
  assert.equal(fs.existsSync(path.join(f.workspace, "src/new.txt")), false);

  // После отката можно подготовить новое применение с новым tool-call id.
  await executeToolCall(f.db, staging, {
    id: "call-write-2",
    toolId: "workspace.write",
    arguments: { path: "src/new.txt", content: "second\n" },
  });
  const requestedAgain = await executeToolCall(f.db, staging, {
    id: "call-request-2",
    toolId: "workspace.request_apply",
    arguments: {},
  });
  assert.equal(requestedAgain.status, "needs_approval");
  assert.ok(requestedAgain.approval);
  allow(f, requestedAgain.approval);
  const appliedAgain = await executeToolCall(f.db, apply, {
    id: "call-apply-2",
    toolId: "workspace.apply",
    arguments: {
      approvalId: requestedAgain.approval.approvalId,
      approvalCallId: "call-request-2",
    },
  });
  assert.equal(appliedAgain.status, "ok");
  assert.equal(read(f.workspace, "src/new.txt"), "second\n");
});

test("TOOLS: approval на один diff нельзя использовать для изменённого staging", async (t) => {
  const f = setup();
  t.after(f.cleanup);
  const staging = f.grant("staging");
  const apply = f.grant("apply");
  const content = (callId: string, pathName: string, value: string) => ({
    id: callId,
    toolId: "workspace.write",
    arguments: { path: pathName, content: value },
  });

  const firstWrite = await executeToolCall(f.db, staging, content("call-write-v1", "src/app.txt", "v1\n"));
  assert.equal(firstWrite.status, "ok");
  const requested = await executeToolCall(f.db, staging, {
    id: "call-request-v1",
    toolId: "workspace.request_apply",
    arguments: {},
  });
  assert.equal(requested.status, "needs_approval", JSON.stringify(requested.error));
  const approval = requested.approval;
  assert.ok(approval);
  allow(f, approval);

  const secondWrite = await executeToolCall(f.db, staging, content("call-write-v2", "src/app.txt", "v2\n"));
  assert.equal(secondWrite.status, "ok");
  const mismatch = await executeToolCall(f.db, apply, {
    id: "call-apply-v1",
    toolId: "workspace.apply",
    arguments: { approvalId: approval.approvalId, approvalCallId: "call-request-v1" },
  });
  assert.equal(mismatch.status, "error");
  assert.equal(mismatch.error?.code, "APPROVAL_BINDING_MISMATCH");
  assert.equal(read(f.workspace, "src/app.txt"), "original\n");
  assert.equal(approvalStatus(f, approval.approvalId), "approved");

  const fresh = await executeToolCall(f.db, staging, {
    id: "call-request-v2",
    toolId: "workspace.request_apply",
    arguments: {},
  });
  assert.equal(fresh.status, "needs_approval");
  assert.ok(fresh.approval);
  allow(f, fresh.approval);
  const applied = await executeToolCall(f.db, apply, {
    id: "call-apply-v2",
    toolId: "workspace.apply",
    arguments: { approvalId: fresh.approval.approvalId, approvalCallId: "call-request-v2" },
  });
  assert.equal(applied.status, "ok");
  assert.equal(read(f.workspace, "src/app.txt"), "v2\n");
});

test("TOOLS: approval чужой сессии и неверный approvalCallId не применяются", async (t) => {
  const f = setup();
  t.after(f.cleanup);
  const staging = f.grant("staging");
  const apply = f.grant("apply");
  const foreignDbJob = createJob(f.db, {
    kind: "system",
    input: { action: "tool-registry-other" },
    idempotencyKey: `tools-test-other-${crypto.randomUUID()}`,
  });
  const foreignApply = f.grant("apply", {
    sessionId: f.otherSessionId,
    runId: foreignDbJob.job.id,
  });

  await executeToolCall(f.db, staging, {
    id: "call-write",
    toolId: "workspace.write",
    arguments: { path: "src/app.txt", content: "approved change\n" },
  });
  const requested = await executeToolCall(f.db, staging, {
    id: "call-request",
    toolId: "workspace.request_apply",
    arguments: {},
  });
  assert.ok(requested.approval);
  allow(f, requested.approval);

  const foreign = await executeToolCall(f.db, foreignApply, {
    id: "call-foreign",
    toolId: "workspace.apply",
    arguments: { approvalId: requested.approval.approvalId, approvalCallId: "call-request" },
  });
  assert.equal(foreign.status, "error");
  assert.equal(foreign.error?.code, "APPROVAL_SESSION_MISMATCH");
  assert.equal(read(f.workspace, "src/app.txt"), "original\n");

  const wrongCall = await executeToolCall(f.db, apply, {
    id: "call-wrong",
    toolId: "workspace.apply",
    arguments: { approvalId: requested.approval.approvalId, approvalCallId: "call-other" },
  });
  assert.equal(wrongCall.status, "error");
  assert.equal(wrongCall.error?.code, "APPROVAL_BINDING_MISMATCH");
  assert.equal(read(f.workspace, "src/app.txt"), "original\n");
  assert.equal(approvalStatus(f, requested.approval.approvalId), "approved");

  const applied = await executeToolCall(f.db, apply, {
    id: "call-apply",
    toolId: "workspace.apply",
    arguments: { approvalId: requested.approval.approvalId, approvalCallId: "call-request" },
  });
  assert.equal(applied.status, "ok");
  assert.equal(read(f.workspace, "src/app.txt"), "approved change\n");
});

test("TOOLS: sandbox.execute требует approval, привязывает команду и запускает только переданный runner", async (t) => {
  const f = setup();
  t.after(f.cleanup);
  const sandbox = f.grant("sandbox");
  const captured: SandboxRequest[] = [];
  const runner = fakeRunner(captured);
  const command = {
    executable: "/usr/bin/python3",
    args: ["-c", "print('sandbox-ok')"],
    cwd: "src",
    timeoutMs: 2500,
  };

  const requested = await executeToolCall(
    f.db,
    sandbox,
    { id: "sbx-request", toolId: "sandbox.request_run", arguments: command },
    { runner },
  );
  assert.equal(requested.status, "needs_approval");
  const approval = requested.approval;
  assert.ok(approval);
  assert.equal(approval.action, "command.run");
  assert.equal(approval.status, "pending");

  const early = await executeToolCall(
    f.db,
    sandbox,
    {
      id: "sbx-execute-early",
      toolId: "sandbox.execute",
      arguments: { ...command, approvalId: approval.approvalId, approvalCallId: "sbx-request" },
    },
    { runner },
  );
  assert.equal(early.error?.code, "APPROVAL_NOT_APPROVED");
  assert.equal(captured.length, 0);

  allow(f, approval);
  const changed = await executeToolCall(
    f.db,
    sandbox,
    {
      id: "sbx-execute-changed",
      toolId: "sandbox.execute",
      arguments: {
        ...command,
        args: ["-c", "print('changed')"],
        approvalId: approval.approvalId,
        approvalCallId: "sbx-request",
      },
    },
    { runner },
  );
  assert.equal(changed.error?.code, "APPROVAL_BINDING_MISMATCH");
  assert.equal(captured.length, 0);
  assert.equal(approvalStatus(f, approval.approvalId), "approved");

  const executed = await executeToolCall(
    f.db,
    sandbox,
    {
      id: "sbx-execute",
      toolId: "sandbox.execute",
      arguments: { ...command, approvalId: approval.approvalId, approvalCallId: "sbx-request" },
    },
    { runner },
  );
  assert.equal(executed.status, "ok");
  const executedOut = executed.output as { stagingId: string; result: SandboxResult };
  assert.equal(executedOut.stagingId, f.stagingId);
  assert.equal(executedOut.result.stdout, "sandbox-ok\n");
  assert.equal(captured.length, 1);
  assert.equal(captured[0].workspaceDir, path.join(f.dataDir, "staging", f.stagingId, "tree"));
  assert.equal(captured[0].command.executable, "/usr/bin/python3");
  assert.deepEqual(captured[0].command.args, command.args);
  assert.equal(captured[0].cwd, "src");
  assert.equal(captured[0].timeoutMs, 2500);
  assert.equal(approvalStatus(f, approval.approvalId), "consumed");

  const replay = await executeToolCall(
    f.db,
    sandbox,
    {
      id: "sbx-replay",
      toolId: "sandbox.execute",
      arguments: { ...command, approvalId: approval.approvalId, approvalCallId: "sbx-request" },
    },
    { runner },
  );
  assert.equal(replay.error?.code, "APPROVAL_ALREADY_CONSUMED");
  assert.equal(captured.length, 1);
});

test("TOOLS: без настроенного backend sandbox.execute не подменяется host shell и не тратит approval", async (t) => {
  const f = setup();
  t.after(f.cleanup);
  const previous = process.env.AI_RUNNER_BACKEND;
  delete process.env.AI_RUNNER_BACKEND;
  t.after(() => {
    if (previous === undefined) delete process.env.AI_RUNNER_BACKEND;
    else process.env.AI_RUNNER_BACKEND = previous;
  });
  const sandbox = f.grant("sandbox");
  const command = { executable: "/bin/bash", args: ["-c", "echo hi"] };
  const requested = await executeToolCall(f.db, sandbox, {
    id: "sbx-unavailable-request",
    toolId: "sandbox.request_run",
    arguments: command,
  });
  assert.equal(requested.status, "needs_approval");
  assert.ok(requested.approval);
  allow(f, requested.approval);

  const executed = await executeToolCall(f.db, sandbox, {
    id: "sbx-unavailable-execute",
    toolId: "sandbox.execute",
    arguments: {
      ...command,
      approvalId: requested.approval.approvalId,
      approvalCallId: "sbx-unavailable-request",
    },
  });
  assert.equal(executed.status, "error");
  assert.equal(executed.error?.code, "RUNNER_BACKEND_UNAVAILABLE");
  assert.equal(approvalStatus(f, requested.approval.approvalId), "approved");
});

test("TOOLS: discard закрывает staging для всех инструментов, а аудит не содержит содержимого файлов", async (t) => {
  const f = setup();
  t.after(f.cleanup);
  const staging = f.grant("staging");
  const secret = "TOP_SECRET_CONTENT_9f2b";
  await executeToolCall(f.db, staging, {
    id: "call-secret-write",
    toolId: "workspace.write",
    arguments: { path: "secret.txt", content: secret },
  });
  const requested = await executeToolCall(f.db, staging, {
    id: "call-secret-request",
    toolId: "workspace.request_apply",
    arguments: {},
  });
  assert.equal(requested.status, "needs_approval");
  assert.ok(requested.approval);
  const beforeDiscard = await executeToolCall(f.db, f.grant("staging"), {
    id: "call-discard",
    toolId: "workspace.discard",
    arguments: {},
  });
  assert.equal(beforeDiscard.status, "ok");
  assert.equal((beforeDiscard.output as { status: string }).status, "discarded");
  assert.equal(fs.existsSync(path.join(f.dataDir, "staging", f.stagingId)), false);

  const afterDiscard = await executeToolCall(f.db, staging, {
    id: "call-after-discard",
    toolId: "workspace.write",
    arguments: { path: "late.txt", content: "late" },
  });
  assert.equal(afterDiscard.error?.code, "STAGING_NOT_OPEN");
  const listAfter = await executeToolCall(f.db, f.grant("readonly"), {
    id: "call-list-after-discard",
    toolId: "workspace.list",
    arguments: {},
  });
  assert.equal(listAfter.error?.code, "STAGING_NOT_OPEN");
  const sandboxAfter = await executeToolCall(f.db, f.grant("sandbox"), {
    id: "call-sbx-after-discard",
    toolId: "sandbox.execute",
    arguments: {
      executable: "/bin/bash",
      args: ["-c", "echo hi"],
      approvalId: requested.approval.approvalId,
      approvalCallId: "call-secret-request",
    },
  });
  assert.equal(sandboxAfter.error?.code, "STAGING_NOT_OPEN");
  assert.equal(approvalStatus(f, requested.approval.approvalId), "pending");

  const audit = f.db.prepare("SELECT action, details_json FROM audit_log").all() as Array<{
    action: string;
    details_json: string | null;
  }>;
  assert.equal(audit.some((row) => (row.details_json ?? "").includes(secret)), false);
  const toolCalls = audit.filter((row) => row.action === "tool.call");
  assert.ok(toolCalls.length >= 5);
  assert.ok(toolCalls.some((row) => row.details_json?.includes("call-secret-write")));
  assert.ok(toolCalls.some((row) => row.details_json?.includes("STAGING_NOT_OPEN")));
});
