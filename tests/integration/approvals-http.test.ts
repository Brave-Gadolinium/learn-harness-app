import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { currentApprovalEpoch } from "../../lib/approval-epoch";
import {
  ApprovalError,
  consumeApproval,
  requestApproval,
  type ApprovalAction,
  type ApprovalRecord,
} from "../../lib/approvals";
import { openAppDatabase } from "../../lib/app-db";
import { hashSessionToken, SESSION_COOKIE } from "../../lib/auth";
import { createJob } from "../../lib/jobs/queue";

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

function cookiePair(response: Response): string {
  const cookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [response.headers.get("set-cookie") ?? ""];
  const raw = cookies.find((value) => value.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(raw, "ответ должен установить session cookie");
  return raw.split(";")[0];
}

function cookieToken(cookie: string): string {
  return cookie.slice(SESSION_COOKIE.length + 1);
}

function killTree(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }
    const done = () => resolve();
    child.once("exit", done);
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Процесс уже завершён.
      }
      resolve();
    }, 5000);
    timer.unref();
  });
}

function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sessionIdForToken(dataDir: string, token: string): string {
  const db = openAppDatabase(dataDir);
  try {
    const row = db
      .prepare("SELECT id FROM sessions WHERE token_hash = ? AND revoked_at IS NULL")
      .get(hashSessionToken(token)) as { id: string } | undefined;
    assert.ok(row, "сессия для cookie должна существовать в БД");
    return row.id;
  } finally {
    db.close();
  }
}

const baseArgs = { a: 1, nested: { y: "два", x: "один" } };
const baseScope = { projectId: "http-fixture", root: "src" };

function seedApproval(
  dataDir: string,
  sessionId: string,
  options: {
    payload: string;
    toolCallId?: string;
    ttlMs?: number;
    action?: ApprovalAction;
  },
): ApprovalRecord {
  const db = openAppDatabase(dataDir);
  try {
    const job = createJob(db, {
      kind: "agent",
      input: { task: "approval-http-fixture" },
      idempotencyKey: `approval-http-${randomUUID()}`,
    }).job;
    return requestApproval(db, {
      runId: job.id,
      sessionId,
      stageId: "apply",
      toolCallId: options.toolCallId ?? `call_${randomUUID()}`,
      toolId: "fs.apply_patch",
      toolVersion: "1.0.0",
      action: options.action ?? "file.apply_patch",
      args: baseArgs,
      payload: options.payload,
      scope: baseScope,
      consequences: ["Изменить src/a.ts в рабочей копии запуска"],
      affected: ["src/a.ts"],
      ttlMs: options.ttlMs ?? 60_000,
      epoch: currentApprovalEpoch(db),
    });
  } finally {
    db.close();
  }
}

function consumeDirect(
  dataDir: string,
  record: ApprovalRecord,
  payload: string,
): ApprovalRecord {
  const db = openAppDatabase(dataDir);
  try {
    return consumeApproval(db, {
      approvalId: record.id,
      sessionId: record.sessionId,
      runId: record.runId,
      toolCallId: record.toolCallId,
      toolId: record.toolId,
      toolVersion: record.toolVersion,
      action: record.action,
      args: baseArgs,
      payload,
      scope: baseScope,
      epoch: currentApprovalEpoch(db),
    });
  } finally {
    db.close();
  }
}

test(
  "HTTP approvals: сессии, CSRF/Origin, allow/deny, одноразовый consume, expiry и logout",
  { timeout: 180_000 },
  async (t) => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "local-ai-approvals-http-"));
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const password = randomBytes(18).toString("base64url");
    const ownerName = "Владелец интеграционного теста approvals";
    let serverLogs = "";
    const server = spawn(
      process.execPath,
      [nextCli, "start", "--hostname", "127.0.0.1", "--port", String(port)],
      {
        cwd: appRoot,
        env: {
          ...process.env,
          NODE_ENV: "production",
          APP_DATA_DIR: dataDir,
          ALLOW_PRIVATE_LAN: "false",
          ALLOW_HOST_EXECUTION: "false",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    server.stdout?.on("data", (chunk: Buffer) => {
      serverLogs += chunk.toString();
    });
    server.stderr?.on("data", (chunk: Buffer) => {
      serverLogs += chunk.toString();
    });
    t.after(async () => {
      await killTree(server);
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });

    let ready = false;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (server.exitCode !== null) break;
      try {
        const response = await fetch(`${base}/api/health`, {
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {
        // Сервер ещё стартует.
      }
      await waitFor(350);
    }
    assert.ok(ready, `Next.js сервер не поднялся на ${base}. Лог:\n${serverLogs.slice(-3000)}`);

    const jsonHeaders = { "content-type": "application/json", origin: base };
    const setup = await fetch(`${base}/api/auth/setup`, {
      method: "POST",
      headers: { ...jsonHeaders, "x-local-ai-client": "1" },
      body: JSON.stringify({ name: ownerName, password }),
    });
    assert.equal(setup.status, 201, `setup: ${await setup.clone().text()}`);
    const setupBody = (await setup.json()) as { csrfToken: string };
    const cookie = cookiePair(setup);
    const sessionId = sessionIdForToken(dataDir, cookieToken(cookie));
    const authHeaders = {
      cookie,
      "x-csrf-token": setupBody.csrfToken,
      origin: base,
    };

    for (const endpoint of ["/api/approvals", "/api/approvals/apr_missing"]) {
      const denied = await fetch(`${base}${endpoint}`);
      assert.equal(denied.status, 401, `${endpoint} без cookie должен вернуть 401`);
      assert.equal((await denied.json() as { code: string }).code, "UNAUTHENTICATED");
    }
    const unauthPatch = await fetch(`${base}/api/approvals/apr_missing`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({
        decision: "allow",
        version: 1,
        bindingHash: `sha256:${"0".repeat(64)}`,
      }),
    });
    assert.equal(unauthPatch.status, 401);
    const unauthRevoke = await fetch(`${base}/api/approvals/apr_missing/revoke`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        version: 1,
        bindingHash: `sha256:${"0".repeat(64)}`,
      }),
    });
    assert.equal(unauthRevoke.status, 401);
    assert.equal((await unauthRevoke.json() as { code: string }).code, "UNAUTHENTICATED");

    const payload1 = `HTTP-PAYLOAD-SENTINEL-${randomUUID()}`;
    const payload2 = `HTTP-PAYLOAD-SENTINEL-EXPIRED-${randomUUID()}`;
    const payload3 = `HTTP-PAYLOAD-SENTINEL-REVOKE-PENDING-${randomUUID()}`;
    const payload4 = `HTTP-PAYLOAD-SENTINEL-REVOKE-APPROVED-${randomUUID()}`;
    const a1 = seedApproval(dataDir, sessionId, { payload: payload1 });
    const a2 = seedApproval(dataDir, sessionId, {
      payload: payload2,
      ttlMs: 1000,
    });
    const a3 = seedApproval(dataDir, sessionId, { payload: payload3 });
    const a4 = seedApproval(dataDir, sessionId, { payload: payload4 });

    const listResponse = await fetch(`${base}/api/approvals`, { headers: { cookie } });
    assert.equal(listResponse.status, 200, await listResponse.clone().text());
    const list = (await listResponse.json()) as { approvals: ApprovalRecord[] };
    assert.ok(list.approvals.some((item) => item.id === a1.id));
    assert.ok(list.approvals.some((item) => item.id === a2.id));
    assert.equal(JSON.stringify(list).includes(payload1), false, "payload не должен попадать в API");
    assert.equal(JSON.stringify(list).includes(payload2), false);
    assert.ok(list.approvals.every((item) => item.bindingHash.startsWith("sha256:")));

    const badQuery = await fetch(`${base}/api/approvals?limit=0`, { headers: { cookie } });
    assert.equal(badQuery.status, 400);
    assert.equal((await badQuery.json() as { code: string }).code, "APPROVAL_QUERY_INVALID");

    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { ...jsonHeaders, "x-local-ai-client": "1" },
      body: JSON.stringify({ password }),
    });
    assert.equal(login.status, 200, await login.clone().text());
    const loginBody = (await login.json()) as { csrfToken: string };
    const cookie2 = cookiePair(login);
    const list2Response = await fetch(`${base}/api/approvals`, { headers: { cookie: cookie2 } });
    assert.equal(list2Response.status, 200);
    const list2 = (await list2Response.json()) as { approvals: ApprovalRecord[] };
    assert.equal(list2.approvals.length, 0, "новая сессия не должна видеть согласования другой сессии");

    const patchBody = JSON.stringify({
      decision: "allow",
      version: a1.version,
      bindingHash: a1.bindingHash,
    });
    const foreign = await fetch(`${base}/api/approvals/${a1.id}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        origin: base,
        cookie: cookie2,
        "x-csrf-token": loginBody.csrfToken,
      },
      body: patchBody,
    });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.json() as { code: string }).code, "APPROVAL_SESSION_MISMATCH");

    const foreignRevoke = await fetch(`${base}/api/approvals/${a3.id}/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: base,
        cookie: cookie2,
        "x-csrf-token": loginBody.csrfToken,
      },
      body: JSON.stringify({ version: a3.version, bindingHash: a3.bindingHash }),
    });
    assert.equal(foreignRevoke.status, 403);
    assert.equal(
      (await foreignRevoke.json() as { code: string }).code,
      "APPROVAL_SESSION_MISMATCH",
    );

    const revokeWithoutCsrf = await fetch(`${base}/api/approvals/${a3.id}/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, origin: base },
      body: JSON.stringify({ version: a3.version, bindingHash: a3.bindingHash }),
    });
    assert.equal(revokeWithoutCsrf.status, 403);
    assert.equal((await revokeWithoutCsrf.json() as { code: string }).code, "CSRF_FAILED");

    for (const body of [
      { version: a3.version },
      { version: a3.version, bindingHash: a3.bindingHash, reason: "owner" },
      { version: 0, bindingHash: a3.bindingHash },
      { version: a3.version, bindingHash: "sha256:bad" },
    ]) {
      const invalidRevoke = await fetch(`${base}/api/approvals/${a3.id}/revoke`, {
        method: "POST",
        headers: { ...jsonHeaders, ...authHeaders },
        body: JSON.stringify(body),
      });
      assert.equal(invalidRevoke.status, 422, JSON.stringify(body));
      assert.equal(
        (await invalidRevoke.json() as { code: string }).code,
        "APPROVAL_REQUEST_INVALID",
      );
    }

    const revokeWrongBinding = await fetch(`${base}/api/approvals/${a3.id}/revoke`, {
      method: "POST",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        version: a3.version,
        bindingHash: `sha256:${"0".repeat(64)}`,
      }),
    });
    assert.equal(revokeWrongBinding.status, 409);
    assert.equal(
      (await revokeWrongBinding.json() as { code: string }).code,
      "APPROVAL_BINDING_MISMATCH",
    );
    const revokeStaleVersion = await fetch(`${base}/api/approvals/${a3.id}/revoke`, {
      method: "POST",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        version: a3.version + 1,
        bindingHash: a3.bindingHash,
      }),
    });
    assert.equal(revokeStaleVersion.status, 409);
    assert.equal(
      (await revokeStaleVersion.json() as { code: string }).code,
      "CONCURRENT_APPROVAL_UPDATE",
    );
    let revokeDetail = (await (
      await fetch(`${base}/api/approvals/${a3.id}`, { headers: { cookie } })
    ).json()) as { approval: ApprovalRecord };
    assert.equal(revokeDetail.approval.status, "pending");
    assert.equal(revokeDetail.approval.version, 1);

    const revokePending = await fetch(`${base}/api/approvals/${a3.id}/revoke`, {
      method: "POST",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        version: a3.version,
        bindingHash: a3.bindingHash,
      }),
    });
    assert.equal(revokePending.status, 200, await revokePending.clone().text());
    const revokePendingBody = (await revokePending.json()) as { approval: ApprovalRecord };
    assert.equal(revokePendingBody.approval.status, "revoked");
    assert.equal(revokePendingBody.approval.version, 2);
    assert.equal(revokePendingBody.approval.resolvedBy, `session:${sessionId}`);
    assert.equal(revokePendingBody.approval.consumedAt, null);
    assert.equal(JSON.stringify(revokePendingBody).includes(payload3), false);
    const patchRevoked = await fetch(`${base}/api/approvals/${a3.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        decision: "allow",
        version: 2,
        bindingHash: a3.bindingHash,
      }),
    });
    assert.equal(patchRevoked.status, 409);
    assert.equal((await patchRevoked.json() as { code: string }).code, "APPROVAL_REVOKED");

    const noCsrf = await fetch(`${base}/api/approvals/${a1.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie, origin: base },
      body: patchBody,
    });
    assert.equal(noCsrf.status, 403);

    const wrongOrigin = await fetch(`${base}/api/approvals/${a1.id}`, {
      method: "PATCH",
      headers: { ...authHeaders, origin: "http://evil.example" },
      body: patchBody,
    });
    assert.equal(wrongOrigin.status, 403);

    const invalidDecision = await fetch(`${base}/api/approvals/${a1.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        decision: "execute",
        version: a1.version,
        bindingHash: a1.bindingHash,
      }),
    });
    assert.equal(invalidDecision.status, 422);
    assert.equal(
      (await invalidDecision.json() as { code: string }).code,
      "APPROVAL_REQUEST_INVALID",
    );

    const wrongBinding = await fetch(`${base}/api/approvals/${a1.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        decision: "allow",
        version: a1.version,
        bindingHash: `sha256:${"0".repeat(64)}`,
      }),
    });
    assert.equal(wrongBinding.status, 409);
    assert.equal(
      (await wrongBinding.json() as { code: string }).code,
      "APPROVAL_BINDING_MISMATCH",
    );
    let detail = (await (
      await fetch(`${base}/api/approvals/${a1.id}`, { headers: { cookie } })
    ).json()) as { approval: ApprovalRecord };
    assert.equal(detail.approval.status, "pending");

    const allowed = await fetch(`${base}/api/approvals/${a1.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, ...authHeaders },
      body: patchBody,
    });
    assert.equal(allowed.status, 200, await allowed.clone().text());
    const allowedBody = (await allowed.json()) as { approval: ApprovalRecord };
    assert.equal(allowedBody.approval.status, "approved");
    assert.equal(allowedBody.approval.version, 2);

    const overwrite = await fetch(`${base}/api/approvals/${a1.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        decision: "deny",
        version: 2,
        bindingHash: a1.bindingHash,
      }),
    });
    assert.equal(overwrite.status, 409);
    assert.equal((await overwrite.json() as { code: string }).code, "APPROVAL_NOT_CONSUMED");
    detail = (await (
      await fetch(`${base}/api/approvals/${a1.id}`, { headers: { cookie } })
    ).json()) as { approval: ApprovalRecord };
    assert.equal(detail.approval.status, "approved");

    const consumed = consumeDirect(dataDir, a1, payload1);
    assert.equal(consumed.status, "consumed");
    assert.equal(consumed.version, 3);
    assert.throws(
      () => consumeDirect(dataDir, a1, payload1),
      (error: unknown) =>
        error instanceof ApprovalError && error.code === "APPROVAL_ALREADY_CONSUMED",
    );

    const revokeConsumed = await fetch(`${base}/api/approvals/${a1.id}/revoke`, {
      method: "POST",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        version: consumed.version,
        bindingHash: a1.bindingHash,
      }),
    });
    assert.equal(revokeConsumed.status, 409);
    assert.equal(
      (await revokeConsumed.json() as { code: string }).code,
      "APPROVAL_ALREADY_CONSUMED",
    );
    revokeDetail = (await (
      await fetch(`${base}/api/approvals/${a1.id}`, { headers: { cookie } })
    ).json()) as { approval: ApprovalRecord };
    assert.equal(revokeDetail.approval.status, "consumed");
    assert.equal(revokeDetail.approval.version, 3);

    const allowA4 = await fetch(`${base}/api/approvals/${a4.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        decision: "allow",
        version: a4.version,
        bindingHash: a4.bindingHash,
      }),
    });
    assert.equal(allowA4.status, 200, await allowA4.clone().text());
    const allowA4Body = (await allowA4.json()) as { approval: ApprovalRecord };
    assert.equal(allowA4Body.approval.status, "approved");
    assert.equal(allowA4Body.approval.version, 2);
    const revokeApproved = await fetch(`${base}/api/approvals/${a4.id}/revoke`, {
      method: "POST",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        version: allowA4Body.approval.version,
        bindingHash: a4.bindingHash,
      }),
    });
    assert.equal(revokeApproved.status, 200, await revokeApproved.clone().text());
    const revokeApprovedBody = (await revokeApproved.json()) as { approval: ApprovalRecord };
    assert.equal(revokeApprovedBody.approval.status, "revoked");
    assert.equal(revokeApprovedBody.approval.version, 3);
    assert.equal(revokeApprovedBody.approval.resolvedBy, `session:${sessionId}`);
    assert.equal(revokeApprovedBody.approval.consumedAt, null);
    assert.throws(
      () => consumeDirect(dataDir, a4, payload4),
      (error: unknown) =>
        error instanceof ApprovalError && error.code === "APPROVAL_REVOKED",
    );
    assert.equal(JSON.stringify(list).includes(payload3), false);
    assert.equal(JSON.stringify(list).includes(payload4), false);

    await waitFor(1150);
    const expired = await fetch(`${base}/api/approvals/${a2.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        decision: "allow",
        version: a2.version,
        bindingHash: a2.bindingHash,
      }),
    });
    assert.equal(expired.status, 409);
    assert.equal((await expired.json() as { code: string }).code, "APPROVAL_EXPIRED");
    detail = (await (
      await fetch(`${base}/api/approvals/${a2.id}`, { headers: { cookie } })
    ).json()) as { approval: ApprovalRecord };
    assert.equal(detail.approval.status, "expired");

    const revokeExpired = await fetch(`${base}/api/approvals/${a2.id}/revoke`, {
      method: "POST",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({
        version: detail.approval.version,
        bindingHash: a2.bindingHash,
      }),
    });
    assert.equal(revokeExpired.status, 409);
    assert.equal((await revokeExpired.json() as { code: string }).code, "APPROVAL_EXPIRED");

    const logout = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { ...jsonHeaders, ...authHeaders },
      body: "{}",
    });
    assert.equal(logout.status, 200, await logout.clone().text());
    const afterLogout = await fetch(`${base}/api/approvals`, { headers: { cookie } });
    assert.equal(afterLogout.status, 401);
    const detailAfterLogout = await fetch(`${base}/api/approvals/${a1.id}`, {
      headers: { cookie },
    });
    assert.equal(detailAfterLogout.status, 401);
    const patchAfterLogout = await fetch(`${base}/api/approvals/${a1.id}`, {
      method: "PATCH",
      headers: { ...jsonHeaders, ...authHeaders },
      body: patchBody,
    });
    assert.equal(patchAfterLogout.status, 401);
    const revokeAfterLogout = await fetch(`${base}/api/approvals/${a1.id}/revoke`, {
      method: "POST",
      headers: { ...jsonHeaders, ...authHeaders },
      body: JSON.stringify({ version: 3, bindingHash: a1.bindingHash }),
    });
    assert.equal(revokeAfterLogout.status, 401);
    assert.equal((await revokeAfterLogout.json() as { code: string }).code, "SESSION_INVALID");
  },
);
