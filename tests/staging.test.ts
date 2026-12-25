import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { AppDatabase } from "../lib/app-db";
import { openAppDatabase } from "../lib/app-db";
import { createOwner, createSession } from "../lib/auth";
import { createJob } from "../lib/jobs/queue";
import { resolveApproval, ApprovalError } from "../lib/approvals";
import {
  applyStagingWithApproval,
  computeStagingDiff,
  createStagingSession,
  deleteStagingFile,
  discardStagingSession,
  getStagingSession,
  getWorkspaceApply,
  listWorkspaceApplies,
  readStagingFile,
  requestStagingApplyApproval,
  rollbackWorkspaceApply,
  StagingError,
  writeStagingFile,
} from "../lib/workspace/staging";

type Fixture = {
  temp: string;
  dataDir: string;
  workspace: string;
  db: AppDatabase;
  sessionId: string;
  otherSessionId: string;
  runId: string;
  cleanup: () => void;
};

function write(root: string, rel: string, content: string | Buffer): void {
  const target = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function read(root: string, rel: string): string {
  return fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
}

function setup(): Fixture {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-staging-test-"));
  const dataDir = path.join(temp, "data");
  const workspace = path.join(temp, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const db = openAppDatabase(dataDir);
  const owner = createOwner(db, { name: "Владелец", password: "Staging-Test-Password-2026!" });
  const first = createSession(db, owner);
  const second = createSession(db, owner);
  const { job } = createJob(db, {
    kind: "system",
    input: { action: "staging-test" },
    idempotencyKey: `staging-test-${crypto.randomUUID()}`,
  });
  return {
    temp,
    dataDir,
    workspace,
    db,
    sessionId: first.session.sessionId,
    otherSessionId: second.session.sessionId,
    runId: job.id,
    cleanup: () => {
      try {
        db.close();
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    },
  };
}

function approveAll(
  f: Fixture,
  approvalId: string,
  sessionId = f.sessionId,
): void {
  const row = f.db.prepare("SELECT * FROM approvals WHERE id = ?").get(approvalId) as {
    version: number;
    binding_hash: string;
  };
  resolveApproval(f.db, {
    approvalId,
    sessionId,
    decision: "allow",
    expectedVersion: row.version,
    expectedBindingHash: row.binding_hash,
  });
}

function assertStagingCode(code: string, fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => error instanceof StagingError && error.code === code);
}

function assertApprovalCode(code: string, fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => error instanceof ApprovalError && error.code === code);
}

test("STAGE-3A: снимок исключает секреты/служебные каталоги, а staging-правки не меняют рабочую область", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "README.md", "original\n");
  write(f.workspace, "src/app.txt", "hello\n");
  write(f.workspace, ".hidden", "kept\n");
  write(f.workspace, ".env", "SECRET=1\n");
  write(f.workspace, ".env.local", "SECRET=2\n");
  write(f.workspace, "node_modules/pkg/index.js", "no\n");
  write(f.workspace, ".git/config", "no\n");
  write(f.workspace, "server.key", "no\n");
  write(f.workspace, "data.sqlite", "no\n");

  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  assert.equal(session.status, "open");
  assert.deepEqual(
    session.baseline.map((entry) => entry.path),
    [".hidden", "README.md", "src/app.txt"],
  );
  assert.equal(readStagingFile(f.db, { stagingId: session.id, path: "src/app.txt" })?.toString("utf8"), "hello\n");

  writeStagingFile(f.db, { stagingId: session.id, path: "src/new.txt", content: "добавлено\n" });
  assert.equal(deleteStagingFile(f.db, { stagingId: session.id, path: "README.md" }).deleted, true);
  assert.equal(deleteStagingFile(f.db, { stagingId: session.id, path: "missing.txt" }).deleted, false);
  assert.equal(read(f.workspace, "README.md"), "original\n");
  assert.equal(fs.existsSync(path.join(f.workspace, "src", "new.txt")), false);

  const diff = computeStagingDiff(f.db, session.id);
  assert.deepEqual(
    diff.entries.map((entry) => [entry.path, entry.change]),
    [
      ["README.md", "deleted"],
      ["src/new.txt", "added"],
    ],
  );
  assert.match(diff.diffHash, /^sha256:[a-f0-9]{64}$/);

  const discarded = discardStagingSession(f.db, session.id);
  assert.equal(discarded.status, "discarded");
  assert.equal(fs.existsSync(path.join(f.dataDir, "staging", session.id)), false);
  assertStagingCode("STAGING_NOT_OPEN", () =>
    writeStagingFile(f.db, { stagingId: session.id, path: "late.txt", content: "x" }),
  );
});

test("STAGE-3A: пути с выходом из дерева, ADS, зарезервированные имена и секреты отклоняются", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "keep.txt", "keep\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  const invalid = [
    "../escape.txt",
    "/absolute.txt",
    "a\\b.txt",
    "a//b.txt",
    "./a.txt",
    "a/../b.txt",
    "CON",
    "aux.txt",
    "file:stream",
    "trailing.",
    "trailing ",
    "a/b/c",
  ];
  for (const bad of invalid) {
    const expected = bad === "a/b/c" ? null : "STAGING_PATH_INVALID";
    if (expected) assertStagingCode(expected, () => writeStagingFile(f.db, { stagingId: session.id, path: bad, content: "x" }));
  }
  for (const excluded of [".env", ".env.local", ".git/config", "node_modules/x.js", "server.pem", "db.sqlite"]) {
    assertStagingCode("STAGING_PATH_EXCLUDED", () =>
      writeStagingFile(f.db, { stagingId: session.id, path: excluded, content: "x" }),
    );
  }
  const deep = writeStagingFile(f.db, {
    stagingId: session.id,
    path: "nested/dir/file.txt",
    content: "вложенный\n",
  });
  assert.equal(deep.path, "nested/dir/file.txt");
  assert.equal(readStagingFile(f.db, { stagingId: session.id, path: "nested/dir/file.txt" })?.toString("utf8"), "вложенный\n");
  assert.equal(fs.existsSync(path.join(f.workspace, "nested")), false);
});

test("STAGE-3A: ссылка или junction в рабочей области запрещает снимок", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "real/file.txt", "x\n");
  const link = path.join(f.workspace, "linked");
  try {
    fs.symlinkSync(path.join(f.workspace, "real"), link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP") {
      t.skip("Создание ссылки недоступно в этом окружении.");
      return;
    }
    throw error;
  }
  assertStagingCode("STAGING_UNSAFE_ENTRY", () => createStagingSession(f.db, { workspaceRoot: f.workspace }));
  const stagingRoot = path.join(f.dataDir, "staging");
  assert.equal(!fs.existsSync(stagingRoot) || fs.readdirSync(stagingRoot).length === 0, true);
});

test("STAGE-3A: pending/deny не позволяют применить изменения; allow + consume применяет ровно один раз", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "README.md", "original\n");
  write(f.workspace, "modify.txt", "old\n");
  write(f.workspace, "delete-me.txt", "bye\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  writeStagingFile(f.db, { stagingId: session.id, path: "modify.txt", content: "new\n" });
  writeStagingFile(f.db, { stagingId: session.id, path: "added/inner.txt", content: "added\n" });
  deleteStagingFile(f.db, { stagingId: session.id, path: "delete-me.txt" });

  const pending = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  assert.equal(pending.status, "pending");
  assert.equal(pending.action, "file.apply_patch");
  assert.deepEqual(pending.affected, ["added/inner.txt", "delete-me.txt", "modify.txt"]);
  assertApprovalCode("APPROVAL_NOT_APPROVED", () =>
    applyStagingWithApproval(f.db, {
      stagingId: session.id,
      approvalId: pending.id,
      sessionId: f.sessionId,
      runId: f.runId,
    }),
  );
  assert.equal(read(f.workspace, "modify.txt"), "old\n");
  assert.equal(fs.existsSync(path.join(f.workspace, "added")), false);

  const deniedApproval = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
    toolCallId: "deny-call",
  });
  resolveApproval(f.db, {
    approvalId: deniedApproval.id,
    sessionId: f.sessionId,
    decision: "deny",
    expectedVersion: deniedApproval.version,
    expectedBindingHash: deniedApproval.bindingHash,
  });
  assertApprovalCode("APPROVAL_DENIED", () =>
    applyStagingWithApproval(f.db, {
      stagingId: session.id,
      approvalId: deniedApproval.id,
      sessionId: f.sessionId,
      runId: f.runId,
      toolCallId: "deny-call",
    }),
  );
  assert.equal(read(f.workspace, "modify.txt"), "old\n");

  approveAll(f, pending.id);
  const apply = applyStagingWithApproval(f.db, {
    stagingId: session.id,
    approvalId: pending.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  assert.equal(apply.status, "applied");
  assert.equal(read(f.workspace, "modify.txt"), "new\n");
  assert.equal(read(f.workspace, "added/inner.txt"), "added\n");
  assert.equal(read(f.workspace, "README.md"), "original\n");
  assert.equal(fs.existsSync(path.join(f.workspace, "delete-me.txt")), false);
  assert.equal(getStagingSession(f.db, session.id)?.status, "applied");
  const approvalAfter = f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(pending.id) as { status: string };
  assert.equal(approvalAfter.status, "consumed");
  assert.equal(getWorkspaceApply(f.db, apply.id)?.status, "applied");
  assertStagingCode("STAGING_NOT_OPEN", () =>
    applyStagingWithApproval(f.db, {
      stagingId: session.id,
      approvalId: pending.id,
      sessionId: f.sessionId,
      runId: f.runId,
    }),
  );
});

test("STAGE-3A: изменение staging или рабочей области после allow ломает привязку и не применяется", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "file.txt", "base\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  writeStagingFile(f.db, { stagingId: session.id, path: "file.txt", content: "v1\n" });
  const approval = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  approveAll(f, approval.id);

  writeStagingFile(f.db, { stagingId: session.id, path: "file.txt", content: "v2\n" });
  assertApprovalCode("APPROVAL_BINDING_MISMATCH", () =>
    applyStagingWithApproval(f.db, {
      stagingId: session.id,
      approvalId: approval.id,
      sessionId: f.sessionId,
      runId: f.runId,
    }),
  );
  assert.equal(read(f.workspace, "file.txt"), "base\n");
  const stillApproved = f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approval.id) as { status: string };
  assert.equal(stillApproved.status, "approved");

  const fresh = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  approveAll(f, fresh.id);
  applyStagingWithApproval(f.db, {
    stagingId: session.id,
    approvalId: fresh.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  assert.equal(read(f.workspace, "file.txt"), "v2\n");
});

test("STAGE-3A: конфликт с внешним изменением рабочей области не расходует approval", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "file.txt", "base\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  writeStagingFile(f.db, { stagingId: session.id, path: "file.txt", content: "staged\n" });
  const approval = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  approveAll(f, approval.id);
  write(f.workspace, "file.txt", "external\n");

  assertStagingCode("WORKSPACE_CONFLICT", () =>
    applyStagingWithApproval(f.db, {
      stagingId: session.id,
      approvalId: approval.id,
      sessionId: f.sessionId,
      runId: f.runId,
    }),
  );
  assert.equal(read(f.workspace, "file.txt"), "external\n");
  const status = f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approval.id) as { status: string };
  assert.equal(status.status, "approved");

  write(f.workspace, "file.txt", "base\n");
  applyStagingWithApproval(f.db, {
    stagingId: session.id,
    approvalId: approval.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  assert.equal(read(f.workspace, "file.txt"), "staged\n");
});

test("STAGE-3A: откат восстанавливает файлы и удаляет созданные, проверяет сессию и конфликт", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "keep.txt", "base\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  writeStagingFile(f.db, { stagingId: session.id, path: "keep.txt", content: "changed\n" });
  writeStagingFile(f.db, { stagingId: session.id, path: "new/deep/file.txt", content: "created\n" });

  assertStagingCode("STAGING_NO_CHANGES", () =>
    requestStagingApplyApproval(f.db, {
      stagingId: createStagingSession(f.db, { workspaceRoot: f.workspace }).id,
      sessionId: f.sessionId,
      runId: f.runId,
    }),
  );
  const approval = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  approveAll(f, approval.id);
  const applied = applyStagingWithApproval(f.db, {
    stagingId: session.id,
    approvalId: approval.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  assert.equal(read(f.workspace, "keep.txt"), "changed\n");
  assert.equal(read(f.workspace, "new/deep/file.txt"), "created\n");

  assertStagingCode("STAGING_SESSION_MISMATCH", () =>
    rollbackWorkspaceApply(f.db, { applyId: applied.id, sessionId: f.otherSessionId }),
  );
  assert.equal(read(f.workspace, "keep.txt"), "changed\n");

  const rolledBack = rollbackWorkspaceApply(f.db, { applyId: applied.id, sessionId: f.sessionId });
  assert.equal(rolledBack.status, "rolled_back");
  assert.equal(read(f.workspace, "keep.txt"), "base\n");
  assert.equal(fs.existsSync(path.join(f.workspace, "new")), false);
  assert.equal(getStagingSession(f.db, session.id)?.status, "open");
  assert.equal(getStagingSession(f.db, session.id)?.appliedAt, null);
  const again = rollbackWorkspaceApply(f.db, { applyId: applied.id, sessionId: f.sessionId });
  assert.equal(again.status, "rolled_back");
  assertStagingCode("STAGING_SESSION_MISMATCH", () =>
    rollbackWorkspaceApply(f.db, { applyId: applied.id, sessionId: f.otherSessionId }),
  );
  const history = listWorkspaceApplies(f.db, session.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].id, applied.id);
  assert.equal(history[0].status, "rolled_back");
  assert.deepEqual(listWorkspaceApplies(f.db, "missing-staging-id"), []);

  const secondApproval = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
    toolCallId: "reapply-call",
  });
  approveAll(f, secondApproval.id);
  applyStagingWithApproval(f.db, {
    stagingId: session.id,
    approvalId: secondApproval.id,
    sessionId: f.sessionId,
    runId: f.runId,
    toolCallId: "reapply-call",
  });
  assert.equal(read(f.workspace, "keep.txt"), "changed\n");

  const applyRow = f.db.prepare("SELECT id FROM workspace_applies WHERE status = 'applied'").get() as { id: string };
  assert.equal(listWorkspaceApplies(f.db, session.id)[0].status, "applied");
  write(f.workspace, "keep.txt", "manual edit\n");
  assertStagingCode("WORKSPACE_ROLLBACK_CONFLICT", () =>
    rollbackWorkspaceApply(f.db, { applyId: applyRow.id, sessionId: f.sessionId }),
  );
  assert.equal(read(f.workspace, "keep.txt"), "manual edit\n");
  assert.equal(getWorkspaceApply(f.db, applyRow.id)?.status, "applied");
});

test("STAGE-3A: чужая сессия не может одобрить/применить staging; лимиты и ошибки ввода соблюдаются", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "a.txt", "a\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  writeStagingFile(f.db, { stagingId: session.id, path: "b.txt", content: "b\n" });
  const approval = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  assertApprovalCode("APPROVAL_SESSION_MISMATCH", () => approveAll(f, approval.id, f.otherSessionId));
  assertApprovalCode("APPROVAL_SESSION_MISMATCH", () =>
    applyStagingWithApproval(f.db, {
      stagingId: session.id,
      approvalId: approval.id,
      sessionId: f.otherSessionId,
      runId: f.runId,
    }),
  );
  assert.equal(fs.existsSync(path.join(f.workspace, "b.txt")), false);

  assertStagingCode("STAGING_FILE_TOO_LARGE", () =>
    writeStagingFile(f.db, { stagingId: session.id, path: "big.txt", content: "x".repeat(512 * 1024 + 1) }),
  );
  assertStagingCode("STAGING_NO_CHANGES", () => {
    const cleanWorkspace = path.join(f.temp, "clean");
    fs.mkdirSync(cleanWorkspace);
    const clean = createStagingSession(f.db, { workspaceRoot: cleanWorkspace });
    computeStagingDiff(f.db, clean.id);
    requestStagingApplyApproval(f.db, { stagingId: clean.id, sessionId: f.sessionId, runId: f.runId });
  });
  assertStagingCode("STAGING_INPUT_INVALID", () =>
    createStagingSession(f.db, { workspaceRoot: f.dataDir }),
  );
});

test("STAGE-3A: apply ждёт блокировку записи другого соединения и не расходует approval при занятости", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "a.txt", "base\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  writeStagingFile(f.db, { stagingId: session.id, path: "a.txt", content: "changed\n" });
  const approval = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  approveAll(f, approval.id);

  const other = openAppDatabase(f.dataDir);
  try {
    other.exec("BEGIN IMMEDIATE");
    f.db.pragma("busy_timeout = 40");
    assertStagingCode("WORKSPACE_LOCK_BUSY", () =>
      applyStagingWithApproval(f.db, {
        stagingId: session.id,
        approvalId: approval.id,
        sessionId: f.sessionId,
        runId: f.runId,
      }),
    );
    assert.equal(read(f.workspace, "a.txt"), "base\n");
    assert.equal(getStagingSession(f.db, session.id)?.status, "open");
    assert.equal(
      (f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approval.id) as { status: string }).status,
      "approved",
    );
    assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM workspace_applies").get() as { n: number }).n, 0);

    other.exec("ROLLBACK");
    f.db.pragma("busy_timeout = 5000");
    const applied = applyStagingWithApproval(f.db, {
      stagingId: session.id,
      approvalId: approval.id,
      sessionId: f.sessionId,
      runId: f.runId,
    });
    assert.equal(applied.status, "applied");
    assert.equal(read(f.workspace, "a.txt"), "changed\n");
    assert.equal(
      (f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approval.id) as { status: string }).status,
      "consumed",
    );
  } finally {
    try {
      if (other.inTransaction) other.exec("ROLLBACK");
    } catch {
      // Соединение уже закрыто или транзакция завершена.
    }
    other.close();
    f.db.pragma("busy_timeout = 5000");
  }
});

test("STAGE-3A: rollback ждёт блокировку записи другого соединения и не меняет файлы при занятости", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "a.txt", "base\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  writeStagingFile(f.db, { stagingId: session.id, path: "a.txt", content: "changed\n" });
  const approval = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  approveAll(f, approval.id);
  const applied = applyStagingWithApproval(f.db, {
    stagingId: session.id,
    approvalId: approval.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });

  const other = openAppDatabase(f.dataDir);
  try {
    other.exec("BEGIN IMMEDIATE");
    f.db.pragma("busy_timeout = 40");
    assertStagingCode("WORKSPACE_LOCK_BUSY", () =>
      rollbackWorkspaceApply(f.db, { applyId: applied.id, sessionId: f.sessionId }),
    );
    assert.equal(read(f.workspace, "a.txt"), "changed\n");
    assert.equal(getWorkspaceApply(f.db, applied.id)?.status, "applied");
    assert.equal(getStagingSession(f.db, session.id)?.status, "applied");

    other.exec("ROLLBACK");
    f.db.pragma("busy_timeout = 5000");
    const rolledBack = rollbackWorkspaceApply(f.db, { applyId: applied.id, sessionId: f.sessionId });
    assert.equal(rolledBack.status, "rolled_back");
    assert.equal(read(f.workspace, "a.txt"), "base\n");
    assert.equal(getStagingSession(f.db, session.id)?.status, "open");
  } finally {
    try {
      if (other.inTransaction) other.exec("ROLLBACK");
    } catch {
      // Соединение уже закрыто или транзакция завершена.
    }
    other.close();
    f.db.pragma("busy_timeout = 5000");
  }
});

function waitForChildExit(child: ChildProcess, timeoutMs: number, stderr: () => string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Дочерний процесс apply не завершился вовремя. stderr: ${stderr()}`)), timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test("STAGE-3A: apply из другого процесса ждёт блокировку записи и применяется после её снятия", async (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "a.txt", "base\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  writeStagingFile(f.db, { stagingId: session.id, path: "a.txt", content: "changed via process\n" });
  const approval = requestStagingApplyApproval(f.db, {
    stagingId: session.id,
    sessionId: f.sessionId,
    runId: f.runId,
  });
  approveAll(f, approval.id);

  const readyFile = path.join(f.temp, "apply-child.ready");
  const helperPath = path.resolve("tests", "helpers", "staging-apply-child.ts");
  const other = openAppDatabase(f.dataDir);
  let child: ChildProcess | null = null;
  let stdout = "";
  let stderr = "";
  try {
    other.exec("BEGIN IMMEDIATE");
    child = spawn(
      process.execPath,
      ["--import", "tsx", helperPath, f.dataDir, readyFile, session.id, approval.id, f.sessionId, f.runId],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const exitPromise = waitForChildExit(child, 15_000, () => stderr);

    const readyDeadline = Date.now() + 10_000;
    while (!fs.existsSync(readyFile)) {
      if (child.exitCode !== null) {
        throw new Error(`Дочерний процесс завершился до вызова apply: code=${child.exitCode}, stderr=${stderr}`);
      }
      if (Date.now() > readyDeadline) throw new Error(`Дочерний процесс не дошёл до apply. stderr: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(child.exitCode, null, `apply не должен завершиться под чужой блокировкой. stderr: ${stderr}`);
    assert.equal(read(f.workspace, "a.txt"), "base\n");
    assert.equal(
      (f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approval.id) as { status: string }).status,
      "approved",
    );
    assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM workspace_applies").get() as { n: number }).n, 0);

    other.exec("ROLLBACK");
    const exitCode = await exitPromise;
    assert.equal(exitCode, 0, `Дочерний процесс apply завершился с ошибкой. stderr: ${stderr}`);
    assert.match(stdout, /"status":"applied"/);
    assert.equal(read(f.workspace, "a.txt"), "changed via process\n");
    assert.equal(
      (f.db.prepare("SELECT status FROM approvals WHERE id = ?").get(approval.id) as { status: string }).status,
      "consumed",
    );
  } finally {
    try {
      if (other.inTransaction) other.exec("ROLLBACK");
    } catch {
      // Соединение уже закрыто или транзакция завершена.
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
    other.close();
  }
});

test("STAGE-3A: запись, удаление и discard staging используют ту же блокировку, что apply/rollback", (t) => {
  const f = setup();
  t.after(f.cleanup);
  write(f.workspace, "a.txt", "base\n");
  const session = createStagingSession(f.db, { workspaceRoot: f.workspace });
  writeStagingFile(f.db, { stagingId: session.id, path: "a.txt", content: "changed\n" });

  const other = openAppDatabase(f.dataDir);
  try {
    other.exec("BEGIN IMMEDIATE");
    f.db.pragma("busy_timeout = 40");
    assertStagingCode("WORKSPACE_LOCK_BUSY", () =>
      writeStagingFile(f.db, { stagingId: session.id, path: "a.txt", content: "second\n" }),
    );
    assertStagingCode("WORKSPACE_LOCK_BUSY", () =>
      deleteStagingFile(f.db, { stagingId: session.id, path: "a.txt" }),
    );
    assertStagingCode("WORKSPACE_LOCK_BUSY", () => discardStagingSession(f.db, session.id));
    assert.equal(getStagingSession(f.db, session.id)?.status, "open");
    assert.equal(readStagingFile(f.db, { stagingId: session.id, path: "a.txt" })?.toString("utf8"), "changed\n");

    other.exec("ROLLBACK");
    f.db.pragma("busy_timeout = 5000");
    writeStagingFile(f.db, { stagingId: session.id, path: "a.txt", content: "second\n" });
    assert.equal(readStagingFile(f.db, { stagingId: session.id, path: "a.txt" })?.toString("utf8"), "second\n");
    assert.deepEqual(deleteStagingFile(f.db, { stagingId: session.id, path: "a.txt" }), {
      path: "a.txt",
      deleted: true,
    });
    assert.equal(readStagingFile(f.db, { stagingId: session.id, path: "a.txt" }), null);
    assert.equal(discardStagingSession(f.db, session.id).status, "discarded");
  } finally {
    try {
      if (other.inTransaction) other.exec("ROLLBACK");
    } catch {
      // Соединение уже закрыто или транзакция завершена.
    }
    other.close();
    f.db.pragma("busy_timeout = 5000");
  }
});
