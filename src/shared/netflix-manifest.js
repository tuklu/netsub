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

// Image-based subtitle profiles (nflx-cmisc) are bitmap archives, not text we can translate.
function isImageProfile(profile, downloadable) {
  return /cmisc/i.test(profile) || downloadable?.isImage === true;
}

function downloadUrlsOf(downloadable) {
  if (downloadable?.downloadUrls && typeof downloadable.downloadUrls === 'object') {
    return Object.values(downloadable.downloadUrls).filter((url) => typeof url === 'string');
  }
  if (Array.isArray(downloadable?.urls)) {
    return downloadable.urls.map((entry) => entry?.url).filter((url) => typeof url === 'string');
  }
  return [];
}

function textProfilesOf(track) {
  return Object.entries(track?.ttDownloadables ?? {}).filter(
    ([profile, downloadable]) =>
      downloadable && !isImageProfile(profile, downloadable) && downloadUrlsOf(downloadable).length > 0
  );
}

function sourceTrackRank(track, targetLang) {
  const isForced = track.isForcedNarrative === true || track.trackType === 'FORCED';
  const typeRank = isForced ? 4 : track.trackType === 'ASSISTIVE' ? 2 : 0;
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
      textProfilesOf(track).length > 0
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

export function buildSyntheticTrack(source, { targetLang, targetLabel, movieId = '' }) {
  const suffix = `${SYNTHETIC_ID_MARK}${targetLang}`;
  const track = structuredClone(source);
  const sourceTrackId = source.new_track_id ?? source.id ?? '';

  track.new_track_id = `${sourceTrackId}${suffix}`;
  if (source.id != null) track.id = `${source.id}${suffix}`;
  track.language = targetLang;
  track.languageDescription = `${targetLabel} ${TRANSLATED_LABEL_SUFFIX}`;
  track.trackType = 'PRIMARY';
  track.isForcedNarrative = false;
  track.isNoneTrack = false;
  if ('isLanguageLeftToRight' in track) track.isLanguageLeftToRight = !isRightToLeft(targetLang);
  if ('rawTrackType' in track) track.rawTrackType = 'subtitles';

  const tag = buildTranslateTag({
    targetLang,
    sourceLang: toProviderLanguage(source.language),
    sourceTrackId,
    movieId,
  });
  track.ttDownloadables = Object.fromEntries(
    textProfilesOf(source).map(([profile, downloadable]) => [profile, tagDownloadable(downloadable, tag)])
  );
  return track;
}

// Mutates `root` in place. Idempotent: a container that already holds a synthetic track is
// skipped, so the same payload passing through Response.text and JSON.parse is injected once.
export function injectSyntheticTracks(root, { targetLang, targetLabel }) {
  let injected = 0;
  for (const container of findTrackContainers(root)) {
    const tracks = container.timedtexttracks;
    if (tracks.some(isSyntheticTrack)) continue;
    const source = pickSourceTrack(tracks, targetLang);
    if (!source) continue;
    const movieId = container.movieId ?? container.viewableId ?? '';
    tracks.push(buildSyntheticTrack(source, { targetLang, targetLabel, movieId }));
    injected++;
  }
  return injected;
}
