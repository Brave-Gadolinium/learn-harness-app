import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { openAppDatabase } from "../lib/app-db";
import { builtinJobHandlers } from "../lib/jobs/builtin-handlers";
import { createJob, getJob, listJobEvents } from "../lib/jobs/queue";
import { runWorkerOnce, type JobHandlerRegistry } from "../lib/jobs/worker";
import {
  DEFAULT_SANDBOX_LIMITS,
  RUNNER_BACKEND_ID,
  type SandboxResult,
} from "../lib/execution/wsl-sandbox";
import {
  createQualityEvaluationHandler,
} from "../lib/quality/evaluation-handler";
import type { QualityRunner } from "../lib/quality/harness";
import {
  createStagingSession,
  discardStagingSession,
  getStagingTreeDirForVerification,
  writeStagingFile,
} from "../lib/workspace/staging";

type Fixture = {
  root: string;
  dataDir: string;
  workspaceDir: string;
  db: ReturnType<typeof openAppDatabase>;
  stagingId: string;
  cleanup: () => void;
};

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "quality-job-handler-"));
  const dataDir = path.join(root, "data");
  const workspaceDir = path.join(root, "workspace");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "app.py"), "def answer():\n    return 42\n", "utf8");
  const db = openAppDatabase(dataDir);
  const session = createStagingSession(db, { workspaceRoot: workspaceDir });
  writeStagingFile(db, {
    stagingId: session.id,
    path: "test_sample.py",
    content: [
      "import unittest",
      "from app import answer",
      "",
      "class SampleTest(unittest.TestCase):",
      "    def test_answer(self):",
      "        self.assertEqual(answer(), 42)",
      "",
    ].join("\n"),
  });
  return {
    root,
    dataDir,
    workspaceDir,
    db,
    stagingId: session.id,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // Соединение уже закрыто.
      }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function handlersWith(runner: QualityRunner): JobHandlerRegistry {
  return {
    ...builtinJobHandlers,
    evaluation: createQualityEvaluationHandler({ runner }),
  };
}

function makeRunner(
  behavior: (request: { workspaceDir: string; executable: string; args: string[] }) =>
    | { exitCode?: number | null; status?: SandboxResult["status"]; stdout?: string; throwError?: string }
    | void,
): { runner: QualityRunner; calls: Array<{ workspaceDir: string; executable: string; args: string[] }> } {
  const calls: Array<{ workspaceDir: string; executable: string; args: string[] }> = [];
  const runner: QualityRunner = async (request) => {
    const call = {
      workspaceDir: request.workspaceDir,
      executable: request.command.executable,
      args: [...request.command.args],
    };
    calls.push(call);
    const result = behavior(call) ?? {};
    if (result.throwError) throw new Error(result.throwError);
    return {
      runId: randomUUID(),
      backend: RUNNER_BACKEND_ID,
      status: result.status ?? "exited",
      exitCode: result.exitCode === undefined ? 0 : result.exitCode,
      stdout: result.stdout ?? "ok",
      stderr: "",
      truncated: false,
      durationMs: 5,
      isolation: {
        vm: "wsl2",
        sandbox: "bubblewrap",
        network: "none",
        hostFilesystem: "hidden",
        cgroupLimits: { ...DEFAULT_SANDBOX_LIMITS, ...request.limits },
      },
    };
  };
  return { runner, calls };
}

function createEvaluationJob(
  fixture: Fixture,
  input: unknown,
  idempotencyKey: string,
): ReturnType<typeof createJob> {
  return createJob(fixture.db, {
    kind: "evaluation",
    input,
    idempotencyKey,
    priority: 0,
    maxAttempts: 2,
    safeToReplay: true,
  });
}

test("evaluation handler: строгий вход не принимает команду, cwd или ревью; runner не вызывается", async () => {
  const fixture = createFixture();
  try {
    const { runner, calls } = makeRunner(() => ({ exitCode: 0 }));
    const handlers = handlersWith(runner);
    const invalidInputs: Array<{ input: unknown; code: string }> = [
      { input: { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest", command: "id" }, code: "QUALITY_JOB_INPUT_INVALID" },
      { input: { action: "shell", stagingId: fixture.stagingId, profileId: "python-unittest" }, code: "UNSUPPORTED_EVALUATION_ACTION" },
      { input: { action: "verify-staging", stagingId: "../escape", profileId: "python-unittest" }, code: "QUALITY_JOB_INPUT_INVALID" },
      { input: { action: "verify-staging", stagingId: fixture.stagingId, profileId: "arbitrary-command" }, code: "UNSUPPORTED_QUALITY_PROFILE" },
      { input: { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest", review: { verdict: "PASS", findings: [], reviewedSnapshotHash: "0".repeat(64) } }, code: "QUALITY_JOB_INPUT_INVALID" },
    ];
    for (let index = 0; index < invalidInputs.length; index += 1) {
      const entry = invalidInputs[index];
      const created = createEvaluationJob(fixture, entry.input, `invalid-${index}`);
      const job = await runWorkerOnce(fixture.db, { workerId: "quality-test", handlers });
      assert.equal(job?.id, created.job.id);
      assert.equal(job?.status, "blocked");
      assert.equal(job?.errorCode, entry.code);
    }
    assert.equal(calls.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("evaluation handler: отсутствующий и закрытый staging блокируются до запуска runner", async () => {
  const fixture = createFixture();
  try {
    const { runner, calls } = makeRunner(() => ({ exitCode: 0 }));
    const handlers = handlersWith(runner);
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: "00000000-0000-0000-0000-000000000000", profileId: "python-unittest" },
      "missing-staging",
    );
    const missing = await runWorkerOnce(fixture.db, { workerId: "quality-test", handlers });
    assert.equal(missing?.status, "blocked");
    assert.equal(missing?.errorCode, "QUALITY_STAGING_UNAVAILABLE");

    discardStagingSession(fixture.db, fixture.stagingId);
    assert.equal(getStagingTreeDirForVerification(fixture.db, fixture.stagingId), null);
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "discarded-staging",
    );
    const closed = await runWorkerOnce(fixture.db, { workerId: "quality-test", handlers });
    assert.equal(closed?.status, "blocked");
    assert.equal(closed?.errorCode, "QUALITY_STAGING_UNAVAILABLE");
    assert.equal(calls.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("evaluation handler: успешные проверки завершаются completed только после PASS-ревью целостности артефактов", async () => {
  const fixture = createFixture();
  try {
    const { runner, calls } = makeRunner(() => ({ exitCode: 0, stdout: "Ran 1 test in 0.001s\nOK" }));
    const handlers = handlersWith(runner);
    const created = createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "quality-pass",
    );
    const job = await runWorkerOnce(fixture.db, { workerId: "quality-test", handlers });
    assert.equal(job?.id, created.job.id);
    assert.equal(job?.status, "completed");
    assert.equal(job?.errorCode, null);
    assert.equal(job?.stage, "quality-gate");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].executable, "/usr/bin/python3");
    assert.equal(calls[0].args[0], "-c");
    assert.match(calls[0].args[1], /NO_TESTS_DISCOVERED/);
    const stagingTree = fs.realpathSync(path.join(fixture.dataDir, "staging", fixture.stagingId, "tree"));
    assert.notEqual(calls[0].workspaceDir.toLowerCase(), stagingTree.toLowerCase());
    assert.match(path.basename(calls[0].workspaceDir), /^local-ai-quality-snapshot-/);
    assert.ok(fs.existsSync(path.join(stagingTree, "app.py")));

    const result = job?.result as {
      kind: string;
      reviewRequired: boolean;
      reviewer: string;
      review: { verdict: string; findings: unknown[]; reviewedSnapshotHash: string };
      decision: { status: string; reasons: string[] };
      verification: {
        snapshotHash: string;
        requiredCheckIds: string[];
        checks: Array<{ checkId: string; status: string; exitCode: number | null; outputArtifactId: string; snapshotHash: string }>;
        artifacts: Array<{ id: string; sha256: string; bytes: number }>;
        aborted: boolean;
      };
    };
    assert.equal(result.kind, "quality-verification");
    assert.equal(result.reviewRequired, false);
    assert.equal(result.reviewer, "server:evidence-integrity-v1");
    assert.equal(result.review.verdict, "PASS");
    assert.deepEqual(result.review.findings, []);
    assert.equal(result.review.reviewedSnapshotHash, result.verification.snapshotHash);
    assert.equal(result.decision.status, "completed");
    assert.deepEqual(result.decision.reasons, []);
    assert.equal(result.verification.aborted, false);
    assert.deepEqual(result.verification.requiredCheckIds, ["python-unittest"]);
    assert.equal(result.verification.checks.length, 1);
    const check = result.verification.checks[0];
    assert.equal(check.checkId, "python-unittest");
    assert.equal(check.status, "passed");
    assert.equal(check.exitCode, 0);
    assert.equal(check.snapshotHash, result.verification.snapshotHash);
    assert.match(check.outputArtifactId, /^qa_[a-f0-9]{64}$/);
    assert.equal(result.verification.artifacts[0].id, check.outputArtifactId);
    const artifactPath = path.join(fixture.dataDir, "quality-artifacts", `${check.outputArtifactId}.json`);
    const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8")) as { stdout: string; checkId: string; snapshotHash: string };
    assert.equal(artifact.checkId, "python-unittest");
    assert.equal(artifact.snapshotHash, result.verification.snapshotHash);
    assert.match(artifact.stdout, /Ran 1 test/);

    const persisted = getJob(fixture.db, created.job.id);
    assert.equal(persisted?.status, "completed");
    assert.equal(persisted?.finishedAt !== null, true);
    assert.equal(persisted?.errorCode, null);
    const events = listJobEvents(fixture.db, created.job.id, { limit: 500 });
    assert.ok(events.some((event) => event.kind === "stage" && event.stageId === "quality-gate"));
    assert.ok(
      events.some(
        (event) =>
          event.kind === "status" &&
          event.payload.status === "completed",
      ),
    );
  } finally {
    fixture.cleanup();
  }
});

test("evaluation handler: ненулевой exit code обязательной проверки даёт failed", async () => {
  const fixture = createFixture();
  try {
    const { runner } = makeRunner(() => ({ exitCode: 1, stdout: "FAILED (failures=1)" }));
    const handlers = handlersWith(runner);
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "quality-fail",
    );
    const job = await runWorkerOnce(fixture.db, { workerId: "quality-test", handlers });
    assert.equal(job?.status, "failed");
    assert.equal(job?.errorCode, "QUALITY_GATE_FAILED");
    const result = job?.result as { decision: { status: string }; verification: { checks: Array<{ status: string; exitCode: number | null }> } };
    assert.equal(result.decision.status, "failed");
    assert.equal(result.verification.checks[0].status, "failed");
    assert.equal(result.verification.checks[0].exitCode, 1);
    assert.ok(fs.existsSync(path.join(fixture.workspaceDir, "app.py")));
    assert.ok(!fs.existsSync(path.join(fixture.workspaceDir, "test_sample.py")));
  } finally {
    fixture.cleanup();
  }
});

test("evaluation handler: timeout/исключение runner даёт unknown-доказательство и blocked", async () => {
  const fixture = createFixture();
  try {
    const { runner } = makeRunner(() => ({ status: "timeout", exitCode: null }));
    const handlers = handlersWith(runner);
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "quality-timeout",
    );
    const timedOut = await runWorkerOnce(fixture.db, { workerId: "quality-test", handlers });
    assert.equal(timedOut?.status, "blocked");
    assert.equal(timedOut?.errorCode, "QUALITY_GATE_BLOCKED");
    const result = timedOut?.result as { verification: { checks: Array<{ status: string; exitCode: number | null }> } };
    assert.equal(result.verification.checks[0].status, "unknown");
    assert.equal(result.verification.checks[0].exitCode, null);

    const throwing = makeRunner(() => ({ throwError: "runner crashed" }));
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "quality-throw",
    );
    const crashed = await runWorkerOnce(fixture.db, { workerId: "quality-test", handlers: handlersWith(throwing.runner) });
    assert.equal(crashed?.status, "blocked");
    const crashedResult = crashed?.result as { verification: { checks: Array<{ status: string }> } };
    assert.equal(crashedResult.verification.checks[0].status, "unknown");
  } finally {
    fixture.cleanup();
  }
});

test("evaluation handler: изменение замороженного снимка во время проверки блокируется", async () => {
  const fixture = createFixture();
  try {
    const { runner } = makeRunner((call) => {
      fs.writeFileSync(path.join(call.workspaceDir, "tamper.txt"), "changed", "utf8");
      return { exitCode: 0 };
    });
    const handlers = handlersWith(runner);
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "quality-tamper",
    );
    const job = await runWorkerOnce(fixture.db, { workerId: "quality-test", handlers });
    assert.equal(job?.status, "blocked");
    assert.equal(job?.errorCode, "QUALITY_HARNESS_SNAPSHOT_CHANGED_DURING_VERIFICATION");
    assert.equal(getStagingTreeDirForVerification(fixture.db, fixture.stagingId)?.toLowerCase(), fs.realpathSync(path.join(fixture.dataDir, "staging", fixture.stagingId, "tree")).toLowerCase());
    assert.ok(!fs.existsSync(path.join(fixture.workspaceDir, "tamper.txt")));
  } finally {
    fixture.cleanup();
  }
});

test("evaluation handler: artifactPassphrase шифрует артефакты, невалидная фраза блокирует до runner", async () => {
  const fixture = createFixture();
  try {
    const { runner, calls } = makeRunner(() => ({
      exitCode: 0,
      stdout: "ENCRYPTED-HANDLER-SECRET-42",
    }));
    const handlers: JobHandlerRegistry = {
      ...builtinJobHandlers,
      evaluation: createQualityEvaluationHandler({
        runner,
        artifactPassphrase: "quality-handler-passphrase-2026",
      }),
    };
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "quality-encrypted-artifacts",
    );
    const job = await runWorkerOnce(fixture.db, { workerId: "quality-test", handlers });
    assert.equal(job?.status, "completed");
    assert.equal(job?.errorCode, null);
    assert.equal(calls.length, 1);
    const result = job?.result as {
      decision: { status: string };
      review: { verdict: string };
      verification: { checks: Array<{ outputArtifactId: string }> };
    };
    assert.equal(result.decision.status, "completed");
    assert.equal(result.review.verdict, "PASS");
    const artifactPath = path.join(
      fixture.dataDir,
      "quality-artifacts",
      `${result.verification.checks[0].outputArtifactId}.json`,
    );
    const raw = fs.readFileSync(artifactPath, "utf8");
    const envelope = JSON.parse(raw) as { kind: string; schemaVersion: number };
    assert.equal(envelope.kind, "quality-check-output-encrypted");
    assert.equal(envelope.schemaVersion, 1);
    assert.equal(raw.includes("ENCRYPTED-HANDLER-SECRET-42"), false);

    const invalid = makeRunner(() => ({ exitCode: 0 }));
    const invalidHandlers: JobHandlerRegistry = {
      ...builtinJobHandlers,
      evaluation: createQualityEvaluationHandler({
        runner: invalid.runner,
        artifactPassphrase: "short",
      }),
    };
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "quality-invalid-artifact-passphrase",
    );
    const blocked = await runWorkerOnce(fixture.db, {
      workerId: "quality-test",
      handlers: invalidHandlers,
    });
    assert.equal(blocked?.status, "blocked");
    assert.equal(blocked?.errorCode, "QUALITY_HARNESS_QUALITY_ARTIFACT_PASSPHRASE_INVALID");
    assert.equal(invalid.calls.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("evaluation handler: QUALITY_ARTIFACT_PASSPHRASE_FILE шифрует артефакты и блокирует при недоступном файле", async () => {
  const fixture = createFixture();
  const previousPassphrase = process.env.QUALITY_ARTIFACT_PASSPHRASE;
  const previousFile = process.env.QUALITY_ARTIFACT_PASSPHRASE_FILE;
  try {
    const passphraseFile = path.join(fixture.root, "quality-passphrase.txt");
    fs.writeFileSync(passphraseFile, "quality-file-passphrase-2026\n", "utf8");
    delete process.env.QUALITY_ARTIFACT_PASSPHRASE;
    process.env.QUALITY_ARTIFACT_PASSPHRASE_FILE = passphraseFile;
    const { runner, calls } = makeRunner(() => ({
      exitCode: 0,
      stdout: "FILE-PHRASE-SECRET-42",
    }));
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "quality-file-passphrase",
    );
    const job = await runWorkerOnce(fixture.db, {
      workerId: "quality-test",
      handlers: handlersWith(runner),
    });
    assert.equal(job?.status, "completed");
    assert.equal(job?.errorCode, null);
    assert.equal(calls.length, 1);
    const result = job?.result as {
      verification: { checks: Array<{ outputArtifactId: string }> };
    };
    const artifactPath = path.join(
      fixture.dataDir,
      "quality-artifacts",
      `${result.verification.checks[0].outputArtifactId}.json`,
    );
    const raw = fs.readFileSync(artifactPath, "utf8");
    const envelope = JSON.parse(raw) as { kind: string };
    assert.equal(envelope.kind, "quality-check-output-encrypted");
    assert.equal(raw.includes("FILE-PHRASE-SECRET-42"), false);

    process.env.QUALITY_ARTIFACT_PASSPHRASE_FILE = path.join(fixture.root, "missing.txt");
    const missingRunner = makeRunner(() => ({ exitCode: 0 }));
    createEvaluationJob(
      fixture,
      { action: "verify-staging", stagingId: fixture.stagingId, profileId: "python-unittest" },
      "quality-missing-passphrase-file",
    );
    const blocked = await runWorkerOnce(fixture.db, {
      workerId: "quality-test",
      handlers: handlersWith(missingRunner.runner),
    });
    assert.equal(blocked?.status, "blocked");
    assert.equal(blocked?.errorCode, "QUALITY_HARNESS_SECRET_FILE_UNREADABLE");
    assert.equal(missingRunner.calls.length, 0);
  } finally {
    if (previousPassphrase === undefined) delete process.env.QUALITY_ARTIFACT_PASSPHRASE;
    else process.env.QUALITY_ARTIFACT_PASSPHRASE = previousPassphrase;
    if (previousFile === undefined) delete process.env.QUALITY_ARTIFACT_PASSPHRASE_FILE;
    else process.env.QUALITY_ARTIFACT_PASSPHRASE_FILE = previousFile;
    fixture.cleanup();
  }
});
