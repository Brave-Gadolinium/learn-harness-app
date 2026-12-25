import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { KnowledgeError } from "../lib/knowledge";
import {
  MAX_KNOWLEDGE_FILE_BASE64_CHARS,
  MAX_KNOWLEDGE_FILE_BYTES,
  decodeKnowledgeFileBase64,
  detectKnowledgeFileFormat,
  extractKnowledgeFile,
  parseKnowledgeFileImportBody,
} from "../lib/knowledge-file-import";
import { makeDocxFixture, makeTextPdfFixture, makeXlsxFixture } from "./helpers/knowledge-files";

function assertCode(code: string, action: () => unknown | Promise<unknown>): Promise<void> | void {
  const check = (error: unknown) => {
    assert.ok(error instanceof KnowledgeError, `ожидалась KnowledgeError, получено ${String(error)}`);
    assert.equal(error.code, code);
  };
  try {
    const value = action();
    if (value instanceof Promise) return value.then(() => assert.fail(`ожидалась ошибка ${code}`), check);
  } catch (error) {
    check(error);
  }
}

test("KB-IMPORT-01: строгий разбор JSON и base64 не пропускает лишние поля, пути и переполнение", () => {
  const valid = parseKnowledgeFileImportBody({
    scope: "global",
    displayName: "Заметки",
    filename: "notes.md",
    contentBase64: Buffer.from("привет", "utf8").toString("base64"),
  });
  assert.equal(valid.filename, "notes.md");
  assert.equal(valid.scope, "global");
  assert.deepEqual(Array.from(decodeKnowledgeFileBase64(valid.contentBase64)), Array.from(Buffer.from("привет", "utf8")));

  for (const bad of [
    null,
    [],
    { scope: "global", filename: "notes.md", contentBase64: "aGVsbG8=", text: "нельзя" },
    { scope: "global", filename: "notes.md", contentBase64: "aGVsbG8=", localPath: "C:/secret" },
    { scope: "global", filename: "notes.md", contentBase64: "aGVsbG8=", now: 1 },
    { scope: "global", filename: "../secret.txt", contentBase64: "aGVsbG8=" },
    { scope: "global", filename: "dir/notes.md", contentBase64: "aGVsbG8=" },
    { scope: "global", filename: "notes\n.md", contentBase64: "aGVsbG8=" },
    { scope: "global", filename: "", contentBase64: "aGVsbG8=" },
    { scope: "global", filename: "notes.md", contentBase64: "abc" },
    { scope: "global", filename: "notes.md", contentBase64: "%%%%" },
    { scope: "global", filename: "notes.md", contentBase64: 123 },
    { scope: "global", filename: "notes.md", contentBase64: "aGVsbG8=", sensitivity: "secret" },
    { scope: "global", filename: "notes.md", contentBase64: "aGVsbG8=", explicitSensitive: "yes" },
    { scope: "global", filename: "notes.md", contentBase64: "aGVsbG8=", displayName: "x".repeat(301) },
  ]) {
    assert.throws(() => parseKnowledgeFileImportBody(bad), (error: unknown) =>
      error instanceof KnowledgeError && error.code === "KNOWLEDGE_INVALID_INPUT");
  }
  assert.throws(
    () => parseKnowledgeFileImportBody({
      scope: "global",
      filename: "huge.txt",
      contentBase64: "A".repeat(MAX_KNOWLEDGE_FILE_BASE64_CHARS + 4),
    }),
    (error: unknown) => error instanceof KnowledgeError && error.code === "KNOWLEDGE_FILE_TOO_LARGE",
  );
  assert.throws(() => decodeKnowledgeFileBase64("abc"), (error: unknown) =>
    error instanceof KnowledgeError && error.code === "KNOWLEDGE_INVALID_INPUT");
});

test("KB-IMPORT-02: текстовые форматы UTF-8 читаются, а бинарные/неподдерживаемые отвергаются", async () => {
  assert.equal(detectKnowledgeFileFormat("README.MD"), "text");
  assert.equal(detectKnowledgeFileFormat("data.csv"), "text");
  assert.equal(detectKnowledgeFileFormat("script.py"), "text");
  assert.equal(detectKnowledgeFileFormat("report.pdf"), "pdf");
  assert.equal(detectKnowledgeFileFormat("contract.docx"), "docx");
  assert.equal(detectKnowledgeFileFormat("sheet.xlsx"), "xlsx");
  for (const filename of ["notes.env", "program.exe", "legacy.doc", "legacy.xls", "archive.zip", "file"]) {
    assert.throws(() => detectKnowledgeFileFormat(filename), (error: unknown) =>
      error instanceof KnowledgeError && error.code === "KNOWLEDGE_UNSUPPORTED_FORMAT");
  }

  const md = await extractKnowledgeFile({
    filename: "notes.md",
    bytes: Buffer.from("\uFEFF# Регламент\n\nЛокальный поиск без облака.", "utf8"),
  });
  assert.equal(md.format, "text");
  assert.equal(md.parserVersion, "text-v1");
  assert.equal(md.text.includes("Регламент"), true);
  assert.equal(md.text.includes("Локальный поиск"), true);

  const py = await extractKnowledgeFile({ filename: "app.py", bytes: Buffer.from("print('ok')\n", "utf8") });
  assert.equal(py.format, "text");
  assert.match(py.text, /print/);

  await assertCode("KNOWLEDGE_PARSE_FAILED", () =>
    extractKnowledgeFile({ filename: "broken.txt", bytes: Uint8Array.from([0xff, 0xfe, 0xfd]) }));
  await assertCode("KNOWLEDGE_PARSE_FAILED", () =>
    extractKnowledgeFile({ filename: "binary.txt", bytes: Uint8Array.from([0x41, 0x00, 0x42]) }));
  await assertCode("KNOWLEDGE_EMPTY", () =>
    extractKnowledgeFile({ filename: "empty.md", bytes: Buffer.from("   \n\t", "utf8") }));
  await assertCode("KNOWLEDGE_EMPTY", () =>
    extractKnowledgeFile({ filename: "zero.txt", bytes: new Uint8Array() }));
  await assertCode("KNOWLEDGE_FILE_TOO_LARGE", () =>
    extractKnowledgeFile({ filename: "big.txt", bytes: new Uint8Array(MAX_KNOWLEDGE_FILE_BYTES + 1).fill(0x41) }));
});

test("KB-IMPORT-03: DOCX/XLSX/PDF извлекаются локально, повреждённые файлы не роняют сервер", async () => {
  const docxBytes = await makeDocxFixture(["Регламент DOCX", "Вторая строка про локальный поиск"]);
  const docx = await extractKnowledgeFile({ filename: "reglament.docx", bytes: docxBytes });
  assert.equal(docx.format, "docx");
  assert.equal(docx.parserVersion, "docx-v1");
  assert.equal(docx.text.includes("Регламент DOCX"), true);
  assert.equal(docx.text.includes("Вторая строка про локальный поиск"), true);

  const xlsxBytes = await makeXlsxFixture("Данные", [["Товар", "Количество"], ["Молоко", 42], [null, 7]]);
  const xlsx = await extractKnowledgeFile({ filename: "sklad.xlsx", bytes: xlsxBytes });
  assert.equal(xlsx.format, "xlsx");
  assert.equal(xlsx.parserVersion, "xlsx-v1");
  assert.equal(xlsx.text.includes("Лист: Данные"), true);
  assert.equal(xlsx.text.includes("Товар"), true);
  assert.equal(xlsx.text.includes("Молоко"), true);
  assert.match(xlsx.text, /Молоко\t42/);

  const pdfBytes = makeTextPdfFixture("Local PDF knowledge about launch checklist");
  const pdf = await extractKnowledgeFile({ filename: "checklist.pdf", bytes: pdfBytes });
  assert.equal(pdf.format, "pdf");
  assert.equal(pdf.parserVersion, "pdf-v1");
  assert.equal(pdf.text.includes("Local PDF knowledge about launch checklist"), true);

  for (const [filename, bytes] of [
    ["broken.docx", Buffer.from("not a zip")],
    ["broken.xlsx", Buffer.from("not a zip")],
    ["broken.pdf", Buffer.from("not a pdf")],
  ] as const) {
    await assertCode("KNOWLEDGE_PARSE_FAILED", () =>
      extractKnowledgeFile({ filename, bytes: new Uint8Array(bytes) }));
  }
});
