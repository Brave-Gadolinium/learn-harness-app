import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openAppDatabase } from "../../lib/app-db";
import { builtinJobHandlers } from "../../lib/jobs/builtin-handlers";
import { createJob, getJob } from "../../lib/jobs/queue";
import { runWorkerOnce } from "../../lib/jobs/worker";
import {
  createStagingSession,
  getStagingTreeDirForVerification,
  writeStagingFile,
} from "../../lib/workspace/staging";

const RUNNER_READY = process.platform === "win32";

test(
  "ORC-03/worker: evaluation job реально проходит WSL2+bubblewrap и завершается только после PASS-ревью целостности",
  { skip: !RUNNER_READY, timeout: 90_000 },
  async () => {
    const previousBackend = process.env.AI_RUNNER_BACKEND;
    process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "quality-job-runner-"));
    const dataDir = path.join(root, "data");
    const workspaceDir = path.join(root, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(workspaceDir, "app.py"), "def answer():\n    return 42\n", "utf8");
    const db = openAppDatabase(dataDir);
    try {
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
      const created = createJob(db, {
        kind: "evaluation",
        input: { action: "verify-staging", stagingId: session.id, profileId: "python-unittest" },
        idempotencyKey: "real-quality-runner-job",
        priority: 0,
        maxAttempts: 2,
        safeToReplay: true,
      });

      const job = await runWorkerOnce(db, {
        workerId: "real-quality-runner-worker",
        handlers: builtinJobHandlers,
        leaseMs: 60_000,
      });
      assert.equal(job?.id, created.job.id);
      assert.equal(job?.status, "completed", `job. error=${job?.errorCode} ${job?.errorMessage}`);
      assert.equal(job?.errorCode, null);
      assert.equal(job?.stage, "quality-gate");

      const result = job?.result as {
        kind: string;
        reviewRequired: boolean;
        reviewer: string;
        review: { verdict: string; findings: unknown[]; reviewedSnapshotHash: string };
        decision: { status: string; reasons: string[] };
        verification: {
          snapshotHash: string;
          aborted: boolean;
          checks: Array<{ checkId: string; status: string; exitCode: number | null; outputArtifactId: string; snapshotHash: string }>;
          artifacts: Array<{ id: string; sha256: string; checkId: string; bytes: number }>;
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
      assert.equal(result.verification.checks.length, 1);
      const check = result.verification.checks[0];
      assert.equal(check.checkId, "python-unittest");
      assert.equal(check.status, "passed");
      assert.equal(check.exitCode, 0);
      assert.equal(check.snapshotHash, result.verification.snapshotHash);
      assert.match(check.outputArtifactId, /^qa_[a-f0-9]{64}$/);
      assert.match(check.snapshotHash, /^[a-f0-9]{64}$/);
      const artifactPath = path.join(dataDir, "quality-artifacts", `${check.outputArtifactId}.json`);
      assert.ok(fs.existsSync(artifactPath), "артефакт проверки должен существовать на диске");
      const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8")) as {
        stdout: string;
        stderr: string;
        exitCode: number | null;
        runner: { backend: string; status: string; exitCode: number | null };
        snapshotHash: string;
      };
      assert.equal(artifact.snapshotHash, result.verification.snapshotHash);
      assert.equal(artifact.runner.exitCode, 0);
      assert.equal(artifact.runner.backend, "wsl2-bwrap");
      assert.equal(artifact.runner.status, "exited");
      assert.match(artifact.stderr, /Ran 1 test/);
      assert.match(artifact.stderr, /OK/);

      const persisted = getJob(db, created.job.id);
      assert.equal(persisted?.status, "completed");
      assert.equal(persisted?.errorCode, null);
      assert.notEqual(persisted?.finishedAt, null);
      assert.equal(persisted?.version, job?.version);
      const tree = getStagingTreeDirForVerification(db, session.id);
      assert.ok(tree);
      assert.ok(fs.existsSync(path.join(tree, "app.py")));
      assert.ok(!fs.existsSync(path.join(workspaceDir, "test_sample.py")));
    } finally {
      try {
        db.close();
      } catch {
        // Соединение уже закрыто.
      }
      if (previousBackend === undefined) delete process.env.AI_RUNNER_BACKEND;
      else process.env.AI_RUNNER_BACKEND = previousBackend;
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
