/**
 * Playback-priority batch planning over an episode's cues.
 * Cues: { text, beginTicks, endTicks } in document order.
 */

export function findPivotIndex(cues, playheadTicks) {
  if (cues.length === 0) return 0;
  if (!Number.isFinite(playheadTicks)) return 0;
  const index = cues.findIndex((cue) => cue.endTicks > playheadTicks);
  return index === -1 ? cues.length - 1 : index;
}

/**
 * Picks the next contiguous run of unsettled cues, scanning forward from the pivot and then
 * wrapping to the start. A run stops at the first settled cue so each batch is a coherent
 * stretch of dialogue. Context comes from the neighbours on both sides; earlier context prefers
 * already-translated text so names and honorifics carry forward.
 *
 * @returns {{indices: number[], contextBefore: string[], contextAfter: string[]} | null}
 */
export function planNextBatch({ cues, isSettled, pivotIndex, batchSize, contextSize, translations = [] }) {
  const total = cues.length;
  if (total === 0) return null;
  const pivot = Math.max(0, Math.min(total - 1, pivotIndex));

  let start = -1;
  for (let step = 0; step < total; step++) {
    const i = (pivot + step) % total;
    if (!isSettled(i)) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;

  const indices = [];
  for (let i = start; i < total && indices.length < batchSize && !isSettled(i); i++) {
    indices.push(i);
  }

  const contextBefore = [];
  for (let i = Math.max(0, start - contextSize); i < start; i++) {
    contextBefore.push(translations[i] || cues[i].text);
  }
  const last = indices[indices.length - 1];
  const contextAfter = [];
  for (let i = last + 1; i < Math.min(total, last + 1 + contextSize); i++) {
    contextAfter.push(cues[i].text);
  }

  return { indices, contextBefore, contextAfter };
}
