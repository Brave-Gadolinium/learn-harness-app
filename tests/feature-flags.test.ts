import test from "node:test";
import assert from "node:assert/strict";
import {
  DB_READONLY_PREVIEW_ENV,
  DEVELOPER_MODE_ENABLED_ENV,
  ORCHESTRATOR_ENABLED_ENV,
  getRuntimeCapabilities,
  isCapabilityEnabled,
} from "../lib/feature-flags";

test("локальные режимы включены по умолчанию, а remote и LAN всегда выключены", () => {
  const caps = getRuntimeCapabilities({
    AI_AGENT_ENABLED: "true",
    DEVELOPER_MODE: "1",
    ORCHESTRATOR_ENABLED: "true",
    AI_DATABASE_REMOTE_ENABLED: "1",
    AI_DATABASE_ENABLED: "true",
    LAN_ENABLED: "true",
    ALLOW_LAN: "1",
    AI_DB_REMOTE_ENABLED: "true",
  });
  assert.equal(caps.releaseStage, "0.9-safety-preview");
  assert.equal(caps.authRequired, true);
  assert.equal(caps.developerMode, true);
  assert.equal(caps.orchestratorExecution, true);
  assert.equal(caps.databaseRemote, false);
  assert.equal(caps.lanAccess, false);
  assert.equal(caps.databaseReadOnly, true);
});

test("каждый локальный режим можно явно отключить через env", () => {
  const disabled = getRuntimeCapabilities({
    [DEVELOPER_MODE_ENABLED_ENV]: "false",
    [ORCHESTRATOR_ENABLED_ENV]: "0",
    [DB_READONLY_PREVIEW_ENV]: " FALSE ",
  });
  assert.equal(disabled.developerMode, false);
  assert.equal(disabled.orchestratorExecution, false);
  assert.equal(disabled.databaseReadOnly, false);
  assert.equal(disabled.databaseRemote, false);
  assert.equal(disabled.lanAccess, false);

  assert.equal(isCapabilityEnabled("developerMode", { [DEVELOPER_MODE_ENABLED_ENV]: "0" }), false);
  assert.equal(isCapabilityEnabled("orchestratorExecution", { [ORCHESTRATOR_ENABLED_ENV]: "false" }), false);
  assert.equal(isCapabilityEnabled("databaseReadOnly", { [DB_READONLY_PREVIEW_ENV]: "0" }), false);
  assert.equal(isCapabilityEnabled("databaseRemote", {}), false);
});

test("включённый локальный DB preview не открывает remote и остальные выключенные режимы", () => {
  const enabled = getRuntimeCapabilities({
    [DB_READONLY_PREVIEW_ENV]: "true",
    AI_DB_REMOTE_ENABLED: "1",
    [DEVELOPER_MODE_ENABLED_ENV]: "false",
    [ORCHESTRATOR_ENABLED_ENV]: "false",
  });
  assert.equal(enabled.databaseReadOnly, true);
  assert.equal(enabled.databaseRemote, false);
  assert.equal(enabled.developerMode, false);
  assert.equal(enabled.orchestratorExecution, false);
  assert.equal(enabled.lanAccess, false);
  assert.equal(isCapabilityEnabled("databaseReadOnly", { [DB_READONLY_PREVIEW_ENV]: "1" }), true);
  assert.equal(isCapabilityEnabled("databaseRemote", { [DB_READONLY_PREVIEW_ENV]: "1" }), false);
  assert.equal(getRuntimeCapabilities({}).databaseReadOnly, true);
});
