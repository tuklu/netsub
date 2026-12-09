import { DEFAULT_SECRETS, DEFAULT_SETTINGS, PROVIDERS, PROVIDER_META, TARGET_LANGUAGES } from './shared/constants.js';
import { IS_DEV_BUILD } from './shared/build-flags.js';
import { describeStatus, describeUsage } from './shared/popup-status.js';

const STATUS_POLL_MS = 1000;
const SAVE_DEBOUNCE_MS = 300;
const NETFLIX_ORIGIN = 'https://www.netflix.com/';

const el = (id) => document.getElementById(id);

const ui = {
  status: el('status'),
  statusText: el('status-text'),
  progress: el('progress'),
  progressFill: el('progress-fill'),
  enabled: el('toggle-enabled'),
  targetLang: el('target-lang'),
  provider: el('provider'),
  usageNote: el('usage-note'),
  testRow: el('test-row'),
  testButton: el('btn-test'),
  testResult: el('test-result'),
  clearCache: el('btn-clear-cache'),
  clearResult: el('clear-result'),
  devTools: el('dev-tools'),
  debug: el('debug-enabled'),
};

// Settings key -> input. The background keeps keys in storage.local and the rest in storage.sync.
const textInputs = {
  googleCloudApiKey: el('google-cloud-key'),
  deeplApiKey: el('deepl-key'),
  geminiApiKey: el('gemini-key'),
  geminiModel: el('gemini-model'),
  openaiApiKey: el('openai-key'),
  openaiModel: el('openai-model'),
  openaiBaseUrl: el('openai-base-url'),
};

let settings = { ...DEFAULT_SETTINGS, ...DEFAULT_SECRETS };
let netflixTabId = null;
let saveTimer = null;

const send = (message) => chrome.runtime.sendMessage(message).catch(() => null);

// Saved translations expire on their own (LRU) and a translator switch re-translates, so clearing
// them and debug logging are developer tools only.
if (!IS_DEV_BUILD) ui.devTools.remove();

function fillSelect(select, options) {
  select.replaceChildren(...options.map(({ value, label }) => new Option(label, value)));
}

fillSelect(ui.targetLang, TARGET_LANGUAGES.map((lang) => ({ value: lang.code, label: lang.name })));
fillSelect(ui.provider, Object.values(PROVIDER_META).map((meta) => ({ value: meta.id, label: meta.label })));

function showFieldsFor(provider) {
  document.querySelectorAll('.provider-fields').forEach((group) => {
    group.hidden = group.dataset.provider !== provider;
  });
  ui.testRow.hidden = provider === PROVIDERS.GOOGLE_FREE;
  showResult(ui.testResult, '');
}

function renderSettings() {
  ui.enabled.checked = Boolean(settings.enabled);
  ui.debug.checked = Boolean(settings.debug);
  ui.targetLang.value = settings.targetLang;
  ui.provider.value = settings.provider;
  for (const [key, input] of Object.entries(textInputs)) input.value = settings[key] ?? '';
  textInputs.geminiModel.placeholder = PROVIDER_META.gemini.defaultModel ?? '';
  textInputs.openaiModel.placeholder = PROVIDER_META.openai.defaultModel ?? '';
  textInputs.openaiBaseUrl.placeholder = PROVIDER_META.openai.defaultBaseUrl ?? '';
  showFieldsFor(settings.provider);
}

function renderStatus({ job = null, page = null, usage = null } = {}) {
  const status = describeStatus({
    enabled: ui.enabled.checked,
    onNetflix: netflixTabId != null,
    settings,
    job,
    page,
  });
  ui.status.dataset.tone = status.tone;
  ui.statusText.textContent = status.text;
  ui.progress.hidden = status.progress == null;
  ui.progressFill.style.width = `${Math.round((status.progress ?? 0) * 100)}%`;

  const usageText = usage?.provider === ui.provider.value ? describeUsage(usage) : null;
  ui.usageNote.hidden = usageText == null;
  ui.usageNote.textContent = usageText ?? '';
}

function showResult(target, text, tone = '', clearAfterMs = 0) {
  target.textContent = text;
  target.className = `result ${tone}`.trim();
  if (clearAfterMs > 0) {
    setTimeout(() => {
      if (target.textContent === text) showResult(target, '');
    }, clearAfterMs);
  }
}

function readForm() {
  const patch = {
    enabled: ui.enabled.checked,
    debug: ui.debug.checked,
    targetLang: ui.targetLang.value,
    provider: ui.provider.value,
  };
  for (const [key, input] of Object.entries(textInputs)) patch[key] = input.value.trim();
  return patch;
}

async function saveNow() {
  clearTimeout(saveTimer);
  const patch = readForm();
  settings = { ...settings, ...patch };
  const response = await send({ type: 'UPDATE_SETTINGS', patch });
  if (response?.ok && response.settings) settings = { ...settings, ...response.settings };
  await refreshStatus();
}

function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, SAVE_DEBOUNCE_MS);
}

async function refreshStatus() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  netflixTabId = tab?.id != null && tab.url?.startsWith(NETFLIX_ORIGIN) ? tab.id : null;
  const response = await send({ type: 'GET_JOB_STATUS', tabId: netflixTabId });
  renderStatus(response?.ok ? response : {});
}

async function testKey() {
  await saveNow();
  ui.testButton.disabled = true;
  showResult(ui.testResult, 'Testing...');
  const response = await send({ type: 'TEST_PROVIDER', settings });
  ui.testButton.disabled = false;
  if (response?.ok) showResult(ui.testResult, 'Key works', 'ok', 3000);
  else showResult(ui.testResult, response?.error || 'No answer from the extension. Reload it and try again.', 'err');
}

async function clearSavedTranslations() {
  const response = await send({ type: 'CLEAR_CACHE' });
  if (response?.ok) showResult(ui.clearResult, 'Cleared', 'ok', 2000);
  else showResult(ui.clearResult, response?.error || 'Could not clear', 'err');
}

ui.enabled.addEventListener('change', saveNow);
ui.debug.addEventListener('change', saveNow);
ui.targetLang.addEventListener('change', saveNow);
ui.provider.addEventListener('change', () => {
  showFieldsFor(ui.provider.value);
  saveNow();
});
for (const input of Object.values(textInputs)) input.addEventListener('input', saveSoon);
ui.testButton.addEventListener('click', testKey);
ui.clearCache.addEventListener('click', clearSavedTranslations);

(async () => {
  const response = await send({ type: 'GET_SETTINGS' });
  if (response?.ok && response.settings) settings = { ...settings, ...response.settings };
  renderSettings();
  await refreshStatus();
  setInterval(refreshStatus, STATUS_POLL_MS);
})();
