import { listOllamaModelsWithCapabilities } from '@/lib/ollama';
import { isErrorResponse, requireApiSession } from '@/lib/api-security';

export async function GET(request: Request) {
  const auth = await requireApiSession(request);
  if (isErrorResponse(auth)) return auth;
  try {
    const models = await listOllamaModelsWithCapabilities();
    return Response.json({ available: true, models }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return Response.json({ available: false, models: [], error: error instanceof Error ? error.message : 'Ollama недоступен' }, { status: 503 });
  }
}
