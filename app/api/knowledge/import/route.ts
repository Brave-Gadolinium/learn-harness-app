import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { getAppDb } from "@/lib/app-db";
import { isErrorResponse, requireApiSession } from "@/lib/api-security";
import { readLimitedJson } from "@/lib/http-body";
import { ingestKnowledgeText } from "@/lib/knowledge";
import { knowledgeErrorResponse } from "@/lib/knowledge-http";
import { prepareKnowledgeEmbeddingFields } from "@/lib/knowledge-embeddings";
import {
  MAX_KNOWLEDGE_FILE_BODY_BYTES,
  decodeKnowledgeFileBase64,
  extractKnowledgeFile,
  parseKnowledgeFileImportBody,
} from "@/lib/knowledge-file-import";

const NO_STORE = { "cache-control": "no-store" };

export async function POST(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  const body = await readLimitedJson(request, MAX_KNOWLEDGE_FILE_BODY_BYTES);
  if (!body.ok) return body.response;
  try {
    const input = parseKnowledgeFileImportBody(body.data);
    const bytes = decodeKnowledgeFileBase64(input.contentBase64);
    const extracted = await extractKnowledgeFile({ filename: input.filename, bytes });
    const importId = randomUUID().replace(/-/g, "");
    const displayName = (input.displayName ?? "").trim() || input.filename.replace(/\.[^.]+$/, "").slice(0, 300);
    const ingestInput = {
      sourceId: `file_${importId}`,
      scope: input.scope,
      projectId: input.projectId,
      displayName,
      localPath: `upload://${importId}/${input.filename}`,
      sensitivity: input.sensitivity,
      explicitSensitive: input.explicitSensitive,
      text: extracted.text,
      parserVersion: extracted.parserVersion,
      now: Date.now(),
    };
    const embeddingFields = await prepareKnowledgeEmbeddingFields(ingestInput);
    const result = ingestKnowledgeText(getAppDb(), { ...ingestInput, ...embeddingFields });
    return NextResponse.json(
      {
        result,
        imported: {
          filename: input.filename,
          format: extracted.format,
          parserVersion: extracted.parserVersion,
          bytes: bytes.length,
          extractedChars: extracted.text.length,
        },
      },
      { status: result.unchanged ? 200 : 201, headers: NO_STORE },
    );
  } catch (error) {
    return knowledgeErrorResponse(error);
  }
}
