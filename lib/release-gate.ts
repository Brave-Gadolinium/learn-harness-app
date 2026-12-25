/**
 * ORC-03/ORC-04: детерминированная сводка готовности артефакта.
 * Принимает только структурированные доказательства исполнителя; свободный
 * текст модели и произвольный статус не могут сделать результат completed.
 */

export type CheckStatus = "passed" | "failed" | "unknown" | "not_applicable";

export type CheckEvidence = {
  checkId: string;
  required: boolean;
  status: CheckStatus;
  exitCode: number | null;
  outputArtifactId: string | null;
  cwdFingerprint: string;
  startedAt: string;
  endedAt: string;
  snapshotHash: string;
};

export type ReviewFinding = {
  severity: "critical" | "major" | "minor";
  file?: string;
  evidence: string;
};

export type ReviewEvidence = {
  verdict: "PASS" | "FIX_REQUIRED" | "UNKNOWN";
  findings: ReviewFinding[];
  reviewedSnapshotHash: string;
};

export type ReleaseGateInput = {
  /** Хеш точного проверяемого snapshot, на который должны ссылаться все доказательства. */
  snapshotHash: string;
  /** Утверждённые владельцем обязательные проверки профиля (не выводятся из слов модели). */
  requiredCheckIds: string[];
  checks: CheckEvidence[];
  review: ReviewEvidence | null;
  awaitingApproval?: boolean;
  blockingIssues?: string[];
  manualAcceptanceRequired?: boolean;
  manualAccepted?: boolean;
};

export type ReleaseDecisionStatus = "completed" | "blocked" | "failed";

export type ReleaseDecision = {
  status: ReleaseDecisionStatus;
  reasons: string[];
};

const SNAPSHOT_HASH_RE = /^[a-f0-9]{16,128}$/i;
export const QUALITY_ARTIFACT_ID_RE = /^qa_[a-f0-9]{64}$/;
const CWD_FINGERPRINT_RE = /^sha256:[a-f0-9]{64}$/;
const EVIDENCE_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isSnapshotHash(value: unknown): value is string {
  return typeof value === "string" && SNAPSHOT_HASH_RE.test(value);
}

/**
 * Доказательства harness фиксируют время только канонической UTC-строкой
 * `Date#toISOString()` с миллисекундами. Произвольный непустой текст или
 * несуществующая дата не подтверждают интервал выполнения проверки.
 */
export function isCanonicalEvidenceTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !EVIDENCE_TIMESTAMP_RE.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

export function isValidEvidenceInterval(startedAt: unknown, endedAt: unknown): boolean {
  if (!isCanonicalEvidenceTimestamp(startedAt) || !isCanonicalEvidenceTimestamp(endedAt)) return false;
  return Date.parse(endedAt) >= Date.parse(startedAt);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Возвращает completed только при полном наборе согласованных доказательств.
 * - failed: проваленная обязательная проверка/ревью FIX_REQUIRED или blocking finding;
 * - blocked: неизвестно, неполно, устарело, ждёт approve/ручную приёмку;
 * - completed: все условия выполнены на одном snapshot.
 */
export function evaluateReleaseGate(input: ReleaseGateInput): ReleaseDecision {
  const reasons: string[] = [];
  let failed = false;
  const block = (reason: string) => reasons.push(reason);
  const fail = (reason: string) => {
    failed = true;
    reasons.push(reason);
  };

  if (!isSnapshotHash(input.snapshotHash)) {
    block("Не задан корректный snapshotHash финального кандидата.");
  }

  const requiredIds = [...new Set(input.requiredCheckIds)].filter(isNonEmptyString);
  if (requiredIds.length === 0) {
    block("Не утверждено ни одной обязательной проверки профиля.");
  }
  if (requiredIds.length !== new Set(input.requiredCheckIds).size) {
    block("В списке обязательных проверок есть пустые идентификаторы.");
  }

  if (input.awaitingApproval === true) {
    block("Есть ожидающее подтверждение владельца или незавершённое применение.");
  }
  if (input.blockingIssues && input.blockingIssues.length > 0) {
    block(`Есть незакрытые блокирующие вопросы (${input.blockingIssues.length}).`);
  }
  if (input.manualAcceptanceRequired === true && input.manualAccepted !== true) {
    block("Требуется ручная приёмка по наблюдаемым критериям; она ещё не выполнена.");
  }

  const checksById = new Map<string, CheckEvidence[]>();
  const artifactOwners = new Map<string, string>();
  for (const check of input.checks) {
    if (!isNonEmptyString(check.checkId)) {
      block("Найдена проверка без checkId.");
      continue;
    }
    const list = checksById.get(check.checkId) ?? [];
    list.push(check);
    checksById.set(check.checkId, list);
    if (typeof check.outputArtifactId === "string" && QUALITY_ARTIFACT_ID_RE.test(check.outputArtifactId)) {
      const owner = artifactOwners.get(check.outputArtifactId);
      if (owner && owner !== check.checkId) {
        block(`Артефакт ${check.outputArtifactId} используется несколькими проверками (${owner}, ${check.checkId}); принадлежность доказательства неоднозначна.`);
      } else {
        artifactOwners.set(check.outputArtifactId, check.checkId);
      }
    }
  }

  for (const checkId of requiredIds) {
    const candidates = checksById.get(checkId) ?? [];
    if (candidates.length === 0) {
      block(`Обязательная проверка ${checkId} не имеет результата.`);
      continue;
    }
    if (candidates.length > 1) {
      block(`Обязательная проверка ${checkId} имеет несколько результатов; принадлежность доказательства неоднозначна.`);
      continue;
    }
    const check = candidates[0];
    if (check.required !== true) {
      block(`Проверка ${checkId} не отмечена обязательной в доказательстве.`);
    }
    if (!isSnapshotHash(check.snapshotHash) || check.snapshotHash !== input.snapshotHash) {
      block(`Проверка ${checkId} относится к другому или неизвестному snapshot.`);
    }
    if (!isNonEmptyString(check.outputArtifactId) || !QUALITY_ARTIFACT_ID_RE.test(check.outputArtifactId)) {
      block(`Проверка ${checkId} не имеет корректного идентификатора сохранённого артефакта вывода (qa_<sha256>).`);
    }
    if (!isNonEmptyString(check.cwdFingerprint) || !CWD_FINGERPRINT_RE.test(check.cwdFingerprint)) {
      block(`Проверка ${checkId} не подтверждает рабочую копию корректным cwdFingerprint (sha256:<64 hex>).`);
    }
    if (!isValidEvidenceInterval(check.startedAt, check.endedAt)) {
      block(`Проверка ${checkId} не имеет корректного UTC-интервала выполнения в формате toISOString() (endedAt не раньше startedAt).`);
    }

    switch (check.status) {
      case "passed":
        if (check.exitCode !== 0) {
          block(`Проверка ${checkId} отмечена passed, но exitCode не равен 0.`);
        }
        break;
      case "failed":
        fail(`Обязательная проверка ${checkId} завершилась с ошибкой.`);
        break;
      case "unknown":
        block(`Результат обязательной проверки ${checkId} неизвестен.`);
        break;
      case "not_applicable":
        block(`Обязательная проверка ${checkId} не применима к задаче и не может удовлетворять gate.`);
        break;
      default:
        block(`Проверка ${checkId} имеет недопустимый статус.`);
    }
  }

  for (const check of input.checks) {
    if (check.required === true && !requiredIds.includes(check.checkId)) {
      block(`Обязательная проверка ${check.checkId} отсутствует в утверждённом профиле.`);
    }
  }

  if (!input.review) {
    block("Отсутствует независимое ревью.");
  } else {
    const review = input.review;
    if (review.verdict === "UNKNOWN") {
      block("Вердикт ревью неизвестен (UNKNOWN).");
    } else if (review.verdict === "FIX_REQUIRED") {
      fail("Ревью требует исправлений (FIX_REQUIRED).");
    } else if (review.verdict === "PASS") {
      if (!isSnapshotHash(review.reviewedSnapshotHash) || review.reviewedSnapshotHash !== input.snapshotHash) {
        block("Ревью относится к другому или неизвестному snapshot.");
      }
      if (!Array.isArray(review.findings)) {
        block("Ревью не содержит структурированного списка замечаний.");
      } else {
        const blocking = review.findings.filter(
          (finding) => finding && (finding.severity === "critical" || finding.severity === "major"),
        );
        if (blocking.length > 0) {
          block("Ревью PASS содержит critical/major замечания и недействительно.");
        }
        const invalidSeverity = review.findings.some(
          (finding) =>
            !finding ||
            (finding.severity !== "critical" && finding.severity !== "major" && finding.severity !== "minor"),
        );
        if (invalidSeverity) {
          block("Ревью содержит замечание с недопустимой важностью (severity).");
        }
        if (review.findings.some((finding) => !finding || !isNonEmptyString(finding.evidence))) {
          block("Ревью содержит замечание без доказательства (evidence).");
        }
      }
    } else {
      block("Вердикт ревью имеет недопустимое значение.");
    }
  }

  if (reasons.length === 0) {
    return { status: "completed", reasons: [] };
  }
  return { status: failed ? "failed" : "blocked", reasons };
}
