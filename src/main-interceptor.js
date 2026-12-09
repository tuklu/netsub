/**
 * MAIN world, document_start.
 *
 * 1. Manifest hook: adds a synthetic "<Lang> [Translated]" entry to every `timedtexttracks`
 *    payload so Netflix's own menu lists it and Cadmium renders it natively.
 * 2. XHR hook: when Cadmium downloads that track (URL carries the __ext_ tag), fetch the real
 *    TTML from the clean signed URL, translate it, and fulfill the original XHR object.
 *
 * Delivery: the XHR is fulfilled as soon as the batch around the playhead is translated (or
 * FIRST_BATCH_WAIT_MS passes); untranslated cues keep their source text. When the background job
 * finishes, the track is re-selected through the player API and the re-download is served from
 * memory. Any failure serves the original TTML so subtitles never break.
 */
import {
  JOB_EVENT,
  MSG,
  TO_BRIDGE,
  TO_MAIN,
  isBridgeMessage,
  postBridgeMessage,
} from './shared/bridge-protocol.js';
import {
  MANIFEST_MARKER,
  SYNTHETIC_ID_MARK,
  TRANSLATED_LABEL_SUFFIX,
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

const FIRST_BATCH_WAIT_MS = 4000;
const COMPLETED_TTML_LIMIT = 6;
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
    if (settings?.debug) console.info('[netsub]', ...args);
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
const completedTtml = new Map();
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
    if (previous && previous.provider !== payload?.provider) completedTtml.clear();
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
    const injected = injectSyntheticTracks(payload, {
      targetLang: settings.targetLang,
      targetLabel: settings.targetLabel,
    });
    if (injected > 0) log.debug(`manifest: added "${settings.targetLabel} [Translated]" track via ${via}`);
    return injected > 0;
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

function memoryKeyFor(tag) {
  return tag.movieId && tag.sourceTrackId ? `${tag.movieId}|${tag.sourceTrackId}|${tag.targetLang}` : null;
}

function rememberCompleted(key, ttml) {
  if (!key) return;
  completedTtml.delete(key);
  completedTtml.set(key, ttml);
  while (completedTtml.size > COMPLETED_TTML_LIMIT) {
    completedTtml.delete(completedTtml.keys().next().value);
  }
}

async function translateTtml(sourceText, tag) {
  const doc = parseTtml(sourceText);
  const cues = extractCues(doc);
  if (cues.length === 0) return sourceText;

  const startedAt = performance.now();
  const translations = new Array(cues.length).fill(null);
  const translatedCount = () => translations.filter(Boolean).length;
  log.debug(`translate: ${cues.length} cues, ${tag.sourceLang} -> ${tag.targetLang}, provider ${settings?.provider ?? '?'}`);
  const render = () => {
    try {
      translations.forEach((text, i) => {
        if (text) applyCueTranslation(cues[i], text);
      });
      return serializeTtml(doc, sourceText);
    } catch (err) {
      log.warn('TTML rewrite failed, serving original:', err);
      return sourceText;
    }
  };

  return new Promise((resolve) => {
    let delivered = false;
    const deliver = (reason) => {
      if (delivered) return;
      delivered = true;
      clearTimeout(timer);
      log.debug(`serve: PARTIAL (${reason}) ${translatedCount()}/${cues.length} cues translated after ${elapsedSince(startedAt)}`);
      resolve(render());
    };
    const timer = setTimeout(() => deliver(`no playhead batch within ${FIRST_BATCH_WAIT_MS}ms`), FIRST_BATCH_WAIT_MS);

    startTranslationJob(
      {
        baseKey: `${tag.sourceTrackId}|${fingerprintCues(cues)}`,
        sourceLang: tag.sourceLang,
        targetLang: tag.targetLang,
        movieId: tag.movieId,
        cues: cues.map((cue) => ({
          text: cueText(cue),
          beginTicks: cue.beginTicks,
          endTicks: cue.endTicks,
        })),
      },
      (event) => {
        if (event?.type === JOB_EVENT.BATCH) {
          for (const [i, text] of event.entries) translations[i] = text;
          if (event.priority) deliver('playhead batch ready');
        } else if (event?.type === JOB_EVENT.DONE) {
          event.translations.forEach((text, i) => {
            translations[i] = text;
          });
          const deliveredPartial = delivered;
          delivered = true;
          clearTimeout(timer);
          const full = render();
          rememberCompleted(memoryKeyFor(tag), full);
          const origin = event.fromCache ? 'extension cache' : 'fresh translation';
          if (deliveredPartial) {
            log.debug(`background: all ${cues.length} cues done after ${elapsedSince(startedAt)}, refreshing track`);
            refreshTranslatedTrack(tag);
          } else {
            log.debug(`serve: COMPLETE from ${origin}, ${cues.length} cues in ${elapsedSince(startedAt)}`);
            resolve(full);
          }
        } else if (event?.type === JOB_EVENT.FAILED) {
          log.warn('translation job failed:', event.message);
          deliver('job failed');
        }
      }
    );
  });
}

// ---- Native track refresh ----

function getActivePlayer() {
  try {
    const videoPlayer = window.netflix?.appContext?.state?.playerApp?.getAPI?.()?.videoPlayer;
    const sessionIds = videoPlayer?.getAllPlayerSessionIds?.() ?? [];
    const sessionId = sessionIds.find((id) => String(id).startsWith('watch')) ?? sessionIds.at(-1);
    return sessionId ? videoPlayer.getVideoPlayerBySessionId(sessionId) : null;
  } catch {
    return null;
  }
}

function isTranslatedPlayerTrack(track) {
  if (!track) return false;
  const ids = [track.trackId, track.new_track_id, track.id];
  return (
    ids.some((id) => String(id ?? '').includes(SYNTHETIC_ID_MARK)) ||
    String(track.displayName ?? '').endsWith(TRANSLATED_LABEL_SUFFIX)
  );
}

// Switching away and back makes Cadmium request the track again; that request is answered from
// completedTtml without touching the network.
async function refreshTranslatedTrack(tag) {
  const player = getActivePlayer();
  if (!player) {
    log.debug('refresh: skipped, player API not found');
    return;
  }
  try {
    const playingMovieId = String(player.getMovieId?.() ?? '');
    if (tag.movieId && playingMovieId && playingMovieId !== String(tag.movieId)) {
      log.debug(`refresh: skipped, now playing ${playingMovieId} not ${tag.movieId}`);
      return;
    }
    const active = player.getTimedTextTrack?.();
    if (!isTranslatedPlayerTrack(active)) {
      log.debug('refresh: skipped, translated track is not selected');
      return;
    }
    const tracks = player.getTimedTextTrackList?.() ?? [];
    const detour =
      tracks.find((track) => track?.isNoneTrack) ??
      tracks.find((track) => track && !isTranslatedPlayerTrack(track));
    if (!detour) {
      log.debug('refresh: skipped, no other track to switch through');
      return;
    }
    log.debug(`refresh: switching to "${detour.displayName ?? 'Off'}" and back; expect a "request" line next`);
    await player.setTimedTextTrack(detour);
    await player.setTimedTextTrack(active);
  } catch (err) {
    log.warn('native track refresh failed:', err);
  }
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

async function fetchSourceTtml(xhr, request) {
  request.controller = new AbortController();
  const response = await nativeFetch.call(window, request.cleanUrl, {
    method: request.method,
    headers: request.headers,
    credentials: xhr.withCredentials ? 'include' : 'same-origin',
    signal: request.controller.signal,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return nativeResponseText.call(response);
}

async function serveInterceptedRequest(xhr, request, body) {
  request.mode = 'emulated';
  const { tag } = request;
  log.debug(
    `request: Cadmium asked for translated track (movie ${tag.movieId || '?'}, source track ${tag.sourceTrackId || '?'}, responseType "${xhr.responseType}")`
  );
  const memoryKey = memoryKeyFor(tag);
  let ttml = memoryKey ? completedTtml.get(memoryKey) : undefined;
  if (!memoryKey) log.debug('memory: manifest had no movie id, page memory disabled for this track');

  if (ttml !== undefined) {
    log.debug('serve: COMPLETE from page memory, no network request');
  } else {
    let sourceText;
    try {
      const fetchStartedAt = performance.now();
      sourceText = await fetchSourceTtml(xhr, request);
      log.debug(`network: fetched source TTML from CDN (${sourceText.length} chars) in ${elapsedSince(fetchStartedAt)}`);
    } catch (err) {
      if (request.aborted) return;
      log.warn('subtitle fetch failed, handing the request back to the native XHR:', err);
      request.mode = 'native';
      nativeSend.call(xhr, body);
      return;
    }
    try {
      ttml = await translateTtml(sourceText, request.tag);
    } catch (err) {
      log.warn('translation unavailable, serving original TTML:', err);
      ttml = sourceText;
    }
  }

  // Aborted, or Cadmium reused this XHR object with a new open() while we were translating.
  if (request.aborted || interceptedRequests.get(xhr) !== request) {
    log.debug('request: dropped, Cadmium aborted or reused the XHR');
    return;
  }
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
