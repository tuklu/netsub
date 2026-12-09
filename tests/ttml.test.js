import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import {
  alignLines,
  applyCueTranslation,
  cueText,
  extractCues,
  fingerprintCues,
  parseTtmlDocument,
  parseTtmlTime,
  serializeTtml,
} from '../src/shared/ttml.js';

const NETFLIX_TTML = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" xmlns:tts="http://www.w3.org/ns/ttml#styling" ttp:tickRate="10000000" ttp:profile="http://www.w3.org/ns/ttml/profile/imsc1.1/text" xml:lang="ja">
<head><styling><style xml:id="style1" tts:color="white"/><style xml:id="style2" tts:fontStyle="italic"/></styling><layout><region xml:id="region0"/></layout></head>
<body><div>
<p xml:id="subtitle0" begin="424400000t" end="455200000t" region="region0"><span style="style1">こんにちは！</span><br/><span style="style2">元気ですか？ &amp; 大丈夫？</span></p>
<p xml:id="subtitle1" begin="460000000t" end="480000000t" region="region0"><span style="style1">さようなら</span></p>
<p xml:id="subtitle2" begin="490000000t" dur="20000000t" region="region0">  </p>
</div></body></tt>`;

const parse = (text) => parseTtmlDocument(text, { DOMParserImpl: DOMParser });
const serialize = (doc, source) => serializeTtml(doc, source, { XMLSerializerImpl: XMLSerializer });

test('extractCues reads lines, ticks, and per-line style templates; skips empty cues', () => {
  const cues = extractCues(parse(NETFLIX_TTML));
  assert.equal(cues.length, 2);

  const [first, second] = cues;
  assert.deepEqual(first.lines, ['こんにちは！', '元気ですか？ & 大丈夫？']);
  assert.equal(cueText(first), 'こんにちは！\n元気ですか？ & 大丈夫？');
  assert.equal(first.beginTicks, 424400000);
  assert.equal(first.endTicks, 455200000);
  assert.deepEqual(
    first.lineTemplates.map((span) => span.getAttribute('style')),
    ['style1', 'style2']
  );
  assert.equal(second.index, 1);
  assert.deepEqual(second.lines, ['さようなら']);
});

test('extractCues normalizes non-default tick rates to 10 MHz and supports dur', () => {
  const ttml = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:tickRate="1000"><body><div>
<p begin="1500t" dur="500t">Hi</p></div></body></tt>`;
  const [cue] = extractCues(parse(ttml));
  assert.equal(cue.beginTicks, 15_000_000);
  assert.equal(cue.endTicks, 20_000_000);
});

test('applyCueTranslation keeps <p> timing, maps lines 1:1 with styles, and emits real <br/>', () => {
  const doc = parse(NETFLIX_TTML);
  const cues = extractCues(doc);
  applyCueTranslation(cues[0], 'Hello!\nHow are you? & okay?');
  const output = serialize(doc, NETFLIX_TTML);

  assert.ok(output.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(!output.includes('xmlns=""'), 'br/span must stay in the TTML namespace');
  assert.match(
    output,
    /<p xml:id="subtitle0" begin="424400000t" end="455200000t" region="region0"><span style="style1">Hello!<\/span><br\/><span style="style2">How are you\? &amp; okay\?<\/span><\/p>/
  );
  // Untranslated cues are untouched.
  assert.match(output, /<span style="style1">さようなら<\/span>/);

  const reparsed = extractCues(parse(output));
  assert.equal(reparsed.length, 2);
  assert.deepEqual(reparsed[0].lines, ['Hello!', 'How are you? & okay?']);
  assert.equal(reparsed[0].beginTicks, 424400000);
});

test('re-rendering after more translations arrive is stable', () => {
  const doc = parse(NETFLIX_TTML);
  const cues = extractCues(doc);
  applyCueTranslation(cues[0], 'Hello!\nHow are you?');
  applyCueTranslation(cues[0], 'Hello!\nHow are you?');
  applyCueTranslation(cues[1], 'Goodbye');
  const reparsed = extractCues(parse(serialize(doc, NETFLIX_TTML)));
  assert.deepEqual(reparsed.map((cue) => cue.lines), [['Hello!', 'How are you?'], ['Goodbye']]);
});

test('empty translations leave the source cue in place', () => {
  const doc = parse(NETFLIX_TTML);
  const cues = extractCues(doc);
  applyCueTranslation(cues[1], '   ');
  assert.match(serialize(doc, NETFLIX_TTML), /さようなら/);
});

test('alignLines enforces the source line count', () => {
  assert.deepEqual(alignLines(2, 'One\nTwo'), ['One', 'Two']);
  assert.deepEqual(alignLines(1, 'One\nTwo'), ['One Two']);
  assert.deepEqual(alignLines(2, 'One\nTwo\nThree'), ['One', 'Two Three']);
  assert.deepEqual(alignLines(2, 'Where are you going tonight?'), ['Where are you', 'going tonight?']);
  assert.deepEqual(alignLines(2, '今夜はどこへ行くつもりなの？'), ['今夜はどこへ行', 'くつもりなの？']);
  // Too short to split sensibly: fewer lines beats chopping a word.
  assert.deepEqual(alignLines(2, 'はい'), ['はい']);
  assert.deepEqual(alignLines(2, '  \n  '), []);
});

test('fingerprintCues changes with content and is stable otherwise', () => {
  const a = extractCues(parse(NETFLIX_TTML));
  const b = extractCues(parse(NETFLIX_TTML));
  assert.equal(fingerprintCues(a), fingerprintCues(b));
  applyCueTranslation(b[1], 'Goodbye');
  const c = extractCues(parse(serialize(b[1].element.ownerDocument, NETFLIX_TTML)));
  assert.notEqual(fingerprintCues(a), fingerprintCues(c));
});

test('parseTtmlDocument rejects malformed XML', () => {
  assert.throws(() => parse('<tt><body><p>unclosed</body></tt>'));
});

test('parseTtmlTime handles ticks, clock, frames, and units', () => {
  assert.equal(parseTtmlTime('15000000t', { tickRate: 10000000 }), 1500);
  assert.equal(parseTtmlTime('12.5s'), 12500);
  assert.equal(parseTtmlTime('750ms'), 750);
  assert.equal(parseTtmlTime('00:01:02.345'), 62345);
  assert.equal(parseTtmlTime('00:00:10:12', { effectiveFrameRate: 24 }), 10500);
  assert.equal(parseTtmlTime('nonsense'), null);
});
