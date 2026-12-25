import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ApprovalError,
  approvalBindingHash,
  consumeApproval,
  expireStaleApprovals,
  getApprovalForSession,
  hashApprovalArgs,
  hashApprovalPayload,
  listApprovals,
  requestApproval,
  resolveApproval,
  revokeApprovalByOwner,
  type ApprovalRequestInput,
} from "../lib/approvals";
import { openAppDatabase, type AppDatabase } from "../lib/app-db";
import {
  createOwner,
  createSession,
  revokeSessionById,
  type IssuedSession,
} from "../lib/auth";
import { createJob } from "../lib/jobs/queue";

const NOW = 1_800_000_000_000;
const EPOCH = "test-epoch-1";
const PASSWORD = "Correct-Horse-Battery-42!";

type Fixture = {
  db: AppDatabase;
  owner: ReturnType<typeof createOwner>;
  s1: IssuedSession;
  s2: IssuedSession;
  runId: string;
  base: ApprovalRequestInput;
};

function withFixture(run: (fixture: Fixture) => void): void {
  const dataDir = mkdtempSync(path.join(tmpdir(), "local-ai-approvals-"));
  const db = openAppDatabase(dataDir);
  try {
    const owner = createOwner(db, { name: "Owner", password: PASSWORD }, NOW);
    const s1 = createSession(db, owner, { now: NOW, ttlMs: 3_600_000, idleMs: 3_600_000 });
    const s2 = createSession(db, owner, { now: NOW, ttlMs: 3_600_000, idleMs: 3_600_000 });
    const job = createJob(db, {
      kind: "agent",
      input: { task: "approval-fixture" },
      idempotencyKey: `approval-${randomUUID()}`,
      now: NOW,
    }).job;
    const base: ApprovalRequestInput = {
      runId: job.id,
      sessionId: s1.session.sessionId,
      stageId: "apply",
      toolCallId: "call_1",
      toolId: "fs.apply_patch",
      toolVersion: "1.0.0",
      action: "file.apply_patch",
      args: { b: 2, a: { y: 1, x: 2 } },
      payload: "--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n",
      scope: { projectId: "proj_1", root: "src" },
      consequences: ["Изменить файл src/file.txt в рабочей копии"],
      affected: ["src/file.txt"],
      ttlMs: 60_000,
      now: NOW,
      epoch: EPOCH,
    };
    run({ db, owner, s1, s2, runId: job.id, base });
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function expectCode(code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof ApprovalError, `ожидалась ApprovalError, получено: ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

function consumeInput(base: ApprovalRequestInput, approvalId: string) {
  return {
    approvalId,
    sessionId: base.sessionId,
    runId: base.runId,
    toolCallId: base.toolCallId,
    toolId: base.toolId,
    toolVersion: base.toolVersion,
    action: base.action,
    args: base.args,
    payload: base.payload,
    scope: base.scope,
    now: NOW + 2_000,
    epoch: EPOCH,
  };
}

test("approvals: создание pending, каноническая привязка, аудит и отказ запрещённой политики", () => {
  withFixture(({ db, s1, runId, base }) => {
    const payloadSentinel = `SECRET-SENTINEL-${randomUUID()}`;
    const record = requestApproval(db, { ...base, payload: payloadSentinel });
    assert.equal(record.status, "pending");
    assert.equal(record.version, 1);
    assert.equal(record.action, "file.apply_patch");
    assert.equal(record.runId, runId);
    assert.equal(record.sessionId, s1.session.sessionId);
    assert.equal(record.argsHash, hashApprovalArgs({ a: { x: 2, y: 1 }, b: 2 }));
    assert.equal(record.payloadHash, hashApprovalPayload(payloadSentinel));
    assert.match(record.payloadHash, /^sha256:[a-f0-9]{64}$/);
    assert.equal(
      record.bindingHash,
      approvalBindingHash({
        id: record.id,
        runId: record.runId,
        sessionId: record.sessionId,
        stageId: record.stageId,
        toolCallId: record.toolCallId,
        toolId: record.toolId,
        toolVersion: record.toolVersion,
        action: record.action,
        argsHash: record.argsHash,
        payloadHash: record.payloadHash,
        scopeHash: record.scopeHash,
        consequences: record.consequences,
        affected: record.affected,
        serverEpoch: record.serverEpoch,
        expiresAt: record.expiresAt,
      }),
    );

    const row = db.prepare("SELECT * FROM approvals WHERE id = ?").get(record.id);
    assert.ok(row);
    const serialized = JSON.stringify(row);
    assert.equal(serialized.includes(payloadSentinel), false, "payload не должен храниться в approvals");
    const columns = db.prepare("PRAGMA table_info(approvals)").all() as { name: string }[];
    assert.equal(columns.some((column) => column.name === "payload"), false);

    assert.throws(
      () => requestApproval(db, { ...base, payload: payloadSentinel, args: { a: { x: 2, y: 1 }, b: 2 } }),
      expectCode("APPROVAL_ALREADY_EXISTS"),
    );
    assert.throws(
      () => requestApproval(db, { ...base, ttlMs: 500 }),
      expectCode("APPROVAL_INPUT_INVALID"),
    );
    assert.throws(
      () =>
        requestApproval(db, {
          ...base,
          toolCallId: "call_forbidden",
          action: "prod.write" as unknown as ApprovalRequestInput["action"],
        }),
      expectCode("APPROVAL_INPUT_INVALID"),
    );
    assert.throws(
      () => requestApproval(db, { ...base, toolCallId: "call_missing_run", runId: "run_missing" }),
      expectCode("APPROVAL_RUN_INACTIVE"),
    );

    const audit = db
      .prepare("SELECT action, result FROM audit_log WHERE target = ? ORDER BY id")
      .all(record.id) as { action: string; result: string }[];
    assert.deepEqual(audit, [{ action: "approval.requested", result: "success" }]);
  });
});

test("approvals: allow -> approved, ровно один consume, повторное использование запрещено", () => {
  withFixture(({ db, base }) => {
    const record = requestApproval(db, base);
    const approved = resolveApproval(db, {
      approvalId: record.id,
      sessionId: base.sessionId,
      decision: "allow",
      expectedVersion: 1,
      expectedBindingHash: record.bindingHash,
      now: NOW + 1_000,
      epoch: EPOCH,
    });
    assert.equal(approved.status, "approved");
    assert.equal(approved.version, 2);
    assert.equal(approved.resolvedAt, NOW + 1_000);
    assert.equal(approved.resolvedBy, `session:${base.sessionId}`);

    const input = consumeInput(base, record.id);
    const consumed = consumeApproval(db, input);
    assert.equal(consumed.status, "consumed");
    assert.equal(consumed.version, 3);
    assert.equal(consumed.consumedAt, NOW + 2_000);
    assert.equal(consumed.consumedBy, `session:${base.sessionId}`);

    assert.throws(() => consumeApproval(db, input), expectCode("APPROVAL_ALREADY_CONSUMED"));
    const after = getApprovalForSession(db, record.id, base.sessionId);
    assert.equal(after?.status, "consumed");
    assert.equal(after?.version, 3);

    const audit = db
      .prepare("SELECT action FROM audit_log WHERE target = ? ORDER BY id")
      .all(record.id) as { action: string }[];
    assert.deepEqual(
      audit.map((entry) => entry.action),
      ["approval.requested", "approval.allowed", "approval.consumed"],
    );
  });
});

test("approvals: pending нельзя исполнить, deny штатно закрывает запрос и не исполняется", () => {
  withFixture(({ db, base }) => {
    const record = requestApproval(db, base);
    assert.throws(
      () => consumeApproval(db, consumeInput(base, record.id)),
      expectCode("APPROVAL_NOT_APPROVED"),
    );
    const denied = resolveApproval(db, {
      approvalId: record.id,
      sessionId: base.sessionId,
      decision: "deny",
      expectedVersion: 1,
      expectedBindingHash: record.bindingHash,
      now: NOW + 1_000,
      epoch: EPOCH,
    });
    assert.equal(denied.status, "denied");
    assert.equal(denied.version, 2);
    assert.throws(
      () => consumeApproval(db, consumeInput(base, record.id)),
      expectCode("APPROVAL_DENIED"),
    );
    assert.throws(
      () =>
        resolveApproval(db, {
          approvalId: record.id,
          sessionId: base.sessionId,
          decision: "allow",
          now: NOW + 2_000,
          epoch: EPOCH,
        }),
      expectCode("APPROVAL_DENIED"),
    );
    assert.equal(getApprovalForSession(db, record.id, base.sessionId)?.status, "denied");
  });
});

test("approvals: изменение run, tool-call, аргументов, payload или scope ломает привязку", () => {
  withFixture(({ db, base }) => {
    const record = requestApproval(db, base);
    resolveApproval(db, {
      approvalId: record.id,
      sessionId: base.sessionId,
      decision: "allow",
      now: NOW + 1_000,
      epoch: EPOCH,
    });
    const exact = consumeInput(base, record.id);
    const variants: typeof exact[] = [
      { ...exact, runId: "run_other" },
      { ...exact, toolCallId: "call_other" },
      { ...exact, toolId: "shell.exec" },
      { ...exact, toolVersion: "1.0.1" },
      { ...exact, action: "command.run" },
      { ...exact, args: { a: { x: 2, y: 1 }, b: 3 } },
      { ...exact, payload: `${String(base.payload)}\n// изменено` },
      { ...exact, scope: { projectId: "proj_2", root: "src" } },
    ];
    for (const variant of variants) {
      assert.throws(() => consumeApproval(db, variant), expectCode("APPROVAL_BINDING_MISMATCH"));
      const current = getApprovalForSession(db, record.id, base.sessionId);
      assert.equal(current?.status, "approved");
      assert.equal(current?.version, 2);
    }
    const consumed = consumeApproval(db, exact);
    assert.equal(consumed.status, "consumed");
    assert.equal(consumed.version, 3);
  });
});

test("approvals: истечение срока блокирует allow и consume, статус expired", () => {
  withFixture(({ db, base }) => {
    const first = requestApproval(db, { ...base, ttlMs: 5_000 });
    assert.throws(
      () =>
        resolveApproval(db, {
          approvalId: first.id,
          sessionId: base.sessionId,
          decision: "allow",
          now: NOW + 5_000,
          epoch: EPOCH,
        }),
      expectCode("APPROVAL_EXPIRED"),
    );
    assert.equal(getApprovalForSession(db, first.id, base.sessionId)?.status, "expired");

    const second = requestApproval(db, { ...base, toolCallId: "call_2", ttlMs: 10_000 });
    resolveApproval(db, {
      approvalId: second.id,
      sessionId: base.sessionId,
      decision: "allow",
      now: NOW + 1_000,
      epoch: EPOCH,
    });
    assert.throws(
      () => consumeApproval(db, { ...consumeInput(base, second.id), now: NOW + 10_000 }),
      expectCode("APPROVAL_EXPIRED"),
    );
    assert.equal(getApprovalForSession(db, second.id, base.sessionId)?.status, "expired");
  });
});

test("approvals: новая эпоха сервера или перезапуск отзывает pending и approved", () => {
  withFixture(({ db, base }) => {
    const pending = requestApproval(db, base);
    assert.throws(
      () =>
        resolveApproval(db, {
          approvalId: pending.id,
          sessionId: base.sessionId,
          decision: "allow",
          now: NOW + 1_000,
          epoch: "test-epoch-2",
        }),
      expectCode("APPROVAL_EPOCH_MISMATCH"),
    );
    assert.equal(getApprovalForSession(db, pending.id, base.sessionId)?.status, "revoked");

    const approved = requestApproval(db, { ...base, toolCallId: "call_2" });
    resolveApproval(db, {
      approvalId: approved.id,
      sessionId: base.sessionId,
      decision: "allow",
      now: NOW + 1_000,
      epoch: EPOCH,
    });
    assert.throws(
      () =>
        consumeApproval(db, {
          ...consumeInput(base, approved.id),
          toolCallId: "call_2",
          now: NOW + 2_000,
          epoch: "test-epoch-2",
        }),
      expectCode("APPROVAL_EPOCH_MISMATCH"),
    );
    assert.equal(getApprovalForSession(db, approved.id, base.sessionId)?.status, "revoked");
  });
});

test("approvals: чужая сессия не видит и не решает, отзыв сессии отзывает согласие", () => {
  withFixture(({ db, owner, s1, s2, base }) => {
    const record = requestApproval(db, base);
    assert.equal(getApprovalForSession(db, record.id, s2.session.sessionId), null);
    assert.deepEqual(
      listApprovals(db, { sessionId: s2.session.sessionId }),
      [],
    );
    assert.equal(listApprovals(db, { sessionId: s1.session.sessionId }).length, 1);
    assert.throws(
      () =>
        resolveApproval(db, {
          approvalId: record.id,
          sessionId: s2.session.sessionId,
          decision: "allow",
          now: NOW + 1_000,
          epoch: EPOCH,
        }),
      expectCode("APPROVAL_SESSION_MISMATCH"),
    );
    assert.equal(getApprovalForSession(db, record.id, s1.session.sessionId)?.status, "pending");

    revokeSessionById(db, s1.session.sessionId, NOW + 1_000);
    assert.throws(
      () =>
        resolveApproval(db, {
          approvalId: record.id,
          sessionId: s1.session.sessionId,
          decision: "allow",
          now: NOW + 2_000,
          epoch: EPOCH,
        }),
      expectCode("APPROVAL_SESSION_REVOKED"),
    );
    assert.equal(getApprovalForSession(db, record.id, s1.session.sessionId)?.status, "revoked");

    const s3 = createSession(db, { id: owner.id, name: owner.name }, {
      now: NOW + 2_000,
      ttlMs: 3_600_000,
      idleMs: 3_600_000,
    });
    const fresh = { ...base, sessionId: s3.session.sessionId };
    const second = requestApproval(db, { ...fresh, toolCallId: "call_2" });
    resolveApproval(db, {
      approvalId: second.id,
      sessionId: fresh.sessionId,
      decision: "allow",
      now: NOW + 2_500,
      epoch: EPOCH,
    });
    revokeSessionById(db, s3.session.sessionId, NOW + 3_000);
    assert.throws(
      () =>
        consumeApproval(db, {
          ...consumeInput(fresh, second.id),
          now: NOW + 3_500,
        }),
      expectCode("APPROVAL_SESSION_REVOKED"),
    );
    assert.equal(getApprovalForSession(db, second.id, fresh.sessionId)?.status, "revoked");
  });
});

test("approvals: подмена строки БД обнаруживается, невалидное согласование отзывается", () => {
  withFixture(({ db, base }) => {
    const first = requestApproval(db, base);
    db.prepare("UPDATE approvals SET args_json = ? WHERE id = ?").run(
      JSON.stringify({ a: { x: 2, y: 1 }, b: 999 }),
      first.id,
    );
    assert.throws(
      () => getApprovalForSession(db, first.id, base.sessionId),
      expectCode("APPROVAL_INTEGRITY_FAILED"),
    );

    const second = requestApproval(db, { ...base, toolCallId: "call_2" });
    resolveApproval(db, {
      approvalId: second.id,
      sessionId: base.sessionId,
      decision: "allow",
      now: NOW + 1_000,
      epoch: EPOCH,
    });
    db.prepare("UPDATE approvals SET payload_hash = ? WHERE id = ?").run(
      `sha256:${"0".repeat(64)}`,
      second.id,
    );
    assert.throws(
      () => consumeApproval(db, { ...consumeInput(base, second.id), toolCallId: "call_2" }),
      expectCode("APPROVAL_INTEGRITY_FAILED"),
    );
    const row = db.prepare("SELECT status FROM approvals WHERE id = ?").get(second.id) as {
      status: string;
    };
    assert.equal(row.status, "revoked");
  });
});

test("approvals: expireStaleApprovals закрывает только просроченные и возвращает count", () => {
  withFixture(({ db, base }) => {
    const short = requestApproval(db, { ...base, ttlMs: 5_000 });
    const long = requestApproval(db, { ...base, toolCallId: "call_2", ttlMs: 60_000 });
    assert.equal(expireStaleApprovals(db, NOW + 5_000), 1);
    assert.equal(getApprovalForSession(db, short.id, base.sessionId)?.status, "expired");
    assert.equal(getApprovalForSession(db, long.id, base.sessionId)?.status, "pending");
    assert.equal(expireStaleApprovals(db, NOW + 60_000), 1);
    assert.equal(getApprovalForSession(db, long.id, base.sessionId)?.status, "expired");
  });
});

test("approvals: владелец отзывает pending/approved до consume, а терминальные статусы не перезаписываются", () => {
  withFixture(({ db, s1, s2, base }) => {
    const pending = requestApproval(db, base);
    const owner = s1.session.sessionId;

    assert.throws(
      () =>
        revokeApprovalByOwner(db, {
          approvalId: pending.id,
          sessionId: s2.session.sessionId,
          expectedVersion: pending.version,
          expectedBindingHash: pending.bindingHash,
          now: NOW + 100,
        }),
      expectCode("APPROVAL_SESSION_MISMATCH"),
    );
    assert.throws(
      () =>
        revokeApprovalByOwner(db, {
          approvalId: pending.id,
          sessionId: owner,
          expectedVersion: pending.version + 1,
          expectedBindingHash: pending.bindingHash,
          now: NOW + 100,
        }),
      expectCode("CONCURRENT_APPROVAL_UPDATE"),
    );
    assert.throws(
      () =>
        revokeApprovalByOwner(db, {
          approvalId: pending.id,
          sessionId: owner,
          expectedVersion: pending.version,
          expectedBindingHash: `sha256:${"0".repeat(64)}`,
          now: NOW + 100,
        }),
      expectCode("APPROVAL_BINDING_MISMATCH"),
    );
    assert.equal(getApprovalForSession(db, pending.id, owner)?.status, "pending");

    const revokedPending = revokeApprovalByOwner(db, {
      approvalId: pending.id,
      sessionId: owner,
      expectedVersion: 1,
      expectedBindingHash: pending.bindingHash,
      now: NOW + 200,
    });
    assert.equal(revokedPending.status, "revoked");
    assert.equal(revokedPending.version, 2);
    assert.equal(revokedPending.resolvedAt, NOW + 200);
    assert.equal(revokedPending.resolvedBy, `session:${owner}`);
    assert.equal(revokedPending.consumedAt, null);
    assert.throws(
      () =>
        resolveApproval(db, {
          approvalId: pending.id,
          sessionId: owner,
          decision: "allow",
          expectedVersion: 2,
          expectedBindingHash: pending.bindingHash,
          now: NOW + 300,
          epoch: EPOCH,
        }),
      expectCode("APPROVAL_REVOKED"),
    );
    const audit = db
      .prepare(
        "SELECT actor, action, result, details_json FROM audit_log WHERE target = ? AND action = 'approval.revoked'",
      )
      .get(pending.id) as
      | { actor: string; action: string; result: string; details_json: string }
      | undefined;
    assert.ok(audit);
    assert.equal(audit.actor, `session:${owner}`);
    assert.equal(audit.result, "denied");
    assert.equal(JSON.parse(audit.details_json).reason, "owner:revoked");
    assert.equal(JSON.parse(audit.details_json).runId, base.runId);

    const approvedBase = { ...base, toolCallId: "call_revoke_approved" };
    const approvedRequest = requestApproval(db, approvedBase);
    const approved = resolveApproval(db, {
      approvalId: approvedRequest.id,
      sessionId: owner,
      decision: "allow",
      expectedVersion: 1,
      expectedBindingHash: approvedRequest.bindingHash,
      now: NOW + 1_000,
      epoch: EPOCH,
    });
    assert.equal(approved.status, "approved");
    assert.equal(approved.version, 2);

    const revokedApproved = revokeApprovalByOwner(db, {
      approvalId: approved.id,
      sessionId: owner,
      expectedVersion: approved.version,
      expectedBindingHash: approved.bindingHash,
      now: NOW + 1_100,
    });
    assert.equal(revokedApproved.status, "revoked");
    assert.equal(revokedApproved.version, 3);
    assert.throws(
      () =>
        consumeApproval(db, {
          ...consumeInput(approvedBase, approved.id),
          now: NOW + 1_200,
        }),
      expectCode("APPROVAL_REVOKED"),
    );
    assert.equal(getApprovalForSession(db, approved.id, owner)?.status, "revoked");
    assert.throws(
      () =>
        revokeApprovalByOwner(db, {
          approvalId: approved.id,
          sessionId: owner,
          expectedVersion: 3,
          expectedBindingHash: approved.bindingHash,
          now: NOW + 1_300,
        }),
      expectCode("APPROVAL_REVOKED"),
    );

    const consumedBase = { ...base, toolCallId: "call_revoke_consumed" };
    const consumedRequest = requestApproval(db, consumedBase);
    const consumedApproved = resolveApproval(db, {
      approvalId: consumedRequest.id,
      sessionId: owner,
      decision: "allow",
      expectedVersion: 1,
      expectedBindingHash: consumedRequest.bindingHash,
      now: NOW + 2_000,
      epoch: EPOCH,
    });
    const consumed = consumeApproval(db, {
      ...consumeInput(consumedBase, consumedRequest.id),
      now: NOW + 2_100,
    });
    assert.equal(consumed.status, "consumed");
    assert.throws(
      () =>
        revokeApprovalByOwner(db, {
          approvalId: consumed.id,
          sessionId: owner,
          expectedVersion: consumed.version,
          expectedBindingHash: consumed.bindingHash,
          now: NOW + 2_200,
        }),
      expectCode("APPROVAL_ALREADY_CONSUMED"),
    );
    const consumedAfter = getApprovalForSession(db, consumed.id, owner);
    assert.equal(consumedAfter?.status, "consumed");
    assert.equal(consumedAfter?.version, consumedApproved.version + 1);

    const expiredRequest = requestApproval(db, { ...base, toolCallId: "call_revoke_expired" });
    assert.throws(
      () =>
        revokeApprovalByOwner(db, {
          approvalId: expiredRequest.id,
          sessionId: owner,
          expectedVersion: expiredRequest.version,
          expectedBindingHash: expiredRequest.bindingHash,
          now: NOW + 60_000,
        }),
      expectCode("APPROVAL_EXPIRED"),
    );
    assert.equal(getApprovalForSession(db, expiredRequest.id, owner)?.status, "expired");
  });
});
