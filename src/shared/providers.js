import { PROVIDERS, TARGET_LANGUAGES, getLanguageName } from './constants.js';

const MAX_RETRY_AFTER_MS = 60_000;
const GOOGLE_FREE_MAX_QUERY_CHARS = 4000;
const GOOGLE_FREE_MARKER_OVERHEAD = 24;

export class TranslationError extends Error {
  constructor(message, { status = 0, retryable = false, provider = '', retryAfterMs = null } = {}) {
    super(message);
    this.name = 'TranslationError';
    this.status = status;
    this.retryable = retryable;
    this.provider = provider;
    this.retryAfterMs = retryAfterMs;
  }
}

export function parseRetryAfterMs(headerValue, now = Date.now()) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(headerValue) - now;
  return Number.isFinite(ms) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms)) : null;
}

function normalizeLangForGoogle(code) {
  if (!code || code === 'auto') return 'auto';
  return code;
}

function normalizeSourceForDeepL(code) {
  if (!code || code === 'auto') return undefined;
  return code.split('-')[0].toUpperCase();
}

function normalizeTargetForDeepL(code) {
  const entry = TARGET_LANGUAGES.find((l) => l.code === code);
  if (entry) {
    if (!entry.deepl) {
      throw new TranslationError(
        `DeepL does not support target language "${entry.name}". Switch provider or pick another language.`,
        { provider: PROVIDERS.DEEPL }
      );
    }
    return entry.deepl;
  }
  return code.toUpperCase();
}

async function fetchWithError(fetchFn, url, init, provider) {
  let res;
  try {
    res = await fetchFn(url, init);
  } catch (err) {
    throw new TranslationError(`Network error (${provider}): ${err.message}`, {
      retryable: true,
      provider,
    });
  }

  if (!res.ok) {
    let bodyText = '';
    try {
      bodyText = await res.text();
    } catch {
      // ignore
    }
    const retryable = res.status === 429 || res.status >= 500;
    let detail = bodyText.slice(0, 200);
    try {
      const parsed = JSON.parse(bodyText);
      detail = parsed?.error?.message || parsed?.message || detail;
    } catch {
      // keep raw snippet
    }
    throw new TranslationError(`${provider} HTTP ${res.status}: ${detail || res.statusText}`, {
      status: res.status,
      retryable,
      provider,
      retryAfterMs: parseRetryAfterMs(res.headers?.get?.('retry-after')),
    });
  }

  return res.json();
}

/**
 * Built-in free Google Translate endpoint (no API key required).
 */
async function translateSingleGoogleFree(text, sourceLang, targetLang, fetchFn) {
  if (!text || !text.trim()) return '';
  const params = new URLSearchParams({
    client: 'gtx',
    sl: normalizeLangForGoogle(sourceLang),
    tl: targetLang,
    dt: 't',
    q: text,
  });
  const url = `https://translate.googleapis.com/translate_a/single?${params.toString()}`;
  const data = await fetchWithError(fetchFn, url, { method: 'GET' }, PROVIDERS.GOOGLE_FREE);

  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new TranslationError('Unexpected response from Google Translate.', {
      provider: PROVIDERS.GOOGLE_FREE,
    });
  }

  return data[0].map((seg) => (Array.isArray(seg) ? seg[0] || '' : '')).join('').trim();
}

// The keyless endpoint takes the batch in the query string; long batches hit URL length limits
// (HTTP 400/413), which are not retryable and would not trigger marker bisection.
export function chunkByQueryLength(texts, maxChars = GOOGLE_FREE_MAX_QUERY_CHARS) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const text of texts) {
    const cost = encodeURIComponent(text).length + GOOGLE_FREE_MARKER_OVERHEAD;
    if (current.length > 0 && size + cost > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(text);
    size += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

async function translateGoogleFree({ texts, sourceLang, targetLang, fetchFn = fetch }) {
  const results = [];
  for (const chunk of chunkByQueryLength(texts)) {
    results.push(...(await translateGoogleFreeBatch({ texts: chunk, sourceLang, targetLang, fetchFn })));
  }
  return results;
}

async function translateGoogleFreeBatch({ texts, sourceLang, targetLang, fetchFn = fetch }) {
  if (texts.length === 0) return [];
  if (texts.length === 1) {
    return [await translateSingleGoogleFree(texts[0], sourceLang, targetLang, fetchFn)];
  }

  // Use a numeric sentinel unlikely to be translated
  const joined = texts.map((t, i) => `⟦${i}⟧\n${t}`).join('\n');
  const translated = await translateSingleGoogleFree(joined, sourceLang, targetLang, fetchFn);

  // Parse out segments by marker
  const markerRe = /⟦\s*(\d+)\s*⟧/g;
  const matches = [];
  let m;
  while ((m = markerRe.exec(translated)) !== null) {
    matches.push({ idx: Number.parseInt(m[1], 10), start: m.index, end: m.index + m[0].length });
  }

  const validSequence =
    matches.length === texts.length && matches.every((entry, i) => entry.idx === i);

  if (validSequence) {
    return matches.map((entry, i) => {
      const sliceEnd = i + 1 < matches.length ? matches[i + 1].start : translated.length;
      return translated.slice(entry.end, sliceEnd).trim();
    });
  }

  // Fallback: bisect batch so cues never misalign
  const mid = Math.ceil(texts.length / 2);
  const left = await translateGoogleFreeBatch({
    texts: texts.slice(0, mid),
    sourceLang,
    targetLang,
    fetchFn,
  });
  const right = await translateGoogleFreeBatch({
    texts: texts.slice(mid),
    sourceLang,
    targetLang,
    fetchFn,
  });
  return left.concat(right);
}

/**
 * Google Cloud Translation API v2 (BYO API key).
 */
async function translateGoogleCloud({ texts, sourceLang, targetLang, settings, fetchFn = fetch }) {
  if (texts.length === 0) return [];
  const apiKey = settings.googleCloudApiKey?.trim();
  if (!apiKey) {
    throw new TranslationError('Google Cloud Translate API key is missing.', {
      provider: PROVIDERS.GOOGLE_CLOUD,
    });
  }

  const body = {
    q: texts,
    target: targetLang,
    format: 'text',
  };
  if (sourceLang && sourceLang !== 'auto') {
    body.source = sourceLang;
  }

  const url = `https://translation.googleapis.com/language/translate/v2?key=${encodeURIComponent(apiKey)}`;
  const data = await fetchWithError(
    fetchFn,
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    PROVIDERS.GOOGLE_CLOUD
  );

  const translations = data?.data?.translations;
  if (!Array.isArray(translations) || translations.length !== texts.length) {
    throw new TranslationError('Google Cloud Translate returned mismatched cue count.', {
      provider: PROVIDERS.GOOGLE_CLOUD,
    });
  }

  return translations.map((item) => (item.translatedText || '').trim());
}

/**
 * DeepL API v2 (auto-detects Free :fx vs Pro endpoint).
 */
async function translateDeepL({ texts, sourceLang, targetLang, settings, fetchFn = fetch }) {
  if (texts.length === 0) return [];
  const apiKey = settings.deeplApiKey?.trim();
  if (!apiKey) {
    throw new TranslationError('DeepL API key is missing.', {
      provider: PROVIDERS.DEEPL,
    });
  }

  const isFreeKey = apiKey.endsWith(':fx');
  const baseUrl = isFreeKey ? 'https://api-free.deepl.com' : 'https://api.deepl.com';
  const payload = {
    text: texts,
    target_lang: normalizeTargetForDeepL(targetLang),
    // Without these DeepL re-flows sentences across the \n that separates subtitle lines.
    split_sentences: 'nonewlines',
    preserve_formatting: true,
  };
  const src = normalizeSourceForDeepL(sourceLang);
  if (src) payload.source_lang = src;

  const data = await fetchWithError(
    fetchFn,
    `${baseUrl}/v2/translate`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `DeepL-Auth-Key ${apiKey}`,
      },
      body: JSON.stringify(payload),
    },
    PROVIDERS.DEEPL
  );

  const translations = data?.translations;
  if (!Array.isArray(translations) || translations.length !== texts.length) {
    throw new TranslationError('DeepL returned mismatched cue count.', {
      provider: PROVIDERS.DEEPL,
    });
  }

  return translations.map((item) => (item.text || '').trim());
}

function buildLlmPrompt(texts, sourceLang, targetLang, context = {}) {
  const targetName = getLanguageName(targetLang);
  const sourceName =
    sourceLang && sourceLang !== 'auto' ? getLanguageName(sourceLang) : 'the original language';
  const items = texts.map((text, i) => ({ i, lines: text.split('\n').length, text }));
  const before = context.before ?? [];
  const after = context.after ?? [];

  const contextSection = [
    before.length > 0
      ? `Context before (preceding cues, translated where available, do NOT output):\n${before.map((l) => `- ${l.replace(/\n/g, ' ')}`).join('\n')}`
      : '',
    after.length > 0
      ? `Context after (source text, do NOT output):\n${after.map((l) => `- ${l.replace(/\n/g, ' ')}`).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return (
    `You are a professional Netflix subtitle translator. Translate each subtitle cue from ${sourceName} into natural, idiomatic ${targetName}.\n` +
    `Rules:\n` +
    `1. Each output "text" must have exactly "lines" lines separated by "\\n", mirroring the input's line structure (keep one speaker per line for dialogue dashes).\n` +
    `2. Keep character names, honorifics, and recurring terms consistent with the context.\n` +
    `3. Keep lines concise and readable as subtitles.\n` +
    `4. Return ONLY a JSON object {"translations": [{"i": number, "text": string}]} covering every index 0..${texts.length - 1}. Never merge, skip, or reorder cues.\n\n` +
    (contextSection ? `${contextSection}\n\n` : '') +
    `Input cues:\n${JSON.stringify(items)}`
  );
}

function readCueIndex(item) {
  const raw = typeof item?.i === 'number' ? item.i : Number.parseInt(item?.i, 10);
  return Number.isInteger(raw) ? raw : null;
}

function parseLlmJsonTranslations(rawContent, expectedCount, provider) {
  const cleaned = String(rawContent || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new TranslationError(`Invalid JSON from ${provider}: ${err.message}`, {
      retryable: true,
      provider,
    });
  }

  const arr = Array.isArray(parsed) ? parsed : parsed?.translations;
  if (!Array.isArray(arr)) {
    throw new TranslationError(`${provider} JSON missing "translations" array.`, {
      retryable: true,
      provider,
    });
  }

  const out = new Array(expectedCount).fill(null);
  for (const item of arr) {
    const i = readCueIndex(item);
    if (i !== null && i >= 0 && i < expectedCount) {
      out[i] = String(item.text ?? '').trim();
    }
  }

  // Positional fallback when the model dropped the indices but kept order and count.
  if (out.some((v) => v === null) && arr.length === expectedCount) {
    for (let idx = 0; idx < expectedCount; idx++) {
      if (out[idx] === null) {
        const entry = arr[idx];
        out[idx] = typeof entry === 'string' ? entry.trim() : String(entry?.text ?? '').trim();
      }
    }
  }

  if (out.some((v) => v === null)) {
    throw new TranslationError(`${provider} returned incomplete cue translations.`, {
      retryable: true,
      provider,
    });
  }

  return out;
}

const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    translations: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: { i: { type: 'INTEGER' }, text: { type: 'STRING' } },
        required: ['i', 'text'],
      },
    },
  },
  required: ['translations'],
};

/**
 * Google Gemini API (BYO API key).
 */
async function translateGemini({
  texts,
  sourceLang,
  targetLang,
  context,
  settings,
  fetchFn = fetch,
}) {
  if (texts.length === 0) return [];
  const apiKey = settings.geminiApiKey?.trim();
  if (!apiKey) {
    throw new TranslationError('Gemini API key is missing.', { provider: PROVIDERS.GEMINI });
  }

  const model = (settings.geminiModel || 'gemini-2.5-flash').trim();
  const prompt = buildLlmPrompt(texts, sourceLang, targetLang, context);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const data = await fetchWithError(
    fetchFn,
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseSchema: GEMINI_RESPONSE_SCHEMA,
        },
      }),
    },
    PROVIDERS.GEMINI
  );

  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new TranslationError('Gemini returned an empty response.', {
      retryable: true,
      provider: PROVIDERS.GEMINI,
    });
  }

  return parseLlmJsonTranslations(rawText, texts.length, PROVIDERS.GEMINI);
}

/**
 * OpenAI (or OpenAI-compatible) API (BYO API key).
 */
async function translateOpenAI({
  texts,
  sourceLang,
  targetLang,
  context,
  settings,
  fetchFn = fetch,
}) {
  if (texts.length === 0) return [];
  const apiKey = settings.openaiApiKey?.trim();
  if (!apiKey) {
    throw new TranslationError('OpenAI API key is missing.', { provider: PROVIDERS.OPENAI });
  }

  const model = (settings.openaiModel || 'gpt-4o-mini').trim();
  const baseUrl = (settings.openaiBaseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
  const prompt = buildLlmPrompt(texts, sourceLang, targetLang, context);

  const data = await fetchWithError(
    fetchFn,
    `${baseUrl}/chat/completions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You output strictly valid JSON containing subtitle translations.',
          },
          { role: 'user', content: prompt },
        ],
      }),
    },
    PROVIDERS.OPENAI
  );

  const rawText = data?.choices?.[0]?.message?.content;
  if (!rawText) {
    throw new TranslationError('OpenAI returned an empty response.', {
      retryable: true,
      provider: PROVIDERS.OPENAI,
    });
  }

  return parseLlmJsonTranslations(rawText, texts.length, PROVIDERS.OPENAI);
}

export async function translateTexts({
  texts,
  sourceLang = 'auto',
  targetLang = 'en',
  context = {},
  settings = {},
  fetchFn = fetch,
}) {
  const provider = settings.provider || PROVIDERS.GOOGLE_FREE;

  switch (provider) {
    case PROVIDERS.GOOGLE_FREE:
      return translateGoogleFree({ texts, sourceLang, targetLang, fetchFn });
    case PROVIDERS.GOOGLE_CLOUD:
      return translateGoogleCloud({ texts, sourceLang, targetLang, settings, fetchFn });
    case PROVIDERS.DEEPL:
      return translateDeepL({ texts, sourceLang, targetLang, settings, fetchFn });
    case PROVIDERS.GEMINI:
      return translateGemini({ texts, sourceLang, targetLang, context, settings, fetchFn });
    case PROVIDERS.OPENAI:
      return translateOpenAI({ texts, sourceLang, targetLang, context, settings, fetchFn });
    default:
      throw new TranslationError(`Unsupported translation provider: ${provider}`);
  }
}
