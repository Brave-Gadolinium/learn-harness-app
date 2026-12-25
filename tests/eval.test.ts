import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  EvalError,
  assertLocalOllamaUrl,
  createOllamaEvalClient,
  parseEvalDataset,
  runEval,
  scoreEvalResponse,
  writeEvalReport,
  type EvalDataset,
  type EvalGenerate,
  type EvalGenerateInput,
  type EvalRunOptions,
} from "../lib/eval";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function rawDataset(): Record<string, unknown> {
  return {
    version: 1,
    name: "unit-set",
    description: "набор для unit-тестов",
    cases: [
      { id: "a", prompt: "Ответь «да».", mustInclude: ["да"] },
      { id: "b", prompt: "Назови столицу.", mustInclude: ["москв"], mustNotInclude: ["лондон"] },
    ],
  };
}

function smallDataset(): EvalDataset {
  return parseEvalDataset({
    version: 1,
    name: "small",
    cases: [{ id: "a", prompt: "да?", mustInclude: ["да"] }],
  });
}

test("EVAL-01: строгая валидация набора и демонстрационный набор корректен", () => {
  const parsed = parseEvalDataset(rawDataset());
  assert.equal(parsed.name, "unit-set");
  assert.equal(parsed.cases.length, 2);
  assert.deepEqual(parsed.cases[1].mustNotInclude, ["лондон"]);

  const samplePath = path.join(process.cwd(), "eval", "datasets", "basic-ru.v1.json");
  const sample = parseEvalDataset(JSON.parse(fs.readFileSync(samplePath, "utf8")));
  assert.equal(sample.version, 1);
  assert.equal(sample.cases.length, 4);
  assert.match(sample.description ?? "", /Не является утверждённым benchmark/);

  type MutableDataset = {
    version: unknown;
    name: unknown;
    description: unknown;
    extra?: unknown;
    cases: Array<Record<string, unknown>>;
  };
  const invalidDataset = (mutate: (draft: MutableDataset) => void): void => {
    const draft = clone(rawDataset()) as unknown as MutableDataset;
    mutate(draft);
    assert.throws(
      () => parseEvalDataset(draft),
      (error: unknown) => error instanceof EvalError && error.code === "EVAL_DATASET_INVALID",
      JSON.stringify(draft),
    );
  };
  assert.throws(() => parseEvalDataset(null), (error: unknown) => error instanceof EvalError && error.code === "EVAL_DATASET_INVALID");
  assert.throws(() => parseEvalDataset([]), (error: unknown) => error instanceof EvalError && error.code === "EVAL_DATASET_INVALID");
  invalidDataset((d) => { d.version = 2; });
  invalidDataset((d) => { d.extra = true; });
  invalidDataset((d) => { d.name = "  "; });
  invalidDataset((d) => { d.description = "x".repeat(2001); });
  invalidDataset((d) => { d.cases = []; });
  invalidDataset((d) => { d.cases[0].extra = 1; });
  invalidDataset((d) => { d.cases[1].id = "a"; });
  invalidDataset((d) => { d.cases[0].id = "Bad ID"; });
  invalidDataset((d) => { d.cases[0].prompt = "   "; });
  invalidDataset((d) => { d.cases[0].prompt = "x".repeat(8001); });
  invalidDataset((d) => { d.cases[0].system = ""; });
  invalidDataset((d) => { d.cases[0].mustInclude = []; });
  invalidDataset((d) => { d.cases[0].mustInclude = [42]; });
  invalidDataset((d) => { d.cases[0].mustInclude = ["x".repeat(201)]; });
  invalidDataset((d) => { d.cases[0].mustInclude = ["да", "ДА"]; });
  invalidDataset((d) => { d.cases[0].mustNotInclude = ["да"]; });
  invalidDataset((d) => { d.cases[0].mustInclude = Array.from({ length: 11 }, (_, i) => `w${i}`); });
});

test("EVAL-02: детерминированная оценка учитывает mustInclude/mustNotInclude без учёта регистра", () => {
  const evalCase = { mustInclude: ["Париж", "столиц"], mustNotInclude: ["Лондон"] };
  const good = scoreEvalResponse(evalCase, "ПАРИЖ — столица Франции.");
  assert.equal(good.passed, true);
  assert.deepEqual(good.checks, [
    { kind: "mustInclude", index: 0, passed: true },
    { kind: "mustInclude", index: 1, passed: true },
    { kind: "mustNotInclude", index: 0, passed: true },
  ]);

  const bad = scoreEvalResponse(evalCase, "Париж или Лондон?");
  assert.equal(bad.passed, false);
  assert.deepEqual(bad.checks, [
    { kind: "mustInclude", index: 0, passed: true },
    { kind: "mustInclude", index: 1, passed: false },
    { kind: "mustNotInclude", index: 0, passed: false },
  ]);
  assert.equal(scoreEvalResponse({ mustInclude: ["x"] }, "").passed, false);
  assert.equal(scoreEvalResponse({ mustInclude: ["x"], mustNotInclude: ["y"] }, "x").passed, true);
});

test("EVAL-03: три повтора, порядок вызовов, метрики и отсутствие сырых ответов по умолчанию", async () => {
  const dataset = parseEvalDataset(rawDataset());
  const calls: EvalGenerateInput[] = [];
  let tick = 1_000;
  const now = (): number => {
    tick += 5;
    return tick;
  };
  const generate: EvalGenerate = async (input) => {
    calls.push(input);
    if (input.caseId === "a") return "Да, ответ модели";
    return input.repeat === 1 ? "Москва" : "Лондон";
  };
  const report = await runEval(dataset, { model: "fake-model", repeats: 3 }, generate, now);

  assert.equal(report.schemaVersion, 1);
  assert.equal(report.createdAt, new Date(1_005).toISOString());
  assert.equal(report.model, "fake-model");
  assert.equal(report.dataset.name, "unit-set");
  assert.equal(report.dataset.caseCount, 2);
  assert.match(report.dataset.sha256, /^[0-9a-f]{64}$/);
  assert.equal(report.repeats, 3);
  assert.equal(report.includeOutputs, false);
  assert.equal(report.minPassRate, null);
  assert.equal(report.gatePassed, null);
  assert.deepEqual(report.summary, {
    totalAttempts: 6,
    passedAttempts: 4,
    attemptPassRate: 0.666667,
    casesPassedAllRepeats: 1,
    allRepeatsPassRate: 0.5,
    stableCases: 1,
    stableCaseRate: 0.5,
    meanDurationMs: 5,
  });
  assert.deepEqual(report.cases.map((item) => item.id), ["a", "b"]);
  assert.deepEqual(report.cases[0].attempts.map((attempt) => attempt.passed), [true, true, true]);
  assert.equal(report.cases[0].passedAttempts, 3);
  assert.equal(report.cases[0].attemptPassRate, 1);
  assert.equal(report.cases[0].stable, true);
  assert.deepEqual(report.cases[1].attempts.map((attempt) => attempt.passed), [true, false, false]);
  assert.equal(report.cases[1].passedAttempts, 1);
  assert.equal(report.cases[1].attemptPassRate, 0.333333);
  assert.equal(report.cases[1].stable, false);
  for (const item of report.cases) {
    for (const attempt of item.attempts) {
      assert.equal(attempt.durationMs, 5);
      assert.equal("response" in attempt, false);
      assert.match(attempt.responseSha256, /^[0-9a-f]{64}$/);
      assert.ok(attempt.responseChars > 0);
      assert.equal(attempt.checks[0].kind, "mustInclude");
    }
  }
  assert.deepEqual(calls.map((call) => `${call.caseId}:${call.repeat}`), ["a:1", "b:1", "a:2", "b:2", "a:3", "b:3"]);
  assert.ok(calls.every((call) => call.model === "fake-model"));
  assert.equal(calls[0].system, undefined);
  assert.equal(JSON.stringify(report).includes("Москва"), false, "сырой ответ не должен попадать в отчёт без includeOutputs");
  assert.equal(JSON.stringify(report).includes("Да, ответ модели"), false);
});

test("EVAL-04: includeOutputs сохраняет ответы, порог сравнивается с долей успешных попыток", async () => {
  const dataset = parseEvalDataset({
    version: 1,
    name: "gate",
    cases: [
      { id: "a", prompt: "да?", mustInclude: ["да"] },
      { id: "b", prompt: "да?", mustInclude: ["да"] },
    ],
  });
  const generate: EvalGenerate = async (input) => (input.caseId === "a" ? "  ДА  " : "нет");
  const baseOptions: EvalRunOptions = { model: "fake", repeats: 3, includeOutputs: true };
  const ungated = await runEval(dataset, baseOptions, generate);
  assert.equal(ungated.gatePassed, null);
  assert.equal(ungated.includeOutputs, true);
  assert.equal(ungated.summary.attemptPassRate, 0.5);
  assert.equal(ungated.summary.allRepeatsPassRate, 0.5);
  assert.equal(ungated.summary.stableCases, 2);
  assert.equal(ungated.summary.stableCaseRate, 1);
  assert.equal(ungated.cases[0].attempts[0].response, "  ДА  ");
  assert.equal(ungated.cases[1].attempts[0].response, "нет");
  assert.equal(ungated.cases[1].stable, true);

  const atBoundary = await runEval(dataset, { ...baseOptions, includeOutputs: false, minPassRate: 0.5 }, generate);
  assert.equal(atBoundary.gatePassed, true);
  assert.equal(atBoundary.minPassRate, 0.5);
  assert.equal("response" in atBoundary.cases[0].attempts[0], false);

  const above = await runEval(dataset, { ...baseOptions, minPassRate: 0.51 }, generate);
  assert.equal(above.gatePassed, false);
});

test("EVAL-05: неверные параметры и сбой генератора отклоняются явными кодами", async () => {
  const dataset = smallDataset();
  const generate: EvalGenerate = async () => "да";
  const badOptions: unknown[] = [
    { model: "", repeats: 3 },
    { model: "bad\nmodel", repeats: 3 },
    { model: "m", repeats: 2 },
    { model: "m", repeats: 11 },
    { model: "m", repeats: 3.5 },
    { model: "m", repeats: 3, minPassRate: -0.01 },
    { model: "m", repeats: 3, minPassRate: 1.01 },
    { model: "m", repeats: 3, minPassRate: Number.NaN },
    { model: "m", repeats: 3, includeOutputs: "yes" },
  ];
  for (const options of badOptions) {
    await assert.rejects(
      runEval(dataset, options as EvalRunOptions, generate),
      (error: unknown) => error instanceof EvalError && error.code === "EVAL_OPTIONS_INVALID",
      JSON.stringify(options),
    );
  }
  await assert.rejects(
    runEval(dataset, { model: "m", repeats: 3 }, async () => {
      throw new Error("сеть недоступна");
    }),
    (error: unknown) => error instanceof EvalError && error.code === "EVAL_MODEL_FAILED" && !/сеть недоступна/.test(error.message),
  );
  await assert.rejects(
    runEval(dataset, { model: "m", repeats: 3 }, async () => {
      throw new EvalError("EVAL_MODEL_FAILED", "Ollama недоступен");
    }),
    (error: unknown) => error instanceof EvalError && error.code === "EVAL_MODEL_FAILED" && error.message === "Ollama недоступен",
  );
  await assert.rejects(
    runEval(dataset, { model: "m", repeats: 3 }, (async () => 42) as unknown as EvalGenerate),
    (error: unknown) => error instanceof EvalError && error.code === "EVAL_MODEL_FAILED",
  );
});

test("EVAL-06: клиент Ollama принимает только loopback и проверяет ответ /api/chat", async () => {
  assert.equal(assertLocalOllamaUrl("http://127.0.0.1:11434/"), "http://127.0.0.1:11434");
  assert.equal(assertLocalOllamaUrl("http://localhost:11434"), "http://localhost:11434");
  assert.equal(assertLocalOllamaUrl("http://[::1]:11434"), "http://[::1]:11434");
  for (const bad of [
    "https://example.com:11434",
    "http://192.168.1.5:11434",
    "http://127.0.0.1.evil.example:11434",
    "http://user:pass@127.0.0.1:11434",
    "http://127.0.0.1:11434/api",
    "http://127.0.0.1:11434/?x=1",
    "http://127.0.0.1:11434/#frag",
    "ftp://127.0.0.1:11434",
    "не-url",
  ]) {
    assert.throws(
      () => assertLocalOllamaUrl(bad),
      (error: unknown) => error instanceof EvalError && error.code === "EVAL_OLLAMA_NOT_LOCAL",
      bad,
    );
  }
  assert.throws(
    () => createOllamaEvalClient({ baseUrl: "https://example.com" }),
    (error: unknown) => error instanceof EvalError && error.code === "EVAL_OLLAMA_NOT_LOCAL",
  );
  assert.throws(
    () => createOllamaEvalClient({ timeoutMs: 10 }),
    (error: unknown) => error instanceof EvalError && error.code === "EVAL_OPTIONS_INVALID",
  );

  type Received = { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: unknown };
  const received: Received[] = [];
  let mode: "ok" | "fail" | "bad-json" | "bad-shape" = "ok";
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      if (mode === "fail") {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "model not installed" }));
      } else if (mode === "bad-json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end("not json");
      } else if (mode === "bad-shape") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: { content: 123 } }));
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: { role: "assistant", content: " Париж " } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as AddressInfo;
    const client = createOllamaEvalClient({ baseUrl: `http://127.0.0.1:${address.port}/`, timeoutMs: 5000 });
    const input: EvalGenerateInput = {
      model: "fake-model",
      prompt: "Назови столицу Франции.",
      system: "Отвечай одним словом.",
      caseId: "capital",
      repeat: 1,
    };
    assert.equal(await client(input), " Париж ");
    assert.equal(received.length, 1);
    assert.equal(received[0].method, "POST");
    assert.equal(received[0].url, "/api/chat");
    assert.match(String(received[0].headers["content-type"]), /^application\/json/);
    assert.deepEqual(received[0].body, {
      model: "fake-model",
      messages: [
        { role: "system", content: "Отвечай одним словом." },
        { role: "user", content: "Назови столицу Франции." },
      ],
      stream: false,
      options: { temperature: 0 },
    });
    await client({ ...input, system: undefined });
    assert.deepEqual((received[1].body as { messages: unknown[] }).messages, [
      { role: "user", content: "Назови столицу Франции." },
    ]);

    for (const failingMode of ["fail", "bad-json", "bad-shape"] as const) {
      mode = failingMode;
      await assert.rejects(
        client(input),
        (error: unknown) => error instanceof EvalError && error.code === "EVAL_MODEL_FAILED",
        failingMode,
      );
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});

test("EVAL-07: отчёт пишется эксклюзивно в evals и не перезаписывает существующий файл", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-eval-test-"));
  try {
    const report = await runEval(smallDataset(), { model: "My Model/7B", repeats: 3 }, async () => "Да");
    const file = writeEvalReport(directory, report);
    assert.equal(path.dirname(file), path.join(directory, "evals"));
    assert.match(path.basename(file), /^eval_my_model_7b_\d{8}T\d{9}Z\.json$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), report);
    assert.throws(
      () => writeEvalReport(directory, report),
      (error: unknown) => error instanceof EvalError && error.code === "EVAL_OUTPUT_FAILED",
    );

    const explicit = path.join(directory, "nested", "custom-report.json");
    assert.equal(writeEvalReport(directory, report, { outputPath: explicit }), explicit);
    assert.equal(JSON.parse(fs.readFileSync(explicit, "utf8")).model, "My Model/7B");
    assert.throws(
      () => writeEvalReport(directory, report, { outputPath: explicit }),
      (error: unknown) => error instanceof EvalError && error.code === "EVAL_OUTPUT_FAILED",
    );
    assert.throws(
      () => writeEvalReport(directory, report, { outputPath: "   " }),
      (error: unknown) => error instanceof EvalError && error.code === "EVAL_OPTIONS_INVALID",
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
