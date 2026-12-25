/**
 * ORC-01: явная машина состояний задания.
 * Переход разрешает только сервер; текст модели не является источником статуса.
 */

export const JOB_STATUSES = [
  "queued",
  "running",
  "needs_input",
  "waiting_approval",
  "paused",
  "interrupted",
  "blocked",
  "failed",
  "cancelled",
  "completed",
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export const STAGE_STATUSES = [
  "pending",
  "running",
  "passed",
  "failed",
  "skipped_not_applicable",
  "cancelled",
  "unknown",
] as const;

export type StageStatus = (typeof STAGE_STATUSES)[number];

export const TERMINAL_JOB_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  "failed",
  "cancelled",
  "completed",
]);

/**
 * Упорядоченная таблица переходов. Выход из failed/completed/cancelled
 * возможен только через создание нового run с parentRunId, не мутацией старого.
 * Cancel разрешён из очереди, ожиданий, паузы и безопасно прерываемых стадий.
 */
export const ALLOWED_JOB_TRANSITIONS: Readonly<
  Record<JobStatus, readonly JobStatus[]>
> = {
  queued: ["running", "cancelled"],
  running: [
    "needs_input",
    "waiting_approval",
    "paused",
    "interrupted",
    "blocked",
    "failed",
    "cancelled",
    "completed",
  ],
  needs_input: ["queued", "cancelled"],
  waiting_approval: ["queued", "blocked", "cancelled"],
  paused: ["queued", "cancelled"],
  interrupted: ["queued", "blocked", "cancelled"],
  blocked: ["queued", "cancelled"],
  failed: [],
  cancelled: [],
  completed: [],
};

export function isJobStatus(value: unknown): value is JobStatus {
  return typeof value === "string" && (JOB_STATUSES as readonly string[]).includes(value);
}

export function isTerminalJobStatus(status: JobStatus): boolean {
  return TERMINAL_JOB_STATUSES.has(status);
}

export function canTransitionJobStatus(from: JobStatus, to: JobStatus): boolean {
  if (from === to) return false;
  return ALLOWED_JOB_TRANSITIONS[from].includes(to);
}

export function assertJobTransition(from: JobStatus, to: JobStatus): JobStatus {
  if (!canTransitionJobStatus(from, to)) {
    throw new Error(`FORBIDDEN_JOB_TRANSITION:${from}->${to}`);
  }
  return to;
}
