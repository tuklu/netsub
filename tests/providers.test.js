import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkByQueryLength,
  parseRetryAfterMs,
  translateTexts,
  TranslationError,
} from '../src/shared/providers.js';
import { PROVIDERS } from '../src/shared/constants.js';

function jsonResponse(data, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    statusText: status === 200 ? 'OK' : 'Error',
    async json() {
      return data;
    },
    async text() {
      return JSON.stringify(data);
    },
  };
}

test('google_free translates batches via sentinel markers and bisects on mangled markers', async () => {
  // 1. Clean batch
  const cleanFetch = async (url) => {
    assert.ok(url.includes('translate.googleapis.com/translate_a/single'));
    return jsonResponse([[['⟦0⟧\nHola\n⟦1⟧\nAdiós', 'orig']]]);
  };
  const res = await translateTexts({
    texts: ['Hello', 'Goodbye'],
    sourceLang: 'en',
    targetLang: 'es',
    settings: { provider: PROVIDERS.GOOGLE_FREE },
    fetchFn: cleanFetch,
  });
  assert.deepEqual(res, ['Hola', 'Adiós']);

  // 2. Mangled batch triggers bisection fallback to single items
  let calls = 0;
  const mangledFetch = async (url) => {
    calls++;
    const q = new URL(url).searchParams.get('q');
    if (q.includes('⟦0⟧')) {
      return jsonResponse([[['broken output without markers', 'orig']]]);
    }
    return jsonResponse([[[`T(${q})`, q]]]);
  };
  const resBisect = await translateTexts({
    texts: ['One', 'Two'],
    sourceLang: 'en',
    targetLang: 'fr',
    settings: { provider: PROVIDERS.GOOGLE_FREE },
    fetchFn: mangledFetch,
  });
  assert.equal(calls, 3);
  assert.deepEqual(resBisect, ['T(One)', 'T(Two)']);
});

test('deepl detects Free (:fx) vs Pro endpoint and rejects unsupported languages', async () => {
  let seenUrl = '';
  const mockFetch = async (url, init) => {
    seenUrl = url;
    const body = JSON.parse(init.body);
    assert.equal(body.target_lang, 'ES');
    assert.equal(body.split_sentences, 'nonewlines');
    assert.equal(body.preserve_formatting, true);
    return jsonResponse({
      translations: body.text.map((t) => ({ text: `ES:${t}` })),
    });
  };

  const freeOut = await translateTexts({
    texts: ['Hi'],
    targetLang: 'es',
    settings: { provider: PROVIDERS.DEEPL, deeplApiKey: 'abc-123:fx' },
    fetchFn: mockFetch,
  });
  assert.ok(seenUrl.startsWith('https://api-free.deepl.com/v2/translate'));
  assert.deepEqual(freeOut, ['ES:Hi']);

  await translateTexts({
    texts: ['Hi'],
    targetLang: 'es',
    settings: { provider: PROVIDERS.DEEPL, deeplApiKey: 'pro-key' },
    fetchFn: mockFetch,
  });
  assert.ok(seenUrl.startsWith('https://api.deepl.com/v2/translate'));

  await assert.rejects(
    () =>
      translateTexts({
        texts: ['Hi'],
        targetLang: 'hi',
        settings: { provider: PROVIDERS.DEEPL, deeplApiKey: 'abc:fx' },
        fetchFn: mockFetch,
      }),
    (err) => err instanceof TranslationError && err.message.includes('Hindi')
  );
});

test('gemini parses fenced JSON, sends schema, and passes context on both sides', async () => {
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const promptText = body.contents[0].parts[0].text;
    assert.ok(promptText.includes('Context before'));
    assert.ok(promptText.includes('Earlier line'));
    assert.ok(promptText.includes('Context after'));
    assert.ok(promptText.includes('Later line'));
    assert.ok(promptText.includes('"lines":2'));
    assert.equal(body.generationConfig.responseSchema.type, 'OBJECT');
    return jsonResponse({
      candidates: [
        {
          content: {
            parts: [
              {
                text: '```json\n{"translations":[{"i":0,"text":"Line A"},{"i":1,"text":"Line B"}]}\n```',
              },
            ],
          },
        },
      ],
    });
  };

  const out = await translateTexts({
    texts: ['A', 'B\nB2'],
    sourceLang: 'ja',
    targetLang: 'en',
    context: { before: ['Earlier line'], after: ['Later line'] },
    settings: { provider: PROVIDERS.GEMINI, geminiApiKey: 'gem-key' },
    fetchFn: mockFetch,
  });
  assert.deepEqual(out, ['Line A', 'Line B']);
});

test('openai supports custom baseUrl and marks 429 as retryable', async () => {
  const okFetch = async (url) => {
    assert.equal(url, 'https://custom.llm.local/v1/chat/completions');
    return jsonResponse({
      choices: [{ message: { content: JSON.stringify({ translations: [{ i: 0, text: 'Bonjour' }] }) } }],
    });
  };
  const out = await translateTexts({
    texts: ['Hello'],
    targetLang: 'fr',
    settings: {
      provider: PROVIDERS.OPENAI,
      openaiApiKey: 'sk-test',
      openaiBaseUrl: 'https://custom.llm.local/v1/',
    },
    fetchFn: okFetch,
  });
  assert.deepEqual(out, ['Bonjour']);

  const rateLimitFetch = async () =>
    jsonResponse({ error: { message: 'Rate limited' } }, 429, { 'retry-after': '7' });
  await assert.rejects(
    () =>
      translateTexts({
        texts: ['Hello'],
        targetLang: 'fr',
        settings: { provider: PROVIDERS.OPENAI, openaiApiKey: 'sk-test' },
        fetchFn: rateLimitFetch,
      }),
    (err) =>
      err instanceof TranslationError &&
      err.retryable === true &&
      err.status === 429 &&
      err.retryAfterMs === 7000
  );
});

test('LLM parsing accepts string indices and rejects incomplete output as retryable', async () => {
  const reply = (content) => async () =>
    jsonResponse({ choices: [{ message: { content: JSON.stringify(content) } }] });
  const settings = { provider: PROVIDERS.OPENAI, openaiApiKey: 'sk-test' };

  const out = await translateTexts({
    texts: ['One', 'Two'],
    targetLang: 'fr',
    settings,
    fetchFn: reply({ translations: [{ i: '1', text: 'Deux' }, { i: '0', text: 'Un' }] }),
  });
  assert.deepEqual(out, ['Un', 'Deux']);

  await assert.rejects(
    () =>
      translateTexts({
        texts: ['One', 'Two', 'Three'],
        targetLang: 'fr',
        settings,
        fetchFn: reply({ translations: [{ i: 0, text: 'Un' }] }),
      }),
    (err) => err instanceof TranslationError && err.retryable === true
  );
});

test('parseRetryAfterMs handles seconds, HTTP dates, garbage, and caps the wait', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfterMs('3', now), 3000);
  assert.equal(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:05 GMT', now), 5000);
  assert.equal(parseRetryAfterMs('soon', now), null);
  assert.equal(parseRetryAfterMs(null, now), null);
  assert.equal(parseRetryAfterMs('3600', now), 60_000);
});

test('google_free splits long batches so the query string stays bounded', async () => {
  const long = 'x'.repeat(1500);
  const chunks = chunkByQueryLength([long, long, long, 'short'], 4000);
  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [2, 2]
  );

  const seenQueryLengths = [];
  const fetchFn = async (url) => {
    const q = new URL(url).searchParams.get('q');
    seenQueryLengths.push(url.length);
    const markers = [...q.matchAll(/⟦(\d+)⟧/g)].map((m) => m[1]);
    const body = markers.length ? markers.map((n) => `⟦${n}⟧\nT${n}`).join('\n') : 'T';
    return jsonResponse([[[body, q]]]);
  };
  const out = await translateTexts({
    texts: [long, long, long],
    targetLang: 'fr',
    settings: { provider: PROVIDERS.GOOGLE_FREE },
    fetchFn,
  });
  assert.equal(out.length, 3);
  assert.equal(seenQueryLengths.length, 2);
});
