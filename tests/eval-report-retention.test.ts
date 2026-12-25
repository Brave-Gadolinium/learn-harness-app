import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_EVAL_REPORT_KEEP,
  DEFAULT_EVAL_REPORT_MIN_AGE_MS,
  EvalRetentionError,
  evalReportsDir,
  isEvalReportFileName,
  pruneEvalReports,
} from "../lib/eval-retention";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-eval-retention-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Временный каталог может остаться на Windows при ещё открытом файле.
    }
  });
  return dir;
}

function stampFor(ageMs: number): string {
  return new Date(NOW - ageMs).toISOString().replace(/[-:]/g, "").replace(".", "");
}

function reportName(seed: number, ageMs: number): string {
  return `eval_model${seed}_${stampFor(ageMs)}.json`;
}

function writeReport(dir: string, name: string, ageMs: number): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify({ model: "test" }), { mode: 0o600 });
  const stamp = new Date(NOW - ageMs);
  fs.utimesSync(file, stamp, stamp);
  return file;
}

function isRetentionError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof EvalRetentionError && error.code === code;
}

test("EVAL-RETENTION: отсутствующий каталог не создаётся и не считается ошибкой", (t) => {
  const dataDir = tempDir(t);
  const dir = evalReportsDir(dataDir);
  const result = pruneEvalReports(dataDir, { now: NOW });
  assert.equal(result.directory, dir);
  assert.equal(result.scanned, 0);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.removed.length, 0);
  assert.equal(result.skippedYoung, 0);
  assert.equal(result.warnings.length, 0);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(DEFAULT_EVAL_REPORT_KEEP, 50);
  assert.equal(DEFAULT_EVAL_REPORT_MIN_AGE_MS, HOUR * 24);
});

test("EVAL-RETENTION: dry-run показывает кандидатов, а реальный запуск удаляет только старые отчёты сверх keep", (t) => {
  const dataDir = tempDir(t);
  const dir = evalReportsDir(dataDir);
  const ages = [30, 50, 70, 90, 110].map((hours) => hours * HOUR);
  const names = ages.map((age, index) => reportName(index + 1, age));
  for (let i = 0; i < names.length; i += 1) writeReport(dir, names[i], ages[i]);

  const dry = pruneEvalReports(dataDir, { keep: 2, now: NOW, dryRun: true });
  assert.equal(dry.scanned, 5);
  assert.equal(dry.skippedYoung, 0);
  assert.deepEqual(dry.candidates, [names[4], names[3], names[2]]);
  assert.deepEqual(dry.removed, []);
  assert.equal(fs.readdirSync(dir).length, 5);

  const real = pruneEvalReports(dataDir, { keep: 2, now: NOW });
  assert.equal(real.scanned, 5);
  assert.equal(real.skippedYoung, 0);
  assert.deepEqual(real.candidates, dry.candidates);
  assert.deepEqual(real.removed, [names[4], names[3], names[2]]);
  assert.deepEqual(real.warnings, []);
  assert.deepEqual(fs.readdirSync(dir).sort(), [names[0], names[1]].sort());
});

test("EVAL-RETENTION: молодые отчёты сверх keep не удаляются, а с minAgeMs=0 удаляются самые старые", (t) => {
  const dataDir = tempDir(t);
  const dir = evalReportsDir(dataDir);
  const ages = [20, 10, 2].map((hours) => hours * HOUR);
  const names = [reportName(21, ages[0]), reportName(22, ages[1]), reportName(23, ages[2])];
  for (let i = 0; i < names.length; i += 1) writeReport(dir, names[i], ages[i]);

  const young = pruneEvalReports(dataDir, { keep: 1, now: NOW });
  assert.equal(young.scanned, 3);
  assert.deepEqual(young.candidates, []);
  assert.deepEqual(young.removed, []);
  assert.equal(young.skippedYoung, 2);
  assert.equal(fs.readdirSync(dir).length, 3);

  const forced = pruneEvalReports(dataDir, { keep: 1, minAgeMs: 0, now: NOW });
  // names[23] (2 часа) — самый свежий и остаётся; names[21] (20 часов) старше names[22] (10 часов).
  assert.deepEqual(forced.candidates, [names[0], names[1]]);
  assert.deepEqual(forced.removed, [names[0], names[1]]);
  assert.equal(forced.skippedYoung, 0);
  assert.deepEqual(fs.readdirSync(dir), [names[2]]);
});

test("EVAL-RETENTION: посторонние и невалидные имена, каталоги и чужие форматы не затрагиваются", (t) => {
  const dataDir = tempDir(t);
  const dir = evalReportsDir(dataDir);
  const valid = [
    { seed: 0x31, age: 40 * HOUR },
    { seed: 0x32, age: 35 * HOUR },
    { seed: 0x33, age: 30 * HOUR },
    { seed: 0x34, age: 2 * HOUR },
  ].map((item) => {
    const name = reportName(item.seed, item.age);
    writeReport(dir, name, item.age);
    return name;
  });

  const stamp = stampFor(40 * HOUR);
  const foreign = [
    "notes.json",
    "eval_short.json",
    `eval_Model1_${stamp}.json`,
    `eval__model_${stamp}.json`,
    "eval_model_badstamp.json",
    "eval_model_20261399T000000000Z.json",
    `eval_model_${stamp}.json.bak`,
    "eval-output.json",
    "random.txt",
  ];
  for (const name of foreign) writeReport(dir, name, 60 * HOUR);
  const validNamedDir = path.join(dir, reportName(0x99, 90 * HOUR));
  fs.mkdirSync(validNamedDir);

  assert.equal(isEvalReportFileName(valid[0]), true);
  assert.equal(isEvalReportFileName(`eval_Model1_${stamp}.json`), false);
  assert.equal(isEvalReportFileName("eval_model_20261399T000000000Z.json"), false);

  const result = pruneEvalReports(dataDir, { keep: 1, now: NOW });
  assert.equal(result.scanned, 4);
  assert.equal(result.skippedYoung, 0);
  assert.deepEqual(result.candidates, [valid[0], valid[1], valid[2]]);
  assert.deepEqual(result.removed, [valid[0], valid[1], valid[2]]);
  assert.deepEqual(result.warnings, []);
  assert.equal(fs.existsSync(path.join(dir, valid[3])), true);
  assert.equal(fs.statSync(validNamedDir).isDirectory(), true);
  for (const name of foreign) assert.equal(fs.existsSync(path.join(dir, name)), true, name);
});

test("EVAL-RETENTION: неверные параметры и файл вместо каталога отклоняются без удаления", (t) => {
  const dataDir = tempDir(t);
  const dir = evalReportsDir(dataDir);
  const name = reportName(41, 40 * HOUR);
  const file = writeReport(dir, name, 40 * HOUR);

  for (const keep of [0, 1.5, 1001]) {
    assert.throws(
      () => pruneEvalReports(dataDir, { keep, now: NOW }),
      isRetentionError("EVAL_RETENTION_OPTIONS_INVALID"),
    );
  }
  for (const minAgeMs of [-1, 30 * 24 * HOUR + 1]) {
    assert.throws(
      () => pruneEvalReports(dataDir, { minAgeMs, now: NOW }),
      isRetentionError("EVAL_RETENTION_OPTIONS_INVALID"),
    );
  }
  for (const now of [Number.NaN, -1]) {
    assert.throws(
      () => pruneEvalReports(dataDir, { now }),
      isRetentionError("EVAL_RETENTION_OPTIONS_INVALID"),
    );
  }
  assert.equal(fs.existsSync(file), true);

  const other = tempDir(t);
  const otherDir = evalReportsDir(other);
  fs.writeFileSync(otherDir, "not a directory");
  assert.throws(
    () => pruneEvalReports(other, { now: NOW }),
    isRetentionError("EVAL_REPORT_DIR_INVALID"),
  );
  assert.equal(fs.readFileSync(otherDir, "utf8"), "not a directory");
});
