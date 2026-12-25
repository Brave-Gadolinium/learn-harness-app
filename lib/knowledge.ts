import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "./app-db";
import { writeAudit } from "./auth";

export type KnowledgeScope = "global" | "project";
export type KnowledgeSensitivity = "normal" | "sensitive";
export type KnowledgeSourceStatus = "ready" | "stale" | "deleted";
export type KnowledgeVersionStatus = "building" | "ready" | "failed" | "superseded";

export type KnowledgeErrorCode =
  | "KNOWLEDGE_INVALID_INPUT"
  | "KNOWLEDGE_EMPTY"
  | "KNOWLEDGE_SENSITIVE_REQUIRES_EXPLICIT"
  | "KNOWLEDGE_NOT_FOUND"
  | "KNOWLEDGE_VERSION_CONFLICT"
  | "KNOWLEDGE_PATH_CONFLICT"
  | "KNOWLEDGE_QUERY_INVALID"
  | "KNOWLEDGE_UNSUPPORTED_FORMAT"
  | "KNOWLEDGE_FILE_TOO_LARGE"
  | "KNOWLEDGE_PARSE_FAILED"
  | "KNOWLEDGE_EMBEDDING_UNAVAILABLE"
  | "KNOWLEDGE_EMBEDDING_FAILED";

export class KnowledgeError extends Error {
  readonly code: KnowledgeErrorCode;

  constructor(code: KnowledgeErrorCode, message: string) {
    super(message);
    this.name = "KnowledgeError";
    this.code = code;
  }
}

export type KnowledgeLocator = {
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
};

export type TextChunk = {
  index: number;
  content: string;
  contentHash: string;
  locator: KnowledgeLocator;
};

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function lineAt(newlines: number[], offset: number): number {
  let low = 0;
  let high = newlines.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (newlines[mid]! < offset) low = mid + 1;
    else high = mid;
  }
  return low + 1;
}

export type ChunkTextOptions = {
  maxChars?: number;
  overlapChars?: number;
};

/**
 * Детерминированное разбиение текста по естественным границам (абзац, строка,
 * предложение) с ограничением размера и перекрытием. Каждый locator ссылается
 * на точный диапазон исходного текста после нормализации переводов строк.
 */
export function chunkText(rawText: string, options: ChunkTextOptions = {}): TextChunk[] {
  const text = normalizeText(String(rawText ?? ""));
  if (!text.trim()) throw new KnowledgeError("KNOWLEDGE_EMPTY", "Текст пуст");
  const maxChars = options.maxChars ?? 1600;
  const overlapChars = options.overlapChars ?? 160;
  if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 8000) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "maxChars должен быть целым 200..8000");
  }
  if (!Number.isInteger(overlapChars) || overlapChars < 0 || overlapChars * 2 >= maxChars) {
    throw new KnowledgeError(
      "KNOWLEDGE_INVALID_INPUT",
      "overlapChars должен быть целым 0..(maxChars/2 - 1)",
    );
  }

  const newlines: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) newlines.push(i);
  }

  const chunks: TextChunk[] = [];
  let start = 0;
  while (start < text.length) {
    while (start < text.length && /\s/.test(text[start]!)) start += 1;
    if (start >= text.length) break;
    let end = Math.min(start + maxChars, text.length);
    if (end < text.length) {
      const tailStart = Math.max(start + Math.floor(maxChars * 0.6), start + 1);
      const tail = text.slice(tailStart, end);
      let cut = end;
      for (const separator of ["\n\n", "\n", ". ", "! ", "? ", "; ", "。", ".", "!", "?"]) {
        const index = tail.lastIndexOf(separator);
        if (index >= 0) {
          cut = tailStart + index + separator.length;
          break;
        }
      }
      end = cut;
    }
    const slice = text.slice(start, end);
    const leading = slice.length - slice.trimStart().length;
    const content = slice.trim();
    if (content) {
      const contentStart = start + leading;
      const contentEnd = contentStart + content.length;
      chunks.push({
        index: chunks.length,
        content,
        contentHash: sha256(content),
        locator: {
          startOffset: contentStart,
          endOffset: contentEnd,
          startLine: lineAt(newlines, contentStart),
          endLine: lineAt(newlines, Math.max(contentStart, contentEnd - 1)),
        },
      });
    }
    if (end >= text.length) break;
    let nextStart = end;
    if (overlapChars > 0) {
      let aligned = Math.max(start + 1, end - overlapChars);
      while (aligned < end && !/\s/.test(text[aligned]!)) aligned += 1;
      while (aligned < end && /\s/.test(text[aligned]!)) aligned += 1;
      nextStart = aligned < end ? aligned : end;
    }
    if (nextStart <= start) nextStart = start + 1;
    start = nextStart;
  }
  if (chunks.length === 0) throw new KnowledgeError("KNOWLEDGE_EMPTY", "Текст пуст");
  return chunks;
}

export type IngestKnowledgeInput = {
  sourceId?: string;
  scope: KnowledgeScope;
  projectId?: string | null;
  displayName: string;
  localPath: string;
  sensitivity?: KnowledgeSensitivity;
  explicitSensitive?: boolean;
  text: string;
  expectedVersion?: number;
  parserVersion?: string;
  now?: number;
  maxChars?: number;
  overlapChars?: number;
  embeddingModel?: string;
  embeddingVectors?: number[][];
};

export type IngestKnowledgeResult = {
  sourceId: string;
  version: number;
  previousVersion: number | null;
  chunkCount: number;
  unchanged: boolean;
};

export const KNOWLEDGE_EMBEDDING_MAX_DIMS = 4096;

type ValidatedKnowledgeEmbeddings = {
  model: string;
  dims: number;
  vectors: number[][];
};

/**
 * Строгая проверка серверных эмбеддингов до открытия транзакции импорта.
 * Клиент не может передать произвольные векторы через HTTP: поля заполняет
 * только сервер после ответа локального Ollama.
 */
function validateKnowledgeEmbeddings(
  modelRaw: string | undefined,
  vectorsRaw: number[][] | undefined,
): ValidatedKnowledgeEmbeddings | null {
  if (modelRaw === undefined && vectorsRaw === undefined) return null;
  if (modelRaw === undefined || vectorsRaw === undefined) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "embeddingModel и embeddingVectors передаются только вместе");
  }
  const model = String(modelRaw).trim();
  if (!model || model.length > 200 || model.includes("\0")) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "embeddingModel должен быть 1..200 символов");
  }
  if (!Array.isArray(vectorsRaw)) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "embeddingVectors должен быть массивом");
  }
  let dims = 0;
  const vectors: number[][] = [];
  for (const candidate of vectorsRaw) {
    if (!Array.isArray(candidate) || candidate.length < 1 || candidate.length > KNOWLEDGE_EMBEDDING_MAX_DIMS) {
      throw new KnowledgeError(
        "KNOWLEDGE_INVALID_INPUT",
        `Вектор эмбеддинга должен иметь размер 1..${KNOWLEDGE_EMBEDDING_MAX_DIMS}`,
      );
    }
    if (!candidate.every((value) => typeof value === "number" && Number.isFinite(value))) {
      throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "Вектор эмбеддинга содержит нечисловое значение");
    }
    if (dims === 0) dims = candidate.length;
    if (candidate.length !== dims) {
      throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "Все векторы эмбеддинга должны иметь одинаковую размерность");
    }
    vectors.push(candidate.slice());
  }
  return { model, dims, vectors };
}

type SourceRow = {
  id: string;
  scope: KnowledgeScope;
  project_id: string | null;
  display_name: string;
  local_path: string;
  sensitivity: KnowledgeSensitivity;
  status: KnowledgeSourceStatus;
  active_version: number;
  created_at: number;
  updated_at: number;
};

type VersionRow = {
  source_id: string;
  version: number;
  content_hash: string;
  parser_version: string;
  status: KnowledgeVersionStatus;
  chunk_count: number;
};

function assertScope(scope: string, projectId: string | null | undefined): string | null {
  if (scope !== "global" && scope !== "project") {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "scope должен быть global или project");
  }
  const normalized = typeof projectId === "string" ? projectId.trim() : "";
  if (scope === "global") {
    if (normalized) {
      throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "global scope не принимает projectId");
    }
    return null;
  }
  if (!normalized || normalized.length > 200) {
    throw new KnowledgeError(
      "KNOWLEDGE_INVALID_INPUT",
      "project scope требует projectId длиной 1..200",
    );
  }
  return normalized;
}

function getSource(db: AppDatabase, id: string): SourceRow | undefined {
  return db.prepare("SELECT * FROM knowledge_sources WHERE id = ?").get(id) as
    | SourceRow
    | undefined;
}

export function getKnowledgeSource(
  db: AppDatabase,
  sourceId: string,
): {
  id: string;
  scope: KnowledgeScope;
  projectId: string | null;
  displayName: string;
  localPath: string;
  sensitivity: KnowledgeSensitivity;
  status: KnowledgeSourceStatus;
  activeVersion: number;
  updatedAt: number;
  chunkCount: number;
} | null {
  const row = db
    .prepare(
      `SELECT s.*, COALESCE(v.chunk_count, 0) AS chunk_count
       FROM knowledge_sources s
       LEFT JOIN knowledge_index_versions v
         ON v.source_id = s.id AND v.version = s.active_version
       WHERE s.id = ?`,
    )
    .get(sourceId) as (SourceRow & { chunk_count: number }) | undefined;
  if (!row) return null;
  return {
    id: row.id,
    scope: row.scope,
    projectId: row.project_id,
    displayName: row.display_name,
    localPath: row.local_path,
    sensitivity: row.sensitivity,
    status: row.status,
    activeVersion: row.active_version,
    updatedAt: row.updated_at,
    chunkCount: row.chunk_count,
  };
}

export type KnowledgeSourceSummary = NonNullable<ReturnType<typeof getKnowledgeSource>>;

export function listKnowledgeSources(
  db: AppDatabase,
  options: { scope?: KnowledgeScope; projectId?: string; includeDeleted?: boolean } = {},
): KnowledgeSourceSummary[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (options.scope) {
    where.push("s.scope = ?");
    params.push(options.scope);
    if (options.scope === "project" && options.projectId) {
      where.push("s.project_id = ?");
      params.push(options.projectId);
    }
  }
  if (!options.includeDeleted) where.push("s.status != 'deleted'");
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT s.*, COALESCE(v.chunk_count, 0) AS chunk_count
       FROM knowledge_sources s
       LEFT JOIN knowledge_index_versions v
         ON v.source_id = s.id AND v.version = s.active_version
       ${clause}
       ORDER BY s.updated_at DESC, s.id ASC`,
    )
    .all(...params) as Array<SourceRow & { chunk_count: number }>;
  return rows.map((row) => ({
    id: row.id,
    scope: row.scope,
    projectId: row.project_id,
    displayName: row.display_name,
    localPath: row.local_path,
    sensitivity: row.sensitivity,
    status: row.status,
    activeVersion: row.active_version,
    updatedAt: row.updated_at,
    chunkCount: row.chunk_count,
  }));
}

/**
 * Импортирует уже извлечённый вызывающим кодом текст в локальный FTS5-индекс.
 * Версия индекса собирается целиком в транзакции и только после готовности
 * становится active_version; прежняя версия сохраняется как superseded.
 */
export function ingestKnowledgeText(
  db: AppDatabase,
  input: IngestKnowledgeInput,
): IngestKnowledgeResult {
  const scope = input.scope;
  const projectId = assertScope(scope, input.projectId);
  const displayName = String(input.displayName ?? "").trim();
  if (!displayName || displayName.length > 300) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "displayName должен быть 1..300 символов");
  }
  const localPath = String(input.localPath ?? "").trim();
  if (!localPath || localPath.length > 2048 || localPath.includes("\0")) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "localPath должен быть 1..2048 без NUL");
  }
  const sensitivity: KnowledgeSensitivity = input.sensitivity ?? "normal";
  if (sensitivity !== "normal" && sensitivity !== "sensitive") {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "sensitivity должен быть normal или sensitive");
  }
  if (sensitivity === "sensitive" && input.explicitSensitive !== true) {
    throw new KnowledgeError(
      "KNOWLEDGE_SENSITIVE_REQUIRES_EXPLICIT",
      "Чувствительный документ индексируется только при явном согласии",
    );
  }
  const parserVersion = (input.parserVersion ?? "text-v1").trim();
  if (!parserVersion || parserVersion.length > 100) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "parserVersion должен быть 1..100 символов");
  }
  const text = normalizeText(String(input.text ?? ""));
  if (!text.trim()) throw new KnowledgeError("KNOWLEDGE_EMPTY", "Текст пуст");
  const contentHash = sha256(text);
  const now = input.now ?? Date.now();
  if (!Number.isFinite(now)) throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "now должен быть числом");
  if (input.expectedVersion !== undefined && (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0)) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "expectedVersion должен быть целым >= 0");
  }
  const sourceIdInput = input.sourceId?.trim();
  if (
    sourceIdInput !== undefined &&
    (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(sourceIdInput))
  ) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "sourceId имеет недопустимый формат");
  }
  const embeddings = validateKnowledgeEmbeddings(input.embeddingModel, input.embeddingVectors);

  const apply = db.transaction((): IngestKnowledgeResult => {
    const byPath = db
      .prepare(
        `SELECT * FROM knowledge_sources
         WHERE scope = ? AND COALESCE(project_id, '') = ? AND local_path = ?`,
      )
      .get(scope, projectId ?? "", localPath) as SourceRow | undefined;
    let source = sourceIdInput ? getSource(db, sourceIdInput) : byPath;
    if (sourceIdInput && byPath && byPath.id !== sourceIdInput) {
      throw new KnowledgeError("KNOWLEDGE_PATH_CONFLICT", "Путь уже занят другим источником");
    }
    if (source && sourceIdInput && (source.scope !== scope || source.project_id !== projectId)) {
      throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "Нельзя менять scope/project существующего источника");
    }
    if (!source && sourceIdInput) {
      if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
        throw new KnowledgeError("KNOWLEDGE_VERSION_CONFLICT", "Ожидаемая версия не совпадает: источник не найден");
      }
      const sourceId = sourceIdInput;
      db.prepare(
        `INSERT INTO knowledge_sources
          (id, scope, project_id, display_name, local_path, sensitivity, status, active_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'stale', 0, ?, ?)`,
      ).run(sourceId, scope, projectId, displayName, localPath, sensitivity, now, now);
      source = getSource(db, sourceId);
    }
    if (!source) {
      if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
        throw new KnowledgeError("KNOWLEDGE_VERSION_CONFLICT", "Ожидаемая версия не совпадает: источник не найден");
      }
      const sourceId = `kn_${randomUUID().replace(/-/g, "")}`;
      db.prepare(
        `INSERT INTO knowledge_sources
          (id, scope, project_id, display_name, local_path, sensitivity, status, active_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'stale', 0, ?, ?)`,
      ).run(sourceId, scope, projectId, displayName, localPath, sensitivity, now, now);
      source = getSource(db, sourceId);
    }
    if (!source) throw new KnowledgeError("KNOWLEDGE_NOT_FOUND", "Источник не создан");
    if (source.active_version > 0) {
      if (input.expectedVersion === undefined) {
        throw new KnowledgeError(
          "KNOWLEDGE_VERSION_CONFLICT",
          "Для обновления существующего источника требуется expectedVersion",
        );
      }
      if (input.expectedVersion !== source.active_version) {
        throw new KnowledgeError(
          "KNOWLEDGE_VERSION_CONFLICT",
          `Ожидалась версия ${input.expectedVersion}, активна ${source.active_version}`,
        );
      }
    } else if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
      throw new KnowledgeError("KNOWLEDGE_VERSION_CONFLICT", "Источник ещё не имеет активной версии");
    }

    const activeVersion = source.active_version;
    const current =
      activeVersion > 0
        ? (db
            .prepare("SELECT * FROM knowledge_index_versions WHERE source_id = ? AND version = ?")
            .get(source.id, activeVersion) as VersionRow | undefined)
        : undefined;
    if (
      current &&
      current.status === "ready" &&
      source.status === "ready" &&
      current.content_hash === contentHash &&
      current.parser_version === parserVersion &&
      source.sensitivity === sensitivity &&
      source.display_name === displayName
    ) {
      let embeddingsCurrent = true;
      if (embeddings) {
        const embeddedCount = (
          db
            .prepare(
              `SELECT COUNT(*) AS c
               FROM knowledge_chunk_embeddings e
               JOIN knowledge_chunks c ON c.id = e.chunk_id
               WHERE c.source_id = ? AND c.version = ? AND e.model = ? AND e.dims = ?`,
            )
            .get(source.id, activeVersion, embeddings.model, embeddings.dims) as { c: number }
        ).c;
        embeddingsCurrent =
          embeddings.vectors.length === current.chunk_count && embeddedCount === current.chunk_count;
      }
      if (embeddingsCurrent) {
        return {
          sourceId: source.id,
          version: activeVersion,
          previousVersion: activeVersion,
          chunkCount: current.chunk_count,
          unchanged: true,
        };
      }
    }

    const chunks = chunkText(text, {
      maxChars: input.maxChars,
      overlapChars: input.overlapChars,
    });
    if (embeddings && embeddings.vectors.length !== chunks.length) {
      throw new KnowledgeError(
        "KNOWLEDGE_INVALID_INPUT",
        `Число векторов эмбеддинга (${embeddings.vectors.length}) не совпадает с числом фрагментов (${chunks.length})`,
      );
    }
    const maxVersion = (
      db
        .prepare("SELECT COALESCE(MAX(version), 0) AS v FROM knowledge_index_versions WHERE source_id = ?")
        .get(source.id) as { v: number }
    ).v;
    const newVersion = maxVersion + 1;
    db.prepare(
      `INSERT INTO knowledge_index_versions
        (source_id, version, content_hash, parser_version, status, chunk_count, created_at)
       VALUES (?, ?, ?, ?, 'building', 0, ?)`,
    ).run(source.id, newVersion, contentHash, parserVersion, now);
    const insertChunk = db.prepare(
      `INSERT INTO knowledge_chunks
        (id, source_id, version, chunk_index, locator_json, content, content_hash, sensitivity, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertEmbedding = db.prepare(
      `INSERT INTO knowledge_chunk_embeddings (chunk_id, model, dims, vector_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]!;
      const chunkId =
        "kc_" + sha256(`${source.id}:${newVersion}:${chunk.index}:${chunk.contentHash}`).slice(0, 40);
      insertChunk.run(
        chunkId,
        source.id,
        newVersion,
        chunk.index,
        JSON.stringify(chunk.locator),
        chunk.content,
        chunk.contentHash,
        sensitivity,
        now,
      );
      if (embeddings) {
        insertEmbedding.run(
          chunkId,
          embeddings.model,
          embeddings.dims,
          JSON.stringify(embeddings.vectors[index]),
          now,
        );
      }
    }
    db.prepare(
      `UPDATE knowledge_index_versions
       SET status = 'ready', chunk_count = ?, completed_at = ?
       WHERE source_id = ? AND version = ?`,
    ).run(chunks.length, now, source.id, newVersion);
    db.prepare(
      `UPDATE knowledge_index_versions
       SET status = 'superseded'
       WHERE source_id = ? AND version != ? AND status IN ('ready', 'building')`,
    ).run(source.id, newVersion);
    db.prepare(
      `UPDATE knowledge_sources
       SET active_version = ?, status = 'ready', display_name = ?, local_path = ?, sensitivity = ?, updated_at = ?
       WHERE id = ?`,
    ).run(newVersion, displayName, localPath, sensitivity, now, source.id);
    writeAudit(db, {
      at: now,
      actor: "system",
      action: "knowledge.ingest",
      target: source.id,
      result: "success",
      details: {
        sourceId: source.id,
        version: newVersion,
        chunkCount: chunks.length,
        contentHash,
        parserVersion,
        scope,
      },
    });
    return {
      sourceId: source.id,
      version: newVersion,
      previousVersion: activeVersion > 0 ? activeVersion : null,
      chunkCount: chunks.length,
      unchanged: false,
    };
  });
  return apply();
}

export function markKnowledgeSourceStale(
  db: AppDatabase,
  sourceId: string,
  now: number = Date.now(),
): boolean {
  const result = db
    .prepare("UPDATE knowledge_sources SET status = 'stale', updated_at = ? WHERE id = ? AND status = 'ready'")
    .run(now, sourceId);
  if (result.changes > 0) {
    writeAudit(db, {
      at: now,
      actor: "system",
      action: "knowledge.stale",
      target: sourceId,
      result: "success",
      details: { sourceId },
    });
  }
  return result.changes > 0;
}

/** Удаляет источник, все версии, chunks и записи FTS (через ON DELETE CASCADE и triggers). */
export function deleteKnowledgeSource(
  db: AppDatabase,
  sourceId: string,
  now: number = Date.now(),
): boolean {
  const apply = db.transaction(() => {
    const existing = getSource(db, sourceId);
    if (!existing) return false;
    const result = db.prepare("DELETE FROM knowledge_sources WHERE id = ?").run(sourceId);
    if (result.changes > 0) {
      writeAudit(db, {
        at: now,
        actor: "system",
        action: "knowledge.delete",
        target: sourceId,
        result: "success",
        details: { sourceId },
      });
    }
    return result.changes > 0;
  });
  return apply();
}

export type KnowledgeSearchOptions = {
  query: string;
  scope: KnowledgeScope;
  projectId?: string | null;
  limit?: number;
  allowSensitive?: boolean;
  embeddingModel?: string;
  queryEmbedding?: number[];
};

export const HYBRID_RRF_K = 60;
export const HYBRID_MIN_COSINE = 0.2;
export const HYBRID_LEXICAL_CANDIDATES = 50;
export const HYBRID_SEMANTIC_CANDIDATE_LIMIT = 1000;

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    dot += left * right;
    normA += left * left;
    normB += right * right;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / Math.sqrt(normA * normB);
}

export type KnowledgeSearchResult = {
  rank: number;
  score: number;
  chunkId: string;
  sourceId: string;
  sourceVersion: number;
  chunkIndex: number;
  content: string;
  contentHash: string;
  locator: KnowledgeLocator;
  sensitivity: KnowledgeSensitivity;
  stale: boolean;
  source: {
    displayName: string;
    localPath: string;
    scope: KnowledgeScope;
    projectId: string | null;
    status: KnowledgeSourceStatus;
    activeVersion: number;
  };
  citation: {
    sourceId: string;
    version: number;
    chunkId: string;
    locator: KnowledgeLocator;
    contentHash: string;
  };
};

export function buildKnowledgeFtsQuery(query: string): string {
  const tokens = Array.from(
    new Set(
      String(query ?? "")
        .normalize("NFKC")
        .toLowerCase()
        .match(/[\p{L}\p{N}_]+/gu) ?? [],
    ),
  )
    .filter((token) => token.length > 0)
    .slice(0, 12);
  if (tokens.length === 0) {
    throw new KnowledgeError("KNOWLEDGE_QUERY_INVALID", "Поисковый запрос не содержит слов");
  }
  return tokens.map((token) => `"${token}"`).join(" OR ");
}

type SearchRow = {
  chunk_id: string;
  source_id: string;
  version: number;
  chunk_index: number;
  locator_json: string;
  content: string;
  content_hash: string;
  sensitivity: KnowledgeSensitivity;
  display_name: string;
  local_path: string;
  scope: KnowledgeScope;
  project_id: string | null;
  source_status: KnowledgeSourceStatus;
  active_version: number;
  rank_score: number;
};

type SemanticRow = Omit<SearchRow, "rank_score"> & { vector_json: string };

function rowToSearchResult(row: SearchRow | SemanticRow, index: number, score?: number): KnowledgeSearchResult {
  const locator = JSON.parse(row.locator_json) as KnowledgeLocator;
  return {
    rank: index + 1,
    score: score ?? ("rank_score" in row ? row.rank_score : 0),
    chunkId: row.chunk_id,
    sourceId: row.source_id,
    sourceVersion: row.version,
    chunkIndex: row.chunk_index,
    content: row.content,
    contentHash: row.content_hash,
    locator,
    sensitivity: row.sensitivity,
    stale: row.source_status === "stale",
    source: {
      displayName: row.display_name,
      localPath: row.local_path,
      scope: row.scope,
      projectId: row.project_id,
      status: row.source_status,
      activeVersion: row.active_version,
    },
    citation: {
      sourceId: row.source_id,
      version: row.version,
      chunkId: row.chunk_id,
      locator,
      contentHash: row.content_hash,
    },
  };
}

export function searchKnowledge(
  db: AppDatabase,
  options: KnowledgeSearchOptions,
): KnowledgeSearchResult[] {
  const projectId = assertScope(options.scope, options.projectId);
  const limit = options.limit ?? 8;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "limit должен быть целым 1..50");
  }
  let embeddingModel: string | null = null;
  let queryEmbedding: number[] | null = null;
  if (options.embeddingModel !== undefined || options.queryEmbedding !== undefined) {
    if (options.embeddingModel === undefined || options.queryEmbedding === undefined) {
      throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "embeddingModel и queryEmbedding передаются только вместе");
    }
    const model = options.embeddingModel.trim();
    if (!model || model.length > 200 || model.includes("\0")) {
      throw new KnowledgeError("KNOWLEDGE_INVALID_INPUT", "embeddingModel должен быть 1..200 символов");
    }
    const vector = options.queryEmbedding;
    if (
      !Array.isArray(vector) ||
      vector.length < 1 ||
      vector.length > KNOWLEDGE_EMBEDDING_MAX_DIMS ||
      !vector.every((value) => typeof value === "number" && Number.isFinite(value))
    ) {
      throw new KnowledgeError(
        "KNOWLEDGE_INVALID_INPUT",
        `queryEmbedding должен быть вектором 1..${KNOWLEDGE_EMBEDDING_MAX_DIMS} из конечных чисел`,
      );
    }
    embeddingModel = model;
    queryEmbedding = vector;
  }
  const ftsQuery = buildKnowledgeFtsQuery(options.query);
  const allowSensitive = options.allowSensitive === true ? 1 : 0;
  const lexicalLimit = queryEmbedding ? HYBRID_LEXICAL_CANDIDATES : limit;
  const rows = db
    .prepare(
      `SELECT
         c.id AS chunk_id, c.source_id, c.version, c.chunk_index, c.locator_json,
         c.content, c.content_hash, c.sensitivity,
         s.display_name, s.local_path, s.scope, s.project_id,
         s.status AS source_status, s.active_version,
         bm25(knowledge_chunks_fts) AS rank_score
       FROM knowledge_chunks_fts
       JOIN knowledge_chunks c ON c.rowid = knowledge_chunks_fts.rowid
       JOIN knowledge_index_versions v ON v.source_id = c.source_id AND v.version = c.version
       JOIN knowledge_sources s ON s.id = c.source_id AND s.active_version = c.version
       WHERE knowledge_chunks_fts MATCH ?
         AND v.status = 'ready'
         AND s.status IN ('ready', 'stale')
         AND (s.scope = 'global' OR (s.scope = 'project' AND s.project_id = ?))
         AND (c.sensitivity = 'normal' OR ? = 1)
       ORDER BY rank_score ASC, c.chunk_index ASC, c.id ASC
       LIMIT ?`,
    )
    .all(ftsQuery, options.scope === "project" ? projectId : "", allowSensitive, lexicalLimit) as SearchRow[];
  if (!queryEmbedding || !embeddingModel) return rows.map((row, index) => rowToSearchResult(row, index));

  const lexicalRows = new Map<string, { row: SearchRow; rank: number }>();
  rows.forEach((row, index) => lexicalRows.set(row.chunk_id, { row, rank: index + 1 }));
  const semanticRows = db
    .prepare(
      `SELECT
         c.id AS chunk_id, c.source_id, c.version, c.chunk_index, c.locator_json,
         c.content, c.content_hash, c.sensitivity,
         s.display_name, s.local_path, s.scope, s.project_id,
         s.status AS source_status, s.active_version,
         e.vector_json
       FROM knowledge_chunk_embeddings e
       JOIN knowledge_chunks c ON c.id = e.chunk_id
       JOIN knowledge_index_versions v ON v.source_id = c.source_id AND v.version = c.version
       JOIN knowledge_sources s ON s.id = c.source_id AND s.active_version = c.version
       WHERE e.model = ? AND e.dims = ?
         AND v.status = 'ready'
         AND s.status IN ('ready', 'stale')
         AND (s.scope = 'global' OR (s.scope = 'project' AND s.project_id = ?))
         AND (c.sensitivity = 'normal' OR ? = 1)
       ORDER BY c.rowid DESC
       LIMIT ?`,
    )
    .all(
      embeddingModel,
      queryEmbedding.length,
      options.scope === "project" ? projectId : "",
      allowSensitive,
      HYBRID_SEMANTIC_CANDIDATE_LIMIT,
    ) as SemanticRow[];
  const semanticMatches: Array<{ row: SemanticRow; cosine: number }> = [];
  for (const row of semanticRows) {
    let vector: unknown;
    try {
      vector = JSON.parse(row.vector_json);
    } catch {
      continue;
    }
    if (
      !Array.isArray(vector) ||
      vector.length !== queryEmbedding.length ||
      !vector.every((value) => typeof value === "number" && Number.isFinite(value))
    ) {
      continue;
    }
    const cosine = cosineSimilarity(queryEmbedding, vector as number[]);
    if (cosine >= HYBRID_MIN_COSINE) semanticMatches.push({ row, cosine });
  }
  semanticMatches.sort(
    (left, right) =>
      right.cosine - left.cosine ||
      left.row.chunk_index - right.row.chunk_index ||
      left.row.chunk_id.localeCompare(right.row.chunk_id),
  );
  const semanticRank = new Map<string, number>();
  semanticMatches.forEach((match, index) => semanticRank.set(match.row.chunk_id, index + 1));

  const candidates = new Map<
    string,
    { row: SearchRow | SemanticRow; cosine: number | null; lexicalRank: number | null; semanticRank: number | null }
  >();
  for (const [chunkId, entry] of lexicalRows) {
    const semantic = semanticMatches.find((match) => match.row.chunk_id === chunkId);
    candidates.set(chunkId, {
      row: entry.row,
      cosine: semantic?.cosine ?? null,
      lexicalRank: entry.rank,
      semanticRank: semanticRank.get(chunkId) ?? null,
    });
  }
  for (const match of semanticMatches) {
    if (candidates.has(match.row.chunk_id)) continue;
    candidates.set(match.row.chunk_id, {
      row: match.row,
      cosine: match.cosine,
      lexicalRank: null,
      semanticRank: semanticRank.get(match.row.chunk_id) ?? null,
    });
  }
  const merged = Array.from(candidates.values()).map((candidate) => {
    const lexical = candidate.lexicalRank ? 1 / (HYBRID_RRF_K + candidate.lexicalRank) : 0;
    const semantic = candidate.semanticRank ? 1 / (HYBRID_RRF_K + candidate.semanticRank) : 0;
    return { ...candidate, score: lexical + semantic };
  });
  merged.sort(
    (left, right) =>
      right.score - left.score ||
      left.row.chunk_index - right.row.chunk_index ||
      left.row.chunk_id.localeCompare(right.row.chunk_id),
  );
  return merged.slice(0, limit).map((candidate, index) => rowToSearchResult(candidate.row, index, candidate.score));
}

export type KnowledgeCitation = {
  sourceId: string;
  version: number;
  chunkId: string;
  locator: KnowledgeLocator;
  contentHash: string;
};

export type CitationAccess = {
  scope: KnowledgeScope;
  projectId?: string | null;
  allowSensitive?: boolean;
  requireCurrent?: boolean;
};

export function validateKnowledgeCitation(
  db: AppDatabase,
  citation: Pick<KnowledgeCitation, "sourceId" | "version" | "chunkId">,
  access: CitationAccess,
):
  | { valid: true; chunk: KnowledgeSearchResult; reason?: undefined }
  | { valid: false; chunk?: undefined; reason: string } {
  const projectId = assertScope(access.scope, access.projectId);
  const row = db
    .prepare(
      `SELECT
         c.id AS chunk_id, c.source_id, c.version, c.chunk_index, c.locator_json,
         c.content, c.content_hash, c.sensitivity,
         s.display_name, s.local_path, s.scope, s.project_id,
         s.status AS source_status, s.active_version,
         0 AS rank_score
       FROM knowledge_chunks c
       JOIN knowledge_index_versions v ON v.source_id = c.source_id AND v.version = c.version
       JOIN knowledge_sources s ON s.id = c.source_id
       WHERE c.id = ? AND c.source_id = ? AND c.version = ?`,
    )
    .get(citation.chunkId, citation.sourceId, citation.version) as SearchRow | undefined;
  if (!row) return { valid: false, reason: "not_found" };
  if (row.source_status === "deleted") return { valid: false, reason: "source_deleted" };
  if (row.scope === "global") {
    if (access.scope !== "global" && access.scope !== "project") {
      return { valid: false, reason: "scope_denied" };
    }
  } else if (access.scope !== "project" || row.project_id !== projectId) {
    return { valid: false, reason: "scope_denied" };
  }
  if (row.sensitivity === "sensitive" && access.allowSensitive !== true) {
    return { valid: false, reason: "sensitive_denied" };
  }
  if ((access.requireCurrent ?? true) && row.version !== row.active_version) {
    return { valid: false, reason: "not_current" };
  }
  if (row.version === row.active_version && row.source_status !== "ready" && row.source_status !== "stale") {
    return { valid: false, reason: "source_unavailable" };
  }
  const locator = JSON.parse(row.locator_json) as KnowledgeLocator;
  return {
    valid: true,
    chunk: {
      rank: 0,
      score: 0,
      chunkId: row.chunk_id,
      sourceId: row.source_id,
      sourceVersion: row.version,
      chunkIndex: row.chunk_index,
      content: row.content,
      contentHash: row.content_hash,
      locator,
      sensitivity: row.sensitivity,
      stale: row.source_status === "stale",
      source: {
        displayName: row.display_name,
        localPath: row.local_path,
        scope: row.scope,
        projectId: row.project_id,
        status: row.source_status,
        activeVersion: row.active_version,
      },
      citation: {
        sourceId: row.source_id,
        version: row.version,
        chunkId: row.chunk_id,
        locator,
        contentHash: row.content_hash,
      },
    },
  };
}
