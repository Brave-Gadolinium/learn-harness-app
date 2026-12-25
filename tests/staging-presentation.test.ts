import assert from "node:assert/strict";
import test from "node:test";
import {
  applyJobBody,
  findActiveStagingApply,
  findStagingApprovals,
  formatStagingBytes,
  isStagingEditable,
  prepareApplyJobBody,
  stagingChangeLabel,
  stagingStatusLabel,
} from "../lib/staging-presentation";

test("STAGING-UI: подписи статусов, изменений и размеров", () => {
  assert.equal(stagingStatusLabel("open"), "Открыта");
  assert.equal(stagingStatusLabel("applied"), "Применена");
  assert.equal(stagingStatusLabel("discarded"), "Отменена");
  assert.equal(stagingStatusLabel("unknown"), "unknown");
  assert.equal(stagingChangeLabel("added"), "Добавлен");
  assert.equal(stagingChangeLabel("modified"), "Изменён");
  assert.equal(stagingChangeLabel("deleted"), "Удалён");
  assert.equal(stagingChangeLabel("renamed"), "renamed");
  assert.equal(isStagingEditable("open"), true);
  assert.equal(isStagingEditable("applied"), false);
  assert.equal(isStagingEditable("discarded"), false);
  assert.equal(formatStagingBytes(null), "—");
  assert.equal(formatStagingBytes(0), "0 Б");
  assert.equal(formatStagingBytes(1023), "1023 Б");
  assert.equal(formatStagingBytes(1536), "1.5 КБ");
  assert.equal(formatStagingBytes(1024 * 1024), "1.0 МБ");
});

test("STAGING-UI: одобрение отбирается только по действию, stagingId и текущему diffHash", () => {
  const approvals = [
    {
      id: "apr_wrong_action",
      action: "command.run",
      status: "approved",
      args: { stagingId: "stg-1", diffHash: "hash-1" },
    },
    {
      id: "apr_old_hash",
      action: "file.apply_patch",
      status: "approved",
      args: { stagingId: "stg-1", diffHash: "hash-old" },
    },
    {
      id: "apr_other_staging",
      action: "file.apply_patch",
      status: "approved",
      args: { stagingId: "stg-2", diffHash: "hash-1" },
    },
    {
      id: "apr_wrong_status",
      action: "file.apply_patch",
      status: "consumed",
      args: { stagingId: "stg-1", diffHash: "hash-1" },
    },
    {
      id: "apr_bad_args",
      action: "file.apply_patch",
      status: "approved",
      args: ["stg-1", "hash-1"],
    },
    {
      id: "apr_pending_newest",
      action: "file.apply_patch",
      status: "pending",
      args: { stagingId: "stg-1", diffHash: "hash-1", workspaceRoot: "D:/work" },
    },
    {
      id: "apr_approved_newest",
      action: "file.apply_patch",
      status: "approved",
      args: { stagingId: "stg-1", diffHash: "hash-1", workspaceRoot: "D:/work" },
    },
    {
      id: "apr_pending_older",
      action: "file.apply_patch",
      status: "pending",
      args: { stagingId: "stg-1", diffHash: "hash-1" },
    },
    {
      id: "apr_approved_older",
      action: "file.apply_patch",
      status: "approved",
      args: { stagingId: "stg-1", diffHash: "hash-1" },
    },
  ];
  const matched = findStagingApprovals(approvals, "stg-1", "hash-1");
  assert.equal(matched.pending?.id, "apr_pending_newest");
  assert.equal(matched.approved?.id, "apr_approved_newest");

  const none = findStagingApprovals(approvals, "stg-1", "hash-changed");
  assert.equal(none.pending, null);
  assert.equal(none.approved, null);
});

test("STAGING-UI: тела заданий prepare и apply содержат только разрешённые поля", () => {
  assert.deepEqual(prepareApplyJobBody("stg-1"), {
    kind: "agent",
    input: { action: "workspace.prepare_apply", stagingId: "stg-1" },
  });
  assert.deepEqual(applyJobBody("stg-1", "apr-1"), {
    kind: "agent",
    input: { action: "workspace.apply", stagingId: "stg-1", approvalId: "apr-1" },
  });
});

test("STAGING-UI: кнопка отката получает только активное применение", () => {
  const applies = [
    { id: "apply-old", stagingId: "stg-1", status: "rolled_back" },
    { id: "apply-active", stagingId: "stg-1", status: "applied" },
    { id: "apply-other", stagingId: "stg-1", status: "rolled_back" },
  ];
  assert.equal(findActiveStagingApply(applies)?.id, "apply-active");
  assert.equal(findActiveStagingApply(applies.filter((item) => item.status !== "applied")), null);
  assert.equal(findActiveStagingApply([]), null);
  assert.equal(findActiveStagingApply(null), null);
  assert.equal(findActiveStagingApply(undefined), null);
});
