import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateReleaseGate,
  isCanonicalEvidenceTimestamp,
  isValidEvidenceInterval,
  type CheckEvidence,
  type ReleaseGateInput,
  type ReviewEvidence,
} from "../lib/release-gate";

const SNAP = "a".repeat(64);
const OTHER = "b".repeat(64);
const UNIT_ARTIFACT = `qa_${"1".repeat(64)}`;
const TYPECHECK_ARTIFACT = `qa_${"2".repeat(64)}`;
const CWD_FINGERPRINT = `sha256:${"c".repeat(64)}`;

function check(overrides: Partial<CheckEvidence> = {}): CheckEvidence {
  return {
    checkId: "unit",
    required: true,
    status: "passed",
    exitCode: 0,
    outputArtifactId: UNIT_ARTIFACT,
    cwdFingerprint: CWD_FINGERPRINT,
    startedAt: "2026-12-25T09:00:00.000Z",
    endedAt: "2026-12-25T09:00:02.000Z",
    snapshotHash: SNAP,
    ...overrides,
  };
}

function review(overrides: Partial<ReviewEvidence> = {}): ReviewEvidence {
  return {
    verdict: "PASS",
    findings: [{ severity: "minor", file: "lib/a.ts", evidence: "необязательное замечание" }],
    reviewedSnapshotHash: SNAP,
    ...overrides,
  };
}

function input(overrides: Partial<ReleaseGateInput> = {}): ReleaseGateInput {
  return {
    snapshotHash: SNAP,
    requiredCheckIds: ["unit", "typecheck"],
    checks: [
      check(),
      check({ checkId: "typecheck", outputArtifactId: TYPECHECK_ARTIFACT, exitCode: 0 }),
    ],
    review: review(),
    ...overrides,
  };
}

test("ORC-04: все обязательные проверки и ревью на одном snapshot => completed", () => {
  const decision = evaluateReleaseGate(input());
  assert.deepEqual(decision, { status: "completed", reasons: [] });
});

test("ORC-04: test exit 1 или FIX_REQUIRED исключают completed статусом failed", () => {
  const failedCheck = evaluateReleaseGate(input({ checks: [check({ status: "failed", exitCode: 1 }), check({ checkId: "typecheck" })] }));
  assert.equal(failedCheck.status, "failed");
  assert.match(failedCheck.reasons.join(" "), /unit/);

  const falsePassed = evaluateReleaseGate(input({ checks: [check({ status: "passed", exitCode: 1 }), check({ checkId: "typecheck" })] }));
  assert.equal(falsePassed.status, "blocked");

  const fixRequired = evaluateReleaseGate(input({ review: review({ verdict: "FIX_REQUIRED" }) }));
  assert.equal(fixRequired.status, "failed");
});

test("ORC-04: отсутствующий/unknown результат, not_applicable и пустой вывод блокируют completed", () => {
  const missing = evaluateReleaseGate(input({ checks: [check()] }));
  assert.equal(missing.status, "blocked");
  assert.match(missing.reasons.join(" "), /typecheck/);

  const unknown = evaluateReleaseGate(input({ checks: [check(), check({ checkId: "typecheck", status: "unknown", exitCode: null })] }));
  assert.equal(unknown.status, "blocked");

  const notApplicable = evaluateReleaseGate(input({ checks: [check(), check({ checkId: "typecheck", status: "not_applicable", exitCode: 0 })] }));
  assert.equal(notApplicable.status, "blocked");

  const noOutput = evaluateReleaseGate(input({ checks: [check(), check({ checkId: "typecheck", outputArtifactId: null })] }));
  assert.equal(noOutput.status, "blocked");

  const noChecks = evaluateReleaseGate(input({ checks: [] }));
  assert.equal(noChecks.status, "blocked");
  assert.match(noChecks.reasons.join(" "), /не имеет результата/);
});

test("ORC-04: review UNKNOWN, critical/major finding, другой snapshot исключают completed", () => {
  assert.equal(evaluateReleaseGate(input({ review: review({ verdict: "UNKNOWN" }) })).status, "blocked");
  assert.equal(evaluateReleaseGate(input({ review: null })).status, "blocked");
  assert.equal(evaluateReleaseGate(input({ review: review({ verdict: "PASS", reviewedSnapshotHash: OTHER }) })).status, "blocked");
  assert.equal(evaluateReleaseGate(input({ review: review({ verdict: "PASS", findings: [{ severity: "critical", evidence: "дефект" }] }) })).status, "blocked");
  assert.equal(evaluateReleaseGate(input({ review: review({ verdict: "PASS", findings: [{ severity: "major", evidence: "дефект" }] }) })).status, "blocked");
  assert.equal(evaluateReleaseGate(input({ review: review({ verdict: "PASS", findings: [{ severity: "minor", evidence: "" }] }) })).status, "blocked");
});

test("ORC-04: несовпадающий snapshot или дубликат доказательства блокируют gate", () => {
  const mismatch = evaluateReleaseGate(input({ checks: [check({ snapshotHash: OTHER }), check({ checkId: "typecheck" })] }));
  assert.equal(mismatch.status, "blocked");
  assert.match(mismatch.reasons.join(" "), /snapshot/);

  const duplicate = evaluateReleaseGate(input({ checks: [check(), check(), check({ checkId: "typecheck" })] }));
  assert.equal(duplicate.status, "blocked");

  const extraRequired = evaluateReleaseGate(input({ checks: [check(), check({ checkId: "typecheck" }), check({ checkId: "lint" })], requiredCheckIds: ["unit", "typecheck"] }));
  assert.equal(extraRequired.status, "blocked");

  const notRequired = evaluateReleaseGate(input({ checks: [check({ required: false }), check({ checkId: "typecheck" })] }));
  assert.equal(notRequired.status, "blocked");
});

test("ORC-04: pending approval, blocking issues и ручная приемка не дают completed", () => {
  assert.equal(evaluateReleaseGate(input({ awaitingApproval: true })).status, "blocked");
  assert.equal(evaluateReleaseGate(input({ blockingIssues: ["открытый вопрос"] })).status, "blocked");
  assert.equal(evaluateReleaseGate(input({ manualAcceptanceRequired: true, manualAccepted: false })).status, "blocked");
  assert.equal(evaluateReleaseGate(input({ manualAcceptanceRequired: true, manualAccepted: true })).status, "completed");
  assert.equal(evaluateReleaseGate(input({ snapshotHash: "" })).status, "blocked");
  assert.equal(evaluateReleaseGate(input({ requiredCheckIds: [] })).status, "blocked");
});

test("ORC-04: некорректные id артефакта, cwdFingerprint или интервал проверки блокируют gate", () => {
  for (const outputArtifactId of ["artifact-unit-1", "qa_short", `qa_${"A".repeat(64)}`, `${UNIT_ARTIFACT}/../x`]) {
    const decision = evaluateReleaseGate(input({ checks: [check({ outputArtifactId }), check({ checkId: "typecheck", outputArtifactId: TYPECHECK_ARTIFACT })] }));
    assert.equal(decision.status, "blocked", outputArtifactId);
    assert.match(decision.reasons.join(" "), /артефакта вывода/);
  }

  for (const cwdFingerprint of ["cwd:fixture:1", `sha256:${"C".repeat(64)}`, `sha256:${"c".repeat(63)}`, `sha256:${"c".repeat(64)} `]) {
    const decision = evaluateReleaseGate(input({ checks: [check({ cwdFingerprint }), check({ checkId: "typecheck", outputArtifactId: TYPECHECK_ARTIFACT })] }));
    assert.equal(decision.status, "blocked", cwdFingerprint);
    assert.match(decision.reasons.join(" "), /cwdFingerprint/);
  }

  const badIntervals = [
    { startedAt: "вчера", endedAt: "2026-12-25T09:00:02.000Z" },
    { startedAt: "2026-12-25T09:00:00.000Z", endedAt: "2026-12-25 09:00:02" },
    { startedAt: "2026-02-30T09:00:00.000Z", endedAt: "2026-12-25T09:00:02.000Z" },
    { startedAt: "2026-12-25T09:00:00+00:00", endedAt: "2026-12-25T09:00:02.000Z" },
    { startedAt: "2026-12-25T09:00:03.000Z", endedAt: "2026-12-25T09:00:02.000Z" },
  ];
  for (const interval of badIntervals) {
    const decision = evaluateReleaseGate(input({ checks: [check(interval), check({ checkId: "typecheck", outputArtifactId: TYPECHECK_ARTIFACT })] }));
    assert.equal(decision.status, "blocked", JSON.stringify(interval));
    assert.match(decision.reasons.join(" "), /UTC-интервала/);
  }

  assert.equal(isCanonicalEvidenceTimestamp("2026-12-25T09:00:00.000Z"), true);
  assert.equal(isCanonicalEvidenceTimestamp("2026-12-25T09:00:00Z"), false);
  assert.equal(isValidEvidenceInterval("2026-12-25T09:00:00.000Z", "2026-12-25T09:00:00.000Z"), true);
});

test("ORC-04: общий артефакт у разных проверок и недопустимая severity ревью блокируют gate", () => {
  const sharedArtifact = evaluateReleaseGate(
    input({ checks: [check(), check({ checkId: "typecheck", outputArtifactId: UNIT_ARTIFACT })] }),
  );
  assert.equal(sharedArtifact.status, "blocked");
  assert.match(sharedArtifact.reasons.join(" "), /несколькими проверками/);

  const extraOptionalShared = evaluateReleaseGate(
    input({
      checks: [
        check(),
        check({ checkId: "typecheck", outputArtifactId: TYPECHECK_ARTIFACT }),
        check({ checkId: "lint", required: false, outputArtifactId: UNIT_ARTIFACT }),
      ],
    }),
  );
  assert.equal(extraOptionalShared.status, "blocked");
  assert.match(extraOptionalShared.reasons.join(" "), /несколькими проверками/);

  for (const severity of ["blocker", "", "CRITICAL", null, undefined]) {
    const decision = evaluateReleaseGate(
      input({ review: review({ findings: [{ severity: severity as "minor", evidence: "замечание" }] }) }),
    );
    assert.equal(decision.status, "blocked", String(severity));
    assert.match(decision.reasons.join(" "), /важностью/);
  }

  const nullFinding = evaluateReleaseGate(
    input({ review: review({ findings: [null as unknown as ReviewEvidence["findings"][number]] }) }),
  );
  assert.equal(nullFinding.status, "blocked");
  assert.match(nullFinding.reasons.join(" "), /важностью/);
});
