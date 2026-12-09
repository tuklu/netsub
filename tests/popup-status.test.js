import test from 'node:test';
import assert from 'node:assert/strict';
import { describeStatus, describeUsage } from '../src/shared/popup-status.js';

const base = { enabled: true, onNetflix: true, settings: { targetLang: 'en' } };

test('off and not-on-Netflix come first', () => {
  assert.match(describeStatus({ ...base, enabled: false }).text, /^Off\./);
  assert.match(describeStatus({ ...base, onNetflix: false }).text, /^Open a Netflix episode/);
});

test('page outcome explains a missing translated track', () => {
  const native = describeStatus({ ...base, page: { status: 'native-exists', label: 'English (CC)' } });
  assert.equal(native.text, 'Netflix already has English (CC), nothing to translate.');
  assert.equal(describeStatus({ ...base, page: { status: 'no-source' } }).tone, 'warn');
});

test('job progress, completion and failure', () => {
  const running = describeStatus({ ...base, job: { state: 'running', translated: 900, total: 1964 } });
  assert.equal(running.text, 'Translating 900 of 1,964 lines');
  assert.ok(Math.abs(running.progress - 900 / 1964) < 1e-9);
  assert.match(describeStatus({ ...base, job: { state: 'done', total: 5 } }).text, /English \[Translated\]/);
  const failed = describeStatus({ ...base, job: { state: 'failed', error: 'Daily limit reached.' } });
  assert.deepEqual([failed.tone, failed.text], ['warn', 'Daily limit reached.']);
});

test('usage note only exists for capped providers', () => {
  assert.equal(describeUsage({ usedChars: 5, limitChars: 0 }), null);
  assert.equal(
    describeUsage({ usedChars: 38_200, limitChars: 500_000 }),
    'Today: 38,200 / 500,000 characters'
  );
});
