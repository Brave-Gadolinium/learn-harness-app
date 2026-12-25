import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  decodeStagingFileContent,
  parseStagingFileQuery,
  parseStagingCreateBody,
  parseStagingPatchBody,
  parseStagingRollbackBody,
  resolveAllowedStagingWorkspaceRoot,
  stagingErrorResponse,
} from "../lib/staging-http";
import { StagingError } from "../lib/workspace/staging";

test("STAGING-HTTP: строгие JSON-парсеры принимают только известные действия и поля", () => {
  assert.deepEqual(parseStagingCreateBody({}), {});
  assert.deepEqual(parseStagingCreateBody({ workspaceRoot: "D:/work" }), { workspaceRoot: "D:/work" });
  for (const bad of [
    null,
    [],
    { workspaceRoot: 42 },
    { workspaceRoot: "" },
    { command: "whoami" },
    { workspaceRoot: "D:/work", extra: true },
  ]) {
    assert.throws(() => parseStagingCreateBody(bad), (error: unknown) => {
      return error instanceof StagingError && error.code === "STAGING_INPUT_INVALID";
    });
  }

  assert.deepEqual(parseStagingPatchBody({ action: "write_file", path: "src/a.txt", content: "ok" }), {
    action: "write_file",
    path: "src/a.txt",
    content: "ok",
  });
  assert.deepEqual(parseStagingPatchBody({ action: "delete_file", path: "src/a.txt" }), {
    action: "delete_file",
    path: "src/a.txt",
  });
  assert.deepEqual(parseStagingPatchBody({ action: "discard" }), { action: "discard" });
  assert.deepEqual(parseStagingRollbackBody({ applyId: "ap_123-abc" }), { applyId: "ap_123-abc" });
  for (const bad of [
    null,
    [],
    {},
    { applyId: "" },
    { applyId: "../escape" },
    { applyId: "a".repeat(121) },
    { applyId: "ap_1", sessionId: "forged" },
    { applyId: "ap_1", force: true },
  ]) {
    assert.throws(() => parseStagingRollbackBody(bad), (error: unknown) => {
      return error instanceof StagingError && error.code === "STAGING_INPUT_INVALID";
    });
  }
  for (const bad of [
    null,
    { action: "write_file", path: "src/a.txt" },
    { action: "write_file", path: "src/a.txt", content: "ok", cwd: "C:/" },
    { action: "delete_file", path: "src/a.txt", content: "no" },
    { action: "discard", reason: "owner" },
    { action: "apply" },
  ]) {
    assert.throws(() => parseStagingPatchBody(bad), (error: unknown) => {
      return error instanceof StagingError && error.code === "STAGING_INPUT_INVALID";
    });
  }
});

test("STAGING-HTTP: рабочая область ограничена AGENT_WORKSPACE_ROOTS и отвергает чужие пути", () => {
  const previous = process.env.AGENT_WORKSPACE_ROOTS;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-staging-http-unit-"));
  const rootA = path.join(temp, "root-a");
  const nested = path.join(rootA, "nested");
  const rootB = path.join(temp, "root-b");
  const outside = path.join(temp, "outside");
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  try {
    process.env.AGENT_WORKSPACE_ROOTS = `${rootA};${rootB}`;
    assert.equal(resolveAllowedStagingWorkspaceRoot(), fs.realpathSync.native(rootA));
    assert.equal(resolveAllowedStagingWorkspaceRoot(nested), fs.realpathSync.native(nested));
    assert.equal(resolveAllowedStagingWorkspaceRoot(rootB), fs.realpathSync.native(rootB));
    assert.throws(() => resolveAllowedStagingWorkspaceRoot(outside), (error: unknown) => {
      return error instanceof StagingError && error.code === "STAGING_WORKSPACE_NOT_ALLOWED";
    });
    assert.throws(() => resolveAllowedStagingWorkspaceRoot(path.join(rootA, "..", "outside")), (error: unknown) => {
      return error instanceof StagingError && error.code === "STAGING_WORKSPACE_NOT_ALLOWED";
    });
    assert.throws(() => resolveAllowedStagingWorkspaceRoot(path.join(rootA, "missing")), (error: unknown) => {
      return error instanceof StagingError && error.code === "STAGING_INPUT_INVALID";
    });
    process.env.AGENT_WORKSPACE_ROOTS = path.join(temp, "missing-root");
    assert.throws(() => resolveAllowedStagingWorkspaceRoot(rootA), (error: unknown) => {
      return error instanceof StagingError && error.code === "STAGING_INPUT_INVALID";
    });
  } finally {
    if (previous === undefined) delete process.env.AGENT_WORKSPACE_ROOTS;
    else process.env.AGENT_WORKSPACE_ROOTS = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("STAGING-HTTP: ошибки домена преобразуются в стабильные HTTP-коды без внутренних деталей", async () => {
  const cases: Array<[string, number]> = [
    ["STAGING_NOT_FOUND", 404],
    ["STAGING_NOT_OPEN", 409],
    ["WORKSPACE_LOCK_BUSY", 409],
    ["WORKSPACE_ROLLBACK_CONFLICT", 409],
    ["STAGING_WORKSPACE_NOT_ALLOWED", 403],
    ["STAGING_PATH_INVALID", 422],
    ["STAGING_PATH_EXCLUDED", 422],
    ["STAGING_FILE_TOO_LARGE", 413],
    ["STAGING_LIMIT_EXCEEDED", 413],
    ["STAGING_DISCARD_FAILED", 500],
  ];
  for (const [code, status] of cases) {
    const response = stagingErrorResponse(new StagingError(code, "доменное сообщение"));
    assert.equal(response.status, status);
    const body = (await response.json()) as { code: string; error: string; requestId: string };
    assert.equal(body.code, code);
    assert.equal(body.error, "доменное сообщение");
    assert.ok(body.requestId);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const internal = stagingErrorResponse(new Error("SQLITE_SECRET_PATH_LEAK"));
  assert.equal(internal.status, 500);
  const body = (await internal.json()) as { code: string; error: string };
  assert.equal(body.code, "STAGING_INTERNAL_ERROR");
  assert.ok(!body.error.includes("SQLITE_SECRET_PATH_LEAK"));
});

test("STAGING-HTTP: read-file query и декодирование не отдают двоичные данные как текст", () => {
  assert.equal(parseStagingFileQuery("notes/a.txt"), "notes/a.txt");
  for (const bad of [null, "", "x".repeat(501)]) {
    assert.throws(() => parseStagingFileQuery(bad), (error: unknown) => {
      return error instanceof StagingError && error.code === "STAGING_INPUT_INVALID";
    });
  }

  assert.deepEqual(decodeStagingFileContent(null), {
    exists: false,
    size: null,
    content: null,
    binary: false,
  });
  assert.deepEqual(decodeStagingFileContent(Buffer.from("привет\n", "utf8")), {
    exists: true,
    size: Buffer.byteLength("привет\n", "utf8"),
    content: "привет\n",
    binary: false,
  });
  assert.deepEqual(decodeStagingFileContent(Buffer.from([0, 1, 2, 3])), {
    exists: true,
    size: 4,
    content: null,
    binary: true,
  });
  // Некорректная UTF-8 последовательность не должна превращаться в текст с заменами.
  assert.deepEqual(decodeStagingFileContent(Buffer.from([0xff, 0xfe, 0xfd])), {
    exists: true,
    size: 3,
    content: null,
    binary: true,
  });
});
