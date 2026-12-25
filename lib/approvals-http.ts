import { apiError } from "./api-security";
import { ApprovalError } from "./approvals";

const STATUS_BY_CODE: Record<string, number> = {
  APPROVAL_NOT_FOUND: 404,
  APPROVAL_SESSION_MISMATCH: 403,
  APPROVAL_SESSION_REVOKED: 403,
  APPROVAL_INPUT_INVALID: 422,
  APPROVAL_ALREADY_EXISTS: 409,
  APPROVAL_NOT_APPROVED: 409,
  APPROVAL_NOT_CONSUMED: 409,
  APPROVAL_DENIED: 409,
  APPROVAL_EXPIRED: 409,
  APPROVAL_REVOKED: 409,
  APPROVAL_ALREADY_CONSUMED: 409,
  APPROVAL_BINDING_MISMATCH: 409,
  APPROVAL_INTEGRITY_FAILED: 409,
  APPROVAL_EPOCH_MISMATCH: 409,
  APPROVAL_RUN_INACTIVE: 409,
  CONCURRENT_APPROVAL_UPDATE: 409,
};

/** Безопасное отображение ошибок approvals в HTTP без stack trace и внутренних деталей. */
export function approvalErrorResponse(error: unknown): Response {
  if (error instanceof ApprovalError) {
    return apiError(
      STATUS_BY_CODE[error.code] ?? 409,
      error.code,
      error.message,
    );
  }
  return apiError(500, "INTERNAL_ERROR", "Внутренняя ошибка обработки согласования.");
}

export const APPROVAL_BINDING_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;
