import { baseLanguage, isRightToLeft } from './constants.js';

export const MANIFEST_MARKER = 'timedtexttracks';
export const SYNTHETIC_ID_MARK = '__ext_tr_';
export const TRANSLATED_LABEL_SUFFIX = '[Translated]';

const TAG_PREFIX = '__ext_';
const TRANSLATE_PARAM = `${TAG_PREFIX}translate`;
const MAX_WALK_DEPTH = 6;

// ---- Track discovery ----

export function findTrackContainers(root) {
  const containers = [];
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > MAX_WALK_DEPTH) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (Array.isArray(node.timedtexttracks)) {
      containers.push(node);
      return;
    }
    for (const value of Object.values(node)) visit(value, depth + 1);
  };
  visit(root, 0);
  return containers;
}

export function isSyntheticTrack(track) {
  return String(track?.new_track_id ?? '').includes(SYNTHETIC_ID_MARK);
}

// Only TTML-family profiles can be parsed and rewritten. This excludes WebVTT and the bitmap
// profiles (nflx-cmisc).
const TTML_PROFILE_PATTERN = /imsc|dfxp|ttml|simplesdh/i;
const PREFERRED_PROFILE_PATTERN = /imsc1\.1/i;

function downloadUrlsOf(downloadable) {
  if (downloadable?.downloadUrls && typeof downloadable.downloadUrls === 'object') {
    return Object.values(downloadable.downloadUrls).filter((url) => typeof url === 'string');
  }
  if (Array.isArray(downloadable?.urls)) {
    return downloadable.urls.map((entry) => entry?.url).filter((url) => typeof url === 'string');
  }
  return [];
}

function ttmlProfilesOf(track) {
  return Object.entries(track?.ttDownloadables ?? {}).filter(
    ([profile, downloadable]) =>
      TTML_PROFILE_PATTERN.test(profile) &&
      downloadable?.isImage !== true &&
      downloadUrlsOf(downloadable).length > 0
  );
}

// The synthetic track offers exactly one profile so the file prefetched at manifest time is the
// same file Cadmium later requests.
function preferredProfileOf(track) {
  const profiles = ttmlProfilesOf(track);
  return profiles.find(([profile]) => PREFERRED_PROFILE_PATTERN.test(profile)) ?? profiles[0] ?? null;
}

function sourceTrackRank(track, targetLang) {
  const typeRank = isForcedTrack(track) ? 4 : track.trackType === 'ASSISTIVE' ? 2 : 0;
  const sameLanguagePenalty = baseLanguage(track.language) === baseLanguage(targetLang) ? 1 : 0;
  return typeRank + sameLanguagePenalty;
}

// Order of preference: PRIMARY, then ASSISTIVE (SDH/CC), then FORCED; a track already in the
// target language loses ties. Non-hydrated tracks have no download URLs and are skipped.
export function pickSourceTrack(tracks, targetLang) {
  const usable = tracks.filter(
    (track) =>
      track &&
      !track.isNoneTrack &&
      !isSyntheticTrack(track) &&
      preferredProfileOf(track) !== null
  );
  if (usable.length === 0) return null;
  return usable.reduce((best, track) =>
    sourceTrackRank(track, targetLang) < sourceTrackRank(best, targetLang) ? track : best
  );
}

// ---- URL tagging ----

export function buildTranslateTag({ targetLang, sourceLang, sourceTrackId, movieId }) {
  return [
    [TRANSLATE_PARAM, targetLang],
    [`${TAG_PREFIX}src`, sourceLang],
    [`${TAG_PREFIX}tid`, sourceTrackId],
    [`${TAG_PREFIX}mid`, movieId],
  ]
    .filter(([, value]) => value != null && value !== '')
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
    .join('&');
}

export function appendTag(url, tag) {
  return `${url}${url.includes('?') ? '&' : '?'}${tag}`;
}

function splitUrl(url) {
  const hashIndex = url.indexOf('#');
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex);
  const queryIndex = beforeHash.indexOf('?');
  if (queryIndex === -1) return { base: beforeHash, query: null, hash };
  return { base: beforeHash.slice(0, queryIndex), query: beforeHash.slice(queryIndex + 1), hash };
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function readTranslateTag(url) {
  const { query } = splitUrl(String(url));
  if (!query) return null;
  const fields = {};
  for (const part of query.split('&')) {
    if (!part.startsWith(TAG_PREFIX)) continue;
    const separator = part.indexOf('=');
    const key = part.slice(TAG_PREFIX.length, separator === -1 ? undefined : separator);
    fields[key] = separator === -1 ? '' : safeDecode(part.slice(separator + 1));
  }
  if (!fields.translate) return null;
  return {
    targetLang: fields.translate,
    sourceLang: fields.src || 'auto',
    sourceTrackId: fields.tid || '',
    movieId: fields.mid || '',
  };
}

// String surgery instead of URL/URLSearchParams: re-serializing would normalize the encoding of
// Netflix's own params and invalidate the signed CDN URL.
export function stripTranslateTag(url) {
  const { base, query, hash } = splitUrl(String(url));
  if (query == null) return String(url);
  const kept = query.split('&').filter((part) => !part.startsWith(TAG_PREFIX));
  const keptQuery = kept.join('&');
  return `${base}${keptQuery ? `?${keptQuery}` : ''}${hash}`;
}

// ---- Synthetic track ----

// Netflix uses region-tagged codes like zh-Hans / es-ES; translation APIs want plainer codes.
export function toProviderLanguage(netflixLang) {
  const lower = String(netflixLang || '').toLowerCase();
  if (!lower) return 'auto';
  if (lower.startsWith('zh-hant') || lower === 'zh-tw' || lower === 'zh-hk') return 'zh-TW';
  if (lower.startsWith('zh')) return 'zh-CN';
  return baseLanguage(lower);
}

// Maps a Netflix track language onto the extension's target-language codes. Portuguese is the
// one split that matters: the "pt" target means Brazilian, and Netflix tags Brazilian as pt-BR.
function asTargetLanguage(netflixLang) {
  const lower = String(netflixLang || '').toLowerCase();
  if (lower === 'pt-br') return 'pt';
  if (lower === 'pt' || lower.startsWith('pt-')) return 'pt-PT';
  return toProviderLanguage(lower);
}

function isForcedTrack(track) {
  return track.isForcedNarrative === true || track.trackType === 'FORCED';
}

// A full (non-forced) Netflix track in the target language, regular or SDH/CC, hydrated or not.
// Forced narratives only cover foreign-language signs and lines, so they do not count.
export function findNativeTrack(tracks, targetLang) {
  return (
    tracks.find(
      (track) =>
        track &&
        !track.isNoneTrack &&
        !isSyntheticTrack(track) &&
        !isForcedTrack(track) &&
        asTargetLanguage(track.language) === targetLang
    ) ?? null
  );
}

function tagDownloadable(downloadable, tag) {
  const tagged = { ...downloadable };
  if (downloadable.downloadUrls && typeof downloadable.downloadUrls === 'object') {
    tagged.downloadUrls = Object.fromEntries(
      Object.entries(downloadable.downloadUrls).map(([cdnId, url]) => [
        cdnId,
        typeof url === 'string' ? appendTag(url, tag) : url,
      ])
    );
  }
  if (Array.isArray(downloadable.urls)) {
    tagged.urls = downloadable.urls.map((entry) =>
      typeof entry?.url === 'string' ? { ...entry, url: appendTag(entry.url, tag) } : entry
    );
  }
  return tagged;
}

function translateTagFor(source, { targetLang, movieId }) {
  return {
    targetLang,
    sourceLang: toProviderLanguage(source.language),
    sourceTrackId: String(source.new_track_id ?? source.id ?? ''),
    movieId: movieId == null ? '' : String(movieId),
  };
}

/**
 * @returns {{track: object, tag: object, profile: string, sourceUrl: string}}
 */
export function buildSyntheticTrack(source, { targetLang, targetLabel, movieId = '' }) {
  const suffix = `${SYNTHETIC_ID_MARK}${targetLang}`;
  const track = structuredClone(source);
  const tag = translateTagFor(source, { targetLang, movieId });
  const [profile, downloadable] = preferredProfileOf(source);

  track.new_track_id = `${tag.sourceTrackId}${suffix}`;
  if (source.id != null) track.id = `${source.id}${suffix}`;
  track.language = targetLang;
  track.languageDescription = `${targetLabel} ${TRANSLATED_LABEL_SUFFIX}`;
  track.trackType = 'PRIMARY';
  track.isForcedNarrative = false;
  track.isNoneTrack = false;
  if ('isLanguageLeftToRight' in track) track.isLanguageLeftToRight = !isRightToLeft(targetLang);
  if ('rawTrackType' in track) track.rawTrackType = 'subtitles';
  track.ttDownloadables = { [profile]: tagDownloadable(downloadable, buildTranslateTag(tag)) };

  return { track, tag, profile, sourceUrl: downloadUrlsOf(downloadable)[0] };
}

/**
 * Mutates `root` in place and reports one result per subtitle track list found. Idempotent: a
 * list that already holds a synthetic track is skipped, so a payload passing through both
 * Response.text and JSON.parse is injected once.
 *
 * @returns {Array<{status: 'injected', tag: object, profile: string, sourceUrl: string}
 *   | {status: 'native-exists', label: string}
 *   | {status: 'already-injected' | 'no-source'}>}
 */
export function injectSyntheticTracks(root, { targetLang, targetLabel }) {
  return findTrackContainers(root).map((container) => {
    const tracks = container.timedtexttracks;
    if (tracks.some(isSyntheticTrack)) return { status: 'already-injected' };
    const native = findNativeTrack(tracks, targetLang);
    if (native) {
      return { status: 'native-exists', label: String(native.languageDescription ?? native.language) };
    }
    const source = pickSourceTrack(tracks, targetLang);
    if (!source) return { status: 'no-source' };
    const movieId = container.movieId ?? container.viewableId ?? '';
    const { track, ...rest } = buildSyntheticTrack(source, { targetLang, targetLabel, movieId });
    tracks.push(track);
    return { status: 'injected', ...rest };
  });
}
