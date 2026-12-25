/**
 * Дочерний процесс для проверки межпроцессной сериализации apply.
 * Аргументы: dataDir, readyFile, stagingId, approvalId, sessionId, runId.
 * Создаёт readyFile непосредственно перед вызовом apply, чтобы родитель
 * знал, что процесс уже пытается захватить блокировку рабочей области.
 */
import fs from "node:fs";
import { openAppDatabase } from "../../lib/app-db";
import { applyStagingWithApproval, StagingError } from "../../lib/workspace/staging";

const [dataDir, readyFile, stagingId, approvalId, sessionId, runId] = process.argv.slice(2);
if (!dataDir || !readyFile || !stagingId || !approvalId || !sessionId || !runId) {
  process.stderr.write("staging-apply-child: missing arguments\n");
  process.exit(2);
}

const db = openAppDatabase(dataDir);
try {
  fs.writeFileSync(readyFile, String(process.pid), "utf8");
  const applied = applyStagingWithApproval(db, { stagingId, approvalId, sessionId, runId });
  process.stdout.write(`${JSON.stringify({ id: applied.id, status: applied.status })}\n`);
} catch (error) {
  const code = error instanceof StagingError ? error.code : "UNEXPECTED_ERROR";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
} finally {
  db.close();
}
