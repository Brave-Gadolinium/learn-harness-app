import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256Hex } from "../canonical-json";
import {
  RUNNER_BACKEND_ID,
  RUNNER_EXECUTABLES,
  runInWslSandbox,
  type RunnerExecutable,
  type SandboxLimits,
  type SandboxRequest,
  type SandboxResult,
} from "../execution/wsl-sandbox";
import {
  evaluateReleaseGate,
  type CheckEvidence,
  type CheckStatus,
  type ReleaseDecision,
  type ReviewEvidence,
} from "../release-gate";
import {
  QualitySnapshotError,
  createFrozenWorkspaceSnapshot,
  scanWorkspaceSnapshot,
  type SnapshotEntry,
} from "./snapshot";
import { encryptQualityArtifact, normalizeQualityArtifactPassphrase } from "./artifact-crypto";

/**
 * ORC-03/ORC-04: независимый harness проверок на точном снимке.
 *
 * - Профиль проверок задаётся серверным кодом, а не моделью/HTTP-клиентом.
 * - Команды выполняются только через переданный runner (по умолчанию
 *   WSL2+bubblewrap SPIKE-001); host shell fallback отсутствует.
 * - Каждая проверка запускается против замороженной временной копии снимка;
 *   после каждой проверки хеш снимка пересчитывается и должен совпадать.
 * - Вывод каждой проверки сохраняется как адресуемый по содержимому артефакт.
 * - completed может вернуть только evaluateReleaseGate при полном наборе
 *   согласованных доказательств и независимом PASS-ревью на тот же снимок.
 */

export const QUALITY_LIMITS = {
  maxChecks: 16,
  defaultTimeoutMs: 15_000,
  maxOutputChars: 128 * 1024,
} as const;

export type QualityCheckDefinition = {
  id: string;
  required?: boolean;
  command: { executable: RunnerExecutable; args: string[] };
  cwd?: string;
  timeoutMs?: number;
};

export type QualityProfile = {
  id: string;
  version: string;
  checks: QualityCheckDefinition[];
};

export type QualityRunner = (request: SandboxRequest) => Promise<SandboxResult>;

export type QualityArtifactReference = {
  id: string;
  sha256: string;
  checkId: string;
  bytes: number;
  filePath: string;
};

export type QualityVerification = {
  schemaVersion: 1;
  profileId: string;
  profileVersion: string;
  snapshotHash: string;
  snapshotEntries: SnapshotEntry[];
  requiredCheckIds: string[];
  checks: CheckEvidence[];
  artifacts: QualityArtifactReference[];
  startedAt: string;
  endedAt: string;
  aborted: boolean;
};

export type RunQualityVerificationOptions = {
  workspaceDir: string;
  profile: QualityProfile;
  artifactDir: string;
  runner?: QualityRunner;
  limits?: Partial<SandboxLimits>;
  signal?: AbortSignal;
  now?: () => number;
  /** Opt-in парольная фраза: payload артефактов шифруется до записи на диск. */
  artifactPassphrase?: string;
};

export type QualityGateOptions = {
  review: ReviewEvidence | null;
  awaitingApproval?: boolean;
  blockingIssues?: string[];
  manualAcceptanceRequired?: boolean;
  manualAccepted?: boolean;
};

export class QualityHarnessError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "QualityHarnessError";
  }
}

type NormalizedCheck = {
  id: string;
  required: boolean;
  command: { executable: RunnerExecutable; args: string[] };
  cwd: string;
  timeoutMs: number;
};

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CHECK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertOnlyKeys(record: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new QualityHarnessError("QUALITY_PROFILE_INVALID", `${where}: неизвестное поле ${key}.`);
    }
  }
}

function normalizeCwd(value: unknown): string {
  if (value === undefined) return ".";
  if (typeof value !== "string" || value.length === 0) {
    throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "cwd проверки должен быть относительным путём.");
  }
  if (value === ".") return ".";
  if (
    value.length > 240 ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "cwd проверки должен быть относительным POSIX-путём.");
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "cwd проверки содержит недопустимые сегменты.");
  }
  return segments.join("/");
}

function normalizeProfile(profile: unknown): { id: string; version: string; checks: NormalizedCheck[] } {
  if (!isPlainRecord(profile)) {
    throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "Профиль проверок должен быть объектом.");
  }
  assertOnlyKeys(profile, ["id", "version", "checks"], "Профиль");
  const id = profile.id;
  const version = profile.version;
  if (typeof id !== "string" || !PROFILE_ID_RE.test(id)) {
    throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "Некорректный id профиля проверок.");
  }
  if (typeof version !== "string" || version.length === 0 || version.length > 64 || !/^[A-Za-z0-9._-]+$/.test(version)) {
    throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "Некорректная версия профиля проверок.");
  }
  if (!Array.isArray(profile.checks) || profile.checks.length === 0 || profile.checks.length > QUALITY_LIMITS.maxChecks) {
    throw new QualityHarnessError("QUALITY_PROFILE_INVALID", `Профиль должен содержать от 1 до ${QUALITY_LIMITS.maxChecks} проверок.`);
  }
  const seen = new Set<string>();
  const checks: NormalizedCheck[] = [];
  for (const raw of profile.checks) {
    if (!isPlainRecord(raw)) {
      throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "Описание проверки должно быть объектом.");
    }
    assertOnlyKeys(raw, ["id", "required", "command", "cwd", "timeoutMs"], "Проверка");
    const checkId = raw.id;
    if (typeof checkId !== "string" || !CHECK_ID_RE.test(checkId) || seen.has(checkId)) {
      throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "id проверки некорректен или повторяется.");
    }
    seen.add(checkId);
    if (raw.required !== undefined && typeof raw.required !== "boolean") {
      throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "required проверки должен быть boolean.");
    }
    if (!isPlainRecord(raw.command)) {
      throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "command проверки должен быть объектом.");
    }
    assertOnlyKeys(raw.command, ["executable", "args"], "Команда проверки");
    if (!RUNNER_EXECUTABLES.includes(raw.command.executable as RunnerExecutable)) {
      throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "Исполняемый файл проверки не входит в allowlist runner.");
    }
    const args = raw.command.args;
    if (
      !Array.isArray(args) ||
      args.length > 256 ||
      args.some((arg) => typeof arg !== "string" || arg.length > 8192 || arg.includes("\0"))
    ) {
      throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "Аргументы проверки должны быть строками без NUL.");
    }
    const timeoutMs = raw.timeoutMs === undefined ? QUALITY_LIMITS.defaultTimeoutMs : raw.timeoutMs;
    if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
      throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "timeoutMs проверки должен быть целым числом от 100 до 60000.");
    }
    checks.push({
      id: checkId,
      required: raw.required !== false,
      command: { executable: raw.command.executable as RunnerExecutable, args: [...(args as string[])] },
      cwd: normalizeCwd(raw.cwd),
      timeoutMs,
    });
  }
  if (!checks.some((check) => check.required)) {
    throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "Профиль должен содержать хотя бы одну обязательную проверку.");
  }
  return { id, version, checks };
}

/** Проверяет профиль без запуска команд; бросает QualityHarnessError при ошибке. */
export function validateQualityProfile(profile: QualityProfile): void {
  normalizeProfile(profile);
}

function isInside(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function ensureArtifactDir(artifactDir: string, forbiddenRoots: readonly string[]): string {
  if (typeof artifactDir !== "string" || artifactDir.trim().length === 0) {
    throw new QualityHarnessError("QUALITY_ARTIFACT_DIR_INVALID", "Не указан каталог артефактов проверки.");
  }
  const resolved = path.resolve(artifactDir);
  for (const root of forbiddenRoots) {
    if (isInside(root, resolved)) {
      throw new QualityHarnessError(
        "QUALITY_ARTIFACT_DIR_INVALID",
        "Каталог артефактов не должен находиться внутри проверяемой рабочей области.",
      );
    }
  }
  let exists = false;
  try {
    const stat = fs.lstatSync(resolved);
    exists = true;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new QualityHarnessError("QUALITY_ARTIFACT_DIR_INVALID", "Каталог артефактов должен быть обычным каталогом.");
    }
  } catch (error) {
    if (error instanceof QualityHarnessError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new QualityHarnessError("QUALITY_ARTIFACT_DIR_INVALID", "Не удалось проверить каталог артефактов.");
    }
  }
  if (!exists) {
    try {
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    } catch {
      throw new QualityHarnessError("QUALITY_ARTIFACT_DIR_INVALID", "Не удалось создать каталог артефактов.");
    }
  }
  const real = fs.realpathSync.native(resolved);
  for (const root of forbiddenRoots) {
    if (isInside(root, real)) {
      throw new QualityHarnessError(
        "QUALITY_ARTIFACT_DIR_INVALID",
        "Каталог артефактов не должен находиться внутри проверяемой рабочей области.",
      );
    }
  }
  return real;
}

function writeArtifact(
  artifactDir: string,
  check: NormalizedCheck,
  snapshotHash: string,
  startedAt: string,
  endedAt: string,
  result: SandboxResult | null,
  runnerError: string | null,
  passphrase?: string,
): QualityArtifactReference {
  const stdout = result?.stdout ?? "";
  const stderr = result?.stderr ?? "";
  const truncated =
    result?.truncated === true ||
    stdout.length > QUALITY_LIMITS.maxOutputChars ||
    stderr.length > QUALITY_LIMITS.maxOutputChars;
  const payload = {
    schemaVersion: 1,
    kind: "quality-check-output",
    checkId: check.id,
    snapshotHash,
    cwd: check.cwd,
    command: { executable: check.command.executable, args: check.command.args },
    startedAt,
    endedAt,
    runner: result
      ? {
          runId: result.runId,
          backend: result.backend,
          status: result.status,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          truncated: result.truncated === true,
          error: result.error ?? null,
        }
      : {
          runId: null,
          backend: null,
          status: "not_run",
          exitCode: null,
          durationMs: 0,
          truncated: false,
          error: runnerError,
        },
    stdout: stdout.slice(0, QUALITY_LIMITS.maxOutputChars),
    stderr: stderr.slice(0, QUALITY_LIMITS.maxOutputChars),
    outputTruncated: truncated,
  };
  const plaintext = canonicalJson(payload);
  const serialized =
    passphrase !== undefined ? encryptQualityArtifact(plaintext, passphrase) : plaintext;
  const sha256 = sha256Hex(serialized);
  const id = `qa_${sha256}`;
  const filePath = path.join(artifactDir, `${id}.json`);
  const bytes = Buffer.from(serialized, "utf8");
  try {
    fs.writeFileSync(filePath, bytes, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const existing = fs.readFileSync(filePath);
        if (sha256Hex(existing.toString("utf8")) !== sha256) {
          throw new QualityHarnessError(
            "QUALITY_ARTIFACT_CONFLICT",
            "Существующий артефакт не совпадает с вычисленным содержимым.",
          );
        }
      } catch (readError) {
        if (readError instanceof QualityHarnessError) throw readError;
        throw new QualityHarnessError("QUALITY_ARTIFACT_WRITE_FAILED", "Не удалось проверить существующий артефакт.");
      }
    } else {
      throw new QualityHarnessError("QUALITY_ARTIFACT_WRITE_FAILED", "Не удалось сохранить артефакт вывода проверки.");
    }
  }
  return { id, sha256, checkId: check.id, bytes: bytes.byteLength, filePath };
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message.slice(0, 200) || error.name;
  }
  return "RUNNER_EXCEPTION";
}

/**
 * Выполняет профиль проверок на замороженной копии workspace и возвращает
 * структурированные доказательства для evaluateReleaseGate.
 */
export async function runQualityVerification(options: RunQualityVerificationOptions): Promise<QualityVerification> {
  const artifactPassphrase =
    options.artifactPassphrase !== undefined
      ? normalizeQualityArtifactPassphrase(options.artifactPassphrase)
      : undefined;
  let normalized: ReturnType<typeof normalizeProfile>;
  try {
    normalized = normalizeProfile(options.profile);
  } catch (error) {
    if (error instanceof QualityHarnessError) throw error;
    throw new QualityHarnessError("QUALITY_PROFILE_INVALID", "Профиль проверок некорректен.");
  }
  const now = options.now ?? (() => Date.now());
  const runner: QualityRunner = options.runner ?? runInWslSandbox;
  const signal = options.signal;
  const startedAt = new Date(now()).toISOString();

  let frozen: ReturnType<typeof createFrozenWorkspaceSnapshot>;
  try {
    frozen = createFrozenWorkspaceSnapshot(options.workspaceDir);
  } catch (error) {
    if (error instanceof QualitySnapshotError) {
      throw new QualityHarnessError(error.code, error.message);
    }
    throw error;
  }

  try {
    const snapshot = frozen.snapshot;
    const originalRoot = fs.realpathSync.native(path.resolve(options.workspaceDir));
    const artifactDir = ensureArtifactDir(options.artifactDir, [originalRoot, snapshot.root]);

    const checks: CheckEvidence[] = [];
    const artifacts: QualityArtifactReference[] = [];
    let aborted = false;

    for (const check of normalized.checks) {
      const checkStartedAt = new Date(now()).toISOString();
      let result: SandboxResult | null = null;
      let runnerError: string | null = null;

      if (signal?.aborted) {
        aborted = true;
        runnerError = "VERIFICATION_ABORTED";
      } else {
        try {
          result = await runner({
            workspaceDir: snapshot.root,
            command: { executable: check.command.executable, args: [...check.command.args] },
            cwd: check.cwd === "." ? undefined : check.cwd,
            timeoutMs: check.timeoutMs,
            limits: options.limits,
            signal,
          });
          if (result.status === "cancelled") {
            aborted = true;
          }
        } catch (error) {
          runnerError = errorText(error);
        }
      }

      const checkEndedAt = new Date(now()).toISOString();
      const artifact = writeArtifact(
        artifactDir,
        check,
        snapshot.hash,
        checkStartedAt,
        checkEndedAt,
        result,
        runnerError,
        artifactPassphrase,
      );
      artifacts.push(artifact);

      let status: CheckStatus = "unknown";
      let exitCode: number | null = null;
      if (result) {
        exitCode = result.exitCode;
        if (result.status === "exited" && result.exitCode === 0) {
          status = "passed";
        } else if (result.status === "exited" && typeof result.exitCode === "number") {
          status = "failed";
        }
      }

      checks.push({
        checkId: check.id,
        required: check.required,
        status,
        exitCode,
        outputArtifactId: artifact.id,
        cwdFingerprint: `sha256:${sha256Hex(
          canonicalJson({ domain: "quality-cwd-v1", snapshotHash: snapshot.hash, cwd: check.cwd }),
        )}`,
        startedAt: checkStartedAt,
        endedAt: checkEndedAt,
        snapshotHash: snapshot.hash,
      });

      let after: ReturnType<typeof scanWorkspaceSnapshot>;
      try {
        after = scanWorkspaceSnapshot(snapshot.root);
      } catch (error) {
        if (error instanceof QualitySnapshotError) {
          throw new QualityHarnessError(error.code, "Не удалось перепроверить снимок после выполнения проверки.");
        }
        throw error;
      }
      if (after.hash !== snapshot.hash) {
        throw new QualityHarnessError(
          "SNAPSHOT_CHANGED_DURING_VERIFICATION",
          "Содержимое замороженного снимка изменилось во время проверки; доказательства недостоверны.",
        );
      }
    }

    return {
      schemaVersion: 1,
      profileId: normalized.id,
      profileVersion: normalized.version,
      snapshotHash: snapshot.hash,
      snapshotEntries: snapshot.entries,
      requiredCheckIds: normalized.checks.filter((check) => check.required).map((check) => check.id),
      checks,
      artifacts,
      startedAt,
      endedAt: new Date(now()).toISOString(),
      aborted,
    };
  } finally {
    frozen.cleanup();
  }
}

/**
 * Передаёт доказательства harness в единственный решающий оценщик ORC-04.
 * Ревью должно независимо ссылаться на тот же snapshotHash.
 */
export function evaluateQualityVerification(
  verification: QualityVerification,
  options: QualityGateOptions,
): ReleaseDecision {
  return evaluateReleaseGate({
    snapshotHash: verification.snapshotHash,
    requiredCheckIds: verification.requiredCheckIds,
    checks: verification.checks,
    review: options.review,
    awaitingApproval: options.awaitingApproval,
    blockingIssues: options.blockingIssues,
    manualAcceptanceRequired: options.manualAcceptanceRequired,
    manualAccepted: options.manualAccepted,
  });
}

// Реэкспорт для потребителей, которым нужен идентификатор backend в отчётах.
export { RUNNER_BACKEND_ID };
