import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256Hex } from "../canonical-json";
import { QUALITY_ARTIFACT_ID_RE, isValidEvidenceInterval, type ReviewEvidence } from "../release-gate";
import type { QualityVerification } from "./harness";
import { decryptQualityArtifact } from "./artifact-crypto";

/**
 * Детерминированный независимый ревьюер целостности доказательств.
 *
 * Он НЕ оценивает качество кода и не заменяет смысловое ревью роли-ревьюера
 * ORC-02. Он независимо перечитывает с диска артефакты, которые harness
 * сохранил после запуска проверок, и подтверждает, что:
 *   - каждая проверка имеет ровно один артефакт qa_<sha>;
 *   - содержимое артефакта совпадает с его sha256/id и каноническим JSON;
 *   - артефакт относится к тому же snapshotHash, checkId и интервалу времени;
 *   - cwdFingerprint пересчитывается из сохранённого cwd и snapshotHash;
 *   - passed/failed-статус согласован с runner.status/exitCode в артефакте.
 *
 * PASS возвращается только при полном отсутствии расхождений. Любое
 * расхождение или прерванная проверка дают UNKNOWN с major-замечанием, что
 * блокирует completed в evaluateReleaseGate. Проверка не бросает исключений
 * на повреждённые/отсутствующие файлы и не доверяет путям из verification:
 * файл читается только по id внутри переданного сервером artifactDir.
 */

export const EVIDENCE_REVIEWER_ID = "server:evidence-integrity-v1" as const;

const SNAPSHOT_HASH_RE = /^[a-f0-9]{64}$/;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
const MAX_ISSUES = 32;

type ArtifactPayload = {
  schemaVersion: unknown;
  kind: unknown;
  checkId: unknown;
  snapshotHash: unknown;
  cwd: unknown;
  startedAt: unknown;
  endedAt: unknown;
  runner: {
    status: unknown;
    exitCode: unknown;
    error: unknown;
  } | null;
  stdout: unknown;
  stderr: unknown;
};

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function reviewQualityEvidence(
  verification: QualityVerification,
  artifactDir: string,
  options?: { passphrase?: string },
): ReviewEvidence {
  const issues: string[] = [];
  const add = (message: string) => {
    if (issues.length < MAX_ISSUES) issues.push(message);
  };
  const snapshotHash = typeof verification.snapshotHash === "string" ? verification.snapshotHash : "";
  if (!SNAPSHOT_HASH_RE.test(snapshotHash)) {
    add("Не задан корректный snapshotHash (ожидается sha256).");
  }
  if (verification.aborted !== false) {
    add("Проверка была прервана; доказательства неполны.");
  }

  const checks = Array.isArray(verification.checks) ? verification.checks : [];
  const artifacts = Array.isArray(verification.artifacts) ? verification.artifacts : [];
  if (checks.length === 0) {
    add("Версификация не содержит результатов проверок.");
  }
  if (artifacts.length !== checks.length) {
    add(`Число артефактов (${artifacts.length}) не совпадает с числом проверок (${checks.length}).`);
  }

  let resolvedArtifactDir: string;
  try {
    resolvedArtifactDir = path.resolve(artifactDir);
  } catch {
    add("Не удалось определить каталог артефактов.");
    resolvedArtifactDir = "";
  }

  const checkIds = new Set<string>();
  for (const check of checks) {
    if (typeof check.checkId !== "string" || check.checkId.length === 0) {
      add("Найдена проверка без checkId.");
      continue;
    }
    if (checkIds.has(check.checkId)) {
      add(`Проверка ${check.checkId} встречается в доказательствах повторно.`);
    }
    checkIds.add(check.checkId);
  }

  type VerifiedArtifact = { payload: ArtifactPayload; referenceSha256: string; referenceCheckId: string };
  const verifiedById = new Map<string, VerifiedArtifact>();
  for (const artifact of artifacts) {
    if (typeof artifact?.id !== "string" || !QUALITY_ARTIFACT_ID_RE.test(artifact.id)) {
      add("Артефакт имеет некорректный id.");
      continue;
    }
    if (verifiedById.has(artifact.id)) {
      add(`Артефакт ${artifact.id} указан повторно.`);
      continue;
    }
    if (typeof artifact.sha256 !== "string" || !SNAPSHOT_HASH_RE.test(artifact.sha256)) {
      add(`Артефакт ${artifact.id} не имеет корректного sha256.`);
      continue;
    }
    if (`qa_${artifact.sha256}` !== artifact.id) {
      add(`id артефакта ${artifact.id} не соответствует его sha256.`);
      continue;
    }
    if (!isNonNegativeInt(artifact.bytes) || artifact.bytes <= 0 || artifact.bytes > MAX_ARTIFACT_BYTES) {
      add(`Артефакт ${artifact.id} имеет недопустимый размер.`);
      continue;
    }
    if (typeof artifact.checkId !== "string" || !checkIds.has(artifact.checkId)) {
      add(`Артефакт ${artifact.id} относится к неизвестной проверке.`);
      continue;
    }
    if (!resolvedArtifactDir) continue;

    const filePath = path.join(resolvedArtifactDir, `${artifact.id}.json`);
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        add(`Артефакт ${artifact.id} не является обычным файлом.`);
        continue;
      }
      if (stat.size !== artifact.bytes) {
        add(`Размер файла артефакта ${artifact.id} не совпадает с заявленным.`);
        continue;
      }
      if (stat.size > MAX_ARTIFACT_BYTES) {
        add(`Файл артефакта ${artifact.id} превышает допустимый размер.`);
        continue;
      }
      const raw = fs.readFileSync(filePath, "utf8");
      if (sha256Hex(raw) !== artifact.sha256) {
        add(`Содержимое артефакта ${artifact.id} не совпадает с его sha256.`);
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        add(`Артефакт ${artifact.id} не является корректным JSON.`);
        continue;
      }
      if (!plainRecord(parsed) || canonicalJson(parsed) !== raw) {
        add(`Артефакт ${artifact.id} не является каноническим JSON-объектом.`);
        continue;
      }
      let payloadRecord: Record<string, unknown> = parsed;
      if (payloadRecord.schemaVersion === 1 && payloadRecord.kind === "quality-check-output-encrypted") {
        if (options?.passphrase === undefined) {
          add(`Артефакт ${artifact.id} зашифрован, но парольная фраза для проверки не задана.`);
          continue;
        }
        let innerRaw: string;
        try {
          innerRaw = decryptQualityArtifact(raw, options.passphrase);
        } catch {
          add(`Артефакт ${artifact.id} не удалось расшифровать: неверная парольная фраза или повреждённые данные.`);
          continue;
        }
        let inner: unknown;
        try {
          inner = JSON.parse(innerRaw);
        } catch {
          add(`Артефакт ${artifact.id} содержит некорректный JSON после расшифровки.`);
          continue;
        }
        if (!plainRecord(inner) || canonicalJson(inner) !== innerRaw) {
          add(`Артефакт ${artifact.id} содержит неканонический JSON после расшифровки.`);
          continue;
        }
        payloadRecord = inner;
      }
      if (payloadRecord.schemaVersion !== 1 || payloadRecord.kind !== "quality-check-output") {
        add(`Артефакт ${artifact.id} имеет неожиданный тип или версию схемы.`);
        continue;
      }
      if (payloadRecord.checkId !== artifact.checkId) {
        add(`Артефакт ${artifact.id} относится к другой проверке, чем указано в ссылке.`);
        continue;
      }
      if (payloadRecord.snapshotHash !== snapshotHash) {
        add(`Артефакт ${artifact.id} относится к другому snapshot.`);
        continue;
      }
      if (typeof payloadRecord.cwd !== "string" || payloadRecord.cwd.length === 0) {
        add(`Артефакт ${artifact.id} не содержит cwd.`);
        continue;
      }
      if (!isValidEvidenceInterval(payloadRecord.startedAt, payloadRecord.endedAt)) {
        add(`Артефакт ${artifact.id} не содержит корректного UTC-интервала выполнения.`);
        continue;
      }
      if (!plainRecord(payloadRecord.runner)) {
        add(`Артефакт ${artifact.id} не содержит данных runner.`);
        continue;
      }
      verifiedById.set(artifact.id, {
        payload: payloadRecord as unknown as ArtifactPayload,
        referenceSha256: artifact.sha256,
        referenceCheckId: artifact.checkId,
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      add(`Артефакт ${artifact.id} недоступен для независимой проверки (${code ?? "read error"}).`);
    }
  }

  for (const artifact of artifacts) {
    if (typeof artifact?.id === "string" && QUALITY_ARTIFACT_ID_RE.test(artifact.id)) {
      const verified = verifiedById.get(artifact.id);
      if (!verified) continue;
      if (verified.referenceSha256 !== artifact.sha256 || verified.referenceCheckId !== artifact.checkId) {
        add(`Ссылка на артефакт ${artifact.id} противоречит проверенному содержимому.`);
      }
    }
  }

  const usedArtifactIds = new Set<string>();
  for (const check of checks) {
    const checkId = typeof check.checkId === "string" ? check.checkId : "(без id)";
    if (typeof check.outputArtifactId !== "string" || !QUALITY_ARTIFACT_ID_RE.test(check.outputArtifactId)) {
      add(`Проверка ${checkId} не ссылается на корректный артефакт.`);
      continue;
    }
    if (usedArtifactIds.has(check.outputArtifactId)) {
      add(`Артефакт ${check.outputArtifactId} используется несколькими проверками.`);
      continue;
    }
    usedArtifactIds.add(check.outputArtifactId);
    const verified = verifiedById.get(check.outputArtifactId);
    if (!verified) {
      add(`Проверка ${checkId} не имеет проверяемого артефакта ${check.outputArtifactId}.`);
      continue;
    }
    const payload = verified.payload;
    if (payload.checkId !== checkId) {
      add(`Артефакт проверки ${checkId} относится к другой проверке.`);
    }
    if (payload.snapshotHash !== check.snapshotHash || check.snapshotHash !== snapshotHash) {
      add(`Проверка ${checkId} и её артефакт не подтверждают общий snapshot.`);
    }
    if (payload.startedAt !== check.startedAt || payload.endedAt !== check.endedAt) {
      add(`Проверка ${checkId}: интервал в артефакте не совпадает с доказательством.`);
    }
    const expectedCwdFingerprint = `sha256:${sha256Hex(
      canonicalJson({ domain: "quality-cwd-v1", snapshotHash, cwd: payload.cwd }),
    )}`;
    if (check.cwdFingerprint !== expectedCwdFingerprint) {
      add(`Проверка ${checkId}: cwdFingerprint не совпадает с сохранённым cwd и snapshot.`);
    }

    const runner = payload.runner as { status: unknown; exitCode: unknown; error: unknown } | null;
    if (!runner) {
      add(`Проверка ${checkId}: артефакт не содержит runner.`);
      continue;
    }
    if (typeof runner.status !== "string" || runner.status.length === 0) {
      add(`Проверка ${checkId}: артефакт не содержит статус runner.`);
    }
    if (check.status === "passed") {
      if (check.exitCode !== 0 || runner.status !== "exited" || runner.exitCode !== 0) {
        add(`Проверка ${checkId} отмечена passed, но артефакт не подтверждает exit 0.`);
      }
    } else if (check.status === "failed") {
      if (
        runner.status !== "exited" ||
        typeof check.exitCode !== "number" ||
        check.exitCode === 0 ||
        runner.exitCode !== check.exitCode
      ) {
        add(`Проверка ${checkId} отмечена failed, но артефакт не подтверждает ненулевой exit.`);
      }
    } else if (check.status !== "unknown") {
      // not_applicable и прочие статусы не могут быть подтверждены как PASS-ревью.
      add(`Проверка ${checkId} имеет недопустимый для ревью статус ${String(check.status)}.`);
    }
  }

  if (issues.length === 0) {
    return { verdict: "PASS", findings: [], reviewedSnapshotHash: snapshotHash };
  }
  return {
    verdict: "UNKNOWN",
    findings: issues.map((issue) => ({
      severity: "major" as const,
      evidence: `evidence-integrity: ${issue}`,
    })),
    reviewedSnapshotHash: snapshotHash,
  };
}
