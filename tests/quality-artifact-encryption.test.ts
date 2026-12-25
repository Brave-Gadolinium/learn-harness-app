import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalJson, sha256Hex } from "../lib/canonical-json";
import {
  RUNNER_BACKEND_ID,
  type SandboxRequest,
  type SandboxResult,
} from "../lib/execution/wsl-sandbox";
import {
  normalizeQualityArtifactPassphrase,
  decryptQualityArtifact,
  encryptQualityArtifact,
  QualityArtifactCryptoError,
  QUALITY_ARTIFACT_ENCRYPTION_FORMAT,
} from "../lib/quality/artifact-crypto";
import {
  evaluateQualityVerification,
  runQualityVerification,
  type QualityProfile,
  type QualityRunner,
} from "../lib/quality/harness";
import { reviewQualityEvidence } from "../lib/quality/evidence";

const PASSPHRASE = "quality-artifacts-passphrase-2026";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWorkspace(): string {
  const root = makeTempDir("quality-enc-workspace-");
  fs.writeFileSync(path.join(root, "app.py"), "print('ok')\n", "utf8");
  return root;
}

const profile: QualityProfile = {
  id: "python-basic",
  version: "1.0.0",
  checks: [
    {
      id: "syntax",
      command: { executable: "/usr/bin/python3", args: ["-c", "print('ARG-SECRET-42')"] },
    },
  ],
};

function fakeResult(overrides: Partial<SandboxResult> = {}): SandboxResult {
  return {
    runId: "fake-run-id",
    backend: RUNNER_BACKEND_ID,
    status: "exited",
    exitCode: 0,
    stdout: "TOP-SECRET-STDOUT-42\n",
    stderr: "STDERR-SECRET-42",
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

test("QUALITY-ARTIFACT-ENC-01: opt-in шифрует payload артефакта и проходит независимый evidence reviewer", async () => {
  const workspace = makeWorkspace();
  const artifactDir = makeTempDir("quality-enc-artifacts-");
  try {
    const requests: SandboxRequest[] = [];
    const runner: QualityRunner = async (request) => {
      requests.push(request);
      return fakeResult();
    };
    const verification = await runQualityVerification({
      workspaceDir: workspace,
      profile,
      artifactDir,
      runner,
      artifactPassphrase: PASSPHRASE,
    });
    assert.equal(requests.length, 1);
    assert.equal(verification.checks[0].status, "passed");
    const artifact = verification.artifacts[0];
    assert.equal(artifact.id, `qa_${artifact.sha256}`);
    const raw = fs.readFileSync(artifact.filePath, "utf8");
    assert.equal(raw.startsWith("{"), true);
    assert.equal(sha256Hex(raw), artifact.sha256);
    assert.equal(Buffer.byteLength(raw, "utf8"), artifact.bytes);
    const envelope = JSON.parse(raw) as {
      schemaVersion: number;
      kind: string;
      format: string;
      kdf: { name: string; N: number; r: number; p: number; salt: string };
      cipher: { name: string };
      ciphertext: string;
    };
    assert.equal(canonicalJson(envelope), raw);
    assert.equal(envelope.schemaVersion, 1);
    assert.equal(envelope.kind, "quality-check-output-encrypted");
    assert.equal(envelope.format, QUALITY_ARTIFACT_ENCRYPTION_FORMAT);
    assert.equal(envelope.kdf.name, "scrypt");
    assert.equal(envelope.kdf.N, 32768);
    assert.equal(envelope.kdf.r, 8);
    assert.equal(envelope.kdf.p, 1);
    assert.equal(Buffer.from(envelope.kdf.salt, "base64").length, 16);
    assert.equal(envelope.cipher.name, "aes-256-gcm");
    assert.ok(envelope.ciphertext.length > 0);
    for (const secret of ["TOP-SECRET-STDOUT-42", "STDERR-SECRET-42", "ARG-SECRET-42", "outputTruncated"]) {
      assert.equal(raw.includes(secret), false, `открытый фрагмент не должен попадать в файл: ${secret}`);
    }
    const payloadRaw = decryptQualityArtifact(raw, PASSPHRASE);
    const payload = JSON.parse(payloadRaw) as { stdout: string; stderr: string; command: { args: string[] }; kind: string };
    assert.equal(payload.kind, "quality-check-output");
    assert.equal(payload.stdout, "TOP-SECRET-STDOUT-42\n");
    assert.equal(payload.stderr, "STDERR-SECRET-42");
    assert.deepEqual(payload.command.args, ["-c", "print('ARG-SECRET-42')"]);

    const pass = reviewQualityEvidence(verification, artifactDir, { passphrase: PASSPHRASE });
    assert.equal(pass.verdict, "PASS");
    assert.deepEqual(pass.findings, []);
    assert.deepEqual(
      evaluateQualityVerification(verification, { review: pass }),
      { status: "completed", reasons: [] },
    );

    for (const options of [undefined, { passphrase: "wrong-passphrase-2026" }]) {
      const review = reviewQualityEvidence(verification, artifactDir, options);
      assert.equal(review.verdict, "UNKNOWN");
      assert.ok(review.findings.length > 0);
      assert.ok(
        review.findings.every((finding) => finding.severity === "major" && finding.evidence.startsWith("evidence-integrity:")),
      );
      assert.equal(evaluateQualityVerification(verification, { review }).status, "blocked");
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("QUALITY-ARTIFACT-ENC-02: повреждённый конверт/шифртекст отклоняются, reviewer не бросает исключений", async () => {
  const workspace = makeWorkspace();
  const artifactDir = makeTempDir("quality-enc-tamper-");
  try {
    const runner: QualityRunner = async () => fakeResult();
    const verification = await runQualityVerification({
      workspaceDir: workspace,
      profile,
      artifactDir,
      runner,
      artifactPassphrase: PASSPHRASE,
    });
    const artifact = verification.artifacts[0];
    const originalRaw = fs.readFileSync(artifact.filePath, "utf8");
    const original = JSON.parse(originalRaw) as Record<string, unknown>;

    const tampered = structuredClone(original) as {
      cipher: { authTag: string; iv: string; name: string };
      ciphertext: string;
    } & Record<string, unknown>;
    tampered.cipher.authTag = Buffer.from(
      Buffer.from(tampered.cipher.authTag, "base64").map((byte, index) => (index === 0 ? byte ^ 1 : byte)),
    ).toString("base64");
    const tamperedRaw = canonicalJson(tampered);
    assert.throws(
      () => decryptQualityArtifact(tamperedRaw, PASSPHRASE),
      (error: unknown) => error instanceof QualityArtifactCryptoError && error.code === "QUALITY_ARTIFACT_DECRYPT_FAILED",
    );

    const extra = { ...structuredClone(original), open: "payload" };
    assert.throws(
      () => decryptQualityArtifact(canonicalJson(extra), PASSPHRASE),
      (error: unknown) => error instanceof QualityArtifactCryptoError && error.code === "QUALITY_ARTIFACT_ENVELOPE_INVALID",
    );

    const badSalt = structuredClone(original) as { kdf: { salt: string } } & Record<string, unknown>;
    badSalt.kdf.salt = Buffer.from("short").toString("base64");
    assert.throws(
      () => decryptQualityArtifact(canonicalJson(badSalt), PASSPHRASE),
      (error: unknown) => error instanceof QualityArtifactCryptoError && error.code === "QUALITY_ARTIFACT_ENVELOPE_INVALID",
    );

    // Перепривязываем подменённый конверт к новым sha/id, чтобы проверка дошла до расшифровки.
    const newSha = sha256Hex(tamperedRaw);
    const newId = `qa_${newSha}`;
    const newPath = path.join(artifactDir, `${newId}.json`);
    fs.writeFileSync(newPath, tamperedRaw, "utf8");
    verification.artifacts = [
      {
        ...artifact,
        id: newId,
        sha256: newSha,
        bytes: Buffer.byteLength(tamperedRaw, "utf8"),
        filePath: newPath,
      },
    ];
    verification.checks[0].outputArtifactId = newId;

    const review = reviewQualityEvidence(verification, artifactDir, { passphrase: PASSPHRASE });
    assert.equal(review.verdict, "UNKNOWN");
    assert.ok(review.findings.some((finding) => finding.evidence.includes("не удалось расшифровать")));
    assert.equal(review.findings.every((finding) => finding.severity === "major"), true);
    assert.equal(evaluateQualityVerification(verification, { review }).status, "blocked");

    const wrong = reviewQualityEvidence(verification, artifactDir, { passphrase: "wrong-passphrase-2026" });
    assert.equal(wrong.verdict, "UNKNOWN");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("QUALITY-ARTIFACT-ENC-03: невалидная фраза отклоняется до запуска runner и до создания артефактов", async () => {
  const workspace = makeWorkspace();
  const artifactDir = makeTempDir("quality-enc-invalid-");
  try {
    let calls = 0;
    const runner: QualityRunner = async () => {
      calls += 1;
      return fakeResult();
    };
    const invalid: unknown[] = ["", "short", " ".repeat(20), "a".repeat(1025), `${"a".repeat(12)}\0`];
    for (const artifactPassphrase of invalid) {
      await assert.rejects(
        runQualityVerification({
          workspaceDir: workspace,
          profile,
          artifactDir,
          runner,
          artifactPassphrase: artifactPassphrase as string,
        }),
        (error: unknown) =>
          error instanceof QualityArtifactCryptoError && error.code === "QUALITY_ARTIFACT_PASSPHRASE_INVALID",
      );
    }
    assert.equal(calls, 0);
    assert.deepEqual(fs.readdirSync(artifactDir), []);
    assert.equal(normalizeQualityArtifactPassphrase("a".repeat(12)), "a".repeat(12));
    for (const bad of invalid) {
      assert.throws(
        () => normalizeQualityArtifactPassphrase(bad),
        (error: unknown) =>
          error instanceof QualityArtifactCryptoError && error.code === "QUALITY_ARTIFACT_PASSPHRASE_INVALID",
      );
    }
    assert.throws(
      () => encryptQualityArtifact(canonicalJson({ ok: true }), "short"),
      (error: unknown) => error instanceof QualityArtifactCryptoError && error.code === "QUALITY_ARTIFACT_PASSPHRASE_INVALID",
    );
    assert.equal(normalizeQualityArtifactPassphrase(" a".repeat(20)), " a".repeat(20));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("QUALITY-ARTIFACT-ENC-04: без фразы сохраняется прежний открытый формат и совместимость reviewer", async () => {
  const workspace = makeWorkspace();
  const artifactDir = makeTempDir("quality-enc-plain-");
  try {
    const runner: QualityRunner = async () => fakeResult();
    const verification = await runQualityVerification({
      workspaceDir: workspace,
      profile,
      artifactDir,
      runner,
    });
    const raw = fs.readFileSync(verification.artifacts[0].filePath, "utf8");
    const parsed = JSON.parse(raw) as { kind: string; stdout: string };
    assert.equal(parsed.kind, "quality-check-output");
    assert.equal(parsed.stdout, "TOP-SECRET-STDOUT-42\n");
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, "ciphertext"), false);

    for (const options of [undefined, { passphrase: PASSPHRASE }]) {
      const review = reviewQualityEvidence(verification, artifactDir, options);
      assert.equal(review.verdict, "PASS");
      assert.deepEqual(
        evaluateQualityVerification(verification, { review }),
        { status: "completed", reasons: [] },
      );
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});
