export const PROVIDERS = {
  GOOGLE_FREE: 'google_free',
  GOOGLE_CLOUD: 'google_cloud',
  DEEPL: 'deepl',
  GEMINI: 'gemini',
  OPENAI: 'openai',
};

// batchSize and concurrency are tuned per provider: LLMs get smaller batches with more context,
// keyless Google gets low concurrency because it rate-limits by IP.
export const PROVIDER_META = {
  [PROVIDERS.GOOGLE_FREE]: {
    id: PROVIDERS.GOOGLE_FREE,
    label: 'Free (Google Translate)',
    requiresKey: false,
    batchSize: 30,
    concurrency: 2,
  },
  [PROVIDERS.GOOGLE_CLOUD]: {
    id: PROVIDERS.GOOGLE_CLOUD,
    label: 'Google Cloud Translate API',
    requiresKey: true,
    batchSize: 50,
    concurrency: 4,
  },
  [PROVIDERS.DEEPL]: {
    id: PROVIDERS.DEEPL,
    label: 'DeepL API (Free / Pro)',
    requiresKey: true,
    batchSize: 50,
    concurrency: 3,
  },
  [PROVIDERS.GEMINI]: {
    id: PROVIDERS.GEMINI,
    label: 'Google Gemini API',
    requiresKey: true,
    batchSize: 40,
    concurrency: 3,
    defaultModel: 'gemini-2.5-flash',
  },
  [PROVIDERS.OPENAI]: {
    id: PROVIDERS.OPENAI,
    label: 'OpenAI API',
    requiresKey: true,
    batchSize: 40,
    concurrency: 3,
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://api.openai.com/v1',
  },
};

export const TARGET_LANGUAGES = [
  { code: 'en', name: 'English', deepl: 'EN-US' },
  { code: 'es', name: 'Spanish', deepl: 'ES' },
  { code: 'fr', name: 'French', deepl: 'FR' },
  { code: 'de', name: 'German', deepl: 'DE' },
  { code: 'ja', name: 'Japanese', deepl: 'JA' },
  { code: 'ko', name: 'Korean', deepl: 'KO' },
  { code: 'zh-CN', name: 'Chinese (Simplified)', deepl: 'ZH-HANS' },
  { code: 'zh-TW', name: 'Chinese (Traditional)', deepl: 'ZH-HANT' },
  { code: 'hi', name: 'Hindi', deepl: null },
  { code: 'bn', name: 'Bengali', deepl: null },
  { code: 'pt', name: 'Portuguese (Brazil)', deepl: 'PT-BR' },
  { code: 'pt-PT', name: 'Portuguese (Portugal)', deepl: 'PT-PT' },
  { code: 'it', name: 'Italian', deepl: 'IT' },
  { code: 'ru', name: 'Russian', deepl: 'RU' },
  { code: 'ar', name: 'Arabic', deepl: 'AR' },
  { code: 'tr', name: 'Turkish', deepl: 'TR' },
  { code: 'id', name: 'Indonesian', deepl: 'ID' },
  { code: 'vi', name: 'Vietnamese', deepl: null },
  { code: 'th', name: 'Thai', deepl: null },
  { code: 'nl', name: 'Dutch', deepl: 'NL' },
  { code: 'pl', name: 'Polish', deepl: 'PL' },
  { code: 'sv', name: 'Swedish', deepl: 'SV' },
  { code: 'da', name: 'Danish', deepl: 'DA' },
  { code: 'fi', name: 'Finnish', deepl: 'FI' },
  { code: 'nb', name: 'Norwegian', deepl: 'NB' },
  { code: 'el', name: 'Greek', deepl: 'EL' },
  { code: 'cs', name: 'Czech', deepl: 'CS' },
  { code: 'ro', name: 'Romanian', deepl: 'RO' },
  { code: 'uk', name: 'Ukrainian', deepl: 'UK' },
  { code: 'he', name: 'Hebrew', deepl: 'HE' },
];

// Characters per local day. Google Free has no published quota and blocks by IP when pushed,
// so this is a self-imposed guard. Paid providers bill per character and have no cap here.
export const DAILY_CHAR_LIMITS = {
  [PROVIDERS.GOOGLE_FREE]: 500_000,
};

export const SETTINGS_STORAGE_KEY = 'netsub_settings_v1';
export const SECRETS_STORAGE_KEY = 'netsub_secrets_v1';

// Synced across devices; read by the isolated content script.
export const DEFAULT_SETTINGS = {
  enabled: true,
  targetLang: 'en',
  provider: PROVIDERS.GOOGLE_FREE,
  geminiModel: 'gemini-2.5-flash',
  openaiModel: 'gpt-4o-mini',
  openaiBaseUrl: 'https://api.openai.com/v1',
  debug: false,
};

// Device-local only; never sent to content scripts.
export const DEFAULT_SECRETS = {
  googleCloudApiKey: '',
  deeplApiKey: '',
  geminiApiKey: '',
  openaiApiKey: '',
};

export const TICKS_PER_SECOND = 10_000_000;
export const CONTEXT_CUES = 4;

const RIGHT_TO_LEFT_LANGUAGES = new Set(['ar', 'he', 'fa', 'ur']);

export function baseLanguage(code) {
  return String(code || '').split('-')[0].toLowerCase();
}

export function isRightToLeft(code) {
  return RIGHT_TO_LEFT_LANGUAGES.has(baseLanguage(code));
}

export function getLanguageName(code) {
  if (!code || code === 'auto') return 'Auto-detect';
  const exact = TARGET_LANGUAGES.find((l) => l.code === code);
  if (exact) return exact.name;
  const base = TARGET_LANGUAGES.find((l) => baseLanguage(l.code) === baseLanguage(code));
  return base ? base.name : code.toUpperCase();
}
