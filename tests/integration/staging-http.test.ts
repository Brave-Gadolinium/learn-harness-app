import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { SESSION_COOKIE } from "../../lib/auth";
import { openAppDatabase } from "../../lib/app-db";
import { resolveApproval } from "../../lib/approvals";
import {
  applyStagingWithApproval,
  requestStagingApplyApproval,
} from "../../lib/workspace/staging";

const appRoot = path.resolve(import.meta.dirname, "..", "..");
const nextCli = path.join(appRoot, "node_modules", "next", "dist", "bin", "next");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function sessionPair(response: Response): string {
  const raw = response.headers.getSetCookie().find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(raw, "ответ должен установить session cookie");
  return raw.split(";")[0];
}

function killTree(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // процесс уже завершён
      }
      resolve();
    }, 5000);
    timer.unref();
  });
}

type StagingSessionPayload = {
  id: string;
  workspaceRoot: string;
  status: "open" | "applied" | "discarded";
  baseline: Array<{ path: string; size: number; sha256: string }>;
};

type StagingDiffPayload = {
  stagingId: string;
  entries: Array<{ path: string; change: string; afterSize: number | null }>;
  diffHash: string;
};

test("HTTP staging: auth/CSRF, разрешённые roots, запись/удаление/diff и discard", { timeout: 180_000 }, async (t) => {
  assert.ok(process.env.NODE_ENV !== "development", "интеграционный тест запускает production build");
  const temp = await mkdtemp(path.join(tmpdir(), "local-ai-staging-http-"));
  const dataDir = path.join(temp, "data");
  const workspace = path.join(temp, "workspace");
  const outside = path.join(temp, "outside");
  await mkdir(path.join(workspace, "notes"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(workspace, "notes", "a.txt"), "original\n", "utf8");
  await writeFile(path.join(workspace, ".env"), "SECRET=must-not-enter-staging\n", "utf8");
  await writeFile(path.join(outside, "secret.txt"), "outside-allowed-roots\n", "utf8");

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const password = randomBytes(18).toString("base64url");
  let logs = "";
  const child = spawn(
    process.execPath,
    [nextCli, "start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: appRoot,
      env: {
        ...process.env,
        NODE_ENV: "production",
        APP_DATA_DIR: dataDir,
        AGENT_WORKSPACE_ROOTS: workspace,
        ALLOW_PRIVATE_LAN: "false",
        ALLOW_HOST_EXECUTION: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk: Buffer) => { logs += chunk.toString(); });
  let closeTestDb: (() => void) | null = null;
  t.after(async () => {
    await killTree(child);
    closeTestDb?.();
    await rm(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  let ready = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // Сервер ещё стартует.
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  assert.ok(ready, `Next.js сервер не поднялся на ${base}. Лог:\n${logs.slice(-3000)}`);

  let cookie = "";
  let csrf = "";

  async function request(
    pathname: string,
    options: {
      method?: "GET" | "POST" | "PATCH" | "DELETE";
      body?: unknown;
      withAuth?: boolean;
      csrf?: "valid" | "missing" | "wrong";
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const method = options.method ?? "GET";
    const headers: Record<string, string> = { origin: base, ...options.headers };
    if (options.withAuth !== false) {
      headers.cookie = cookie;
      if (method !== "GET") {
        headers["x-csrf-token"] = options.csrf === "valid" ? csrf : options.csrf === "wrong" ? "A".repeat(48) : "";
        if (!headers["x-csrf-token"]) delete headers["x-csrf-token"];
      }
    }
    if (options.body !== undefined) headers["content-type"] = "application/json";
    return fetch(`${base}${pathname}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  }

  for (const pathname of ["/api/staging", "/api/staging/stg_missing", "/api/staging/stg_missing/file?path=notes/a.txt"]) {
    const denied = await request(pathname, { withAuth: false });
    assert.equal(denied.status, 401, `${pathname} без cookie должен вернуть 401`);
    assert.equal((await denied.json() as { code: string }).code, "UNAUTHENTICATED");
  }
  const deniedPost = await request("/api/staging", { method: "POST", body: {}, withAuth: false });
  assert.equal(deniedPost.status, 401);

  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base, "x-local-ai-client": "1" },
    body: JSON.stringify({ name: "Тест staging API", password }),
  });
  assert.equal(setup.status, 201, `setup: ${await setup.clone().text()}`);
  const setupBody = (await setup.json()) as { csrfToken: string };
  cookie = sessionPair(setup);
  csrf = setupBody.csrfToken;

  const noCsrf = await request("/api/staging", { method: "POST", body: {} });
  assert.equal(noCsrf.status, 403);
  assert.equal((await noCsrf.json() as { code: string }).code, "CSRF_FAILED");

  const outsideCreate = await request("/api/staging", {
    method: "POST",
    csrf: "valid",
    body: { workspaceRoot: outside },
  });
  assert.equal(outsideCreate.status, 403);
  assert.equal((await outsideCreate.json() as { code: string }).code, "STAGING_WORKSPACE_NOT_ALLOWED");

  const badCreate = await request("/api/staging", {
    method: "POST",
    csrf: "valid",
    body: { workspaceRoot: workspace, command: "whoami" },
  });
  assert.equal(badCreate.status, 422);
  assert.equal((await badCreate.json() as { code: string }).code, "STAGING_INPUT_INVALID");

  const created = await request("/api/staging", { method: "POST", csrf: "valid", body: {} });
  assert.equal(created.status, 201, `create: ${await created.clone().text()}`);
  const first = (await created.json() as { session: StagingSessionPayload }).session;
  assert.equal(first.status, "open");
  assert.equal(path.resolve(first.workspaceRoot), path.resolve(workspace));
  assert.deepEqual(first.baseline.map((entry) => entry.path), ["notes/a.txt"]);
  assert.ok(!first.baseline.some((entry) => entry.path === ".env"));

  const listed = await request("/api/staging?limit=10");
  assert.equal(listed.status, 200);
  const sessions = (await listed.json() as { sessions: StagingSessionPayload[] }).sessions;
  assert.ok(sessions.some((session) => session.id === first.id));
  for (const badLimit of ["0", "201", "abc", "-1"]) {
    const bad = await request(`/api/staging?limit=${badLimit}`);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json() as { code: string }).code, "STAGING_QUERY_INVALID");
  }

  const initial = await request(`/api/staging/${first.id}`);
  assert.equal(initial.status, 200);
  const initialBody = (await initial.json()) as { session: StagingSessionPayload; diff: StagingDiffPayload };
  assert.equal(initialBody.session.status, "open");
  assert.deepEqual(initialBody.diff.entries, []);

  const unchangedWorkspace = await readFile(path.join(workspace, "notes", "a.txt"), "utf8");
  assert.equal(unchangedWorkspace, "original\n");

  const written = await request(`/api/staging/${first.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: {
      action: "write_file",
      path: "notes/a.txt",
      content: "staged via http\n",
    },
  });
  assert.equal(written.status, 200, `write: ${await written.clone().text()}`);
  const writtenBody = (await written.json()) as {
    file: { path: string; size: number; sha256: string };
    session: StagingSessionPayload;
  };
  assert.equal(writtenBody.file.path, "notes/a.txt");
  assert.equal(writtenBody.file.size, Buffer.byteLength("staged via http\n", "utf8"));
  assert.match(writtenBody.file.sha256, /^[a-f0-9]{64}$/);
  assert.equal(writtenBody.session.status, "open");
  assert.equal(await readFile(path.join(workspace, "notes", "a.txt"), "utf8"), "original\n");

  // Чтение идёт только из staging-копии; binary/неизвестный файл не отдаётся как текст.
  const readStaged = await request(`/api/staging/${first.id}/file?path=${encodeURIComponent("notes/a.txt")}`);
  assert.equal(readStaged.status, 200, `read staged: ${await readStaged.clone().text()}`);
  assert.match(readStaged.headers.get("cache-control") ?? "", /no-store/);
  const readStagedBody = await readStaged.json() as {
    path: string;
    exists: boolean;
    size: number | null;
    content: string | null;
    binary: boolean;
  };
  assert.deepEqual(readStagedBody, {
    path: "notes/a.txt",
    exists: true,
    size: Buffer.byteLength("staged via http\n", "utf8"),
    content: "staged via http\n",
    binary: false,
  });
  assert.equal(await readFile(path.join(workspace, "notes", "a.txt"), "utf8"), "original\n");

  const readMissingFile = await request(`/api/staging/${first.id}/file?path=notes%2Fnope.txt`);
  assert.equal(readMissingFile.status, 200);
  assert.deepEqual(await readMissingFile.json(), {
    path: "notes/nope.txt",
    exists: false,
    size: null,
    content: null,
    binary: false,
  });
  for (const [query, expectedCode] of [
    ["", "STAGING_INPUT_INVALID"],
    ["?path=", "STAGING_INPUT_INVALID"],
    [`?path=${"x".repeat(501)}`, "STAGING_INPUT_INVALID"],
    [`?path=${encodeURIComponent("../escape.txt")}`, "STAGING_PATH_INVALID"],
    [`?path=${encodeURIComponent(".env")}`, "STAGING_PATH_EXCLUDED"],
  ] as Array<[string, string]>) {
    const rejectedRead = await request(`/api/staging/${first.id}/file${query}`);
    assert.equal(rejectedRead.status, 422, `read query ${query.slice(0, 30)}`);
    assert.equal((await rejectedRead.json() as { code: string }).code, expectedCode);
  }

  const afterWrite = await request(`/api/staging/${first.id}`);
  assert.equal(afterWrite.status, 200);
  const afterWriteBody = (await afterWrite.json()) as { session: StagingSessionPayload; diff: StagingDiffPayload };
  assert.deepEqual(
    afterWriteBody.diff.entries.map((entry) => ({ path: entry.path, change: entry.change, afterSize: entry.afterSize })),
    [{ path: "notes/a.txt", change: "modified", afterSize: Buffer.byteLength("staged via http\n", "utf8") }],
  );

  for (const [body, expectedStatus, expectedCode] of [
    [{ action: "write_file", path: "../escape.txt", content: "x" }, 422, "STAGING_PATH_INVALID"],
    [{ action: "write_file", path: ".env", content: "x" }, 422, "STAGING_PATH_EXCLUDED"],
    [{ action: "write_file", path: "notes/a.txt", content: "x", command: "extra" }, 422, "STAGING_INPUT_INVALID"],
    [{ action: "apply" }, 422, "STAGING_INPUT_INVALID"],
  ] as Array<[unknown, number, string]>) {
    const rejected = await request(`/api/staging/${first.id}`, { method: "PATCH", csrf: "valid", body });
    assert.equal(rejected.status, expectedStatus, `неожиданный статус для ${JSON.stringify(body)}`);
    assert.equal((await rejected.json() as { code: string }).code, expectedCode);
  }

  const tempFile = await request(`/api/staging/${first.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "write_file", path: "notes/temp.txt", content: "temporary\n" },
  });
  assert.equal(tempFile.status, 200);
  const deleted = await request(`/api/staging/${first.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "delete_file", path: "notes/temp.txt" },
  });
  assert.equal(deleted.status, 200);
  const deletedBody = (await deleted.json()) as { file: { path: string; deleted: boolean } };
  assert.deepEqual(deletedBody.file, { path: "notes/temp.txt", deleted: true });
  const diffAfterDelete = await request(`/api/staging/${first.id}`);
  const diffAfterDeleteBody = (await diffAfterDelete.json()) as { diff: StagingDiffPayload };
  assert.deepEqual(diffAfterDeleteBody.diff.entries.map((entry) => entry.path), ["notes/a.txt"]);

  // Подготовка approval через API очереди доступна только как ссылка на staging;
  // sessionId/runId добавляет сервер, а клиентские лишние поля отвергаются.
  const prepareRejected = await request("/api/jobs", {
    method: "POST",
    csrf: "valid",
    headers: { "idempotency-key": "staging-http-prepare-rejected" },
    body: {
      kind: "agent",
      input: { action: "workspace.prepare_apply", stagingId: first.id, sessionId: "client-supplied" },
    },
  });
  assert.equal(prepareRejected.status, 422);
  assert.equal((await prepareRejected.json() as { code: string }).code, "JOB_REQUEST_INVALID");

  const prepareCreated = await request("/api/jobs", {
    method: "POST",
    csrf: "valid",
    headers: { "idempotency-key": "staging-http-prepare-created" },
    body: { kind: "agent", input: { action: "workspace.prepare_apply", stagingId: first.id } },
  });
  assert.equal(prepareCreated.status, 201, `prepare: ${await prepareCreated.clone().text()}`);
  const prepareJob = (await prepareCreated.json() as {
    job: { id: string; status: string; input: { action: string; stagingId: string; sessionId?: string } };
  }).job;
  assert.equal(prepareJob.status, "queued");
  assert.equal(prepareJob.input.action, "workspace.prepare_apply");
  assert.equal(prepareJob.input.stagingId, first.id);
  assert.match(prepareJob.input.sessionId ?? "", /^[0-9a-f-]{36}$/);

  // Подготавливаем реальное применённое состояние через тот же staging-слой,
  // что использует worker; HTTP-откат затем проверяется на настоящем сервере.
  const db = openAppDatabase(dataDir);
  closeTestDb = () => {
    try {
      db.close();
    } catch {
      // Уже закрыто.
    }
  };
  const preparedRow = db.prepare("SELECT input_json FROM jobs WHERE id = ?").get(prepareJob.id) as {
    input_json: string;
  };
  const serverSessionId = (JSON.parse(preparedRow.input_json) as { sessionId: string }).sessionId;
  db.prepare("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?").run(Date.now(), prepareJob.id);
  const approvalForRollback = requestStagingApplyApproval(db, {
    stagingId: first.id,
    sessionId: serverSessionId,
    runId: prepareJob.id,
    toolCallId: "http-rollback-first",
  });
  resolveApproval(db, {
    approvalId: approvalForRollback.id,
    sessionId: serverSessionId,
    decision: "allow",
    expectedVersion: approvalForRollback.version,
    expectedBindingHash: approvalForRollback.bindingHash,
  });
  const firstApply = applyStagingWithApproval(db, {
    stagingId: first.id,
    approvalId: approvalForRollback.id,
    sessionId: serverSessionId,
    runId: prepareJob.id,
    toolCallId: "http-rollback-first",
  });
  assert.equal(await readFile(path.join(workspace, "notes", "a.txt"), "utf8"), "staged via http\n");

  const rollbackNoAuth = await request(`/api/staging/${first.id}/rollback`, {
    method: "POST",
    body: { applyId: firstApply.id },
    withAuth: false,
  });
  assert.equal(rollbackNoAuth.status, 401);
  const rollbackNoCsrf = await request(`/api/staging/${first.id}/rollback`, {
    method: "POST",
    body: { applyId: firstApply.id },
  });
  assert.equal(rollbackNoCsrf.status, 403);
  assert.equal((await rollbackNoCsrf.json() as { code: string }).code, "CSRF_FAILED");
  for (const body of [
    {},
    { applyId: "../escape" },
    { applyId: firstApply.id, sessionId: serverSessionId },
    { applyId: firstApply.id, force: true },
  ]) {
    const rejected = await request(`/api/staging/${first.id}/rollback`, { method: "POST", csrf: "valid", body });
    assert.equal(rejected.status, 422, `rollback body ${JSON.stringify(body)}`);
    assert.equal((await rejected.json() as { code: string }).code, "STAGING_INPUT_INVALID");
  }
  const wrongStaging = await request("/api/staging/00000000-0000-4000-8000-000000000000/rollback", {
    method: "POST",
    csrf: "valid",
    body: { applyId: firstApply.id },
  });
  assert.equal(wrongStaging.status, 404);
  assert.equal((await wrongStaging.json() as { code: string }).code, "STAGING_NOT_FOUND");
  const unknownApply = await request(`/api/staging/${first.id}/rollback`, {
    method: "POST",
    csrf: "valid",
    body: { applyId: "00000000-0000-4000-8000-000000000000" },
  });
  assert.equal(unknownApply.status, 404);
  assert.equal((await unknownApply.json() as { code: string }).code, "STAGING_NOT_FOUND");

  const rolledBack = await request(`/api/staging/${first.id}/rollback`, {
    method: "POST",
    csrf: "valid",
    body: { applyId: firstApply.id },
  });
  assert.equal(rolledBack.status, 200, `rollback: ${await rolledBack.clone().text()}`);
  assert.match(rolledBack.headers.get("cache-control") ?? "", /no-store/);
  const rolledBody = (await rolledBack.json() as { apply: { id: string; status: string } }).apply;
  assert.equal(rolledBody.id, firstApply.id);
  assert.equal(rolledBody.status, "rolled_back");
  assert.equal(await readFile(path.join(workspace, "notes", "a.txt"), "utf8"), "original\n");
  const reopened = await request(`/api/staging/${first.id}`);
  const reopenedBody = (await reopened.json() as {
    session: StagingSessionPayload;
    diff: StagingDiffPayload | null;
    applies: Array<{ id: string; status: string }>;
  });
  assert.equal(reopenedBody.session.status, "open");
  assert.deepEqual(reopenedBody.diff?.entries.map((entry) => entry.path), ["notes/a.txt"]);
  assert.equal(reopenedBody.applies[0].status, "rolled_back");
  const rollbackAgain = await request(`/api/staging/${first.id}/rollback`, {
    method: "POST",
    csrf: "valid",
    body: { applyId: firstApply.id },
  });
  assert.equal(rollbackAgain.status, 200);
  assert.equal((await rollbackAgain.json() as { apply: { status: string } }).apply.status, "rolled_back");
  assert.equal(await readFile(path.join(workspace, "notes", "a.txt"), "utf8"), "original\n");

  const discarded = await request(`/api/staging/${first.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "discard" },
  });
  assert.equal(discarded.status, 200);
  assert.equal((await discarded.json() as { session: StagingSessionPayload }).session.status, "discarded");
  const afterDiscard = await request(`/api/staging/${first.id}`);
  assert.equal(afterDiscard.status, 200);
  const afterDiscardBody = (await afterDiscard.json()) as { session: StagingSessionPayload; diff: null };
  assert.equal(afterDiscardBody.session.status, "discarded");
  assert.equal(afterDiscardBody.diff, null);
  const writeClosed = await request(`/api/staging/${first.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "write_file", path: "notes/a.txt", content: "after discard" },
  });
  assert.equal(writeClosed.status, 409);
  assert.equal((await writeClosed.json() as { code: string }).code, "STAGING_NOT_OPEN");
  const readClosed = await request(`/api/staging/${first.id}/file?path=notes%2Fa.txt`);
  assert.equal(readClosed.status, 409);
  assert.equal((await readClosed.json() as { code: string }).code, "STAGING_NOT_OPEN");

  const secondCreated = await request("/api/staging", {
    method: "POST",
    csrf: "valid",
    body: { workspaceRoot: workspace },
  });
  assert.equal(secondCreated.status, 201);
  const second = (await secondCreated.json() as { session: StagingSessionPayload }).session;
  // Конфликт отката: ручная правка после применения должна привести к 409
  // без изменения рабочей области и без закрытия apply.
  const secondWrite = await request(`/api/staging/${second.id}`, {
    method: "PATCH",
    csrf: "valid",
    body: { action: "write_file", path: "notes/a.txt", content: "conflict staged\n" },
  });
  assert.equal(secondWrite.status, 200);
  const approvalForConflict = requestStagingApplyApproval(db, {
    stagingId: second.id,
    sessionId: serverSessionId,
    runId: prepareJob.id,
    toolCallId: "http-rollback-conflict",
  });
  resolveApproval(db, {
    approvalId: approvalForConflict.id,
    sessionId: serverSessionId,
    decision: "allow",
    expectedVersion: approvalForConflict.version,
    expectedBindingHash: approvalForConflict.bindingHash,
  });
  const secondApply = applyStagingWithApproval(db, {
    stagingId: second.id,
    approvalId: approvalForConflict.id,
    sessionId: serverSessionId,
    runId: prepareJob.id,
    toolCallId: "http-rollback-conflict",
  });
  assert.equal(await readFile(path.join(workspace, "notes", "a.txt"), "utf8"), "conflict staged\n");
  await writeFile(path.join(workspace, "notes", "a.txt"), "manual edit after apply\n", "utf8");
  const conflicted = await request(`/api/staging/${second.id}/rollback`, {
    method: "POST",
    csrf: "valid",
    body: { applyId: secondApply.id },
  });
  assert.equal(conflicted.status, 409);
  assert.equal((await conflicted.json() as { code: string }).code, "WORKSPACE_ROLLBACK_CONFLICT");
  assert.equal(await readFile(path.join(workspace, "notes", "a.txt"), "utf8"), "manual edit after apply\n");
  const stillApplied = await request(`/api/staging/${second.id}`);
  const stillAppliedBody = (await stillApplied.json() as {
    session: StagingSessionPayload;
    applies: Array<{ id: string; status: string }>;
  });
  assert.equal(stillAppliedBody.session.status, "applied");
  assert.equal(stillAppliedBody.applies.find((item) => item.id === secondApply.id)?.status, "applied");
  // Возвращаем состояние после применения — теперь откат снова разрешён.
  await writeFile(path.join(workspace, "notes", "a.txt"), "conflict staged\n", "utf8");
  const secondRollback = await request(`/api/staging/${second.id}/rollback`, {
    method: "POST",
    csrf: "valid",
    body: { applyId: secondApply.id },
  });
  assert.equal(secondRollback.status, 200);
  assert.equal(await readFile(path.join(workspace, "notes", "a.txt"), "utf8"), "original\n");
  const secondDeleted = await request(`/api/staging/${second.id}`, { method: "DELETE", csrf: "valid" });
  assert.equal(secondDeleted.status, 200);
  assert.equal((await secondDeleted.json() as { session: StagingSessionPayload }).session.status, "discarded");

  const missing = await request("/api/staging/00000000-0000-4000-8000-000000000000");
  assert.equal(missing.status, 404);
  assert.equal((await missing.json() as { code: string }).code, "STAGING_NOT_FOUND");
  const missingPatch = await request("/api/staging/00000000-0000-4000-8000-000000000000", {
    method: "PATCH",
    csrf: "valid",
    body: { action: "discard" },
  });
  assert.equal(missingPatch.status, 404);
  const missingFile = await request("/api/staging/00000000-0000-4000-8000-000000000000/file?path=notes%2Fa.txt");
  assert.equal(missingFile.status, 404);
  assert.equal((await missingFile.json() as { code: string }).code, "STAGING_NOT_FOUND");

  assert.equal(await readFile(path.join(workspace, "notes", "a.txt"), "utf8"), "original\n");
  assert.equal(await readFile(path.join(workspace, ".env"), "utf8"), "SECRET=must-not-enter-staging\n");
});
