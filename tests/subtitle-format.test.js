import test from 'node:test';
import assert from 'node:assert/strict';
import { cuesToSrt, cuesToVtt, parseTtmlTime } from '../src/shared/subtitle-format.js';

test('parseTtmlTime handles ticks, clock, frames, and units', () => {
  assert.equal(parseTtmlTime('15000000t', { tickRate: 10000000 }), 1500);
  assert.equal(parseTtmlTime('12.5s'), 12500);
  assert.equal(parseTtmlTime('750ms'), 750);
  assert.equal(parseTtmlTime('00:01:02.345'), 62345);
  assert.equal(parseTtmlTime('00:00:10:12', { effectiveFrameRate: 24 }), 10500);
  assert.equal(parseTtmlTime('nonsense'), null);
});

test('cuesToSrt and cuesToVtt skip empty cues and number sequentially', () => {
  const cues = [
    { beginMs: 1500, endMs: 4250, text: 'Hello!\nHow are you?' },
    { beginMs: 4500, endMs: 4600, text: '' },
    { beginMs: 5000, endMs: 7000, text: 'Sign: Tokyo Station' },
  ];

  const srt = cuesToSrt(cues);
  assert.match(srt, /^1\n00:00:01,500 --> 00:00:04,250\nHello!\nHow are you\?/);
  assert.match(srt, /\n\n2\n00:00:05,000 --> 00:00:07,000\nSign: Tokyo Station\n$/);

  const vtt = cuesToVtt(cues);
  assert.ok(vtt.startsWith('WEBVTT\n\n'));
  assert.match(vtt, /00:00:01\.500 --> 00:00:04\.250\nHello!/);
});
