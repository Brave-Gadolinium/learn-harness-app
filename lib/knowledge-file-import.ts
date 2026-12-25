import mammoth from "mammoth";
import readXlsxFile from "read-excel-file/node";
import { KnowledgeError, type KnowledgeScope, type KnowledgeSensitivity } from "./knowledge";
import { hasOnlyKeys, isPlainObject } from "./http-body";

export const MAX_KNOWLEDGE_FILE_BYTES = 1_500_000;
export const MAX_KNOWLEDGE_FILE_BODY_BYTES = 2_200_000;
export const MAX_KNOWLEDGE_FILE_BASE64_CHARS = Math.ceil(MAX_KNOWLEDGE_FILE_BYTES / 3) * 4;
export const MAX_KNOWLEDGE_FILE_NAME_CHARS = 255;

export type KnowledgeFileFormat = "text" | "pdf" | "docx" | "xlsx";

export type KnowledgeFileImportBody = {
  scope: KnowledgeScope;
  projectId?: string | null;
  displayName?: string;
  sensitivity?: KnowledgeSensitivity;
  explicitSensitive?: boolean;
  filename: string;
  contentBase64: string;
};

export type ExtractedKnowledgeFile = {
  format: KnowledgeFileFormat;
  parserVersion: string;
  text: string;
};

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "log",
  "py", "ts", "tsx", "js", "jsx", "mjs", "cjs", "sql", "css", "html", "htm",
  "xml", "yaml", "yml", "toml", "ini", "cfg", "conf", "sh", "ps1", "bat", "cmd",
  "go", "rs", "java", "c", "h", "cpp", "hpp", "cs", "php", "rb", "swift", "kt",
  "scala", "gradle", "properties",
]);

const BINARY_FORMAT_BY_EXTENSION: Record<string, KnowledgeFileFormat> = {
  pdf: "pdf",
  docx: "docx",
  xlsx: "xlsx",
};

const PARSER_VERSION: Record<KnowledgeFileFormat, string> = {
  text: "text-v1",
  pdf: "pdf-v1",
  docx: "docx-v1",
  xlsx: "xlsx-v1",
};

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const FILE_IMPORT_KEYS = [
  "scope",
  "projectId",
  "displayName",
  "sensitivity",
  "explicitSensitive",
  "filename",
  "contentBase64",
];

function invalid(message: string): never {
  throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", message);
}

export function extensionOfKnowledgeFilename(filename: string): string {
  const clean = filename.trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  return dot > 0 ? clean.slice(dot + 1) : "";
}

/**
 * Проверяет только расширение и формат извлечения; содержимое разбирается
 * после строгого ограничения размера байтов.
 */
export function detectKnowledgeFileFormat(filename: string): KnowledgeFileFormat {
  const extension = extensionOfKnowledgeFilename(filename);
  if (TEXT_EXTENSIONS.has(extension)) return "text";
  const binary = BINARY_FORMAT_BY_EXTENSION[extension];
  if (binary) return binary;
  throw new KnowledgeError(
    "KNOWLEDGE_UNSUPPORTED_FORMAT",
    "Поддерживаются TXT, MD, CSV/TSV, JSON, исходный код, DOCX, XLSX и текстовые PDF.",
  );
}

export function parseKnowledgeFileImportBody(value: unknown): KnowledgeFileImportBody {
  if (!isPlainObject(value) || !hasOnlyKeys(value, FILE_IMPORT_KEYS)) {
    invalid("Некорректное тело импорта файла знаний.");
  }
  const v = value;
  if (typeof v.scope !== "string") invalid("scope должен быть строкой.");
  if (typeof v.filename !== "string") invalid("filename должен быть строкой.");
  if (typeof v.contentBase64 !== "string") invalid("contentBase64 должен быть строкой.");
  if (v.filename.length < 1 || v.filename.length > MAX_KNOWLEDGE_FILE_NAME_CHARS) {
    invalid("Имя файла должно содержать от 1 до 255 символов.");
  }
  if (/[\\/\u0000-\u001f\u007f]/.test(v.filename) || v.filename.trim() !== v.filename) {
    invalid("Имя файла должно быть именем без каталогов и управляющих символов.");
  }
  if (v.contentBase64.length < 1 || v.contentBase64.length > MAX_KNOWLEDGE_FILE_BASE64_CHARS) {
    throw new KnowledgeError("KNOWLEDGE_FILE_TOO_LARGE", "Файл превышает допустимый размер.");
  }
  if (v.contentBase64.length % 4 !== 0 || !BASE64_PATTERN.test(v.contentBase64)) {
    invalid("contentBase64 должен быть корректной строкой base64.");
  }
  if (v.projectId !== undefined && v.projectId !== null && typeof v.projectId !== "string") {
    invalid("projectId должен быть строкой.");
  }
  if (v.displayName !== undefined && typeof v.displayName !== "string") {
    invalid("displayName должен быть строкой.");
  }
  if (typeof v.displayName === "string" && v.displayName.trim().length > 300) {
    invalid("Название документа должно быть не длиннее 300 символов.");
  }
  if (v.sensitivity !== undefined && v.sensitivity !== "normal" && v.sensitivity !== "sensitive") {
    invalid("sensitivity должен быть normal или sensitive.");
  }
  if (v.explicitSensitive !== undefined && typeof v.explicitSensitive !== "boolean") {
    invalid("explicitSensitive должен быть булевым значением.");
  }
  return {
    scope: v.scope as KnowledgeScope,
    projectId: v.projectId as string | null | undefined,
    displayName: v.displayName as string | undefined,
    sensitivity: v.sensitivity as KnowledgeSensitivity | undefined,
    explicitSensitive: v.explicitSensitive as boolean | undefined,
    filename: v.filename,
    contentBase64: v.contentBase64,
  };
}

export function decodeKnowledgeFileBase64(value: string): Uint8Array {
  if (value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
    invalid("contentBase64 должен быть корректной строкой base64.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < 1) throw new KnowledgeError("KNOWLEDGE_EMPTY", "Файл пуст.");
  if (bytes.length > MAX_KNOWLEDGE_FILE_BYTES) {
    throw new KnowledgeError("KNOWLEDGE_FILE_TOO_LARGE", "Файл превышает допустимый размер.");
  }
  return bytes;
}

function hasZipSignature(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06)
  );
}

function decodeTextFile(bytes: Uint8Array): string {
  if (bytes.includes(0)) {
    throw new KnowledgeError("KNOWLEDGE_PARSE_FAILED", "Текстовый файл содержит двоичные данные.");
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.replace(/^\uFEFF/, "");
  } catch {
    throw new KnowledgeError("KNOWLEDGE_PARSE_FAILED", "Текстовый файл не является корректным UTF-8.");
  }
}

function ensureExtractedText(text: string): string {
  if (!text.trim()) throw new KnowledgeError("KNOWLEDGE_EMPTY", "В файле не найден текст.");
  if (text.length > 1_500_000) {
    throw new KnowledgeError("KNOWLEDGE_FILE_TOO_LARGE", "Извлечённый текст превышает допустимый размер.");
  }
  return text;
}

function xlsxCellToText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return String(value);
}

async function extractPdf(bytes: Uint8Array): Promise<string> {
  if (bytes.length < 5 || Buffer.from(bytes.subarray(0, 5)).toString("latin1") !== "%PDF-") {
    throw new KnowledgeError("KNOWLEDGE_PARSE_FAILED", "Файл не является корректным PDF.");
  }
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: Buffer.from(bytes) });
  try {
    const result = await parser.getText();
    return ensureExtractedText(result.text);
  } finally {
    await parser.destroy();
  }
}

async function extractDocx(bytes: Uint8Array): Promise<string> {
  if (!hasZipSignature(bytes)) {
    throw new KnowledgeError("KNOWLEDGE_PARSE_FAILED", "Файл не является корректным DOCX.");
  }
  const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes) });
  return ensureExtractedText(result.value);
}

async function extractXlsx(bytes: Uint8Array): Promise<string> {
  if (!hasZipSignature(bytes)) {
    throw new KnowledgeError("KNOWLEDGE_PARSE_FAILED", "Файл не является корректным XLSX.");
  }
  const sheets = await readXlsxFile(Buffer.from(bytes));
  const lines: string[] = [];
  let chars = 0;
  for (const sheet of sheets) {
    const heading = `# Лист: ${String(sheet.sheet)}`;
    lines.push(heading);
    chars += heading.length + 1;
    for (const row of sheet.data) {
      const line = row.map(xlsxCellToText).join("\t").replace(/\t+$/, "");
      chars += line.length + 1;
      if (chars > 1_500_000) {
        throw new KnowledgeError("KNOWLEDGE_FILE_TOO_LARGE", "Извлечённый текст превышает допустимый размер.");
      }
      lines.push(line);
    }
  }
  return ensureExtractedText(lines.join("\n"));
}

/**
 * Локальное извлечение текста из загруженного файла. Никакие макросы,
 * ссылки и вложенные объекты не исполняются; поддерживаются только
 * перечисленные расширения и ограниченный размер байтов/текста.
 */
export async function extractKnowledgeFile(input: {
  filename: string;
  bytes: Uint8Array;
}): Promise<ExtractedKnowledgeFile> {
  if (input.bytes.length < 1) throw new KnowledgeError("KNOWLEDGE_EMPTY", "Файл пуст.");
  if (input.bytes.length > MAX_KNOWLEDGE_FILE_BYTES) {
    throw new KnowledgeError("KNOWLEDGE_FILE_TOO_LARGE", "Файл превышает допустимый размер.");
  }
  const format = detectKnowledgeFileFormat(input.filename);
  try {
    let text: string;
    if (format === "text") text = ensureExtractedText(decodeTextFile(input.bytes));
    else if (format === "pdf") text = await extractPdf(input.bytes);
    else if (format === "docx") text = await extractDocx(input.bytes);
    else text = await extractXlsx(input.bytes);
    return { format, parserVersion: PARSER_VERSION[format], text };
  } catch (error) {
    if (error instanceof KnowledgeError) throw error;
    throw new KnowledgeError("KNOWLEDGE_PARSE_FAILED", "Не удалось извлечь текст из файла.");
  }
}
