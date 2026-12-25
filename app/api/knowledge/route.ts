import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { apiError, isErrorResponse, requireApiSession } from "@/lib/api-security";
import { readLimitedJson } from "@/lib/http-body";
import { parseNonNegativeInt } from "@/lib/jobs/http";
import {
  HYBRID_LEXICAL_CANDIDATES,
  HYBRID_MIN_COSINE,
  HYBRID_RRF_K,
  HYBRID_SEMANTIC_CANDIDATE_LIMIT,
  ingestKnowledgeText,
  listKnowledgeSources,
  searchKnowledge,
  type KnowledgeScope,
} from "@/lib/knowledge";
import {
  embedKnowledgeTexts,
  getKnowledgeEmbeddingModel,
  prepareKnowledgeEmbeddingFields,
} from "@/lib/knowledge-embeddings";
import {
  MAX_KNOWLEDGE_IMPORT_BYTES,
  knowledgeErrorResponse,
  parseKnowledgeImportBody,
} from "@/lib/knowledge-http";

const NO_STORE = { "cache-control": "no-store" };

function parseScope(raw: string | null): KnowledgeScope | null | "invalid" {
  if (raw === null) return null;
  return raw === "global" || raw === "project" ? raw : "invalid";
}

function normalizedProjectId(raw: string | null): string | null | "invalid" {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 200) return "invalid";
  return trimmed;
}

export async function GET(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const url = new URL(request.url);
    const scope = parseScope(url.searchParams.get("scope"));
    if (scope === "invalid") {
      return apiError(400, "KNOWLEDGE_QUERY_INVALID", "scope должен быть global или project.");
    }
    const projectId = normalizedProjectId(url.searchParams.get("projectId"));
    if (projectId === "invalid") {
    return apiError(400, "KNOWLEDGE_QUERY_INVALID", "projectId должен быть непустой строкой до 200 символов.");
    }
    if (scope === "project" && !projectId) {
      return apiError(400, "KNOWLEDGE_QUERY_INVALID", "Для scope=project нужен projectId.");
    }
    const db = getAppDb();
    const q = url.searchParams.get("q");
    if (q !== null) {
      if (!scope) {
        return apiError(400, "KNOWLEDGE_QUERY_INVALID", "Для поиска нужен scope.");
      }
      const limitRaw = url.searchParams.get("limit");
      const limit = parseNonNegativeInt(limitRaw, 8);
      if (limit === null || limit < 1 || limit > 50) {
        return apiError(400, "KNOWLEDGE_QUERY_INVALID", "limit должен быть целым от 1 до 50.");
      }
      const allowSensitiveRaw = url.searchParams.get("allowSensitive");
      if (
        allowSensitiveRaw !== null &&
        allowSensitiveRaw !== "1" &&
        allowSensitiveRaw !== "true" &&
        allowSensitiveRaw !== "0" &&
        allowSensitiveRaw !== "false"
      ) {
        return apiError(400, "KNOWLEDGE_QUERY_INVALID", "allowSensitive должен быть 0/1 или true/false.");
      }
      const allowSensitive = allowSensitiveRaw === "1" || allowSensitiveRaw === "true";
      const modeRaw = url.searchParams.get("mode");
      if (modeRaw !== null && modeRaw !== "lexical" && modeRaw !== "hybrid") {
        return apiError(400, "KNOWLEDGE_QUERY_INVALID", "mode должен быть lexical или hybrid.");
      }
      const baseOptions = {
        query: q,
        scope,
        projectId: scope === "project" ? projectId : undefined,
        limit,
        allowSensitive,
      };
      if (modeRaw !== "hybrid") {
        const results = searchKnowledge(db, baseOptions);
        return NextResponse.json({ results }, { headers: NO_STORE });
      }
      if (q.length > 4000) {
        return apiError(400, "KNOWLEDGE_QUERY_INVALID", "Для гибридного поиска запрос должен быть не длиннее 4000 символов.");
      }
      const model = getKnowledgeEmbeddingModel();
      if (!model) {
        return apiError(
          503,
          "KNOWLEDGE_EMBEDDING_UNAVAILABLE",
          "Гибридный поиск знаний недоступен: не настроена модель эмбеддингов.",
        );
      }
      const queryVector = (await embedKnowledgeTexts([q], { model }))[0]!;
      const results = searchKnowledge(db, {
        ...baseOptions,
        embeddingModel: model,
        queryEmbedding: queryVector,
      });
      return NextResponse.json(
        {
          results,
          retrieval: {
            mode: "hybrid",
            model,
            lexicalCandidates: HYBRID_LEXICAL_CANDIDATES,
            semanticCandidateLimit: HYBRID_SEMANTIC_CANDIDATE_LIMIT,
            minCosine: HYBRID_MIN_COSINE,
            rrfK: HYBRID_RRF_K,
          },
        },
        { headers: NO_STORE },
      );
    }
    const includeDeleted = url.searchParams.get("includeDeleted") === "1";
    const sources = listKnowledgeSources(db, {
      ...(scope ? { scope } : {}),
      ...(projectId ? { projectId } : {}),
      includeDeleted,
    });
    return NextResponse.json({ sources }, { headers: NO_STORE });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readLimitedJson(request, MAX_KNOWLEDGE_IMPORT_BYTES);
  if (!body.ok) return body.response;
  try {
    const input = parseKnowledgeImportBody(body.data);
    const db = getAppDb();
    const embeddingFields = await prepareKnowledgeEmbeddingFields(input);
    const result = ingestKnowledgeText(db, { ...input, ...embeddingFields, now: Date.now() });
    return NextResponse.json({ result }, { status: result.unchanged ? 200 : 201, headers: NO_STORE });
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}
