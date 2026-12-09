import { DEFAULT_SECRETS, DEFAULT_SETTINGS, PROVIDERS, PROVIDER_META, TARGET_LANGUAGES } from './shared/constants.js';

const el = (id) => document.getElementById(id);

const toggleEnabled = el('toggle-enabled');
const toggleDebug = el('debug-enabled');
const statusTitle = el('status-title');
const progressWrap = el('progress-wrap');
const progressFill = el('progress-fill');
const progressText = el('progress-text');
const errorBanner = el('error-banner');
const errorText = el('error-text');

const providerDrawer = el('provider-fields');
const googleCloudKeyInput = el('google-cloud-key');
const deeplKeyInput = el('deepl-key');
const geminiKeyInput = el('gemini-key');
const geminiModelInput = el('gemini-model');
const openaiKeyInput = el('openai-key');
const openaiModelInput = el('openai-model');
const openaiBaseUrlInput = el('openai-base-url');
const btnTest = el('btn-test');
const testResult = el('test-result');

const btnExportSrt = el('btn-export-srt');
const btnExportVtt = el('btn-export-vtt');
const btnClearCache = el('btn-clear-cache');

const STATUS_POLL_MS = 1000;

let currentSettings = { ...DEFAULT_SETTINGS, ...DEFAULT_SECRETS };
let activeNetflixTabId = null;
let saveDebounceTimer = null;

const openSelects = new Set();

function createSvg(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  return node;
}

function createCustomSelect(container, options, { alignRight = false, onChange } = {}) {
  let value = options[0]?.value ?? '';
  container.innerHTML = '';

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'cselect-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const valueSpan = document.createElement('span');
  valueSpan.className = 'cselect-value';

  const chevron = createSvg('svg', {
    class: 'cselect-chevron',
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
  });
  chevron.appendChild(
    createSvg('path', {
      d: 'M7 10l5 5 5-5',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    })
  );

  trigger.appendChild(valueSpan);
  trigger.appendChild(chevron);

  const menu = document.createElement('div');
  menu.className = alignRight ? 'cselect-menu align-right' : 'cselect-menu';
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;

  const optionButtons = new Map();

  for (const opt of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cselect-option';
    btn.setAttribute('role', 'option');
    btn.dataset.value = opt.value;

    const lbl = document.createElement('span');
    lbl.className = 'cselect-option-label';
    lbl.textContent = opt.label;

    const chk = createSvg('svg', {
      class: 'cselect-check',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2.4',
    });
    chk.appendChild(
      createSvg('path', {
        d: 'M5 13l4 4L19 7',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      })
    );
    btn.appendChild(lbl);
    btn.appendChild(chk);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const changed = value !== opt.value;
      setValue(opt.value);
      close();
      if (changed && onChange) onChange(opt.value);
    });

    menu.appendChild(btn);
    optionButtons.set(opt.value, { btn, chk, label: opt.label });
  }

  function syncUI() {
    const current = optionButtons.get(value) || options[0];
    valueSpan.textContent = current?.label || '';
    for (const [k, entry] of optionButtons.entries()) {
      const isSel = k === value;
      entry.btn.classList.toggle('selected', isSel);
      entry.btn.setAttribute('aria-selected', isSel ? 'true' : 'false');
    }
  }

  function setValue(nextVal) {
    if (optionButtons.has(nextVal)) {
      value = nextVal;
    }
    syncUI();
  }

  function open() {
    for (const closeOther of openSelects) closeOther();
    menu.hidden = false;
    container.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
    openSelects.add(close);
    const activeBtn = optionButtons.get(value)?.btn;
    if (activeBtn) {
      activeBtn.scrollIntoView({ block: 'nearest' });
    }
  }

  function close() {
    menu.hidden = true;
    container.classList.remove('open');
    trigger.setAttribute('aria-expanded', 'false');
    openSelects.delete(close);
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu.hidden) open();
    else close();
  });

  container.appendChild(trigger);
  container.appendChild(menu);
  syncUI();

  return {
    getValue: () => value,
    setValue,
    close,
  };
}

document.addEventListener('click', () => {
  for (const closeFn of Array.from(openSelects)) closeFn();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    for (const closeFn of Array.from(openSelects)) closeFn();
  }
});

const targetOptions = TARGET_LANGUAGES.map((l) => ({ value: l.code, label: l.name }));
const providerOptions = Object.values(PROVIDER_META).map((m) => ({
  value: m.id,
  label: m.label,
}));

const targetSelect = createCustomSelect(el('target-lang-wrap'), targetOptions, {
  onChange: () => scheduleSave(),
});

const providerSelect = createCustomSelect(el('provider-wrap'), providerOptions, {
  onChange: (val) => {
    updateProviderVisibility(val);
    showTestFeedback('');
    scheduleSave();
  },
});

function updateProviderVisibility(providerId) {
  const needsConfig = providerId !== PROVIDERS.GOOGLE_FREE;
  providerDrawer.hidden = !needsConfig;
  document.querySelectorAll('.provider-group').forEach((group) => {
    group.hidden = group.dataset.provider !== providerId;
  });
}

function renderSettings(s) {
  currentSettings = { ...DEFAULT_SETTINGS, ...DEFAULT_SECRETS, ...s };
  toggleEnabled.checked = Boolean(currentSettings.enabled);
  toggleDebug.checked = Boolean(currentSettings.debug);
  targetSelect.setValue(currentSettings.targetLang);
  providerSelect.setValue(currentSettings.provider);
  updateProviderVisibility(currentSettings.provider);

  googleCloudKeyInput.value = currentSettings.googleCloudApiKey || '';
  deeplKeyInput.value = currentSettings.deeplApiKey || '';
  geminiKeyInput.value = currentSettings.geminiApiKey || '';
  geminiModelInput.value = currentSettings.geminiModel || PROVIDER_META.gemini.defaultModel;
  openaiKeyInput.value = currentSettings.openaiApiKey || '';
  openaiModelInput.value = currentSettings.openaiModel || PROVIDER_META.openai.defaultModel;
  openaiBaseUrlInput.value = currentSettings.openaiBaseUrl || PROVIDER_META.openai.defaultBaseUrl;
}

function collectPatchFromInputs() {
  return {
    enabled: toggleEnabled.checked,
    debug: toggleDebug.checked,
    targetLang: targetSelect.getValue(),
    provider: providerSelect.getValue(),
    googleCloudApiKey: googleCloudKeyInput.value.trim(),
    deeplApiKey: deeplKeyInput.value.trim(),
    geminiApiKey: geminiKeyInput.value.trim(),
    geminiModel: geminiModelInput.value.trim() || PROVIDER_META.gemini.defaultModel,
    openaiApiKey: openaiKeyInput.value.trim(),
    openaiModel: openaiModelInput.value.trim() || PROVIDER_META.openai.defaultModel,
    openaiBaseUrl: openaiBaseUrlInput.value.trim() || PROVIDER_META.openai.defaultBaseUrl,
  };
}

async function persistPatch(patch) {
  const resp = await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', patch });
  if (resp?.ok && resp.settings) {
    currentSettings = resp.settings;
  }
}

function scheduleSave() {
  if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => {
    persistPatch(collectPatchFromInputs());
  }, 250);
}

async function getActiveNetflixTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs?.[0];
  if (tab?.id != null && typeof tab.url === 'string' && tab.url.startsWith('https://www.netflix.com/')) {
    return tab.id;
  }
  return null;
}

function showError(msg) {
  if (!msg) {
    errorBanner.hidden = true;
    errorText.textContent = '';
    return;
  }
  errorText.textContent = msg;
  errorBanner.hidden = false;
}

function hideProgress() {
  progressWrap.hidden = true;
  progressText.hidden = true;
}

async function refreshTabStatus() {
  activeNetflixTabId = await getActiveNetflixTab();
  if (activeNetflixTabId == null) {
    statusTitle.textContent = 'NetSub';
    hideProgress();
    showError('');
    return;
  }

  const resp = await chrome.runtime
    .sendMessage({ type: 'GET_JOB_STATUS', tabId: activeNetflixTabId })
    .catch(() => null);
  const job = resp?.ok ? resp.job : null;
  if (!job || job.total === 0) {
    statusTitle.textContent = 'NetSub';
    hideProgress();
    showError('');
    return;
  }

  const pct = Math.min(100, Math.round((job.translated / job.total) * 100));
  const translating = job.state === 'running';
  statusTitle.textContent = job.movieId ? `Title #${job.movieId}` : 'NetSub';
  progressWrap.hidden = !translating;
  progressFill.style.width = `${pct}%`;
  progressText.hidden = false;
  progressText.textContent = `${job.translated}/${job.total}`;
  progressText.className = translating ? 'cue-counter translating' : 'cue-counter active';
  showError(job.error || '');
}

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function handleExport(format) {
  if (activeNetflixTabId == null) {
    showError('Open a Netflix video first.');
    return;
  }
  const resp = await chrome.runtime
    .sendMessage({ type: 'EXPORT_SUBTITLES', tabId: activeNetflixTabId, format })
    .catch(() => null);
  if (!resp?.ok) {
    showError(resp?.error || 'Export failed.');
    return;
  }
  showError('');
  downloadTextFile(resp.filename, resp.content, resp.mimeType);
}

let feedbackTimer = null;
let fadeHideTimer = null;

function showTestFeedback(text, type = '', autoFadeMs = type === 'ok' ? 2000 : 0) {
  if (feedbackTimer) {
    clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
  if (fadeHideTimer) {
    clearTimeout(fadeHideTimer);
    fadeHideTimer = null;
  }

  if (!text) {
    testResult.hidden = true;
    testResult.textContent = '';
    testResult.className = 'test-feedback';
    return;
  }

  testResult.hidden = false;
  testResult.textContent = text;
  testResult.className = `test-feedback ${type}`.trim();

  if (autoFadeMs > 0) {
    feedbackTimer = setTimeout(() => {
      testResult.classList.add('fading');
      fadeHideTimer = setTimeout(() => {
        showTestFeedback('');
      }, 360);
    }, autoFadeMs);
  }
}

// ---- Wire Events ----
(async () => {
  const resp = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
  if (resp?.ok && resp.settings) {
    renderSettings(resp.settings);
  }
  await refreshTabStatus();
})();

setInterval(refreshTabStatus, STATUS_POLL_MS);

toggleEnabled.addEventListener('change', () => persistPatch({ enabled: toggleEnabled.checked }));
toggleDebug.addEventListener('change', () => persistPatch({ debug: toggleDebug.checked }));

[
  googleCloudKeyInput,
  deeplKeyInput,
  geminiKeyInput,
  geminiModelInput,
  openaiKeyInput,
  openaiModelInput,
  openaiBaseUrlInput,
].forEach((input) => {
  input.addEventListener('input', scheduleSave);
});

btnTest.addEventListener('click', async () => {
  const patch = collectPatchFromInputs();
  await persistPatch(patch);
  showTestFeedback('Testing…');
  btnTest.disabled = true;

  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'TEST_PROVIDER',
      settings: { ...currentSettings, ...patch },
    });
    if (resp?.ok) {
      showTestFeedback(`✓ ${resp.sample}`, 'ok');
    } else {
      showTestFeedback(resp?.error || 'Failed', 'err');
    }
  } catch (err) {
    showTestFeedback(err?.message || 'Error', 'err');
  } finally {
    btnTest.disabled = false;
  }
});

btnExportSrt.addEventListener('click', () => handleExport('srt'));
btnExportVtt.addEventListener('click', () => handleExport('vtt'));

btnClearCache.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_CACHE' });
  showTestFeedback('✓ Cache cleared', 'ok', 1500);
});
