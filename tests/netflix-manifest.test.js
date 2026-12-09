import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SYNTHETIC_ID_MARK,
  findNativeTrack,
  injectSyntheticTracks,
  isSyntheticTrack,
  pickSourceTrack,
  readTranslateTag,
  stripTranslateTag,
  toProviderLanguage,
} from '../src/shared/netflix-manifest.js';

const SIGNED_URL =
  'https://ipv4-c001-del001-ix.1.oca.nflxvideo.net/?o=1&v=12&e=1765300000&t=aB%2Fc~D-_e%3D%3D';

function track(overrides = {}) {
  return {
    language: 'ja',
    languageDescription: 'Japanese',
    trackType: 'PRIMARY',
    isForcedNarrative: false,
    isNoneTrack: false,
    new_track_id: 'T:1:ja',
    id: 'id-ja',
    isLanguageLeftToRight: true,
    ttDownloadables: {
      'imsc1.1': { downloadUrls: { 101: SIGNED_URL } },
      'dfxp-ls-sdh': { downloadUrls: { 101: `${SIGNED_URL}&p=dfxp` } },
      'webvtt-lssdh-ios8': { downloadUrls: { 101: `${SIGNED_URL}&p=vtt` } },
      'nflx-cmisc': { downloadUrls: { 101: `${SIGNED_URL}&p=img` }, isImage: true },
    },
    ...overrides,
  };
}

function manifest(tracks) {
  return { result: { movieId: 81234567, timedtexttracks: tracks } };
}

test('pickSourceTrack prefers PRIMARY over ASSISTIVE over FORCED and skips unusable tracks', () => {
  const forced = track({ new_track_id: 'forced', trackType: 'FORCED', isForcedNarrative: true });
  const sdh = track({ new_track_id: 'sdh', trackType: 'ASSISTIVE' });
  const primary = track({ new_track_id: 'primary' });
  const notHydrated = track({ new_track_id: 'lazy', ttDownloadables: {} });
  const off = track({ new_track_id: 'off', isNoneTrack: true });

  assert.equal(pickSourceTrack([off, notHydrated, forced, sdh, primary], 'en').new_track_id, 'primary');
  assert.equal(pickSourceTrack([forced, sdh], 'en').new_track_id, 'sdh');
  assert.equal(pickSourceTrack([forced, off], 'en').new_track_id, 'forced');
  assert.equal(pickSourceTrack([off, notHydrated], 'en'), null);
});

test('pickSourceTrack avoids translating a track that is already in the target language', () => {
  const english = track({ new_track_id: 'en', language: 'en' });
  const japanese = track({ new_track_id: 'ja', language: 'ja' });
  assert.equal(pickSourceTrack([english, japanese], 'en').new_track_id, 'ja');
});

test('injectSyntheticTracks clones the source with one tagged TTML profile and reports prefetch info', () => {
  const payload = manifest([track()]);
  const results = injectSyntheticTracks(payload, { targetLang: 'ar', targetLabel: 'Arabic' });
  assert.deepEqual(results, [
    {
      status: 'injected',
      tag: { targetLang: 'ar', sourceLang: 'ja', sourceTrackId: 'T:1:ja', movieId: '81234567' },
      profile: 'imsc1.1',
      sourceUrl: SIGNED_URL,
    },
  ]);

  const tracks = payload.result.timedtexttracks;
  assert.equal(tracks.length, 2);
  const synthetic = tracks[1];
  assert.ok(isSyntheticTrack(synthetic));
  assert.equal(synthetic.new_track_id, `T:1:ja${SYNTHETIC_ID_MARK}ar`);
  assert.equal(synthetic.id, `id-ja${SYNTHETIC_ID_MARK}ar`);
  assert.equal(synthetic.language, 'ar');
  assert.equal(synthetic.languageDescription, 'Arabic [Translated]');
  assert.equal(synthetic.isLanguageLeftToRight, false);
  assert.deepEqual(Object.keys(synthetic.ttDownloadables), ['imsc1.1']);

  const url = synthetic.ttDownloadables['imsc1.1'].downloadUrls[101];
  assert.deepEqual(readTranslateTag(url), {
    targetLang: 'ar',
    sourceLang: 'ja',
    sourceTrackId: 'T:1:ja',
    movieId: '81234567',
  });
  assert.equal(stripTranslateTag(url), SIGNED_URL);

  // The source track is untouched.
  assert.equal(tracks[0].ttDownloadables['imsc1.1'].downloadUrls[101], SIGNED_URL);
  assert.ok(tracks[0].ttDownloadables['nflx-cmisc']);
});

test('injectSyntheticTracks is idempotent across repeated parses', () => {
  const payload = manifest([track()]);
  injectSyntheticTracks(payload, { targetLang: 'en', targetLabel: 'English' });
  const roundTripped = JSON.parse(JSON.stringify(payload));
  assert.deepEqual(injectSyntheticTracks(roundTripped, { targetLang: 'en', targetLabel: 'English' }), [
    { status: 'already-injected' },
  ]);
  assert.equal(roundTripped.result.timedtexttracks.length, 2);
});

test('injectSyntheticTracks supports the urls[] downloadable shape', () => {
  const payload = manifest([
    track({ ttDownloadables: { 'imsc1.1': { urls: [{ cdn_id: 7, url: SIGNED_URL }] } } }),
  ]);
  injectSyntheticTracks(payload, { targetLang: 'en', targetLabel: 'English' });
  const entry = payload.result.timedtexttracks[1].ttDownloadables['imsc1.1'].urls[0];
  assert.equal(entry.cdn_id, 7);
  assert.equal(readTranslateTag(entry.url).targetLang, 'en');
});

test('payloads without usable tracks are left alone', () => {
  const options = { targetLang: 'en', targetLabel: 'English' };
  assert.deepEqual(injectSyntheticTracks(manifest([track({ isNoneTrack: true })]), options), [
    { status: 'no-source' },
  ]);
  assert.deepEqual(injectSyntheticTracks({ unrelated: [1, 2, 3] }, options), []);
});

test('falls back to another TTML profile and never offers WebVTT-only tracks', () => {
  const options = { targetLang: 'en', targetLabel: 'English' };
  const dfxpOnly = manifest([
    track({ ttDownloadables: { 'dfxp-ls-sdh': { downloadUrls: { 1: SIGNED_URL } } } }),
  ]);
  assert.equal(injectSyntheticTracks(dfxpOnly, options)[0].profile, 'dfxp-ls-sdh');

  const vttOnly = manifest([
    track({ ttDownloadables: { 'webvtt-lssdh-ios8': { downloadUrls: { 1: SIGNED_URL } } } }),
  ]);
  assert.deepEqual(injectSyntheticTracks(vttOnly, options), [{ status: 'no-source' }]);
});

test('no translated track when Netflix already has the target language, SDH included', () => {
  const options = { targetLang: 'en', targetLabel: 'English' };
  const withSdh = manifest([
    track(),
    track({ language: 'en', languageDescription: 'English (CC)', trackType: 'ASSISTIVE', ttDownloadables: {} }),
  ]);
  assert.deepEqual(injectSyntheticTracks(withSdh, options), [
    { status: 'native-exists', label: 'English (CC)' },
  ]);
  assert.equal(withSdh.result.timedtexttracks.length, 2);

  const forcedOnly = manifest([
    track(),
    track({ language: 'en', trackType: 'FORCED', isForcedNarrative: true }),
  ]);
  assert.equal(injectSyntheticTracks(forcedOnly, options)[0].status, 'injected');
});

test('findNativeTrack maps Netflix regional codes onto target languages', () => {
  const tracks = [
    track({ language: 'pt-BR', new_track_id: 'br' }),
    track({ language: 'zh-Hant', new_track_id: 'hant' }),
    track({ language: 'es-ES', new_track_id: 'castilian' }),
  ];
  assert.equal(findNativeTrack(tracks, 'pt')?.new_track_id, 'br');
  assert.equal(findNativeTrack(tracks, 'pt-PT'), null);
  assert.equal(findNativeTrack(tracks, 'zh-TW')?.new_track_id, 'hant');
  assert.equal(findNativeTrack(tracks, 'zh-CN'), null);
  assert.equal(findNativeTrack(tracks, 'es')?.new_track_id, 'castilian');
  assert.equal(findNativeTrack([track({ language: 'pt' })], 'pt-PT')?.language, 'pt');
});

test('stripTranslateTag only removes our params and never re-encodes the signed query', () => {
  assert.equal(stripTranslateTag(`${SIGNED_URL}&__ext_translate=en&__ext_tid=x`), SIGNED_URL);
  assert.equal(stripTranslateTag('https://cdn.test/?__ext_translate=en'), 'https://cdn.test/');
  assert.equal(
    stripTranslateTag('https://cdn.test/?a=1&__ext_translate=en&b=%2F#frag'),
    'https://cdn.test/?a=1&b=%2F#frag'
  );
  assert.equal(stripTranslateTag(SIGNED_URL), SIGNED_URL);
  assert.equal(readTranslateTag(SIGNED_URL), null);
});

test('toProviderLanguage maps Netflix codes to translation API codes', () => {
  assert.equal(toProviderLanguage('zh-Hans'), 'zh-CN');
  assert.equal(toProviderLanguage('zh-Hant'), 'zh-TW');
  assert.equal(toProviderLanguage('es-ES'), 'es');
  assert.equal(toProviderLanguage('pt-BR'), 'pt');
  assert.equal(toProviderLanguage(''), 'auto');
});
