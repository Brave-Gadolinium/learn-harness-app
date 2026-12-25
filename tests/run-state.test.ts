import test from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_JOB_TRANSITIONS,
  JOB_STATUSES,
  STAGE_STATUSES,
  assertJobTransition,
  canTransitionJobStatus,
  isJobStatus,
  isTerminalJobStatus,
  type JobStatus,
} from "../lib/run-state";

test("ORC-01: разрешены только переходы из утверждённой таблицы", () => {
  for (const from of JOB_STATUSES) {
    for (const to of JOB_STATUSES) {
      const expected = (ALLOWED_JOB_TRANSITIONS[from] as readonly JobStatus[]).includes(to);
      assert.equal(canTransitionJobStatus(from, to), expected, `${from} -> ${to}`);
      if (from === to) assert.equal(expected, false, "self-transition запрещён");
    }
  }
  assert.equal(canTransitionJobStatus("queued", "running"), true);
  assert.equal(canTransitionJobStatus("running", "completed"), true);
  assert.equal(canTransitionJobStatus("waiting_approval", "blocked"), true);
  assert.equal(canTransitionJobStatus("interrupted", "queued"), true);
  assert.equal(canTransitionJobStatus("interrupted", "blocked"), true);
  assert.equal(canTransitionJobStatus("blocked", "queued"), true);
});

test("ORC-01: ложный completed из запрещённого состояния невозможен", () => {
  for (const from of ["queued", "needs_input", "waiting_approval", "paused", "interrupted", "blocked", "failed", "cancelled"] as const) {
    assert.equal(canTransitionJobStatus(from, "completed"), false, `${from} -> completed запрещён`);
  }
  assert.throws(() => assertJobTransition("failed", "completed"), /FORBIDDEN_JOB_TRANSITION:failed->completed/);
  assert.throws(() => assertJobTransition("cancelled", "running"), /FORBIDDEN_JOB_TRANSITION:cancelled->running/);
  assert.throws(() => assertJobTransition("blocked", "completed"), /FORBIDDEN_JOB_TRANSITION:blocked->completed/);
  assert.equal(assertJobTransition("running", "blocked"), "blocked");
});

test("ORC-01: терминальные статусы неизменяемы, отмена доступна из ожиданий и очереди", () => {
  assert.deepEqual([...JOB_STATUSES].filter(isTerminalJobStatus).sort(), ["cancelled", "completed", "failed"]);
  for (const terminal of ["completed", "failed", "cancelled"] as const) {
    for (const to of JOB_STATUSES) {
      assert.equal(canTransitionJobStatus(terminal, to), false, `${terminal} -> ${to}`);
    }
  }
  for (const from of ["queued", "running", "needs_input", "waiting_approval", "paused", "interrupted", "blocked"] as const) {
    assert.equal(canTransitionJobStatus(from, "cancelled"), true, `cancel из ${from}`);
  }
  assert.equal(isJobStatus("running"), true);
  assert.equal(isJobStatus("completed_by_model"), false);
  assert.equal(isJobStatus(undefined), false);
  assert.ok(STAGE_STATUSES.includes("unknown"));
  assert.ok(STAGE_STATUSES.includes("skipped_not_applicable"));
});
