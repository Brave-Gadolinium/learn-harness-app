import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256Hex } from "../lib/canonical-json";
import {
  RUNNER_BACKEND_ID,
  type RunnerExecutable,
  type SandboxRequest,
  type SandboxResult,
} from "../lib/execution/wsl-sandbox";
import {
  evaluateQualityVerification,
  QualityHarnessError,
  runQualityVerification,
  validateQualityProfile,
  type QualityProfile,
  type QualityRunner,
} from "../lib/quality/harness";
import {
  QualitySnapshotError,
  scanWorkspaceSnapshot,
  snapshotManifestHash,
} from "../lib/quality/snapshot";
import type { ReviewEvidence } from "../lib/release-gate";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWorkspace(files: Record<string, string>): string {
  const root = makeTempDir("quality-workspace-");
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(root, ...name.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf8");
  }
  return root;
}

function passReview(snapshotHash: string): ReviewEvidence {
  return { verdict: "PASS", findings: [], reviewedSnapshotHash: snapshotHash };
}

function fakeResult(overrides: Partial<SandboxResult> = {}): SandboxResult {
  return {
    runId: "fake-run-id",
    backend: RUNNER_BACKEND_ID,
    status: "exited",
    exitCode: 0,
    stdout: "",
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

const baseCheck = {
  id: "syntax",
  command: { executable: "/usr/bin/python3" as RunnerExecutable, args: ["-c", "print('ok')"] },
};

test("ORC-03: снимок детерминирован, исключает секреты и меняется при изменении файла", () => {
  const root = makeWorkspace({
    "src/app.py": "print('v1')\n",
    "README.md": "readme\n",
    ".env": "SECRET=not-in-snapshot\n",
    ".env.local": "SECRET=not-in-snapshot\n",
    ".git/config": "[core]\n",
    "node_modules/pkg/index.js": "module.exports = 1;\n",
    "data/local-assistant.sqlite": "not-a-real-db",
    "certs/private.pem": "private-key-placeholder",
    "notes.txt": "notes\n",
  });
  try {
    const first = scanWorkspaceSnapshot(root);
    const second = scanWorkspaceSnapshot(root);
    assert.deepEqual(
      first.entries.map((entry) => entry.path),
      ["README.md", "notes.txt", "src/app.py"],
    );
    assert.equal(first.hash, second.hash);
    assert.match(first.hash, /^[a-f0-9]{64}$/);
    assert.equal(snapshotManifestHash([...first.entries].reverse()), first.hash);

    fs.writeFileSync(path.join(root, "src", "app.py"), "print('v2')\n", "utf8");
    const changed = scanWorkspaceSnapshot(root);
    assert.notEqual(changed.hash, first.hash);
    assert.notEqual(
      changed.entries.find((entry) => entry.path === "src/app.py")?.sha256,
      first.entries.find((entry) => entry.path === "src/app.py")?.sha256,
    );

    assert.throws(
      () => snapshotManifestHash([first.entries[0], first.entries[0]]),
      (error: unknown) => error instanceof QualitySnapshotError && error.code === "SNAPSHOT_MANIFEST_DUPLICATE",
    );
    assert.throws(
      () => scanWorkspaceSnapshot(path.join(root, "missing")),
      (error: unknown) => error instanceof QualitySnapshotError && error.code === "SNAPSHOT_INPUT_INVALID",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ORC-03: профиль проверок отклоняет недопустимые команды, дубликаты и выход из workspace", () => {
  validateQualityProfile({ id: "python-basic", version: "1.0.0", checks: [baseCheck] });
  const invalid: unknown[] = [
    { id: "Bad Id", version: "1.0.0", checks: [baseCheck] },
    { id: "python-basic", version: "1.0.0", checks: [] },
    { id: "python-basic", version: "1.0.0", checks: [baseCheck, baseCheck] },
    { id: "python-basic", version: "1.0.0", checks: [{ ...baseCheck, command: { executable: "/usr/bin/env", args: [] } }] },
    { id: "python-basic", version: "1.0.0", checks: [{ ...baseCheck, cwd: "../outside" }] },
    { id: "python-basic", version: "1.0.0", checks: [{ ...baseCheck, cwd: "/tmp" }] },
    { id: "python-basic", version: "1.0.0", checks: [{ ...baseCheck, timeoutMs: 50 }] },
    { id: "python-basic", version: "1.0.0", checks: [{ ...baseCheck, required: false }] },
    { id: "python-basic", version: "1.0.0", checks: [{ ...baseCheck, extra: true }] },
  ];
  for (const candidate of invalid) {
    assert.throws(
      () => validateQualityProfile(candidate as QualityProfile),
      (error: unknown) => error instanceof QualityHarnessError && error.code === "QUALITY_PROFILE_INVALID",
    );
  }
});

test("ORC-03/04: успешные проверки дают completed только с PASS-ревью на тот же снимок", async () => {
  const workspace = makeWorkspace({ "app.py": "print('hi')\n" });
  const artifactDir = makeTempDir("quality-artifacts-");
  const requests: SandboxRequest[] = [];
  const runner: QualityRunner = async (request) => {
    requests.push(request);
    return fakeResult({ stdout: "ok\n", stderr: "" });
  };
  try {
    const profile: QualityProfile = {
      id: "python-basic",
      version: "1.0.0",
      checks: [
        baseCheck,
        { id: "unit", command: { executable: "/usr/bin/python3", args: ["-c", "print('unit')"] }, cwd: "src" },
      ],
    };
    let clock = 1_800_000_000_000;
    const verification = await runQualityVerification({
      workspaceDir: workspace,
      profile,
      artifactDir,
      runner,
      now: () => (clock += 1000),
    });
    assert.equal(verification.profileId, "python-basic");
    assert.deepEqual(verification.requiredCheckIds, ["syntax", "unit"]);
    assert.equal(verification.checks.length, 2);
    assert.equal(verification.aborted, false);
    assert.equal(requests.length, 2);
    assert.notEqual(path.resolve(requests[0].workspaceDir), path.resolve(workspace));
    assert.equal(fs.existsSync(requests[0].workspaceDir), false, "временный снимок должен удаляться");
    assert.equal(fs.readFileSync(path.join(workspace, "app.py"), "utf8"), "print('hi')\n");

    for (const check of verification.checks) {
      assert.equal(check.status, "passed");
      assert.equal(check.required, true);
      assert.equal(check.exitCode, 0);
      assert.equal(check.snapshotHash, verification.snapshotHash);
      assert.ok(check.outputArtifactId);
      assert.ok(check.cwdFingerprint.length > 0);
    }
    const artifact = verification.artifacts[0];
    assert.equal(artifact.id, `qa_${artifact.sha256}`);
    const raw = fs.readFileSync(artifact.filePath, "utf8");
    assert.equal(sha256Hex(raw), artifact.sha256);
    assert.equal(Buffer.byteLength(raw, "utf8"), artifact.bytes);
    const parsed = JSON.parse(raw) as { stdout: string; checkId: string; snapshotHash: string; runner: { status: string } };
    assert.equal(parsed.stdout, "ok\n");
    assert.equal(parsed.checkId, "syntax");
    assert.equal(parsed.snapshotHash, verification.snapshotHash);
    assert.equal(parsed.runner.status, "exited");

    const completed = evaluateQualityVerification(verification, { review: passReview(verification.snapshotHash) });
    assert.deepEqual(completed, { status: "completed", reasons: [] });
    assert.equal(evaluateQualityVerification(verification, { review: null }).status, "blocked");
    assert.equal(
      evaluateQualityVerification(verification, {
        review: { verdict: "FIX_REQUIRED", findings: [], reviewedSnapshotHash: verification.snapshotHash },
      }).status,
      "failed",
    );
    assert.equal(evaluateQualityVerification(verification, { review: passReview("0".repeat(64)) }).status, "blocked");
    assert.equal(
      evaluateQualityVerification(verification, { review: passReview(verification.snapshotHash), awaitingApproval: true })
        .status,
      "blocked",
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("ORC-04: упавшая обязательная проверка даёт failed и не скрывается PASS-ревью", async () => {
  const workspace = makeWorkspace({ "app.py": "print('broken')\n" });
  const artifactDir = makeTempDir("quality-artifacts-");
  const runner: QualityRunner = async (request) =>
    fakeResult({
      exitCode: request.command.args[1] === "broken" ? 7 : 0,
      stdout: "check output\n",
      stderr: "assertion failed\n",
    });
  try {
    const profile: QualityProfile = {
      id: "two-checks",
      version: "1.0.0",
      checks: [
        baseCheck,
        { id: "unit", command: { executable: "/usr/bin/python3", args: ["-c", "broken"] } },
      ],
    };
    const verification = await runQualityVerification({ workspaceDir: workspace, profile, artifactDir, runner });
    const unit = verification.checks.find((check) => check.checkId === "unit");
    assert.equal(unit?.status, "failed");
    assert.equal(unit?.exitCode, 7);
    assert.equal(verification.checks.find((check) => check.checkId === "syntax")?.status, "passed");
    const decision = evaluateQualityVerification(verification, { review: passReview(verification.snapshotHash) });
    assert.equal(decision.status, "failed");
    assert.ok(decision.reasons.some((reason) => reason.includes("unit")));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("ORC-04: ошибка и таймаут runner дают unknown/blocked, артефакт сохраняет причину", async () => {
  const workspace = makeWorkspace({ "app.py": "print('x')\n" });
  const artifactDir = makeTempDir("quality-artifacts-");
  const runner: QualityRunner = async (request) => {
    if (request.command.args[1] === "throw") throw new Error("RUNNER_BACKEND_UNAVAILABLE");
    return fakeResult({ status: "timeout", exitCode: null, error: "RUNNER_TIMEOUT" });
  };
  try {
    const profile: QualityProfile = {
      id: "unknown-checks",
      version: "1.0.0",
      checks: [
        { id: "throws", command: { executable: "/usr/bin/python3", args: ["-c", "throw"] } },
        { id: "timeout", command: { executable: "/usr/bin/python3", args: ["-c", "hang"] } },
      ],
    };
    const verification = await runQualityVerification({ workspaceDir: workspace, profile, artifactDir, runner });
    assert.deepEqual(verification.checks.map((check) => check.status), ["unknown", "unknown"]);
    assert.deepEqual(verification.checks.map((check) => check.exitCode), [null, null]);
    assert.equal(verification.aborted, false);
    for (const artifact of verification.artifacts) {
      assert.ok(fs.existsSync(artifact.filePath));
      assert.ok(verification.checks.some((check) => check.outputArtifactId === artifact.id));
    }
    const first = JSON.parse(fs.readFileSync(verification.artifacts[0].filePath, "utf8")) as {
      runner: { status: string; error: string | null };
    };
    assert.equal(first.runner.status, "not_run");
    assert.equal(first.runner.error, "RUNNER_BACKEND_UNAVAILABLE");
    const second = JSON.parse(fs.readFileSync(verification.artifacts[1].filePath, "utf8")) as {
      runner: { status: string; error: string | null };
    };
    assert.equal(second.runner.status, "timeout");
    assert.equal(second.runner.error, "RUNNER_TIMEOUT");
    const decision = evaluateQualityVerification(verification, { review: passReview(verification.snapshotHash) });
    assert.equal(decision.status, "blocked");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("ORC-03: отменённый signal не запускает runner и оставляет проверки unknown", async () => {
  const workspace = makeWorkspace({ "app.py": "print('x')\n" });
  const artifactDir = makeTempDir("quality-artifacts-");
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const runner: QualityRunner = async () => {
    calls += 1;
    return fakeResult();
  };
  try {
    const verification = await runQualityVerification({
      workspaceDir: workspace,
      profile: { id: "aborted-check", version: "1.0.0", checks: [baseCheck] },
      artifactDir,
      runner,
      signal: controller.signal,
    });
    assert.equal(calls, 0);
    assert.equal(verification.aborted, true);
    assert.equal(verification.checks[0].status, "unknown");
    assert.ok(verification.checks[0].outputArtifactId);
    assert.equal(evaluateQualityVerification(verification, { review: passReview(verification.snapshotHash) }).status, "blocked");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("ORC-04: необязательная упавшая проверка не блокирует gate при прошедших обязательных", async () => {
  const workspace = makeWorkspace({ "app.py": "print('x')\n" });
  const artifactDir = makeTempDir("quality-artifacts-");
  const runner: QualityRunner = async (request) =>
    fakeResult({ exitCode: request.command.args[1] === "optional" ? 3 : 0 });
  try {
    const profile: QualityProfile = {
      id: "optional-check",
      version: "1.0.0",
      checks: [
        baseCheck,
        { id: "optional", required: false, command: { executable: "/usr/bin/python3", args: ["-c", "optional"] } },
      ],
    };
    const verification = await runQualityVerification({ workspaceDir: workspace, profile, artifactDir, runner });
    assert.deepEqual(verification.requiredCheckIds, ["syntax"]);
    assert.equal(verification.checks.find((check) => check.checkId === "optional")?.status, "failed");
    const decision = evaluateQualityVerification(verification, { review: passReview(verification.snapshotHash) });
    assert.equal(decision.status, "completed");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("ORC-03: изменение замороженного снимка во время проверки отсекается, оригинал не меняется", async () => {
  const workspace = makeWorkspace({ "app.py": "print('stable')\n" });
  const artifactDir = makeTempDir("quality-artifacts-");
  let frozenDir: string | null = null;
  const runner: QualityRunner = async (request) => {
    frozenDir = request.workspaceDir;
    fs.writeFileSync(path.join(request.workspaceDir, "app.py"), "print('mutated')\n", "utf8");
    return fakeResult();
  };
  try {
    await assert.rejects(
      runQualityVerification({
        workspaceDir: workspace,
        profile: { id: "mutation-check", version: "1.0.0", checks: [baseCheck] },
        artifactDir,
        runner,
      }),
      (error: unknown) =>
        error instanceof QualityHarnessError && error.code === "SNAPSHOT_CHANGED_DURING_VERIFICATION",
    );
    assert.ok(frozenDir);
    assert.equal(fs.existsSync(frozenDir), false, "повреждённый временный снимок должен удаляться");
    assert.equal(fs.readFileSync(path.join(workspace, "app.py"), "utf8"), "print('stable')\n");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("ORC-03: каталог артефактов внутри рабочей области отклоняется до запуска проверок", async () => {
  const workspace = makeWorkspace({ "app.py": "print('x')\n" });
  let calls = 0;
  const runner: QualityRunner = async () => {
    calls += 1;
    return fakeResult();
  };
  try {
    const inside = path.join(workspace, "artifacts");
    await assert.rejects(
      runQualityVerification({
        workspaceDir: workspace,
        profile: { id: "artifact-dir-check", version: "1.0.0", checks: [baseCheck] },
        artifactDir: inside,
        runner,
      }),
      (error: unknown) => error instanceof QualityHarnessError && error.code === "QUALITY_ARTIFACT_DIR_INVALID",
    );
    assert.equal(calls, 0);
    assert.equal(fs.existsSync(inside), false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
