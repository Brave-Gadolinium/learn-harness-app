import assert from "node:assert/strict";
import test from "node:test";
import {
  DPAPI_FILE_PREFIX,
  DPAPI_SECRET_FORMAT,
  DpapiError,
  isDpapiAvailable,
  parseDpapiEnvelope,
  protectDpapiSecret,
  serializeDpapiEnvelope,
  unprotectDpapiSecret,
} from "../lib/dpapi";

const SECRET = "dpapi-test-secret-ключ-0123456789-секрет";

test(
  "DPAPI-01: конверт CurrentUser скрывает секрет, расшифровывается и разбирается из файла",
  { skip: process.platform !== "win32" },
  () => {
    assert.equal(isDpapiAvailable(), true);
    const envelope = protectDpapiSecret(SECRET);
    assert.equal(envelope.format, DPAPI_SECRET_FORMAT);
    assert.match(envelope.ciphertext, /^[A-Za-z0-9+/]+={0,2}$/);
    assert.equal(envelope.ciphertext.includes(SECRET), false);
    const serialized = serializeDpapiEnvelope(envelope);
    assert.equal(serialized.startsWith(DPAPI_FILE_PREFIX), true);
    assert.equal(serialized.includes(SECRET), false);
    assert.equal(unprotectDpapiSecret(envelope), SECRET);
    assert.deepEqual(parseDpapiEnvelope(`${serialized}\n`), envelope);
    assert.equal(parseDpapiEnvelope("ordinary-key-file\n"), null);
    // Два конверта одного секрета различаются случайной DPAPI-солью.
    assert.notEqual(protectDpapiSecret(SECRET).ciphertext, envelope.ciphertext);
  },
);

test(
  "DPAPI-02: некорректные конверты и повреждённый шифртекст отклоняются с устойчивыми кодами",
  { skip: process.platform !== "win32" },
  () => {
    const expectCode = (fn: () => unknown, code: string) => {
      assert.throws(fn, (error: unknown) => error instanceof DpapiError && error.code === code);
    };
    expectCode(() => protectDpapiSecret(""), "DPAPI_ENVELOPE_INVALID");
    expectCode(() => protectDpapiSecret("x".repeat(8 * 1024 + 1)), "DPAPI_ENVELOPE_INVALID");
    expectCode(() => unprotectDpapiSecret(null), "DPAPI_ENVELOPE_INVALID");
    expectCode(() => unprotectDpapiSecret([]), "DPAPI_ENVELOPE_INVALID");
    expectCode(
      () => unprotectDpapiSecret({ format: DPAPI_SECRET_FORMAT, ciphertext: envelopeCiphertext() }),
      "DPAPI_UNPROTECT_FAILED",
    );

    const envelope = protectDpapiSecret(SECRET);
    expectCode(
      () => unprotectDpapiSecret({ ...envelope, format: "wrong/v1" }),
      "DPAPI_ENVELOPE_INVALID",
    );
    expectCode(
      () => unprotectDpapiSecret({ ...envelope, ciphertext: "@@@" }),
      "DPAPI_ENVELOPE_INVALID",
    );
    expectCode(() => unprotectDpapiSecret({ ...envelope, extra: true }), "DPAPI_ENVELOPE_INVALID");
    expectCode(() => parseDpapiEnvelope(`${DPAPI_FILE_PREFIX}@@@\n`), "DPAPI_ENVELOPE_INVALID");
    expectCode(() => parseDpapiEnvelope(`${DPAPI_FILE_PREFIX}\n`), "DPAPI_ENVELOPE_INVALID");

    const tamperedBytes = Buffer.from(envelope.ciphertext, "base64");
    tamperedBytes[Math.floor(tamperedBytes.length / 2)] ^= 0xff;
    const tampered = tamperedBytes.toString("base64");
    assert.throws(
      () => unprotectDpapiSecret({ ...envelope, ciphertext: tampered }),
      (error: unknown) =>
        error instanceof DpapiError &&
        error.code === "DPAPI_UNPROTECT_FAILED" &&
        !error.message.includes(SECRET),
    );
  },
);

function envelopeCiphertext(): string {
  // Валидный base64, но не DPAPI-блоб: Unprotect завершится ошибкой.
  return Buffer.from("not-a-dpapi-blob").toString("base64");
}
