import { JOB_EVENT, JOB_PORT_NAME, PORT_MSG } from './shared/bridge-protocol.js';
import { IS_DEV_BUILD } from './shared/build-flags.js';
import {
  CONTEXT_CUES,
  DAILY_CHAR_LIMITS,
  DEFAULT_SECRETS,
  DEFAULT_SETTINGS,
  PROVIDER_META,
  PROVIDERS,
  SECRETS_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
} from './shared/constants.js';
import { findPivotIndex, planNextBatch } from './shared/planner.js';
import { TranslationError, translateTexts } from './shared/providers.js';
import { cuesToSrt, cuesToVtt } from './shared/subtitle-format.js';

const CACHE_PREFIX = 'ttc:';
const CACHE_INDEX_KEY = 'ttc_index';
const CACHE_MAX_ENTRIES = 60;
// chrome.storage.local quota is 10 MB without unlimitedStorage; leave headroom for settings.
const CACHE_MAX_BYTES = 8 * 1024 * 1024;
const CACHE_PERSIST_DEBOUNCE_MS = 1500;
const LEGACY_CACHE_KEY = 'netsub_translation_cache_v1';
const MAX_ATTEMPTS = 4;
const TICKS_PER_MS = 10_000;

const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS);
const SECRET_KEYS = Object.keys(DEFAULT_SECRETS);

const log = {
  warn: (...args) => console.warn('[netsub]', ...args),
};

function debugLog(job, ...args) {
  if (IS_DEV_BUILD && job.settings?.debug) console.info('[netsub]', ...args);
}

// ---- Settings ----

function pick(source, keys) {
  return Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
}

async function loadSettings() {
  const [syncResult, localResult] = await Promise.all([
    chrome.storage.sync.get(SETTINGS_STORAGE_KEY),
    chrome.storage.local.get(SECRETS_STORAGE_KEY),
  ]);
  return {
    ...DEFAULT_SETTINGS,
    ...pick(syncResult[SETTINGS_STORAGE_KEY] ?? {}, SETTING_KEYS),
    ...DEFAULT_SECRETS,
    ...pick(localResult[SECRETS_STORAGE_KEY] ?? {}, SECRET_KEYS),
  };
}

async function saveSettings(patch) {
  const current = await loadSettings();
  const next = { ...current, ...pick(patch, [...SETTING_KEYS, ...SECRET_KEYS]) };
  await Promise.all([
    chrome.storage.sync.set({ [SETTINGS_STORAGE_KEY]: pick(next, SETTING_KEYS) }),
    chrome.storage.local.set({ [SECRETS_STORAGE_KEY]: pick(next, SECRET_KEYS) }),
  ]);
  return next;
}

// v1 kept API keys in storage.sync (synced to the Google account) next to settings that no
// longer exist, plus one monolithic per-line cache. Move keys local, drop the rest.
async function migrateLegacyStorage() {
  const stored = (await chrome.storage.sync.get(SETTINGS_STORAGE_KEY))[SETTINGS_STORAGE_KEY];
  const existingSecrets = (await chrome.storage.local.get(SECRETS_STORAGE_KEY))[SECRETS_STORAGE_KEY];
  if (stored) {
    const legacySecrets = pick(stored, SECRET_KEYS);
    if (!existingSecrets && Object.values(legacySecrets).some(Boolean)) {
      await chrome.storage.local.set({ [SECRETS_STORAGE_KEY]: { ...DEFAULT_SECRETS, ...legacySecrets } });
    }
    await chrome.storage.sync.set({
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, ...pick(stored, SETTING_KEYS) },
    });
  }
  await chrome.storage.local.remove(LEGACY_CACHE_KEY);
}

// ---- Episode cache ----

let cacheWriteChain = Promise.resolve();

async function readCache(key) {
  const storageKey = CACHE_PREFIX + key;
  return (await chrome.storage.local.get(storageKey))[storageKey] ?? null;
}

function writeCache(key, entry) {
  cacheWriteChain = cacheWriteChain
    .then(async () => {
      const storageKey = CACHE_PREFIX + key;
      const bytes = JSON.stringify(entry).length;
      const index = (await chrome.storage.local.get(CACHE_INDEX_KEY))[CACHE_INDEX_KEY] ?? [];
      const ordered = [{ key: storageKey, bytes, at: Date.now() }, ...index.filter((e) => e.key !== storageKey)];

      const kept = [];
      const evicted = [];
      let totalBytes = 0;
      for (const item of ordered) {
        totalBytes += item.bytes;
        if (kept.length < CACHE_MAX_ENTRIES && totalBytes <= CACHE_MAX_BYTES) kept.push(item);
        else evicted.push(item.key);
      }

      if (evicted.length > 0) await chrome.storage.local.remove(evicted);
      await chrome.storage.local.set({ [storageKey]: entry, [CACHE_INDEX_KEY]: kept });
    })
    .catch((err) => log.warn('cache write failed:', err));
  return cacheWriteChain;
}

async function clearCache() {
  const everything = await chrome.storage.local.get(null);
  const keys = Object.keys(everything).filter((key) => key.startsWith(CACHE_PREFIX));
  await chrome.storage.local.remove([...keys, CACHE_INDEX_KEY]);
}

// ---- Daily usage and throttle pauses ----

const USAGE_KEY = 'usage_v1';
// Retrying a throttled keyless endpoint keeps the IP blocked; stop and wait instead.
const THROTTLE_PAUSE_MS = 10 * 60 * 1000;

let usageRecord = null;
let usageWrites = Promise.resolve();

function localDay(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

async function loadUsage() {
  usageRecord ??= (await chrome.storage.local.get(USAGE_KEY))[USAGE_KEY] ?? null;
  const today = localDay();
  if (usageRecord?.day !== today) {
    usageRecord = { day: today, chars: {}, pausedUntil: usageRecord?.pausedUntil ?? {} };
  }
  return usageRecord;
}

function saveUsage() {
  const snapshot = structuredClone(usageRecord);
  usageWrites = usageWrites
    .then(() => chrome.storage.local.set({ [USAGE_KEY]: snapshot }))
    .catch((err) => log.warn('usage write failed:', err));
}

const providerName = (provider) => PROVIDER_META[provider]?.label ?? provider;
const formatCount = (n) => n.toLocaleString('en-US');
const formatClock = (epochMs) =>
  new Date(epochMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

async function assertProviderAvailable(provider, chars) {
  const usage = await loadUsage();
  const pausedUntil = usage.pausedUntil[provider] ?? 0;
  if (pausedUntil > Date.now()) {
    throw new TranslationError(
      `${providerName(provider)} is paused after too many requests. Trying again at ${formatClock(pausedUntil)}.`,
      { provider }
    );
  }
  const limit = DAILY_CHAR_LIMITS[provider] ?? 0;
  if (limit > 0 && (usage.chars[provider] ?? 0) + chars > limit) {
    throw new TranslationError(
      `Daily limit of ${formatCount(limit)} characters for ${providerName(provider)} reached. It resets at midnight.`,
      { provider }
    );
  }
}

async function recordUsage(provider, chars) {
  const usage = await loadUsage();
  usage.chars[provider] = (usage.chars[provider] ?? 0) + chars;
  saveUsage();
}

async function pauseProvider(provider) {
  const usage = await loadUsage();
  usage.pausedUntil[provider] = Date.now() + THROTTLE_PAUSE_MS;
  saveUsage();
}

async function usageStatus(provider) {
  const usage = await loadUsage();
  return {
    provider,
    usedChars: usage.chars[provider] ?? 0,
    limitChars: DAILY_CHAR_LIMITS[provider] ?? 0,
    pausedUntil: usage.pausedUntil[provider] ?? 0,
  };
}

// ---- Rate limiting ----

const providerCooldownUntil = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function translateWithRetry(params, onRetry = () => {}) {
  const provider = params.settings.provider;
  const chars = params.texts.reduce((sum, text) => sum + text.length, 0);
  for (let attempt = 1; ; attempt++) {
    await assertProviderAvailable(provider, chars);
    const cooldown = (providerCooldownUntil.get(provider) ?? 0) - Date.now();
    if (cooldown > 0) await sleep(cooldown);
    try {
      const output = await translateTexts(params);
      await recordUsage(provider, chars);
      return output;
    } catch (err) {
      if (provider === PROVIDERS.GOOGLE_FREE && err.status === 429) {
        await pauseProvider(provider);
        await assertProviderAvailable(provider, chars);
      }
      const retryable = err instanceof TranslationError && err.retryable;
      if (!retryable || attempt >= MAX_ATTEMPTS) throw err;
      const delay = (err.retryAfterMs ?? 500 * 2 ** attempt) + Math.random() * 300;
      // A 429 means the whole provider is throttled, so every worker of every job backs off.
      if (err.status === 429) providerCooldownUntil.set(provider, Date.now() + delay);
      onRetry({ attempt, delay, err });
      await sleep(delay);
    }
  }
}

// ---- Jobs ----

const jobsByTab = new Map();

function postToJob(job, message) {
  if (job.cancelled) return;
  try {
    job.port.postMessage(message);
  } catch {
    job.cancelled = true;
  }
}

function persistJob(job) {
  const complete = job.translations.every((text) => text != null);
  return writeCache(job.cacheKey, { translations: job.translations, complete, at: Date.now() });
}

function schedulePersist(job) {
  if (job.persistTimer) return;
  job.persistTimer = setTimeout(() => {
    job.persistTimer = null;
    persistJob(job);
  }, CACHE_PERSIST_DEBOUNCE_MS);
}

function translatedCount(job) {
  return job.translations.reduce((count, text) => count + (text != null ? 1 : 0), 0);
}

async function runWorker(job, meta) {
  while (!job.cancelled && !job.error) {
    const batch = planNextBatch({
      cues: job.cues,
      isSettled: (i) => job.translations[i] != null || job.inFlight.has(i),
      pivotIndex: findPivotIndex(job.cues, job.playheadTicks),
      batchSize: meta.batchSize,
      contextSize: CONTEXT_CUES,
      translations: job.translations,
    });
    if (!batch) return;

    const priority = !job.priorityClaimed;
    job.priorityClaimed = true;
    const range = `cues ${batch.indices[0]}-${batch.indices.at(-1)}`;
    const batchStartedAt = Date.now();
    batch.indices.forEach((i) => job.inFlight.add(i));
    try {
      const output = await translateWithRetry({
        texts: batch.indices.map((i) => job.cues[i].text),
        sourceLang: job.sourceLang,
        targetLang: job.targetLang,
        context: { before: batch.contextBefore, after: batch.contextAfter },
        settings: job.settings,
      }, ({ attempt, delay, err }) =>
        debugLog(job, `batch ${range}: attempt ${attempt} failed (${err.message}), retrying in ${Math.round(delay)}ms`)
      );
      debugLog(
        job,
        `batch ${range} (${batch.indices.length}${priority ? ', playhead' : ''}) translated in ${Date.now() - batchStartedAt}ms, ${translatedCount(job) + batch.indices.length}/${job.cues.length}`
      );
      batch.indices.forEach((cueIndex, k) => {
        job.translations[cueIndex] = output[k] ?? '';
      });
      postToJob(job, {
        type: JOB_EVENT.BATCH,
        priority,
        entries: batch.indices.map((cueIndex) => [cueIndex, job.translations[cueIndex]]),
      });
      schedulePersist(job);
    } catch (err) {
      debugLog(job, `batch ${range} failed for good: ${err.message}`);
      job.error = err;
    } finally {
      batch.indices.forEach((i) => job.inFlight.delete(i));
    }
  }
}

async function runJob(job) {
  job.settings = await loadSettings();
  const provider = job.settings.provider in PROVIDER_META ? job.settings.provider : PROVIDERS.GOOGLE_FREE;
  const meta = PROVIDER_META[provider];
  job.cacheKey = `${job.baseKey}|${job.targetLang}|${provider}`;
  const startedAt = Date.now();
  debugLog(
    job,
    `job: ${job.cues.length} cues, ${job.sourceLang} -> ${job.targetLang}, ${provider} (batch ${meta.batchSize} x${meta.concurrency}), playhead cue ${findPivotIndex(job.cues, job.playheadTicks)}`
  );

  const cached = await readCache(job.cacheKey);
  if (Array.isArray(cached?.translations) && cached.translations.length === job.cues.length) {
    job.translations = cached.translations.slice();
    if (cached.complete) {
      job.state = 'done';
      debugLog(job, 'job: cache hit, complete episode, no API calls');
      postToJob(job, { type: JOB_EVENT.DONE, translations: job.translations, fromCache: true });
      return;
    }
    debugLog(job, `job: partial cache hit, resuming with ${translatedCount(job)}/${job.cues.length} done`);
    const seeded = job.translations
      .map((text, i) => [i, text])
      .filter(([, text]) => text != null);
    if (seeded.length > 0) postToJob(job, { type: JOB_EVENT.BATCH, priority: false, entries: seeded });
  }

  await Promise.all(Array.from({ length: meta.concurrency }, () => runWorker(job, meta)));
  clearTimeout(job.persistTimer);
  job.persistTimer = null;
  await persistJob(job);

  debugLog(
    job,
    `job: finished in ${Date.now() - startedAt}ms, ${translatedCount(job)}/${job.cues.length} translated${job.cancelled ? ' (tab gone, partial result cached)' : ''}`
  );
  if (job.error) {
    job.state = 'failed';
    job.errorMessage = job.error.message || String(job.error);
    postToJob(job, { type: JOB_EVENT.FAILED, message: job.errorMessage });
  } else if (!job.cancelled) {
    job.state = 'done';
    postToJob(job, { type: JOB_EVENT.DONE, translations: job.translations });
  }
}

function createJob(port, message) {
  const cues = Array.isArray(message.cues) ? message.cues : [];
  return {
    port,
    tabId: port.sender?.tab?.id ?? null,
    baseKey: String(message.baseKey || ''),
    movieId: String(message.movieId || ''),
    sourceLang: message.sourceLang || 'auto',
    targetLang: message.targetLang || DEFAULT_SETTINGS.targetLang,
    cues,
    translations: new Array(cues.length).fill(null),
    inFlight: new Set(),
    playheadTicks: Number.isFinite(message.playheadTicks) ? message.playheadTicks : null,
    priorityClaimed: false,
    persistTimer: null,
    settings: null,
    cacheKey: '',
    state: 'running',
    error: null,
    errorMessage: '',
    cancelled: false,
  };
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== JOB_PORT_NAME) return;
  let job = null;

  port.onMessage.addListener((message) => {
    if (message?.type === PORT_MSG.START && !job) {
      job = createJob(port, message);
      if (job.tabId != null) jobsByTab.set(job.tabId, job);
      runJob(job).catch((err) => {
        job.state = 'failed';
        job.errorMessage = err?.message || String(err);
        postToJob(job, { type: JOB_EVENT.FAILED, message: job.errorMessage });
      });
    } else if (message?.type === PORT_MSG.PLAYHEAD && job && Number.isFinite(message.playheadTicks)) {
      job.playheadTicks = message.playheadTicks;
    }
  });

  // Cadmium aborting or the tab closing ends the port; in-flight batches finish and are cached.
  port.onDisconnect.addListener(() => {
    if (job) job.cancelled = true;
  });
});

// Latest manifest outcome per tab (translated track added, native track exists, nothing usable).
const pageStatusByTab = new Map();

chrome.tabs.onRemoved.addListener((tabId) => {
  jobsByTab.delete(tabId);
  pageStatusByTab.delete(tabId);
});

// ---- Popup API ----

function jobStatus(job) {
  if (!job) return null;
  return {
    state: job.state,
    movieId: job.movieId,
    targetLang: job.targetLang,
    translated: translatedCount(job),
    total: job.cues.length,
    error: job.errorMessage,
  };
}

function exportJob(job, format) {
  if (!job || job.cues.length === 0) {
    throw new Error('No translated track in this tab yet. Select the [Translated] subtitle track first.');
  }
  const cues = job.cues
    .map((cue, i) => ({
      beginMs: cue.beginTicks / TICKS_PER_MS,
      endMs: cue.endTicks / TICKS_PER_MS,
      text: job.translations[i] || cue.text,
    }))
    .filter((cue) => Number.isFinite(cue.beginMs) && Number.isFinite(cue.endMs));
  const isVtt = format === 'vtt';
  return {
    filename: `netflix-${job.movieId || 'subtitles'}-${job.targetLang}.${isVtt ? 'vtt' : 'srt'}`,
    content: isVtt ? cuesToVtt(cues) : cuesToSrt(cues),
    mimeType: isVtt ? 'text/vtt' : 'application/x-subrip',
  };
}

const messageHandlers = {
  GET_SETTINGS: async () => ({ settings: await loadSettings() }),
  UPDATE_SETTINGS: async (message) => ({ settings: await saveSettings(message.patch ?? {}) }),
  TEST_PROVIDER: async (message) => {
    const testSettings = { ...(await loadSettings()), ...(message.settings ?? {}) };
    const [sample] = await translateTexts({
      texts: ['Hello! How are you doing today?'],
      sourceLang: 'en',
      targetLang: testSettings.targetLang === 'en' ? 'es' : testSettings.targetLang,
      settings: testSettings,
    });
    return { sample: sample ?? '' };
  },
  CLEAR_CACHE: async () => {
    await clearCache();
    return {};
  },
  GET_JOB_STATUS: async (message) => {
    const { provider } = await loadSettings();
    return {
      job: jobStatus(jobsByTab.get(message.tabId)),
      page: pageStatusByTab.get(message.tabId) ?? null,
      usage: await usageStatus(provider),
    };
  },
  PAGE_STATUS: async (message, sender) => {
    if (sender?.tab?.id != null) {
      pageStatusByTab.set(sender.tab.id, { status: message.status, label: message.label });
    }
    return {};
  },
  EXPORT_SUBTITLES: async (message) => exportJob(jobsByTab.get(message.tabId), message.format),
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = messageHandlers[message?.type];
  if (!handler) return false;
  handler(message, sender)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  migrateLegacyStorage().catch((err) => log.warn('storage migration failed:', err));
});
