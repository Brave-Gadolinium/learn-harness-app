import test from "node:test";
import assert from "node:assert/strict";
import { getRuntimeCapabilities, isCapabilityEnabled } from "../lib/feature-flags";

test("Safety Preview: опасные режимы нельзя включить переменными окружения", () => {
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
  assert.equal(caps.developerMode, false);
  assert.equal(caps.orchestratorExecution, false);
  assert.equal(caps.databaseRemote, false);
  assert.equal(caps.lanAccess, false);
  assert.equal(caps.databaseReadOnly, false);
});

test("локальный DB preview требует явного opt-in, но не открывает remote и остальные режимы", () => {
  const enabled = getRuntimeCapabilities({ AI_DB_LOCAL_READONLY_PREVIEW: "true", AI_DB_REMOTE_ENABLED: "1" });
  assert.equal(enabled.databaseReadOnly, true);
  assert.equal(enabled.databaseRemote, false);
  assert.equal(enabled.developerMode, false);
  assert.equal(enabled.orchestratorExecution, false);
  assert.equal(enabled.lanAccess, false);
  assert.equal(isCapabilityEnabled("databaseReadOnly", { AI_DB_LOCAL_READONLY_PREVIEW: "1" }), true);
  assert.equal(isCapabilityEnabled("databaseRemote", { AI_DB_LOCAL_READONLY_PREVIEW: "1" }), false);
  assert.equal(getRuntimeCapabilities({}).databaseReadOnly, false);
});
