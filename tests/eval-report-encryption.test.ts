import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { EvalError, writeEvalReport, type EvalReport } from "../lib/eval";
import {
  EVAL_REPORT_ENCRYPTION_FORMAT,
  EvalReportCryptoError,
  decryptEvalReport,
  encryptEvalReport,
  normalizeEvalReportPassphrase,
  type EncryptedEvalReportEnvelope,
} from "../lib/eval-report-crypto";

const PASSPHRASE = "eval-report-passphrase-2026";
const WRONG_PASSPHRASE = "wrong-eval-passphrase-2026";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeReport(includeOutputs: boolean): EvalReport {
  const response = "СЕКРЕТ_ОТВЕТА_МОДЕЛИ: локальный черновик";
  return {
    schemaVersion: 1,
    createdAt: "2026-12-25T12:00:00.000Z",
    model: "fake-model",
    dataset: { name: "demo", version: 1, sha256: "a".repeat(64), caseCount: 1 },
    repeats: 3,
    includeOutputs,
    summary: {
      totalAttempts: 3,
      passedAttempts: 3,
      attemptPassRate: 1,
      casesPassedAllRepeats: 1,
      allRepeatsPassRate: 1,
      stableCases: 1,
      stableCaseRate: 1,
      meanDurationMs: 5,
    },
    minPassRate: 0.8,
    gatePassed: true,
    cases: [
      {
        id: "case-1",
        passedAttempts: 3,
        attemptPassRate: 1,
        stable: true,
        attempts: [1, 2, 3].map((repeat) => ({
          repeat,
          passed: true,
          checks: [{ kind: "mustInclude" as const, index: 0, passed: true }],
          durationMs: 5,
          responseChars: response.length,
          responseSha256: "b".repeat(64),
          ...(includeOutputs ? { response } : {}),
        })),
      },
    ],
  };
}

function isCryptoError(code: string) {
  return (error: unknown): boolean => error instanceof EvalReportCryptoError && error.code === code;
}

test("EVAL-ENC-01: --encrypt пишет только зашифрованный конверт и расшифровывается до исходного отчёта", () => {
  const directory = makeTempDir("eval-enc-");
  try {
    const report = makeReport(true);
    const plaintext = `${JSON.stringify(report, null, 2)}\n`;
    const file = writeEvalReport(directory, report, { passphrase: PASSPHRASE });
    assert.match(path.basename(file), /^eval_fake-model_\d{8}T\d{9}Z\.json$/);
    const raw = fs.readFileSync(file, "utf8");
    assert.equal(raw.includes("СЕКРЕТ_ОТВЕТА_МОДЕЛИ"), false, "сырой ответ не должен попадать в файл");
    assert.equal(raw.includes("schemaVersion"), false);
    assert.equal(raw.includes("includeOutputs"), false);
    const envelope = JSON.parse(raw) as EncryptedEvalReportEnvelope;
    assert.equal(envelope.format, EVAL_REPORT_ENCRYPTION_FORMAT);
    assert.deepEqual(Object.keys(envelope), ["format", "kdf", "cipher", "ciphertext"]);
    assert.equal(envelope.kdf.name, "scrypt");
    assert.equal(envelope.kdf.N, 32768);
    assert.equal(envelope.kdf.r, 8);
    assert.equal(envelope.kdf.p, 1);
    assert.equal(Buffer.from(envelope.kdf.salt, "base64").length, 16);
    assert.equal(envelope.cipher.name, "aes-256-gcm");
    assert.equal(Buffer.from(envelope.cipher.iv, "base64").length, 12);
    assert.equal(Buffer.from(envelope.cipher.authTag, "base64").length, 16);
    const decrypted = decryptEvalReport(raw, PASSPHRASE);
    assert.equal(decrypted, plaintext);
    assert.deepEqual(JSON.parse(decrypted), report);
    const second = writeEvalReport(directory, report, { passphrase: PASSPHRASE, nowMs: Date.parse(report.createdAt) + 1000 });
    const secondEnvelope = JSON.parse(fs.readFileSync(second, "utf8")) as EncryptedEvalReportEnvelope;
    assert.notEqual(secondEnvelope.kdf.salt, envelope.kdf.salt, "каждый отчёт получает новую соль");
    assert.notEqual(secondEnvelope.cipher.iv, envelope.cipher.iv, "каждый отчёт получает новый nonce");
    assert.notEqual(secondEnvelope.ciphertext, envelope.ciphertext);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("EVAL-ENC-02: неверная фраза и подмена конверта отклоняются без утечки открытого текста", () => {
  const report = makeReport(true);
  const plaintext = `${JSON.stringify(report, null, 2)}\n`;
  const encrypted = encryptEvalReport(plaintext, PASSPHRASE);
  assert.throws(() => decryptEvalReport(encrypted, WRONG_PASSPHRASE), (error: unknown) => {
    assert.ok(isCryptoError("EVAL_REPORT_DECRYPT_FAILED")(error));
    assert.equal((error as Error).message.includes("СЕКРЕТ_ОТВЕТА_МОДЕЛИ"), false);
    assert.equal((error as Error).message.includes(PASSPHRASE), false);
    assert.equal((error as Error).message.includes(WRONG_PASSPHRASE), false);
    return true;
  });
  const envelope = JSON.parse(encrypted) as EncryptedEvalReportEnvelope;
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  ciphertext[0] ^= 0x01;
  const tamperedCipher = { ...envelope, ciphertext: ciphertext.toString("base64") };
  assert.throws(
    () => decryptEvalReport(JSON.stringify(tamperedCipher), PASSPHRASE),
    isCryptoError("EVAL_REPORT_DECRYPT_FAILED"),
  );
  const tag = Buffer.from(envelope.cipher.authTag, "base64");
  tag[0] ^= 0x01;
  const tamperedTag = { ...envelope, cipher: { ...envelope.cipher, authTag: tag.toString("base64") } };
  assert.throws(
    () => decryptEvalReport(JSON.stringify(tamperedTag), PASSPHRASE),
    isCryptoError("EVAL_REPORT_DECRYPT_FAILED"),
  );
  assert.throws(
    () => decryptEvalReport(JSON.stringify({ ...envelope, kdf: { ...envelope.kdf, N: 16384 } }), PASSPHRASE),
    isCryptoError("EVAL_REPORT_INPUT_INVALID"),
  );
  assert.throws(
    () => decryptEvalReport(JSON.stringify({ ...envelope, extra: true }), PASSPHRASE),
    isCryptoError("EVAL_REPORT_INPUT_INVALID"),
  );
  assert.throws(
    () => decryptEvalReport(JSON.stringify({ ...envelope, format: "other/v1" }), PASSPHRASE),
    isCryptoError("EVAL_REPORT_INPUT_INVALID"),
  );
  assert.throws(
    () => decryptEvalReport(plaintext, PASSPHRASE),
    isCryptoError("EVAL_REPORT_NOT_ENCRYPTED"),
  );
  assert.throws(
    () => decryptEvalReport("{not json", PASSPHRASE),
    isCryptoError("EVAL_REPORT_INPUT_INVALID"),
  );
});

test("EVAL-ENC-03: недопустимая фраза отклоняется до создания каталогов и файлов", () => {
  const root = makeTempDir("eval-enc-invalid-");
  try {
    const invalid: unknown[] = [
      "",
      "коротко",
      "a".repeat(11),
      " ".repeat(12),
      ` ${"a".repeat(11)} `,
      "a".repeat(1025),
      "aaaaaaaaaaa\0aaaa",
    ];
    for (const phrase of invalid) {
      assert.throws(
        () => normalizeEvalReportPassphrase(phrase),
        isCryptoError("EVAL_REPORT_PASSPHRASE_INVALID"),
      );
      const directory = path.join(root, `not-created-${invalid.indexOf(phrase)}`);
      const target = path.join(directory, "report.json");
      assert.throws(
        () => writeEvalReport(directory, makeReport(false), { outputPath: target, passphrase: phrase as string }),
        isCryptoError("EVAL_REPORT_PASSPHRASE_INVALID"),
      );
      assert.equal(fs.existsSync(directory), false, "каталог и файл не должны создаваться при неверной фразе");
    }
    assert.throws(
      () => normalizeEvalReportPassphrase(undefined),
      isCryptoError("EVAL_REPORT_PASSPHRASE_REQUIRED"),
    );
    for (const phrase of ["a".repeat(12), "a".repeat(1024)]) {
      const encrypted = encryptEvalReport("{\"ok\":true}\n", phrase);
      assert.equal(decryptEvalReport(encrypted, phrase), "{\"ok\":true}\n");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("EVAL-ENC-04: без --encrypt сохраняется прежний открытый формат и проверка EVAL_OUTPUT_FAILED", () => {
  const directory = makeTempDir("eval-enc-compat-");
  try {
    const report = makeReport(false);
    const plainFile = writeEvalReport(directory, report, { outputPath: path.join(directory, "plain.json") });
    const raw = fs.readFileSync(plainFile, "utf8");
    assert.equal(raw, `${JSON.stringify(report, null, 2)}\n`);
    assert.equal(raw.includes("ciphertext"), false);
    assert.deepEqual(JSON.parse(raw), report);
    assert.throws(
      () => writeEvalReport(directory, report, { outputPath: plainFile, passphrase: PASSPHRASE }),
      (error: unknown) => error instanceof EvalError && error.code === "EVAL_OUTPUT_FAILED",
    );
    assert.equal(fs.readFileSync(plainFile, "utf8"), raw, "существующий файл не перезаписывается");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("EVAL-ENC-05: CLI eval:decrypt требует фразу, пишет только новый файл и не меняет шифртекст", () => {
  const directory = makeTempDir("eval-enc-cli-");
  try {
    const report = makeReport(true);
    const encryptedFile = writeEvalReport(directory, report, { passphrase: PASSPHRASE });
    const rawEncrypted = fs.readFileSync(encryptedFile, "utf8");
    const script = path.join(process.cwd(), "scripts", "eval-decrypt.ts");
    const baseEnv = { ...process.env };
    delete baseEnv.EVAL_REPORT_PASSPHRASE;
    const run = (args: string[], passphrase?: string) => spawnSync(
      process.execPath,
      ["--import", "tsx", script, ...args],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: passphrase === undefined ? baseEnv : { ...baseEnv, EVAL_REPORT_PASSPHRASE: passphrase },
        timeout: 30_000,
      },
    );
    const missing = run([encryptedFile]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /EVAL_REPORT_PASSPHRASE_REQUIRED/);
    const wrong = run([encryptedFile], WRONG_PASSPHRASE);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /EVAL_REPORT_DECRYPT_FAILED/);
    assert.equal(wrong.stderr.includes("СЕКРЕТ_ОТВЕТА_МОДЕЛИ"), false);
    const outputFile = path.join(directory, "restored.json");
    const ok = run([encryptedFile, "--output", outputFile], PASSPHRASE);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /открытый текст/);
    assert.deepEqual(JSON.parse(fs.readFileSync(outputFile, "utf8")), report);
    assert.equal(fs.readFileSync(encryptedFile, "utf8"), rawEncrypted, "исходный шифртекст не изменён");
    const again = run([encryptedFile, "--output", outputFile], PASSPHRASE);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /EVAL_REPORT_OUTPUT_FAILED/);
    const defaultOut = run([encryptedFile], PASSPHRASE);
    assert.equal(defaultOut.status, 0, defaultOut.stderr);
    const defaultFile = `${encryptedFile.replace(/\.json$/i, "")}.decrypted.json`;
    assert.equal(fs.existsSync(defaultFile), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(defaultFile, "utf8")), report);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
