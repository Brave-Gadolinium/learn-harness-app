import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RUNNER_BACKEND_ID,
  type SandboxResult,
} from "../lib/execution/wsl-sandbox";
import {
  EVIDENCE_REVIEWER_ID,
  reviewQualityEvidence,
} from "../lib/quality/evidence";
import {
  evaluateQualityVerification,
  runQualityVerification,
  type QualityProfile,
  type QualityRunner,
  type QualityVerification,
} from "../lib/quality/harness";

const PROFILE: QualityProfile = {
  id: "python-evidence",
  version: "1.0.0",
  checks: [
    {
      id: "syntax",
      command: { executable: "/usr/bin/python3", args: ["-c", "print('ok')"] },
    },
  ],
};

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeResult(overrides: Partial<SandboxResult> = {}): SandboxResult {
  return {
    runId: "fake-evidence-run",
    backend: RUNNER_BACKEND_ID,
    status: "exited",
    exitCode: 0,
    stdout: "ok\n",
    stderr: "",
    truncated: false,
    durationMs: 1,
    isolation: {
      vm: "wsl2",
      sandbox: "bubblewrap",
      network: "none",
      hostFilesystem: "hidden",
      cgroupLimits: { memoryMb: 128, cpuPercent: 100, pids: 16, maxOutputBytes: 65536 },
    },
    ...overrides,
  };
}

async function makeVerification(
  runner: QualityRunner,
): Promise<{ verification: QualityVerification; artifactDir: string; workspace: string; artifactsRoot: string; cleanup: () => void }> {
  const workspace = makeTempDir("quality-evidence-ws-");
  fs.writeFileSync(path.join(workspace, "app.py"), "print('ok')\n", "utf8");
  const artifactsRoot = makeTempDir("quality-evidence-root-");
  const artifactDir = path.join(artifactsRoot, "artifacts");
  const verification = await runQualityVerification({
    workspaceDir: workspace,
    profile: PROFILE,
    artifactDir,
    runner,
    now: (() => {
      let tick = 0;
      return () => 1_800_000_000_000 + tick++ * 10;
    })(),
  });
  return {
    verification,
    artifactDir,
    workspace,
    artifactsRoot,
    cleanup: () => {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(artifactsRoot, { recursive: true, force: true });
    },
  };
}

test("evidence reviewer: неповреждённые артефакты успешной проверки дают PASS и completed", async () => {
  const fixture = await makeVerification(async () => fakeResult());
  try {
    const review = reviewQualityEvidence(fixture.verification, fixture.artifactDir);
    assert.equal(review.verdict, "PASS");
    assert.deepEqual(review.findings, []);
    assert.equal(review.reviewedSnapshotHash, fixture.verification.snapshotHash);
    assert.equal(EVIDENCE_REVIEWER_ID, "server:evidence-integrity-v1");
    assert.deepEqual(
      evaluateQualityVerification(fixture.verification, { review }),
      { status: "completed", reasons: [] },
    );
    assert.equal(fixture.verification.artifacts.length, 1);
    assert.ok(fs.existsSync(fixture.verification.artifacts[0].filePath));
  } finally {
    fixture.cleanup();
  }
});

test("evidence reviewer: подмена содержимого артефакта обнаруживается и блокирует completed", async () => {
  const fixture = await makeVerification(async () => fakeResult());
  try {
    const artifact = fixture.verification.artifacts[0];
    const original = fs.readFileSync(artifact.filePath, "utf8");
    // Меняем ровно два байта, сохраняя размер: проверка должна поймать sha256.
    const tampered = original.replace("ok", "no");
    assert.equal(Buffer.byteLength(tampered, "utf8"), Buffer.byteLength(original, "utf8"));
    assert.notEqual(tampered, original);
    fs.writeFileSync(artifact.filePath, tampered, "utf8");
    const review = reviewQualityEvidence(fixture.verification, fixture.artifactDir);
    assert.equal(review.verdict, "UNKNOWN");
    assert.ok(review.findings.some((finding) => /sha256/.test(finding.evidence)));
    assert.ok(review.findings.every((finding) => finding.severity === "major"));
    const decision = evaluateQualityVerification(fixture.verification, { review });
    assert.equal(decision.status, "blocked");
  } finally {
    fixture.cleanup();
  }
});

test("evidence reviewer: удалённый артефакт или недопустимый id блокируют completed", async () => {
  const fixture = await makeVerification(async () => fakeResult());
  try {
    const artifact = fixture.verification.artifacts[0];
    fs.rmSync(artifact.filePath, { force: true });
    const missing = reviewQualityEvidence(fixture.verification, fixture.artifactDir);
    assert.equal(missing.verdict, "UNKNOWN");
    assert.ok(missing.findings.some((finding) => /недоступен/.test(finding.evidence)));
    assert.equal(evaluateQualityVerification(fixture.verification, { review: missing }).status, "blocked");

    const badId = structuredClone(fixture.verification);
    badId.artifacts[0].id = "../../etc/passwd";
    const bad = reviewQualityEvidence(badId, fixture.artifactDir);
    assert.equal(bad.verdict, "UNKNOWN");
    assert.ok(bad.findings.some((finding) => /некорректный id/.test(finding.evidence)));
    assert.equal(evaluateQualityVerification(badId, { review: bad }).status, "blocked");
  } finally {
    fixture.cleanup();
  }
});

test("evidence reviewer: несовпадение cwdFingerprint или exitCode в доказательстве блокирует completed", async () => {
  const fixture = await makeVerification(async () => fakeResult());
  try {
    const wrongCwd = structuredClone(fixture.verification);
    wrongCwd.checks[0].cwdFingerprint = `sha256:${"0".repeat(64)}`;
    const cwdReview = reviewQualityEvidence(wrongCwd, fixture.artifactDir);
    assert.equal(cwdReview.verdict, "UNKNOWN");
    assert.ok(cwdReview.findings.some((finding) => /cwdFingerprint/.test(finding.evidence)));
    assert.equal(evaluateQualityVerification(wrongCwd, { review: cwdReview }).status, "blocked");

    const wrongExit = structuredClone(fixture.verification);
    wrongExit.checks[0].exitCode = 7;
    const exitReview = reviewQualityEvidence(wrongExit, fixture.artifactDir);
    assert.equal(exitReview.verdict, "UNKNOWN");
    assert.ok(exitReview.findings.some((finding) => /exit 0/.test(finding.evidence)));
    assert.equal(evaluateQualityVerification(wrongExit, { review: exitReview }).status, "blocked");
  } finally {
    fixture.cleanup();
  }
});

test("evidence reviewer: aborted-проверка не получает PASS, а честный failed exit даёт integrity PASS и gate failed", async () => {
  const aborted = await makeVerification(async () => fakeResult({ status: "cancelled", exitCode: null }));
  try {
    const review = reviewQualityEvidence(aborted.verification, aborted.artifactDir);
    assert.equal(review.verdict, "UNKNOWN");
    assert.ok(review.findings.some((finding) => /прервана/.test(finding.evidence)));
    assert.equal(evaluateQualityVerification(aborted.verification, { review }).status, "blocked");
  } finally {
    aborted.cleanup();
  }

  const failed = await makeVerification(async () => fakeResult({ exitCode: 7, stdout: "FAILED" }));
  try {
    const review = reviewQualityEvidence(failed.verification, failed.artifactDir);
    assert.equal(review.verdict, "PASS");
    assert.deepEqual(review.findings, []);
    const decision = evaluateQualityVerification(failed.verification, { review });
    assert.equal(decision.status, "failed");
  } finally {
    failed.cleanup();
  }
});
