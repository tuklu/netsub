import test from 'node:test';
import assert from 'node:assert/strict';
import { findPivotIndex, planNextBatch } from '../src/shared/planner.js';

const SECOND = 10_000_000;

function makeCues(count) {
  return Array.from({ length: count }, (_, i) => ({
    text: `line ${i}`,
    beginTicks: i * 2 * SECOND,
    endTicks: (i * 2 + 1) * SECOND,
  }));
}

test('findPivotIndex returns the active or next cue for the playhead', () => {
  const cues = makeCues(5);
  assert.equal(findPivotIndex(cues, 0), 0);
  assert.equal(findPivotIndex(cues, 4.5 * SECOND), 2);
  assert.equal(findPivotIndex(cues, 5.5 * SECOND), 3);
  assert.equal(findPivotIndex(cues, 999 * SECOND), 4);
  assert.equal(findPivotIndex(cues, null), 0);
  assert.equal(findPivotIndex([], 0), 0);
});

test('planNextBatch starts at the playhead with context on both sides', () => {
  const cues = makeCues(20);
  const translations = new Array(20).fill(null);
  translations[9] = 'translated 9';
  const batch = planNextBatch({
    cues,
    isSettled: (i) => translations[i] != null,
    pivotIndex: 10,
    batchSize: 4,
    contextSize: 3,
    translations,
  });
  assert.deepEqual(batch.indices, [10, 11, 12, 13]);
  assert.deepEqual(batch.contextBefore, ['line 7', 'line 8', 'translated 9']);
  assert.deepEqual(batch.contextAfter, ['line 14', 'line 15', 'line 16']);
});

test('planNextBatch keeps batches contiguous, skips in-flight runs, and wraps to the start', () => {
  const cues = makeCues(10);
  const settled = new Set([6, 7, 8, 9]);
  const isSettled = (i) => settled.has(i);

  const first = planNextBatch({ cues, isSettled, pivotIndex: 4, batchSize: 5, contextSize: 2 });
  assert.deepEqual(first.indices, [4, 5]);

  [4, 5].forEach((i) => settled.add(i));
  const wrapped = planNextBatch({ cues, isSettled, pivotIndex: 4, batchSize: 5, contextSize: 2 });
  assert.deepEqual(wrapped.indices, [0, 1, 2, 3]);
  assert.deepEqual(wrapped.contextBefore, []);

  [0, 1, 2, 3].forEach((i) => settled.add(i));
  assert.equal(planNextBatch({ cues, isSettled, pivotIndex: 4, batchSize: 5, contextSize: 2 }), null);
});
