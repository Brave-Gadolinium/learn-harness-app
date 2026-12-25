import test from "node:test";
import assert from "node:assert/strict";
import {
  isLoopbackHostHeader,
  parseHostHeader,
  validateRequestOrigin,
} from "../lib/request-security";

function makeRequest(
  options: { url?: string; method?: string; host?: string | null; headers?: Record<string, string> } = {},
): Pick<Request, "headers" | "url" | "method"> {
  const headers = new Headers();
  if (options.host !== null) headers.set("host", options.host ?? "127.0.0.1:3010");
  for (const [key, value] of Object.entries(options.headers ?? {})) headers.set(key, value);
  return {
    url: options.url ?? "http://127.0.0.1:3010/api/chats",
    method: options.method ?? "GET",
    headers,
  };
}

test("Host: допустим только корректный loopback, без userinfo/пути/подделок", () => {
  assert.deepEqual(parseHostHeader("127.0.0.1:3010"), { hostname: "127.0.0.1", host: "127.0.0.1:3010" });
  assert.deepEqual(parseHostHeader("LOCALHOST:3010"), { hostname: "localhost", host: "localhost:3010" });
  assert.deepEqual(parseHostHeader("[::1]:3010"), { hostname: "[::1]", host: "[::1]:3010" });

  assert.equal(isLoopbackHostHeader("127.0.0.1:3010"), true);
  assert.equal(isLoopbackHostHeader("localhost:3010"), true);
  assert.equal(isLoopbackHostHeader("[::1]:3010"), true);
  for (const bad of [
    undefined,
    null,
    "",
    "evil.example",
    "localhost.evil.example",
    "127.0.0.1.evil.example",
    "127.0.0.1:3010@evil.example",
    "user@localhost:3010",
    "localhost:3010/path",
    "localhost:3010, evil.example",
    "localhost:3010 evil.example",
    "http://localhost:3010",
    "localhost:0",
    "localhost:99999",
    "localhost:abc",
    "localhost.",
  ]) {
    assert.equal(isLoopbackHostHeader(bad), false, `должен быть отклонён: ${String(bad)}`);
  }
});

test("GET: loopback без Origin разрешён; чужой Origin и cross-site отклоняются", () => {
  assert.deepEqual(validateRequestOrigin(makeRequest()), { ok: true, origin: "http://127.0.0.1:3010", host: "127.0.0.1:3010" });
  assert.equal(validateRequestOrigin(makeRequest({ host: "localhost:3010", url: "http://localhost:3010/" })).ok, true);
  const localhostResult = validateRequestOrigin(makeRequest({ host: "localhost:3010", url: "http://localhost:3010/" }));
  assert.equal(localhostResult.ok && localhostResult.origin, "http://localhost:3010");

  const rejectHost = validateRequestOrigin(makeRequest({ host: "evil.example" }));
  assert.deepEqual(rejectHost, { ok: false, status: 403, reason: "HOST_NOT_ALLOWED" });

  const crossOrigin = validateRequestOrigin(makeRequest({ headers: { origin: "http://evil.example" } }));
  assert.deepEqual(crossOrigin, { ok: false, status: 403, reason: "ORIGIN_NOT_ALLOWED" });

  const nullOrigin = validateRequestOrigin(makeRequest({ headers: { origin: "null" } }));
  assert.deepEqual(nullOrigin, { ok: false, status: 403, reason: "ORIGIN_NOT_ALLOWED" });

  const wrongPort = validateRequestOrigin(makeRequest({ headers: { origin: "http://127.0.0.1:3011" } }));
  assert.deepEqual(wrongPort, { ok: false, status: 403, reason: "ORIGIN_NOT_ALLOWED" });

  const crossSite = validateRequestOrigin(makeRequest({ headers: { "sec-fetch-site": "cross-site" } }));
  assert.deepEqual(crossSite, { ok: false, status: 403, reason: "CROSS_SITE_REQUEST" });

  const sameOrigin = validateRequestOrigin(makeRequest({ headers: { origin: "http://127.0.0.1:3010", "sec-fetch-site": "same-origin" } }));
  assert.equal(sameOrigin.ok, true);
  const directNavigation = validateRequestOrigin(makeRequest({ headers: { "sec-fetch-site": "none" } }));
  assert.equal(directNavigation.ok, true);
});

test("мутации: Origin обязателен и должен совпадать со схемой/Host", () => {
  const noOrigin = validateRequestOrigin(makeRequest({ method: "POST" }), { requireOrigin: true });
  assert.deepEqual(noOrigin, { ok: false, status: 403, reason: "ORIGIN_MISSING" });

  const good = validateRequestOrigin(
    makeRequest({ method: "POST", headers: { origin: "http://127.0.0.1:3010" } }),
    { requireOrigin: true },
  );
  assert.equal(good.ok, true);

  const trailingSlash = validateRequestOrigin(
    makeRequest({ method: "POST", headers: { origin: "http://127.0.0.1:3010/" } }),
    { requireOrigin: true },
  );
  assert.equal(trailingSlash.ok, true);

  const schemeMismatch = validateRequestOrigin(
    makeRequest({ method: "POST", headers: { origin: "https://127.0.0.1:3010" } }),
    { requireOrigin: true },
  );
  assert.deepEqual(schemeMismatch, { ok: false, status: 403, reason: "ORIGIN_NOT_ALLOWED" });

  const evil = validateRequestOrigin(
    makeRequest({ method: "DELETE", headers: { origin: "http://evil.example" } }),
    { requireOrigin: true },
  );
  assert.deepEqual(evil, { ok: false, status: 403, reason: "ORIGIN_NOT_ALLOWED" });

  const https = validateRequestOrigin(
    makeRequest({ url: "https://localhost:3010/api/chats", host: "localhost:3010", method: "POST", headers: { origin: "https://localhost:3010" } }),
    { requireOrigin: true },
  );
  assert.equal(https.ok, true);
});

test("IPv6 loopback, host mismatch и требуемый локальный client header", () => {
  const ipv6 = validateRequestOrigin(
    makeRequest({ host: "[::1]:3010", url: "http://[::1]:3010/api/chats", headers: { origin: "http://[::1]:3010" } }),
  );
  assert.equal(ipv6.ok, true);

  const noHeader = validateRequestOrigin(makeRequest({ method: "POST", headers: { origin: "http://127.0.0.1:3010" } }), { requireOrigin: true, requireClientHeader: true });
  assert.deepEqual(noHeader, { ok: false, status: 403, reason: "CLIENT_HEADER_MISSING" });

  const wrongHeader = validateRequestOrigin(makeRequest({ method: "POST", headers: { origin: "http://127.0.0.1:3010", "x-local-ai-client": "true" } }), { requireOrigin: true, requireClientHeader: true });
  assert.deepEqual(wrongHeader, { ok: false, status: 403, reason: "CLIENT_HEADER_MISSING" });

  const goodHeader = validateRequestOrigin(makeRequest({ method: "POST", headers: { origin: "http://127.0.0.1:3010", "x-local-ai-client": "1" } }), { requireOrigin: true, requireClientHeader: true });
  assert.equal(goodHeader.ok, true);

  const urlWithOtherHost = validateRequestOrigin(makeRequest({ url: "http://evil.example/api/chats", host: "127.0.0.1:3010" }));
  assert.equal(urlWithOtherHost.ok, true, "схема берётся из request.url; Host остаётся loopback");
});
