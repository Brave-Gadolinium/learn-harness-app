import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateQualityVerification,
  runQualityVerification,
  type QualityProfile,
} from "../../lib/quality/harness";

const RUNNER_READY = process.platform === "win32";

test(
  "ORC-03: реальный WSL2+bubblewrap harness проверяет unittest на точном снимке и выдаёт completed только с PASS-ревью",
  { skip: !RUNNER_READY, timeout: 90_000 },
  async () => {
    const previousBackend = process.env.AI_RUNNER_BACKEND;
    process.env.AI_RUNNER_BACKEND = "wsl2-bwrap";
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "quality-runner-workspace-"));
    const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), "quality-runner-artifacts-"));
    try {
      fs.writeFileSync(path.join(workspace, "sample.py"), "def answer():\n    return 42\n", "utf8");
      fs.mkdirSync(path.join(workspace, "tests"), { recursive: true });
      fs.mkdirSync(path.join(workspace, "data"), { recursive: true });
      fs.writeFileSync(path.join(workspace, "data", "input.txt"), "snapshot-data\n", "utf8");
      fs.writeFileSync(
        path.join(workspace, "tests", "test_sample.py"),
        [
          "import pathlib",
          "import sys",
          "import unittest",
          "sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))",
          "from sample import answer",
          "",
          "class SampleTest(unittest.TestCase):",
          "    def test_answer(self):",
          "        self.assertEqual(answer(), 42)",
          "",
        ].join("\n"),
        "utf8",
      );

      const profile: QualityProfile = {
        id: "python-unittest",
        version: "1.0.0",
        checks: [
          {
            id: "read-frozen-snapshot",
            command: {
              executable: "/bin/sh",
              args: ["-c", "grep -q snapshot-data data/input.txt && echo snapshot-file-ok"],
            },
            timeoutMs: 8000,
          },
          {
            id: "python-unittest",
            command: {
              executable: "/usr/bin/python3",
              args: ["-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py", "-v"],
            },
            timeoutMs: 12000,
          },
        ],
      };

      const verification = await runQualityVerification({ workspaceDir: workspace, profile, artifactDir });
      assert.equal(verification.aborted, false);
      assert.deepEqual(verification.requiredCheckIds, ["read-frozen-snapshot", "python-unittest"]);
      assert.deepEqual(
        verification.checks.map((check) => ({
          checkId: check.checkId,
          status: check.status,
          exitCode: check.exitCode,
          required: check.required,
        })),
        [
          { checkId: "read-frozen-snapshot", status: "passed", exitCode: 0, required: true },
          { checkId: "python-unittest", status: "passed", exitCode: 0, required: true },
        ],
      );
      for (const check of verification.checks) {
        assert.equal(check.snapshotHash, verification.snapshotHash);
        assert.ok(check.outputArtifactId);
      }
      assert.match(verification.snapshotHash, /^[a-f0-9]{64}$/);

      const first = JSON.parse(fs.readFileSync(verification.artifacts[0].filePath, "utf8")) as {
        runner: { backend: string; status: string };
        stdout: string;
      };
      assert.equal(first.runner.backend, "wsl2-bwrap");
      assert.equal(first.runner.status, "exited");
      assert.match(first.stdout, /snapshot-file-ok/);

      const second = JSON.parse(fs.readFileSync(verification.artifacts[1].filePath, "utf8")) as {
        stdout: string;
        stderr: string;
      };
      const unittestOutput = `${second.stdout}\n${second.stderr}`;
      assert.match(unittestOutput, /Ran 1 test/);
      assert.match(unittestOutput, /\bOK\b/);

      assert.equal(
        evaluateQualityVerification(verification, {
          review: { verdict: "PASS", findings: [], reviewedSnapshotHash: verification.snapshotHash },
        }).status,
        "completed",
      );
      assert.equal(
        evaluateQualityVerification(verification, {
          review: { verdict: "UNKNOWN", findings: [], reviewedSnapshotHash: verification.snapshotHash },
        }).status,
        "blocked",
      );

      // Проверки выполнялись только во временной копии внутри bubblewrap.
      assert.equal(fs.readFileSync(path.join(workspace, "sample.py"), "utf8"), "def answer():\n    return 42\n");
      assert.equal(fs.existsSync(path.join(workspace, "__pycache__")), false);
      assert.equal(fs.existsSync(path.join(workspace, "tests", "__pycache__")), false);
      // Артефакты сохранены в каталоге данных, а не внутри рабочей области.
      assert.ok(verification.artifacts.every((artifact) => artifact.filePath.startsWith(path.resolve(artifactDir))));
    } finally {
      if (previousBackend === undefined) delete process.env.AI_RUNNER_BACKEND;
      else process.env.AI_RUNNER_BACKEND = previousBackend;
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(artifactDir, { recursive: true, force: true });
    }
  },
);
