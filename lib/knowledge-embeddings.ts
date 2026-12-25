import {
  KNOWLEDGE_EMBEDDING_MAX_DIMS,
  KnowledgeError,
  chunkText,
  type IngestKnowledgeInput,
} from "./knowledge";
import { ollamaBaseUrl } from "./ollama";

export const KNOWLEDGE_EMBEDDING_BATCH_SIZE = 32;
export const KNOWLEDGE_EMBEDDING_MAX_CHUNKS = 2000;
export const KNOWLEDGE_EMBEDDING_DEFAULT_TIMEOUT_MS = 60_000;

export type KnowledgeEmbeddingOptions = {
  model: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

/**
 * Модель эмбеддингов задаётся только серверной переменной окружения.
 * Без неё импорт остаётся лексическим (FTS5), а гибридный поиск честно
 * отвечает ошибкой KNOWLEDGE_EMBEDDING_UNAVAILABLE вместо тихого понижения.
 */
export function getKnowledgeEmbeddingModel(): string | null {
  const raw = process.env.KNOWLEDGE_EMBEDDING_MODEL?.trim() ?? "";
  if (!raw) return null;
  if (raw.length > 200 || raw.includes("\0")) {
    throw new KnowledgeError(
      "KNOWLEDGE_EMBEDDING_UNAVAILABLE",
      "Некорректная конфигурация KNOWLEDGE_EMBEDDING_MODEL",
    );
  }
  return raw;
}

function invalidEmbeddingResponse(): never {
  throw new KnowledgeError(
    "KNOWLEDGE_EMBEDDING_FAILED",
    "Локальный сервис эмбеддингов вернул некорректный ответ",
  );
}

/**
 * Пакетно запрашивает эмбеддинги у локального Ollama `/api/embed`.
 * Текст документов и запросов не попадает в сообщения об ошибках и аудит.
 */
export async function embedKnowledgeTexts(
  texts: string[],
  options: KnowledgeEmbeddingOptions,
): Promise<number[][]> {
  const model = String(options.model ?? "").trim();
  if (!model || model.length > 200 || model.includes("\0")) {
    throw new KnowledgeError("KNOWLEDGE_EMBEDDING_FAILED", "Не задана корректная модель эмбеддингов");
  }
  if (!Array.isArray(texts) || texts.some((text) => typeof text !== "string")) {
    throw new KnowledgeError("KNOWLEDGE_EMBEDDING_FAILED", "Некорректный список текстов для эмбеддингов");
  }
  if (texts.length === 0) return [];
  if (texts.length > KNOWLEDGE_EMBEDDING_MAX_CHUNKS) {
    throw new KnowledgeError(
      "KNOWLEDGE_EMBEDDING_FAILED",
      `Слишком много фрагментов для эмбеддингов (максимум ${KNOWLEDGE_EMBEDDING_MAX_CHUNKS})`,
    );
  }
  const base = String(options.baseUrl ?? ollamaBaseUrl).replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? KNOWLEDGE_EMBEDDING_DEFAULT_TIMEOUT_MS;
  const result: number[][] = [];
  let dims = 0;

  for (let offset = 0; offset < texts.length; offset += KNOWLEDGE_EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(offset, offset + KNOWLEDGE_EMBEDDING_BATCH_SIZE);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let payload: unknown;
    try {
      const response = await fetchImpl(`${base}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: batch }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new KnowledgeError(
          "KNOWLEDGE_EMBEDDING_FAILED",
          `Локальный сервис эмбеддингов ответил HTTP ${response.status}`,
        );
      }
      payload = await response.json();
    } catch (error) {
      if (error instanceof KnowledgeError) throw error;
      throw new KnowledgeError(
        "KNOWLEDGE_EMBEDDING_FAILED",
        "Локальный сервис эмбеддингов недоступен или превысил таймаут",
      );
    } finally {
      clearTimeout(timer);
    }
    if (!payload || typeof payload !== "object" || !Array.isArray((payload as { embeddings?: unknown }).embeddings)) {
      invalidEmbeddingResponse();
    }
    const embeddings = (payload as { embeddings: unknown[] }).embeddings;
    if (embeddings.length !== batch.length) invalidEmbeddingResponse();
    for (const candidate of embeddings) {
      if (
        !Array.isArray(candidate) ||
        candidate.length < 1 ||
        candidate.length > KNOWLEDGE_EMBEDDING_MAX_DIMS ||
        !candidate.every((value) => typeof value === "number" && Number.isFinite(value))
      ) {
        invalidEmbeddingResponse();
      }
      if (dims === 0) dims = candidate.length;
      if (candidate.length !== dims) invalidEmbeddingResponse();
      result.push(candidate.slice() as number[]);
    }
  }
  return result;
}

/**
 * Готовит серверные поля эмбеддингов для ingest. Чанкование выполняется тем же
 * chunkText, что и внутри ingest, поэтому векторы соответствуют фрагментам 1:1.
 */
export async function prepareKnowledgeEmbeddingFields(
  input: IngestKnowledgeInput,
): Promise<{ embeddingModel?: string; embeddingVectors?: number[][] }> {
  const model = getKnowledgeEmbeddingModel();
  if (!model) return {};
  const text = String(input.text ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return {};
  const chunks = chunkText(text, { maxChars: input.maxChars, overlapChars: input.overlapChars });
  if (chunks.length === 0) return {};
  if (chunks.length > KNOWLEDGE_EMBEDDING_MAX_CHUNKS) {
    throw new KnowledgeError(
      "KNOWLEDGE_EMBEDDING_FAILED",
      `Слишком много фрагментов для эмбеддингов (максимум ${KNOWLEDGE_EMBEDDING_MAX_CHUNKS})`,
    );
  }
  const embeddingVectors = await embedKnowledgeTexts(
    chunks.map((chunk) => chunk.content),
    { model },
  );
  return { embeddingModel: model, embeddingVectors };
}
