// window.postMessage protocol between the MAIN-world interceptor and the ISOLATED-world bridge,
// plus the runtime Port protocol between the bridge and the service worker.
// Page scripts can see and forge window messages; nothing sent here is secret.

export const BRIDGE_NAMESPACE = '__netsub_bridge_v2__';

export const TO_MAIN = 'to-main';
export const TO_BRIDGE = 'to-bridge';

export const MSG = {
  HELLO: 'hello',
  SETTINGS: 'settings',
  JOB_START: 'job-start',
  JOB_EVENT: 'job-event',
  PAGE_STATUS: 'page-status',
};

export const JOB_PORT_NAME = 'netsub-job';

export const PORT_MSG = {
  START: 'start',
  PLAYHEAD: 'playhead',
};

export const JOB_EVENT = {
  BATCH: 'batch',
  DONE: 'done',
  FAILED: 'failed',
};

export function isBridgeMessage(event, direction) {
  return (
    event.source === window &&
    event.data?.ns === BRIDGE_NAMESPACE &&
    event.data.dir === direction
  );
}

export function postBridgeMessage(direction, type, payload = {}) {
  window.postMessage({ ns: BRIDGE_NAMESPACE, dir: direction, type, payload }, window.location.origin);
}
