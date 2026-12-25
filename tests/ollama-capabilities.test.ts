import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertCompletionModel,
  listOllamaModelsWithCapabilities,
  showOllamaModel,
} from '../lib/ollama';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('OLLAMA-CAPS-01: /api/show получает model, разбирает и нормализует capabilities', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return jsonResponse({ capabilities: ['completion', 'tools', 'tools', 42, ' ', 'x'.repeat(65), 'vision', ' completion ', 'thinking'] });
  }) as typeof fetch;

  const capabilities = await showOllamaModel('qwen3:8b', { fetchImpl });
  assert.deepEqual(capabilities, ['completion', 'tools', 'vision', 'thinking']);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/show$/);
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal(calls[0].init?.cache, 'no-store');
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { model: 'qwen3:8b' });
});

test('OLLAMA-CAPS-02: отсутствующий или нечисловой capabilities — null, без догадок по имени модели', async () => {
  for (const body of [{}, { capabilities: 'completion' }, { capabilities: null }, { capabilities: 123 }]) {
    const fetchImpl = (async () => jsonResponse(body)) as typeof fetch;
    assert.equal(await showOllamaModel('nomic-embed-text', { fetchImpl }), null);
  }
});

test('OLLAMA-CAPS-03: не-2xx /api/show отклоняется с кодом HTTP', async () => {
  const fetchImpl = (async () => jsonResponse({ error: 'not found' }, 404)) as typeof fetch;
  await assert.rejects(() => showOllamaModel('fake-model', { fetchImpl }), /Ollama \/api\/show вернул HTTP 404/);
});

test('OLLAMA-CAPS-04: список моделей сохраняет порядок и не теряет модели при сбое probe', async () => {
  const shown: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/tags') {
      return jsonResponse({
        models: [
          { name: 'chat-model', size: 10 },
          { name: 'embed-model', size: 20 },
          { name: 'old-model', size: 30 },
        ],
      });
    }
    if (url.pathname === '/api/show' && init?.method === 'POST') {
      const { model } = JSON.parse(String(init.body)) as { model: string };
      shown.push(model);
      if (model === 'chat-model') return jsonResponse({ capabilities: ['completion', 'tools'] });
      if (model === 'embed-model') return jsonResponse({ capabilities: ['embedding'] });
      return jsonResponse({ error: 'unknown endpoint' }, 404);
    }
    return jsonResponse({ error: 'unexpected' }, 500);
  }) as typeof fetch;

  const models = await listOllamaModelsWithCapabilities(undefined, fetchImpl);
  assert.deepEqual(models.map((model) => model.name), ['chat-model', 'embed-model', 'old-model']);
  assert.deepEqual(models[0].capabilities, ['completion', 'tools']);
  assert.equal(models[0].capabilityError, undefined);
  assert.deepEqual(models[1].capabilities, ['embedding']);
  assert.equal(models[2].capabilities, null);
  assert.match(models[2].capabilityError ?? '', /HTTP 404/);
  assert.deepEqual([...shown].sort(), ['chat-model', 'embed-model', 'old-model']);
});

test('OLLAMA-CAPS-05: чат отклоняет модель без completion, но не блокирует неизвестные возможности старого Ollama', async () => {
  function makeFetch(showStatus: number, capabilities: unknown) {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/tags') {
        return jsonResponse({ models: [{ name: 'candidate', size: 1 }] });
      }
      if (url.pathname === '/api/show' && init?.method === 'POST') {
        if (showStatus !== 200) return jsonResponse({ error: 'failed' }, showStatus);
        return jsonResponse({ capabilities });
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    }) as typeof fetch;
  }

  await assert.rejects(
    () => assertCompletionModel('candidate', { fetchImpl: makeFetch(200, ['embedding']) }),
    /не поддерживает генерацию текста.*embedding/,
  );
  const supported = await assertCompletionModel('candidate', { fetchImpl: makeFetch(200, ['completion', 'tools']) });
  assert.equal(supported.name, 'candidate');
  const unknown = await assertCompletionModel('candidate', { fetchImpl: makeFetch(404, undefined) });
  assert.equal(unknown.name, 'candidate');
  await assert.rejects(
    async () => {
      const fetchImpl = (async () => jsonResponse({ models: [] })) as typeof fetch;
      await assertCompletionModel('candidate', { fetchImpl });
    },
    /не установлена/,
  );
});
