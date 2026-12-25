import type { QualityProfile } from "./harness";

/**
 * Серверный allowlist профилей независимой проверки. Клиент/модель/API могут
 * выбрать только id из этого реестра; команды и интерпретаторы заданы кодом.
 */

const PYTHON_UNITTEST_SCRIPT = [
  "import sys, unittest",
  "suite = unittest.TestLoader().discover('.', pattern='test_*.py')",
  "count = suite.countTestCases()",
  "if count == 0:",
  "    print('NO_TESTS_DISCOVERED', file=sys.stderr)",
  "    sys.exit(1)",
  "result = unittest.TextTestRunner(verbosity=2).run(suite)",
  "sys.exit(0 if result.wasSuccessful() else 1)",
].join("\n");

export const QUALITY_PROFILES = {
  "python-unittest": {
    id: "python-unittest",
    version: "1.0.0",
    checks: [
      {
        id: "python-unittest",
        required: true,
        command: {
          executable: "/usr/bin/python3",
          args: ["-c", PYTHON_UNITTEST_SCRIPT],
        },
        cwd: ".",
        timeoutMs: 30_000,
      },
    ],
  },
} as const satisfies Record<string, QualityProfile>;

export type QualityProfileId = keyof typeof QUALITY_PROFILES;

export const QUALITY_PROFILE_IDS = ["python-unittest"] as const satisfies readonly QualityProfileId[];

export function isQualityProfileId(value: unknown): value is QualityProfileId {
  return typeof value === "string" && (QUALITY_PROFILE_IDS as readonly string[]).includes(value);
}

/** Возвращает копию определения профиля или null для неизвестного id. */
export function resolveQualityProfile(value: unknown): QualityProfile | null {
  if (!isQualityProfileId(value)) return null;
  const profile = QUALITY_PROFILES[value];
  return {
    id: profile.id,
    version: profile.version,
    checks: profile.checks.map((check) => ({
      ...check,
      command: { executable: check.command.executable, args: [...check.command.args] },
    })),
  };
}
