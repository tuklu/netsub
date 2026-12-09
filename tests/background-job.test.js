import test from 'node:test';
import assert from 'node:assert/strict';
import { JOB_EVENT, JOB_PORT_NAME, PORT_MSG } from '../src/shared/bridge-protocol.js';

const SECOND = 10_000_000;
const stores = { sync: {}, local: {} };
const listeners = {};
let translateRequests = 0;

function storageArea(name) {
  const store = stores[name];
  return {
    get: async (keys) => {
      if (keys === null) return structuredClone(store);
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in store).map((k) => [k, structuredClone(store[k])]));
    },
    set: async (items) => Object.assign(store, structuredClone(items)),
    remove: async (keys) => [].concat(keys).forEach((k) => delete store[k]),
  };
}

globalThis.chrome = {
  storage: { sync: storageArea('sync'), local: storageArea('local') },
  runtime: {
    onConnect: { addListener: (fn) => (listeners.connect = fn) },
    onMessage: { addListener: (fn) => (listeners.message = fn) },
    onInstalled: { addListener: (fn) => (listeners.installed = fn) },
  },
  tabs: { onRemoved: { addListener: () => {} } },
};

// Keyless Google endpoint: echo every non-marker line wrapped as T(...).
let throttled = false;

globalThis.fetch = async (url) => {
  translateRequests++;
  if (throttled) {
    return { ok: false, status: 429, statusText: 'Too Many Requests', text: async () => '<html>Sorry...</html>' };
  }
  const q = new URL(url).searchParams.get('q');
  const translated = q
    .split('\n')
    .map((line) => (/^⟦\d+⟧$/.test(line) ? line : `T(${line})`))
    .join('\n');
  return { ok: true, status: 200, json: async () => [[[translated, q]]] };
};

await import('../src/background.js');

function makeCues(count) {
  return Array.from({ length: count }, (_, i) => ({
    text: `line ${i}`,
    beginTicks: i * 2 * SECOND,
    endTicks: (i * 2 + 1) * SECOND,
  }));
}

function runJob(startMessage, tabId = 1) {
  return new Promise((resolve) => {
    const events = [];
    const port = {
      name: JOB_PORT_NAME,
      sender: { tab: { id: tabId } },
      onMessage: { addListener: (fn) => (port.deliver = fn) },
      onDisconnect: { addListener: () => {} },
      postMessage: (event) => {
        events.push(event);
        if (event.type === JOB_EVENT.DONE || event.type === JOB_EVENT.FAILED) resolve(events);
      },
    };
    listeners.connect(port);
    port.deliver({ type: PORT_MSG.START, ...startMessage });
  });
}

function sendMessage(message) {
  return new Promise((resolve) => listeners.message(message, {}, resolve));
}

const START = {
  baseKey: 'T1|fp',
  sourceLang: 'ja',
  targetLang: 'en',
  movieId: '42',
  cues: makeCues(100),
  playheadTicks: 120 * SECOND,
};

test('job translates the playhead batch first, then the whole episode, and caches it', async () => {
  const events = await runJob(START);
  const batches = events.filter((e) => e.type === JOB_EVENT.BATCH);
  const priority = batches.filter((e) => e.priority);

  assert.equal(priority.length, 1);
  assert.equal(priority[0].entries[0][0], 60, 'first planned batch starts at the cue under the playhead');

  const done = events.at(-1);
  assert.equal(done.type, JOB_EVENT.DONE);
  assert.equal(done.translations.length, 100);
  assert.equal(done.translations[0], 'T(line 0)');
  assert.equal(done.translations[99], 'T(line 99)');

  const cached = stores.local['ttc:T1|fp|en|google_free'];
  assert.equal(cached.complete, true);
  assert.deepEqual(cached.translations, done.translations);
  assert.deepEqual(stores.local.ttc_index.map((e) => e.key), ['ttc:T1|fp|en|google_free']);

  const status = await sendMessage({ type: 'GET_JOB_STATUS', tabId: 1 });
  assert.equal(status.job.state, 'done');
  assert.equal(status.job.translated, 100);

  const exported = await sendMessage({ type: 'EXPORT_SUBTITLES', tabId: 1, format: 'srt' });
  assert.equal(exported.ok, true);
  assert.match(exported.content, /^1\n00:00:00,000 --> 00:00:01,000\nT\(line 0\)/);
});

test('a repeat job for the same episode is served from cache without any requests', async () => {
  const before = translateRequests;
  const events = await runJob(START, 2);
  assert.equal(translateRequests, before);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, JOB_EVENT.DONE);
});

test('settings split keeps API keys out of storage.sync', async () => {
  const resp = await sendMessage({
    type: 'UPDATE_SETTINGS',
    patch: { targetLang: 'fr', deeplApiKey: 'secret:fx' },
  });
  assert.equal(resp.ok, true);
  assert.equal(stores.sync.netsub_settings_v1.targetLang, 'fr');
  assert.equal('deeplApiKey' in stores.sync.netsub_settings_v1, false);
  assert.equal(stores.local.netsub_secrets_v1.deeplApiKey, 'secret:fx');
  assert.equal((await sendMessage({ type: 'GET_SETTINGS' })).settings.deeplApiKey, 'secret:fx');
});

test('legacy v1 storage migrates keys to local and drops the per-line cache', async () => {
  stores.sync.netsub_settings_v1 = { enabled: false, openaiApiKey: 'sk-old', timingOffsetMs: 300 };
  delete stores.local.netsub_secrets_v1;
  stores.local.netsub_translation_cache_v1 = [['k', 'v']];

  listeners.installed();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(stores.local.netsub_secrets_v1.openaiApiKey, 'sk-old');
  assert.equal('openaiApiKey' in stores.sync.netsub_settings_v1, false);
  assert.equal('timingOffsetMs' in stores.sync.netsub_settings_v1, false);
  assert.equal(stores.sync.netsub_settings_v1.enabled, false);
  assert.equal(stores.local.netsub_translation_cache_v1, undefined);
});

test('usage is counted per provider and reported with the job status', async () => {
  const status = await sendMessage({ type: 'GET_JOB_STATUS', tabId: 1 });
  assert.equal(status.usage.provider, 'google_free');
  assert.equal(status.usage.limitChars, 500_000);
  // 100 cues of "line N" from the first test; the cached repeat job adds nothing.
  assert.equal(status.usage.usedChars, makeCues(100).reduce((sum, cue) => sum + cue.text.length, 0));
});

test('a batch that would pass the daily limit fails before any request', async () => {
  const before = translateRequests;
  const huge = [{ text: 'x'.repeat(500_001), beginTicks: 0, endTicks: SECOND }];
  const events = await runJob({ ...START, baseKey: 'T-huge|fp', cues: huge }, 3);
  assert.equal(translateRequests, before);
  assert.equal(events.at(-1).type, JOB_EVENT.FAILED);
  assert.match(events.at(-1).message, /Daily limit of 500,000 characters/);
});

test('HTTP 429 from Google Free pauses it at once instead of retrying', async () => {
  throttled = true;
  const before = translateRequests;
  const events = await runJob({ ...START, baseKey: 'T-429|fp', cues: makeCues(10), playheadTicks: 0 }, 4);
  assert.equal(translateRequests - before, 1, 'one request, no retries');
  assert.match(events.at(-1).message, /paused after too many requests/);

  throttled = false;
  const afterPause = translateRequests;
  const next = await runJob({ ...START, baseKey: 'T-next|fp', cues: makeCues(10) }, 5);
  assert.equal(translateRequests, afterPause, 'still paused, nothing sent');
  assert.equal(next.at(-1).type, JOB_EVENT.FAILED);

  const status = await sendMessage({ type: 'GET_JOB_STATUS', tabId: 5 });
  assert.ok(status.usage.pausedUntil > Date.now());
});
