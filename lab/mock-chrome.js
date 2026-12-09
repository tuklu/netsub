// Stands in for the extension APIs the popup uses. The scenario comes from ?scenario=<name>.
(() => {
  const scenario = new URLSearchParams(location.search).get('scenario') || 'ready';
  const now = Date.now();
  const googleUsage = (usedChars, extra = {}) => ({ provider: 'google_free', usedChars, limitChars: 500000, ...extra });

  const scenarios = {
    'not-netflix': { tabUrl: 'https://github.com/', usage: googleUsage(38200) },
    off: { settings: { enabled: false }, usage: googleUsage(38200) },
    ready: { usage: googleUsage(38200) },
    translating: {
      job: { state: 'running', translated: 900, total: 1964 },
      page: { status: 'injected' },
      usage: googleUsage(61800),
      animate: true,
    },
    done: { job: { state: 'done', translated: 1964, total: 1964 }, page: { status: 'injected' }, usage: googleUsage(98400) },
    'native-exists': { page: { status: 'native-exists', label: 'English (CC)' }, usage: googleUsage(98400) },
    'no-source': { page: { status: 'no-source' }, usage: googleUsage(98400) },
    paused: {
      job: { state: 'failed', translated: 0, total: 1964, error: 'Google Translate (free) is paused after too many requests. Trying again at 21:40.' },
      usage: googleUsage(212000),
    },
    'limit-reached': {
      job: { state: 'failed', translated: 0, total: 1964, error: 'Daily limit of 500,000 characters for Google Translate (free) reached. It resets at midnight.' },
      usage: googleUsage(500000),
    },
    'deepl-key': {
      settings: { provider: 'deepl', deeplApiKey: 'not-a-real-key:fx' },
      job: { state: 'failed', translated: 0, total: 1964, error: 'deepl HTTP 403: Wrong auth key' },
    },
    'openai-keys': {
      settings: { provider: 'openai', openaiApiKey: 'sk-lab-example', targetLang: 'hi' },
      job: { state: 'running', translated: 120, total: 1410 },
      animate: true,
    },
  };

  const current = scenarios[scenario] || scenarios.ready;

  let settings = {
    enabled: true,
    targetLang: 'en',
    provider: 'google_free',
    geminiModel: '',
    openaiModel: '',
    openaiBaseUrl: '',
    debug: false,
    googleCloudApiKey: '',
    deeplApiKey: '',
    geminiApiKey: '',
    openaiApiKey: '',
    ...current.settings,
  };
  const job = current.job ? { ...current.job } : null;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const handlers = {
    GET_SETTINGS: async () => ({ ok: true, settings }),
    UPDATE_SETTINGS: async ({ patch }) => {
      settings = { ...settings, ...patch };
      return { ok: true, settings };
    },
    GET_JOB_STATUS: async () => {
      if (job && current.animate && job.state === 'running') {
        job.translated = Math.min(job.total, job.translated + 60);
        if (job.translated === job.total) job.state = 'done';
      }
      return { ok: true, job, page: current.page ?? null, usage: current.usage ?? null };
    },
    TEST_PROVIDER: async () => {
      await sleep(450);
      return settings.provider === 'deepl'
        ? { ok: false, error: 'deepl HTTP 403: Wrong auth key' }
        : { ok: true, sample: 'Good morning, how are you?' };
    },
    CLEAR_CACHE: async () => ({ ok: true }),
    EXPORT_SUBTITLES: async ({ format }) => ({
      ok: true,
      filename: `lab.${format}`,
      mimeType: format === 'srt' ? 'application/x-subrip' : 'text/vtt',
      content: '1\n00:00:01,000 --> 00:00:02,000\nHello\n',
    }),
  };

  window.chrome = {
    runtime: { sendMessage: (message) => (handlers[message.type] ?? (async () => ({ ok: false, error: 'unknown' })))(message) },
    tabs: { query: async () => [{ id: 7, url: current.tabUrl ?? 'https://www.netflix.com/watch/81674880' }] },
  };

  addEventListener('DOMContentLoaded', () => {
    const report = () => parent.postMessage({ labHeight: Math.ceil(document.body.getBoundingClientRect().height), scenario }, '*');
    new ResizeObserver(report).observe(document.body);
  });
})();
