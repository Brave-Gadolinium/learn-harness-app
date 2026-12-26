import path from "node:path";
import type { AppDatabase } from "../app-db";
import type { JobHandler, JobHandlerOutcome } from "../jobs/worker";
import { getStagingTreeDirForVerification } from "../workspace/staging";
import {
  QualityHarnessError,
  evaluateQualityVerification,
  runQualityVerification,
  type QualityRunner,
  type QualityVerification,
} from "./harness";
import { resolveQualityProfile, isQualityProfileId } from "./profiles";
import { QualitySnapshotError } from "./snapshot";
import type { ReleaseDecision, ReviewEvidence } from "../release-gate";
import { EVIDENCE_REVIEWER_ID, reviewQualityEvidence } from "./evidence";
import { QualityArtifactCryptoError } from "./artifact-crypto";
import {
  QUALITY_ARTIFACT_PASSPHRASE_FILE_ENV,
  SecretFileError,
  resolvePassphraseSource,
} from "../secret-file";

/**
 * Worker-handler независимой проверки staging-дерева.
 *
 * - Вход задания строгий: только action=verify-staging, stagingId и profileId
 *   из серверного allowlist. Модель/HTTP не могут передать команду или cwd.
 * - Проверка идёт только по открытой staging-сессии, а не по рабочей области.
 * - Ревью не принимается из задания. После проверок серверный детерминированный
 *   ревьюер `server:evidence-integrity-v1` независимо перечитывает артефакты с
 *   диска и подтверждает их целостность; PASS возможен только при отсутствии
 *   расхождений и завершённой проверке. Это не смысловое ревью кода ORC-02.
 * - Результат задания содержит компактную сводку доказательств и решение gate;
 *   полный вывод лежит в адресуемых артефактах qa_<sha> в dataDir/quality-artifacts.
 */

const STAGING_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/;
const ALLOWED_INPUT_KEYS = new Set(["action", "stagingId", "profileId"]);

export type QualityEvaluationHandlerOptions = {
  runner?: QualityRunner;
  now?: () => number;
  /** Opt-in фраза для шифрования артефактов; по умолчанию читается QUALITY_ARTIFACT_PASSPHRASE или файл из QUALITY_ARTIFACT_PASSPHRASE_FILE (обычный текст либо DPAPI CurrentUser). */
  artifactPassphrase?: string;
};

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function blocked(errorCode: string, errorMessage: string): JobHandlerOutcome {
  return { status: "blocked", errorCode, errorMessage: errorMessage.slice(0, 300) };
}

function artifactRootFor(db: AppDatabase): string | null {
  const name = db.name;
  if (typeof name !== "string" || name.length === 0 || name === ":memory:") return null;
  try {
    return path.join(path.dirname(path.resolve(name)), "quality-artifacts");
  } catch {
    return null;
  }
}

function compactVerification(verification: QualityVerification) {
  return {
    schemaVersion: verification.schemaVersion,
    profileId: verification.profileId,
    profileVersion: verification.profileVersion,
    snapshotHash: verification.snapshotHash,
    requiredCheckIds: verification.requiredCheckIds,
    checks: verification.checks,
    artifacts: verification.artifacts.map((artifact) => ({
      id: artifact.id,
      sha256: artifact.sha256,
      checkId: artifact.checkId,
      bytes: artifact.bytes,
    })),
    startedAt: verification.startedAt,
    endedAt: verification.endedAt,
    aborted: verification.aborted,
  };
}

export function createQualityEvaluationHandler(options: QualityEvaluationHandlerOptions = {}): JobHandler {
  return async (context) => {
    const input = context.job.input;
    if (!plainRecord(input) || Object.keys(input).some((key) => !ALLOWED_INPUT_KEYS.has(key))) {
      return blocked(
        "QUALITY_JOB_INPUT_INVALID",
        "Задание проверки качества должно содержать только action, stagingId и profileId.",
      );
    }
    if (input.action !== "verify-staging") {
      return blocked("UNSUPPORTED_EVALUATION_ACTION", "Для evaluation разрешено только действие verify-staging.");
    }
    if (typeof input.stagingId !== "string" || !STAGING_ID_RE.test(input.stagingId)) {
      return blocked("QUALITY_JOB_INPUT_INVALID", "stagingId задания проверки качества некорректен.");
    }
    if (!isQualityProfileId(input.profileId)) {
      return blocked("UNSUPPORTED_QUALITY_PROFILE", "Профиль проверок не входит в серверный allowlist.");
    }
    const profile = resolveQualityProfile(input.profileId);
    if (!profile) {
      return blocked("UNSUPPORTED_QUALITY_PROFILE", "Профиль проверок не входит в серверный allowlist.");
    }

    const workspaceDir = getStagingTreeDirForVerification(context.db, input.stagingId);
    if (!workspaceDir) {
      return blocked(
        "QUALITY_STAGING_UNAVAILABLE",
        "Открытая staging-сессия не найдена или её дерево повреждено/является ссылкой.",
      );
    }
    const artifactDir = artifactRootFor(context.db);
    if (!artifactDir) {
      return blocked("QUALITY_STORAGE_UNAVAILABLE", "Не удалось определить каталог артефактов проверки.");
    }

    context.progress({
      stageId: "quality-checks",
      status: "running",
      output: { stagingId: input.stagingId, profileId: profile.id, profileVersion: profile.version },
      checkpoint: { stagingId: input.stagingId, profileId: profile.id },
    });

    let artifactPassphrase: string | undefined;
    try {
      artifactPassphrase =
        options.artifactPassphrase !== undefined
          ? options.artifactPassphrase
          : resolvePassphraseSource(
              process.env,
              "QUALITY_ARTIFACT_PASSPHRASE",
              QUALITY_ARTIFACT_PASSPHRASE_FILE_ENV,
              { emptyValueMeansUnset: true },
            )?.value;
    } catch (error) {
      if (error instanceof SecretFileError) {
        return blocked(`QUALITY_HARNESS_${error.code}`, error.message);
      }
      throw error;
    }
    let verification: QualityVerification;
    try {
      verification = await runQualityVerification({
        workspaceDir,
        profile,
        artifactDir,
        signal: context.signal,
        ...(options.runner ? { runner: options.runner } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(artifactPassphrase !== undefined ? { artifactPassphrase } : {}),
      });
    } catch (error) {
      if (error instanceof QualityArtifactCryptoError) {
        return blocked(
          `QUALITY_HARNESS_${error.code}`,
          error.message || "Не удалось применить шифрование артефактов проверки.",
        );
      }
      if (error instanceof QualityHarnessError) {
        return blocked(
          `QUALITY_HARNESS_${error.code}`,
          error.message || "Независимая проверка качества не выполнена.",
        );
      }
      if (error instanceof QualitySnapshotError) {
        return blocked("QUALITY_SNAPSHOT_INVALID", error.message || "Снимок staging не прошёл проверку.");
      }
      throw error;
    }

    let reviewRequired = true;
    let review: ReviewEvidence;
    try {
      // PASS из задания не принимается: ревью строит только доверенный серверный
      // ревьюер, перечитывающий артефакты с диска внутри artifactDir.
      review = reviewQualityEvidence(
        verification,
        artifactDir,
        artifactPassphrase !== undefined ? { passphrase: artifactPassphrase } : undefined,
      );
      reviewRequired = false;
    } catch {
      return blocked("QUALITY_EVIDENCE_REVIEW_FAILED", "Не удалось независимо проверить артефакты доказательств.");
    }

    let decision: ReleaseDecision;
    try {
      decision = evaluateQualityVerification(verification, { review });
    } catch {
      return blocked("QUALITY_GATE_EVALUATION_FAILED", "Не удалось вычислить решение quality gate.");
    }

    const result = {
      schemaVersion: 1,
      kind: "quality-verification",
      jobId: context.job.id,
      stagingId: input.stagingId,
      verification: compactVerification(verification),
      decision,
      reviewRequired,
      reviewer: EVIDENCE_REVIEWER_ID,
      review,
    };

    const stageStatus =
      decision.status === "completed" ? "passed" : decision.status === "failed" ? "failed" : "unknown";
    context.progress({
      stageId: "quality-gate",
      status: stageStatus,
      output: {
        snapshotHash: verification.snapshotHash,
        decision: decision.status,
        reasons: decision.reasons,
      },
      checkpoint: {
        stagingId: input.stagingId,
        profileId: profile.id,
        snapshotHash: verification.snapshotHash,
        gateStatus: decision.status,
      },
    });

    const reasonText = decision.reasons.join("; ").slice(0, 300);
    if (decision.status === "completed") {
      return { status: "completed", result };
    }
    if (decision.status === "failed") {
      return {
        status: "failed",
        errorCode: "QUALITY_GATE_FAILED",
        errorMessage: reasonText || "Обязательная проверка завершилась с ошибкой.",
        result,
      };
    }
    return {
      status: "blocked",
      errorCode: "QUALITY_GATE_BLOCKED",
      errorMessage: reasonText || "Quality gate заблокирован до получения полных доказательств.",
      result,
    };
  };
}

export const qualityEvaluationHandler: JobHandler = createQualityEvaluationHandler();
