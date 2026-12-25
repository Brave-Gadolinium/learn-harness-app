import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_QUALITY_ARTIFACT_KEEP,
  QualityRetentionError,
  pruneQualityArtifacts,
  qualityArtifactsDir,
} from "../lib/quality/artifact-retention";

const NOW = 1_800_000_000_000;

function tempDir(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-quality-retention-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Временный каталог может остаться на Windows при ещё открытом файле.
    }
  });
  return dir;
}

function artifactName(seed: number): string {
  return `qa_${seed.toString(16).padStart(2, "0").repeat(32)}.json`;
}

function writeArtifact(dir: string, name: string, ageMs: number): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify({ name }), { mode: 0o600 });
  const stamp = new Date(NOW - ageMs);
  fs.utimesSync(file, stamp, stamp);
  return file;
}

function isRetentionError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof QualityRetentionError && error.code === code;
}

test("QUALITY-RETENTION: отсутствующий каталог не создаётся и не считается ошибкой", (t) => {
  const dataDir = tempDir(t);
  const result = pruneQualityArtifacts(dataDir, { now: NOW });
  assert.equal(result.scanned, 0);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.removed.length, 0);
  assert.equal(result.skippedYoung, 0);
  assert.equal(fs.existsSync(qualityArtifactsDir(dataDir)), false);
  assert.equal(DEFAULT_QUALITY_ARTIFACT_KEEP, 100);
});

test("QUALITY-RETENTION: dry-run показывает кандидатов, а реальный запуск удаляет только старые артефакты сверх keep", (t) => {
  const dataDir = tempDir(t);
  const dir = qualityArtifactsDir(dataDir);
  const ages = [10, 120, 180, 240, 300].map((minutes) => minutes * 60_000);
  for (let i = 0; i < ages.length; i += 1) writeArtifact(dir, artifactName(i + 1), ages[i]);

  const dry = pruneQualityArtifacts(dataDir, { keep: 2, now: NOW, dryRun: true });
  assert.equal(dry.scanned, 5);
  assert.equal(dry.skippedYoung, 0);
  assert.deepEqual(dry.candidates, [artifactName(5), artifactName(4), artifactName(3)]);
  assert.deepEqual(dry.removed, []);
  assert.equal(fs.readdirSync(dir).length, 5);

  const real = pruneQualityArtifacts(dataDir, { keep: 2, now: NOW });
  assert.equal(real.scanned, 5);
  assert.deepEqual(real.candidates, dry.candidates);
  assert.deepEqual(real.removed, [artifactName(5), artifactName(4), artifactName(3)]);
  assert.deepEqual(real.warnings, []);
  assert.deepEqual(fs.readdirSync(dir).sort(), [artifactName(1), artifactName(2)].sort());
});

test("QUALITY-RETENTION: файлы моложе minAgeMs не удаляются даже сверх keep", (t) => {
  const dataDir = tempDir(t);
  const dir = qualityArtifactsDir(dataDir);
  writeArtifact(dir, artifactName(0x11), 5 * 60_000);
  writeArtifact(dir, artifactName(0x12), 10 * 60_000);
  writeArtifact(dir, artifactName(0x13), 30 * 60_000);

  const result = pruneQualityArtifacts(dataDir, { keep: 1, now: NOW, minAgeMs: 60 * 60_000 });
  assert.equal(result.scanned, 3);
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.removed, []);
  assert.equal(result.skippedYoung, 2);
  assert.equal(fs.readdirSync(dir).length, 3);

  const forced = pruneQualityArtifacts(dataDir, { keep: 1, now: NOW, minAgeMs: 0 });
  assert.deepEqual(forced.removed, [artifactName(0x13), artifactName(0x12)]);
  assert.deepEqual(fs.readdirSync(dir), [artifactName(0x11)]);
});

test("QUALITY-RETENTION: посторонние файлы, подкаталоги, ссылки и имена с неверным регистром не затрагиваются", (t) => {
  const dataDir = tempDir(t);
  const dir = qualityArtifactsDir(dataDir);
  const deleted = [artifactName(0x21), artifactName(0x22), artifactName(0x23)];
  for (let i = 0; i < deleted.length; i += 1) writeArtifact(dir, deleted[i], (4 - i) * 60 * 60_000);
  const foreign = ["notes.json", "qa_short.json", `qa_${"A".repeat(64)}.json`, "qa-artifact.json"];
  for (const name of foreign) writeArtifact(dir, name, 10 * 60 * 60_000);
  const fakeDir = path.join(dir, artifactName(0x24));
  fs.mkdirSync(fakeDir);

  const result = pruneQualityArtifacts(dataDir, { keep: 1, now: NOW, minAgeMs: 0 });
  assert.equal(result.scanned, 3);
  // Самый свежий 0x23 остаётся, удаляются более старые 0x21 и 0x22 (от старого к новому).
  assert.deepEqual(result.removed, [artifactName(0x21), artifactName(0x22)]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [artifactName(0x23), ...foreign, path.basename(fakeDir)].sort());
  assert.equal(fs.statSync(fakeDir).isDirectory(), true);
});

test("QUALITY-RETENTION: неверные параметры и путь-файл отклоняются до удаления", (t) => {
  const dataDir = tempDir(t);
  const invalid = (options: Parameters<typeof pruneQualityArtifacts>[1]) =>
    assert.throws(() => pruneQualityArtifacts(dataDir, options), isRetentionError("QUALITY_RETENTION_OPTIONS_INVALID"));
  invalid({ keep: 0 });
  invalid({ keep: 1.5 });
  invalid({ keep: 1001 });
  invalid({ minAgeMs: -1 });
  invalid({ minAgeMs: Number.NaN });
  invalid({ minAgeMs: 31 * 24 * 60 * 60 * 1000 });
  invalid({ now: Number.NaN });
  assert.equal(fs.existsSync(path.join(dataDir, "quality-artifacts")), false);

  fs.writeFileSync(path.join(dataDir, "quality-artifacts"), "not a directory");
  assert.throws(
    () => pruneQualityArtifacts(dataDir, { now: NOW }),
    isRetentionError("QUALITY_ARTIFACT_DIR_INVALID"),
  );
  assert.equal(fs.readFileSync(path.join(dataDir, "quality-artifacts"), "utf8"), "not a directory");
});
