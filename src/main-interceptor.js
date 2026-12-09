/**
 * MAIN world, document_start.
 *
 * 1. Manifest hook: adds a synthetic "<Lang> [Translated]" entry to every `timedtexttracks`
 *    payload so Netflix's own menu lists it and Cadmium renders it natively. On /watch pages the
 *    source track is fetched and translated right away (prefetch), before anyone selects it.
 * 2. XHR hook: when Cadmium downloads that track (URL carries the __ext_ tag), answer the original
 *    XHR object with the translated TTML.
 *
 * Cadmium downloads a subtitle file once per session and never re-requests it, so the response
 * has to be as complete as possible: the XHR is held until the translation finishes, up to
 * HOLD_LIMIT_MS, then served with whatever is done (untranslated cues keep their source text;
 * a reload serves the full result from cache). Any failure serves the original TTML.
 */
import {
  JOB_EVENT,
  MSG,
  TO_BRIDGE,
  TO_MAIN,
  isBridgeMessage,
  postBridgeMessage,
} from './shared/bridge-protocol.js';
import { IS_DEV_BUILD } from './shared/build-flags.js';
import {
  MANIFEST_MARKER,
  injectSyntheticTracks,
  readTranslateTag,
  stripTranslateTag,
} from './shared/netflix-manifest.js';
import {
  applyCueTranslation,
  cueText,
  extractCues,
  fingerprintCues,
  parseTtmlDocument,
  serializeTtml,
} from './shared/ttml.js';

const HOLD_LIMIT_MS = 15_000;
const TRACK_TRANSLATION_LIMIT = 6;
const WATCH_PAGE_PATTERN = /^\/watch\//;
const TTML_CONTENT_TYPE = 'application/ttml+xml';
const EMULATED_RESPONSE_TYPES = new Set(['', 'text', 'arraybuffer', 'blob', 'document']);
const EMULATED_XHR_PROPS = [
  'readyState',
  'status',
  'statusText',
  'responseURL',
  'response',
  'responseText',
  'responseXML',
  'getResponseHeader',
  'getAllResponseHeaders',
];

const log = {
  warn: (...args) => console.warn('[netsub]', ...args),
  debug: (...args) => {
    if (IS_DEV_BUILD && settings?.debug) console.info('[netsub]', ...args);
  },
};

const elapsedSince = (start) => `${Math.round(performance.now() - start)}ms`;

// Captured before Netflix code runs so later page-side wrapping cannot affect our own requests.
const nativeJsonParse = JSON.parse;
const nativeResponseJson = Response.prototype.json;
const nativeResponseText = Response.prototype.text;
const nativeFetch = window.fetch;
const xhrProto = XMLHttpRequest.prototype;
const nativeOpen = xhrProto.open;
const nativeSend = xhrProto.send;
const nativeSetRequestHeader = xhrProto.setRequestHeader;
const nativeAbort = xhrProto.abort;

let settings = null;
// memory key -> translation record, shared by the prefetch and Cadmium's request
const trackTranslations = new Map();
const jobListeners = new Map();
let jobSequence = 0;

// ---- Bridge ----

window.addEventListener('message', (event) => {
  if (!isBridgeMessage(event, TO_MAIN)) return;
  const { type, payload } = event.data;
  if (type === MSG.SETTINGS) {
    const previous = settings;
    settings = payload;
    // Memory keys already include the target language; only a provider switch invalidates them.
    if (previous && previous.provider !== payload?.provider) trackTranslations.clear();
  } else if (type === MSG.JOB_EVENT) {
    jobListeners.get(payload?.jobId)?.(payload.event);
  }
});

postBridgeMessage(TO_BRIDGE, MSG.HELLO);

function startTranslationJob(request, onEvent) {
  const jobId = `${Date.now().toString(36)}-${++jobSequence}`;
  jobListeners.set(jobId, (event) => {
    if (event?.type === JOB_EVENT.DONE || event?.type === JOB_EVENT.FAILED) jobListeners.delete(jobId);
    onEvent(event);
  });
  postBridgeMessage(TO_BRIDGE, MSG.JOB_START, { jobId, ...request });
}

// ---- Manifest hook ----

function injectIntoPayload(payload, via) {
  // Settings arrive milliseconds after document_start; the manifest arrives seconds later.
  // If they are somehow missing, leave Netflix untouched.
  if (!settings?.enabled || !payload || typeof payload !== 'object') return false;
  try {
    const results = injectSyntheticTracks(payload, {
      targetLang: settings.targetLang,
      targetLabel: settings.targetLabel,
    });
    for (const result of results) {
      if (result.status === 'native-exists') {
        log.debug(`manifest: Netflix already has "${result.label}", no translated track added`);
      }
    }
    reportPageStatus(results);
    const injected = results.filter((result) => result.status === 'injected');
    for (const result of injected) {
      log.debug(
        `manifest: added "${settings.targetLabel} [Translated]" track via ${via} (movie ${result.tag.movieId || '?'}, ${result.tag.sourceLang} source, ${result.profile})`
      );
      // Out of the JSON.parse call stack; Netflix is still busy with this payload.
      setTimeout(() => prefetchTrack(result), 0);
    }
    return injected.length > 0;
  } catch (err) {
    log.warn('track injection failed:', err);
    return false;
  }
}

JSON.parse = function parse(text, reviver) {
  const result = nativeJsonParse.apply(JSON, arguments);
  if (settings?.enabled && typeof text === 'string' && text.includes(MANIFEST_MARKER)) {
    injectIntoPayload(result, 'JSON.parse');
  }
  return result;
};

Response.prototype.json = async function json() {
  const result = await nativeResponseJson.call(this);
  injectIntoPayload(result, 'Response.json');
  return result;
};

Response.prototype.text = async function text() {
  const body = await nativeResponseText.call(this);
  if (!settings?.enabled || !body.includes(MANIFEST_MARKER)) return body;
  try {
    const parsed = nativeJsonParse(body);
    return injectIntoPayload(parsed, 'Response.text') ? JSON.stringify(parsed) : body;
  } catch {
    return body;
  }
};

// Tells the popup why there is (or is not) a translated track. Browse-page trailers are skipped
// so they do not overwrite the status of the episode being watched.
function reportPageStatus(results) {
  if (!WATCH_PAGE_PATTERN.test(window.location.pathname)) return;
  const pick = (status) => results.find((result) => result.status === status);
  const outcome = pick('injected') ?? pick('native-exists') ?? pick('no-source');
  if (!outcome) return;
  postBridgeMessage(TO_BRIDGE, MSG.PAGE_STATUS, {
    status: outcome.status,
    label: outcome.label ?? '',
  });
}

// ---- TTML translation ----

let trustedXmlPolicy = null;

// The Trusted Types policy is only created if a plain parse is rejected, so pages that do not
// enforce Trusted Types never see a policy (or a CSP violation report) from us.
function parseTtml(text) {
  try {
    return parseTtmlDocument(text);
  } catch (err) {
    if (!(err instanceof TypeError) || !window.trustedTypes?.createPolicy) throw err;
    trustedXmlPolicy ??= window.trustedTypes.createPolicy('netsub-ttml', { createHTML: (s) => s });
    return parseTtmlDocument(text, { toParserInput: (s) => trustedXmlPolicy.createHTML(s) });
  }
}

// Netflix track ids like "T:2:1;1;ko;0;0;0;0;" repeat across titles, so the movie id is required.
function memoryKeyFor(tag) {
  return tag.movieId && tag.sourceTrackId ? `${tag.movieId}|${tag.sourceTrackId}|${tag.targetLang}` : null;
}

function rememberTranslation(key, record) {
  if (!key) return;
  trackTranslations.delete(key);
  trackTranslations.set(key, record);
  while (trackTranslations.size > TRACK_TRANSLATION_LIMIT) {
    trackTranslations.delete(trackTranslations.keys().next().value);
  }
}

function forgetTranslation(key, record) {
  if (key && trackTranslations.get(key) === record) trackTranslations.delete(key);
}

async function fetchText(url, init = {}) {
  const response = await nativeFetch.call(window, url, init);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return nativeResponseText.call(response);
}

/**
 * One translation of one source track. `ready` settles once the source TTML is fetched, parsed
 * and the background job started; `finished` resolves when the job completes or fails.
 */
function createTrackTranslation(tag, loadSource) {
  const key = memoryKeyFor(tag);
  const startedAt = performance.now();
  const record = {
    tag,
    sourceText: null,
    doc: null,
    cues: [],
    translations: [],
    complete: false,
    isFinished: false,
    serialized: null,
  };
  let markFinished;
  record.finished = new Promise((resolve) => {
    markFinished = () => {
      record.isFinished = true;
      resolve();
    };
  });
  record.translatedCount = () => record.translations.filter(Boolean).length;

  record.ready = (async () => {
    const fetchStartedAt = performance.now();
    record.sourceText = await loadSource();
    log.debug(
      `network: fetched source TTML from CDN (${record.sourceText.length} chars) in ${elapsedSince(fetchStartedAt)}`
    );
    record.doc = parseTtml(record.sourceText);
    record.cues = extractCues(record.doc);
    record.translations = new Array(record.cues.length).fill(null);
    if (record.cues.length === 0) {
      record.complete = true;
      markFinished();
      return;
    }

    log.debug(
      `translate: ${record.cues.length} cues, ${tag.sourceLang} -> ${tag.targetLang}, provider ${settings?.provider ?? '?'}`
    );
    startTranslationJob(
      {
        baseKey: `${tag.sourceTrackId}|${fingerprintCues(record.cues)}`,
        sourceLang: tag.sourceLang,
        targetLang: tag.targetLang,
        movieId: tag.movieId,
        cues: record.cues.map((cue) => ({
          text: cueText(cue),
          beginTicks: cue.beginTicks,
          endTicks: cue.endTicks,
        })),
      },
      (event) => {
        if (event?.type === JOB_EVENT.BATCH) {
          for (const [i, text] of event.entries) record.translations[i] = text;
        } else if (event?.type === JOB_EVENT.DONE) {
          event.translations.forEach((text, i) => {
            record.translations[i] = text;
          });
          record.complete = true;
          log.debug(
            `translate: all ${record.cues.length} cues ready from ${event.fromCache ? 'extension cache' : 'fresh translation'} after ${elapsedSince(startedAt)}`
          );
          markFinished();
        } else if (event?.type === JOB_EVENT.FAILED) {
          log.warn('translation job failed:', event.message);
          // Let the next request start over instead of reusing a dead job.
          forgetTranslation(key, record);
          markFinished();
        }
      }
    );
  })();
  return record;
}

function renderTranslation(record) {
  if (record.serialized) return record.serialized;
  try {
    record.translations.forEach((text, i) => {
      if (text) applyCueTranslation(record.cues[i], text);
    });
    const output = serializeTtml(record.doc, record.sourceText);
    if (record.complete) record.serialized = output;
    return output;
  } catch (err) {
    log.warn('TTML rewrite failed, serving original:', err);
    return record.sourceText;
  }
}

// Translate ahead of selection, but only while watching: Netflix also loads manifests for
// trailers on browse pages, and those should not cost API calls.
function prefetchTrack({ tag, sourceUrl }) {
  if (!WATCH_PAGE_PATTERN.test(window.location.pathname)) return;
  const key = memoryKeyFor(tag);
  if (!key || !sourceUrl || trackTranslations.has(key)) return;
  log.debug(`prefetch: translating movie ${tag.movieId} ahead of selection`);
  const record = createTrackTranslation(tag, () => fetchText(sourceUrl));
  rememberTranslation(key, record);
  record.ready.catch((err) => {
    log.warn('prefetch failed, will translate on request instead:', err);
    forgetTranslation(key, record);
  });
}

// ---- XHR emulation ----

const interceptedRequests = new WeakMap();
const emulatedXhrs = new WeakSet();

function clearEmulatedState(xhr) {
  if (!emulatedXhrs.has(xhr)) return;
  for (const prop of EMULATED_XHR_PROPS) delete xhr[prop];
  emulatedXhrs.delete(xhr);
}

function invalidState(prop, responseType) {
  return new DOMException(
    `Failed to read the '${prop}' property from 'XMLHttpRequest': the object's 'responseType' is '${responseType}'.`,
    'InvalidStateError'
  );
}

function defineGetter(xhr, name, get) {
  Object.defineProperty(xhr, name, { configurable: true, get });
}

function defineMethod(xhr, name, value) {
  Object.defineProperty(xhr, name, { configurable: true, writable: true, value });
}

function fulfillXhr(xhr, responseUrl, ttml) {
  const bytes = new TextEncoder().encode(ttml);
  const byteLength = bytes.byteLength;
  const responseType = xhr.responseType;
  const headers = { 'content-type': TTML_CONTENT_TYPE, 'content-length': String(byteLength) };
  let readyState = 1;
  let blob = null;
  let documentValue;

  const parsedDocument = () => {
    if (documentValue === undefined) {
      try {
        documentValue = parseTtml(ttml);
      } catch {
        documentValue = null;
      }
    }
    return documentValue;
  };

  emulatedXhrs.add(xhr);
  defineGetter(xhr, 'readyState', () => readyState);
  defineGetter(xhr, 'status', () => (readyState >= 2 ? 200 : 0));
  defineGetter(xhr, 'statusText', () => (readyState >= 2 ? 'OK' : ''));
  defineGetter(xhr, 'responseURL', () => responseUrl);
  defineGetter(xhr, 'response', () => {
    if (responseType === '' || responseType === 'text') return readyState >= 3 ? ttml : '';
    if (readyState < 4) return null;
    if (responseType === 'arraybuffer') return bytes.buffer;
    if (responseType === 'blob') return (blob ??= new Blob([bytes], { type: TTML_CONTENT_TYPE }));
    return parsedDocument();
  });
  defineGetter(xhr, 'responseText', () => {
    if (responseType !== '' && responseType !== 'text') throw invalidState('responseText', responseType);
    return readyState >= 3 ? ttml : '';
  });
  defineGetter(xhr, 'responseXML', () => {
    if (responseType !== '' && responseType !== 'document') throw invalidState('responseXML', responseType);
    return readyState >= 4 ? parsedDocument() : null;
  });
  defineMethod(xhr, 'getResponseHeader', (name) =>
    readyState >= 2 ? headers[String(name).toLowerCase()] ?? null : null
  );
  defineMethod(xhr, 'getAllResponseHeaders', () =>
    readyState >= 2
      ? Object.entries(headers)
          .map(([key, value]) => `${key}: ${value}\r\n`)
          .join('')
      : ''
  );

  const progress = (type) =>
    new ProgressEvent(type, { lengthComputable: true, loaded: byteLength, total: byteLength });
  const advance = (state) => {
    readyState = state;
    xhr.dispatchEvent(new Event('readystatechange'));
  };

  advance(2);
  advance(3);
  xhr.dispatchEvent(progress('progress'));
  advance(4);
  xhr.dispatchEvent(progress('load'));
  xhr.dispatchEvent(progress('loadend'));
}

function emulateAbort(xhr) {
  let readyState = 4;
  emulatedXhrs.add(xhr);
  defineGetter(xhr, 'readyState', () => readyState);
  defineGetter(xhr, 'status', () => 0);
  defineGetter(xhr, 'statusText', () => '');
  xhr.dispatchEvent(new Event('readystatechange'));
  xhr.dispatchEvent(new ProgressEvent('abort'));
  xhr.dispatchEvent(new ProgressEvent('loadend'));
  readyState = 0;
}

// Native responseURL is always absolute; only used for reporting, never for the request itself.
function absoluteUrl(url) {
  try {
    return new URL(url, window.location.href).href;
  } catch {
    return url;
  }
}

function fetchSourceTtml(xhr, request) {
  request.controller = new AbortController();
  return fetchText(request.cleanUrl, {
    method: request.method,
    headers: request.headers,
    credentials: xhr.withCredentials ? 'include' : 'same-origin',
    signal: request.controller.signal,
  });
}

// Reuses the prefetched record when there is one; otherwise starts translating from the URL
// Cadmium asked for. Resolves null when no source TTML could be obtained.
async function translationForRequest(xhr, request) {
  const key = memoryKeyFor(request.tag);
  if (!key) log.debug('memory: manifest had no movie id, no reuse for this track');

  const existing = key ? trackTranslations.get(key) : undefined;
  if (existing) {
    try {
      await existing.ready;
      log.debug(
        `request: reusing translation started earlier (${existing.isFinished ? 'finished' : `${existing.translatedCount()}/${existing.cues.length} so far`})`
      );
      return existing;
    } catch {
      forgetTranslation(key, existing);
    }
  }

  const record = createTrackTranslation(request.tag, () => fetchSourceTtml(xhr, request));
  rememberTranslation(key, record);
  try {
    await record.ready;
    return record;
  } catch (err) {
    forgetTranslation(key, record);
    if (!request.aborted) log.warn('subtitle fetch failed, handing the request back to the native XHR:', err);
    return null;
  }
}

async function serveInterceptedRequest(xhr, request, body) {
  request.mode = 'emulated';
  const { tag } = request;
  const requestedAt = performance.now();
  log.debug(
    `request: Cadmium asked for translated track (movie ${tag.movieId || '?'}, source track ${tag.sourceTrackId || '?'}, responseType "${xhr.responseType}")`
  );

  const record = await translationForRequest(xhr, request);
  if (!record) {
    if (request.aborted) return;
    request.mode = 'native';
    nativeSend.call(xhr, body);
    return;
  }

  if (!record.isFinished) {
    log.debug(`hold: waiting up to ${HOLD_LIMIT_MS}ms for the translation to finish`);
    await Promise.race([record.finished, new Promise((resolve) => setTimeout(resolve, HOLD_LIMIT_MS))]);
  }

  // Aborted, or Cadmium reused this XHR object with a new open() while we were translating.
  if (request.aborted || interceptedRequests.get(xhr) !== request) {
    log.debug('request: dropped, Cadmium aborted or reused the XHR');
    return;
  }

  const ttml = renderTranslation(record);
  log.debug(
    record.complete
      ? `serve: COMPLETE, ${record.cues.length} cues, ${elapsedSince(requestedAt)} after the request`
      : `serve: PARTIAL, ${record.translatedCount()}/${record.cues.length} cues translated when the ${HOLD_LIMIT_MS}ms hold ran out (reload for the full track)`
  );
  request.settled = true;
  fulfillXhr(xhr, absoluteUrl(request.cleanUrl), ttml);
}

xhrProto.open = function open(method, url, ...rest) {
  clearEmulatedState(this);
  const tag = url == null ? null : readTranslateTag(String(url));
  if (!tag) {
    interceptedRequests.delete(this);
    return nativeOpen.call(this, method, url, ...rest);
  }
  const cleanUrl = stripTranslateTag(String(url));
  interceptedRequests.set(this, {
    method: String(method || 'GET').toUpperCase(),
    cleanUrl,
    tag,
    headers: [],
    mode: null,
    aborted: false,
    settled: false,
    controller: null,
  });
  return nativeOpen.call(this, method, cleanUrl, ...rest);
};

xhrProto.setRequestHeader = function setRequestHeader(name, value) {
  interceptedRequests.get(this)?.headers.push([String(name), String(value)]);
  return nativeSetRequestHeader.call(this, name, value);
};

xhrProto.send = function send(body) {
  const request = interceptedRequests.get(this);
  if (!request || !EMULATED_RESPONSE_TYPES.has(this.responseType)) {
    return nativeSend.apply(this, arguments);
  }
  serveInterceptedRequest(this, request, body);
};

xhrProto.abort = function abort() {
  const request = interceptedRequests.get(this);
  if (request?.mode === 'emulated' && !request.settled && !request.aborted) {
    request.aborted = true;
    request.controller?.abort();
    log.debug('request: Cadmium aborted the translated track request');
    emulateAbort(this);
  }
  return nativeAbort.apply(this, arguments);
};
