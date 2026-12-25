import assert from "node:assert/strict";
import test from "node:test";
import { readLimitedJson } from "../lib/http-body";

test("readLimitedJson разбирает корректный JSON и пустое тело", async () => {
  const valid = new Request("http://127.0.0.1/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "global", text: "привет" }),
  });
  const parsed = await readLimitedJson(valid, 1024);
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(parsed.data, { scope: "global", text: "привет" });

  const empty = new Request("http://127.0.0.1/test", { method: "POST" });
  const emptyResult = await readLimitedJson(empty, 1024);
  assert.equal(emptyResult.ok, true);
  if (emptyResult.ok) assert.deepEqual(emptyResult.data, {});
});

test("readLimitedJson отклоняет битый JSON без исключения", async () => {
  const broken = new Request("http://127.0.0.1/test", { method: "POST", body: "{not-json" });
  const result = await readLimitedJson(broken, 1024);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.response.status, 400);
    assert.equal((await result.response.json() as { code: string }).code, "INVALID_JSON");
  }
});

test("readLimitedJson ограничивает тело по Content-Length и по фактическим байтам", async () => {
  const declared = new Request("http://127.0.0.1/test", {
    method: "POST",
    headers: { "content-length": "2000", "content-type": "application/json" },
    body: JSON.stringify({ text: "x".repeat(2000) }),
  });
  const declaredResult = await readLimitedJson(declared, 100);
  assert.equal(declaredResult.ok, false);
  if (!declaredResult.ok) {
    assert.equal(declaredResult.response.status, 413);
    assert.equal((await declaredResult.response.json() as { code: string }).code, "PAYLOAD_TOO_LARGE");
  }

  const streamed = new Request("http://127.0.0.1/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "я".repeat(100) }),
    duplex: "half",
  } as RequestInit);
  const streamedResult = await readLimitedJson(streamed, 50);
  assert.equal(streamedResult.ok, false);
  if (!streamedResult.ok) {
    assert.equal(streamedResult.response.status, 413);
    assert.equal((await streamedResult.response.json() as { code: string }).code, "PAYLOAD_TOO_LARGE");
  }
});
