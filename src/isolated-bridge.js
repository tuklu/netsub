/**
 * ISOLATED world, document_start.
 *
 * Relays between the MAIN-world interceptor (window.postMessage) and the service worker
 * (one runtime Port per translation job). Also feeds the job the current playhead so the
 * background re-prioritizes after seeks; the periodic playhead message doubles as a keepalive
 * for the MV3 service worker while a long job runs.
 */
import {
  JOB_EVENT,
  JOB_PORT_NAME,
  MSG,
  PORT_MSG,
  TO_BRIDGE,
  TO_MAIN,
  isBridgeMessage,
  postBridgeMessage,
} from './shared/bridge-protocol.js';
import {
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  TICKS_PER_SECOND,
  getLanguageName,
} from './shared/constants.js';

const HEARTBEAT_MS = 5000;

const activePorts = new Map();
let publicSettings = null;
let heartbeatTimer = null;

function toMain(type, payload) {
  postBridgeMessage(TO_MAIN, type, payload);
}

function failJob(jobId, message) {
  toMain(MSG.JOB_EVENT, { jobId, event: { type: JOB_EVENT.FAILED, message } });
}

async function loadPublicSettings() {
  try {
    const stored = (await chrome.storage.sync.get(SETTINGS_STORAGE_KEY))[SETTINGS_STORAGE_KEY] ?? {};
    const merged = { ...DEFAULT_SETTINGS, ...stored };
    publicSettings = {
      enabled: Boolean(merged.enabled),
      targetLang: merged.targetLang,
      targetLabel: getLanguageName(merged.targetLang),
      provider: merged.provider,
      debug: Boolean(merged.debug),
    };
    toMain(MSG.SETTINGS, publicSettings);
  } catch (err) {
    console.warn('[netsub] settings unavailable:', err);
  }
}

function readPlayheadTicks() {
  const video = document.querySelector('video');
  return video && Number.isFinite(video.currentTime)
    ? Math.round(video.currentTime * TICKS_PER_SECOND)
    : null;
}

function broadcastPlayhead() {
  const playheadTicks = readPlayheadTicks();
  if (playheadTicks == null) return;
  for (const [jobId, port] of activePorts) {
    try {
      port.postMessage({ type: PORT_MSG.PLAYHEAD, playheadTicks });
    } catch {
      activePorts.delete(jobId);
    }
  }
}

function syncHeartbeat() {
  if (activePorts.size > 0 && heartbeatTimer === null) {
    heartbeatTimer = setInterval(broadcastPlayhead, HEARTBEAT_MS);
  } else if (activePorts.size === 0 && heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function closeJob(jobId) {
  const port = activePorts.get(jobId);
  activePorts.delete(jobId);
  syncHeartbeat();
  port?.disconnect();
}

function startJob({ jobId, ...request }) {
  let port;
  try {
    port = chrome.runtime.connect({ name: JOB_PORT_NAME });
  } catch (err) {
    // Extension reloaded while this tab stayed open: the runtime context is gone.
    failJob(jobId, err?.message || 'Extension context unavailable');
    return;
  }

  activePorts.set(jobId, port);
  syncHeartbeat();

  port.onMessage.addListener((event) => {
    toMain(MSG.JOB_EVENT, { jobId, event });
    if (event?.type === JOB_EVENT.DONE || event?.type === JOB_EVENT.FAILED) closeJob(jobId);
  });
  port.onDisconnect.addListener(() => {
    if (!activePorts.delete(jobId)) return;
    syncHeartbeat();
    failJob(jobId, 'Background worker disconnected');
  });

  port.postMessage({ type: PORT_MSG.START, ...request, playheadTicks: readPlayheadTicks() });
}

const PAGE_STATUSES = new Set(['injected', 'native-exists', 'no-source']);

window.addEventListener('message', (event) => {
  if (!isBridgeMessage(event, TO_BRIDGE)) return;
  const { type, payload } = event.data;
  if (type === MSG.HELLO) {
    if (publicSettings) toMain(MSG.SETTINGS, publicSettings);
  } else if (type === MSG.JOB_START && payload?.jobId) {
    startJob(payload);
  } else if (type === MSG.PAGE_STATUS && PAGE_STATUSES.has(payload?.status)) {
    // The page can forge this message; it only changes a line of popup text, so validate shape only.
    chrome.runtime
      .sendMessage({ type: 'PAGE_STATUS', status: payload.status, label: String(payload.label ?? '').slice(0, 80) })
      .catch(() => {});
  }
});

// Media events do not bubble, but a capturing listener on document still sees them.
document.addEventListener('seeked', broadcastPlayhead, true);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes[SETTINGS_STORAGE_KEY]) loadPublicSettings();
});

loadPublicSettings();
