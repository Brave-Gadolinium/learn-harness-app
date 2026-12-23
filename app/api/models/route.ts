import { listOllamaModels } from '@/lib/ollama';

export async function GET() {
  try {
    const models = await listOllamaModels();
    return Response.json({ available: true, models }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return Response.json({ available: false, models: [], error: error instanceof Error ? error.message : 'Ollama недоступен' }, { status: 503 });
  }
}
