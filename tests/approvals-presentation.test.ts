import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalActionLabel,
  approvalStatusLabel,
  isApprovalDecidable,
  isApprovalRevocable,
} from "../lib/approvals-presentation";

test("подписи статусов и действий известны интерфейсу, неизвестные значения не теряются", () => {
  assert.equal(approvalStatusLabel("pending"), "Ожидает решения");
  assert.equal(approvalStatusLabel("consumed"), "Использовано");
  assert.equal(approvalStatusLabel("future_status"), "future_status");
  assert.equal(approvalActionLabel("file.apply_patch"), "Изменение файла");
  assert.equal(approvalActionLabel("command.run"), "Запуск команды");
  assert.equal(approvalActionLabel("custom.action"), "custom.action");
});

test("решение доступно только для pending с неистёкшим сроком", () => {
  const now = 1_000_000;
  assert.equal(isApprovalDecidable({ status: "pending", expiresAt: now + 1 }, now), true);
  assert.equal(isApprovalDecidable({ status: "pending", expiresAt: now }, now), false);
  assert.equal(isApprovalDecidable({ status: "pending", expiresAt: now - 1 }, now), false);
  for (const status of ["approved", "denied", "expired", "revoked", "consumed", "unknown"]) {
    assert.equal(isApprovalDecidable({ status, expiresAt: now + 60_000 }, now), false, status);
  }
});

test("нечисловые часы и срок не открывают доступ к решению", () => {
  assert.equal(isApprovalDecidable({ status: "pending", expiresAt: Number.NaN }, 1), false);
  assert.equal(isApprovalDecidable({ status: "pending", expiresAt: Infinity }, 1), false);
  assert.equal(isApprovalDecidable({ status: "pending", expiresAt: 10 }, Number.NaN), false);
});

test("отзыв доступен только для pending/approved с неистёкшим сроком", () => {
  const now = 1_000_000;
  assert.equal(isApprovalRevocable({ status: "pending", expiresAt: now + 1 }, now), true);
  assert.equal(isApprovalRevocable({ status: "approved", expiresAt: now + 1 }, now), true);
  assert.equal(isApprovalRevocable({ status: "pending", expiresAt: now }, now), false);
  assert.equal(isApprovalRevocable({ status: "approved", expiresAt: now - 1 }, now), false);
  assert.equal(isApprovalRevocable({ status: "pending", expiresAt: Number.NaN }, now), false);
  assert.equal(isApprovalRevocable({ status: "approved", expiresAt: now + 1 }, Number.NaN), false);
  for (const status of ["denied", "expired", "revoked", "consumed", "unknown"]) {
    assert.equal(isApprovalRevocable({ status, expiresAt: now + 60_000 }, now), false, status);
  }
});
