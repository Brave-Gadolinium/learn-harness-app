import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openAppDatabase } from "../lib/app-db";
import { isDpapiAvailable, protectDpapiSecret, serializeDpapiEnvelope } from "../lib/dpapi";
import { writeEvalReport, type EvalReport } from "../lib/eval";
import {
  EVAL_REPORT_PASSPHRASE_FILE_ENV,
  SECRET_FILE_MAX_BYTES,
  SecretFileError,
  readSecretTextFile,
  resolvePassphraseSource,
} from "../lib/secret-file";

const WINDOWS_ONLY = { skip: !isDpapiAvailable() };

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-secret-file-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Временный каталог может остаться на Windows при ещё открытом файле.
    }
  });
  return dir;
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BACKUP_PASSPHRASE;
  delete env.BACKUP_PASSPHRASE_FILE;
  delete env.EVAL_REPORT_PASSPHRASE;
  delete env.EVAL_REPORT_PASSPHRASE_FILE;
  delete env.QUALITY_ARTIFACT_PASSPHRASE;
  delete env.QUALITY_ARTIFACT_PASSPHRASE_FILE;
  return { ...env, ...extra };
}

function runScript(script: string, args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ["--import", "tsx", path.join(process.cwd(), "scripts", script), ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
}

function isSecretFileError(code: string) {
  return (error: unknown): boolean => error instanceof SecretFileError && error.code === code;
}

function makeReport(): EvalReport {
  return {
    schemaVersion: 1,
    createdAt: "2026-12-25T12:00:00.000Z",
    model: "fake-model",
    dataset: { name: "demo", version: 1, sha256: "a".repeat(64), caseCount: 1 },
    repeats: 1,
    includeOutputs: false,
    summary: {
      totalAttempts: 1,
      passedAttempts: 1,
      attemptPassRate: 1,
      casesPassedAllRepeats: 1,
      allRepeatsPassRate: 1,
      stableCases: 1,
      stableCaseRate: 1,
      meanDurationMs: 5,
    },
    minPassRate: null,
    gatePassed: null,
    cases: [{
      id: "case-1",
      passedAttempts: 1,
      attemptPassRate: 1,
      stable: true,
      attempts: [{
        repeat: 1,
        passed: true,
        checks: [{ kind: "mustInclude", index: 0, passed: true }],
        durationMs: 5,
        responseChars: 3,
        responseSha256: "b".repeat(64),
      }],
    }],
  };
}

test("SECRET-FILE-01: обычный файл читается со снятием одного перевода строки", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "secret.txt");
  fs.writeFileSync(file, "  phrase with spaces  \r\n");
  assert.equal(readSecretTextFile(file), "  phrase with spaces  ");
  fs.writeFileSync(file, "first\nsecond\n");
  assert.equal(readSecretTextFile(file), "first\nsecond");
  fs.writeFileSync(file, "first\nsecond");
  assert.equal(readSecretTextFile(file), "first\nsecond");
  fs.writeFileSync(file, "\n");
  assert.throws(() => readSecretTextFile(file), isSecretFileError("SECRET_FILE_EMPTY"));
  fs.writeFileSync(file, "");
  assert.throws(() => readSecretTextFile(file), isSecretFileError("SECRET_FILE_EMPTY"));
});

test("SECRET-FILE-02: ошибки файла и приоритет env/файла не раскрывают секрет", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "secret.txt");
  fs.writeFileSync(file, "file-passphrase-2026\n");
  assert.throws(() => readSecretTextFile("   "), isSecretFileError("SECRET_FILE_INVALID"));
  assert.throws(() => readSecretTextFile(path.join(dir, "missing.txt")), isSecretFileError("SECRET_FILE_UNREADABLE"));
  assert.throws(() => readSecretTextFile(dir), isSecretFileError("SECRET_FILE_INVALID"));
  const big = path.join(dir, "big.txt");
  fs.writeFileSync(big, Buffer.alloc(SECRET_FILE_MAX_BYTES + 1, 65));
  assert.throws(() => readSecretTextFile(big), isSecretFileError("SECRET_FILE_TOO_LARGE"));
  const direct = resolvePassphraseSource(
    { EVAL_REPORT_PASSPHRASE: "env-passphrase-2026", [EVAL_REPORT_PASSPHRASE_FILE_ENV]: file },
    "EVAL_REPORT_PASSPHRASE",
    EVAL_REPORT_PASSPHRASE_FILE_ENV,
  );
  assert.deepEqual(direct, { value: "env-passphrase-2026", source: "env" });
  const fromFile = resolvePassphraseSource(
    { [EVAL_REPORT_PASSPHRASE_FILE_ENV]: file },
    "EVAL_REPORT_PASSPHRASE",
    EVAL_REPORT_PASSPHRASE_FILE_ENV,
  );
  assert.deepEqual(fromFile, { value: "file-passphrase-2026", source: "file" });
  const emptyEnv = resolvePassphraseSource(
    { QUALITY_ARTIFACT_PASSPHRASE: "", QUALITY_ARTIFACT_PASSPHRASE_FILE: file },
    "QUALITY_ARTIFACT_PASSPHRASE",
    "QUALITY_ARTIFACT_PASSPHRASE_FILE",
  );
  assert.deepEqual(emptyEnv, { value: "", source: "env" });
  const emptyUnset = resolvePassphraseSource(
    { QUALITY_ARTIFACT_PASSPHRASE: "", QUALITY_ARTIFACT_PASSPHRASE_FILE: file },
    "QUALITY_ARTIFACT_PASSPHRASE",
    "QUALITY_ARTIFACT_PASSPHRASE_FILE",
    { emptyValueMeansUnset: true },
  );
  assert.deepEqual(emptyUnset, { value: "file-passphrase-2026", source: "file" });
  assert.equal(
    resolvePassphraseSource({}, "QUALITY_ARTIFACT_PASSPHRASE", "QUALITY_ARTIFACT_PASSPHRASE_FILE"),
    null,
  );
  assert.throws(
    () => resolvePassphraseSource(
      { [EVAL_REPORT_PASSPHRASE_FILE_ENV]: path.join(dir, "missing.txt") },
      "EVAL_REPORT_PASSPHRASE",
      EVAL_REPORT_PASSPHRASE_FILE_ENV,
    ),
    isSecretFileError("SECRET_FILE_UNREADABLE"),
  );
});

test("SECRET-FILE-03: secret:protect создаёт DPAPI-файл и не перезаписывает его", WINDOWS_ONLY, (t) => {
  const dir = tempDir(t);
  const plain = path.join(dir, "pass.txt");
  const dpapi = path.join(dir, "pass.dpapi");
  const passphrase = "short-passphrase-for-backup";
  fs.writeFileSync(plain, `${passphrase}\n`);
  const created = runScript("secret-protect.ts", ["--in", plain, "--out", dpapi], cleanEnv());
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stdout, /DPAPI-файл секрета создан/);
  const envelope = fs.readFileSync(dpapi, "utf8");
  assert.match(envelope, /^dpapi-current-user\/v1:/);
  assert.equal(envelope.includes(passphrase), false);
  assert.equal(readSecretTextFile(dpapi), passphrase);
  const again = runScript("secret-protect.ts", ["--in", plain, "--out", dpapi], cleanEnv());
  assert.equal(again.status, 1);
  assert.equal(fs.readFileSync(dpapi, "utf8"), envelope);
  const nested = runScript("secret-protect.ts", ["--in", dpapi, "--out", path.join(dir, "nested.dpapi")], cleanEnv());
  assert.equal(nested.status, 1);
  assert.match(nested.stderr, /SECRET_FILE_INVALID/);
  assert.equal(fs.existsSync(path.join(dir, "nested.dpapi")), false);
  const broken = path.join(dir, "broken.dpapi");
  fs.writeFileSync(broken, "dpapi-current-user/v1:AAAA\n");
  const bad = runScript("secret-protect.ts", ["--in", broken, "--out", path.join(dir, "bad.dpapi")], cleanEnv());
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /SECRET_FILE_INVALID/);
});

test("SECRET-FILE-04: db:backup/db:restore используют DPAPI-файл фразы", WINDOWS_ONLY, (t) => {
  const dir = tempDir(t);
  const dataDir = path.join(dir, "data");
  const db = openAppDatabase(dataDir);
  db.close();
  const passphrase = "backup-cli-secret-2026";
  const dpapi = path.join(dir, "backup.dpapi");
  fs.writeFileSync(dpapi, serializeDpapiEnvelope(protectDpapiSecret(passphrase)));
  const env = cleanEnv({ APP_DATA_DIR: dataDir, BACKUP_PASSPHRASE_FILE: dpapi, NEXT_TELEMETRY_DISABLED: "1" });
  const backup = runScript("backup.ts", ["backup", "--encrypt", "--keep", "1"], env);
  assert.equal(backup.status, 0, backup.stderr);
  assert.match(backup.stdout, /Шифрование: aes-256-gcm\+scrypt\/v1/);
  const backupsRoot = path.join(dataDir, "backups");
  const manifestName = fs.readdirSync(backupsRoot).find((name) => name.endsWith(".json"));
  assert.ok(manifestName);
  const manifest = JSON.parse(fs.readFileSync(path.join(backupsRoot, manifestName!), "utf8")) as {
    encryption?: { format?: string };
  };
  assert.equal(manifest.encryption?.format, "aes-256-gcm+scrypt/v1");
  const backupFile = path.join(backupsRoot, manifestName!.replace(/\.json$/, ""));
  const restored = runScript("backup.ts", ["restore", "--confirm", backupFile], env);
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /База восстановлена/);
  assert.match(restored.stdout, /Страховая копия/);

  const corrupt = path.join(dir, "corrupt.dpapi");
  fs.writeFileSync(corrupt, "dpapi-current-user/v1:AAAA\n");
  const failed = runScript(
    "backup.ts",
    ["backup", "--encrypt", "--keep", "1"],
    cleanEnv({ APP_DATA_DIR: dataDir, BACKUP_PASSPHRASE_FILE: corrupt }),
  );
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /SECRET_DPAPI_FAILED/);
});

test("SECRET-FILE-05: eval:decrypt читает DPAPI-файл парольной фразы", WINDOWS_ONLY, (t) => {
  const dir = tempDir(t);
  const report = makeReport();
  const passphrase = "eval-secret-phrase-2026";
  const encrypted = writeEvalReport(dir, report, {
    outputPath: path.join(dir, "encrypted.json"),
    passphrase,
  });
  const dpapi = path.join(dir, "eval.dpapi");
  fs.writeFileSync(dpapi, serializeDpapiEnvelope(protectDpapiSecret(passphrase)));
  const output = path.join(dir, "restored.json");
  const result = runScript(
    "eval-decrypt.ts",
    [encrypted, "--output", output],
    cleanEnv({ EVAL_REPORT_PASSPHRASE_FILE: dpapi }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Расшифровано/);
  assert.deepEqual(JSON.parse(fs.readFileSync(output, "utf8")), report);
});
