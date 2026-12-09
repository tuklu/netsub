/**
 * TTML cue extraction and in-place rewrite.
 *
 * Timing safety: translations only replace the children of existing <p> elements. The <p> nodes
 * and their begin/end/region attributes are never recreated, so cue timing cannot drift.
 *
 * DOMParser / XMLSerializer are injectable so the same code runs in the page and under xmldom.
 */
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const TICKS_PER_MS = 10_000;
const TEXT_NODE = 3;
const CDATA_NODE = 4;
const ELEMENT_NODE = 1;
const MIN_UNSPACED_SPLIT_LENGTH = 10;

// TTML time expression (ticks, clock, frames, or unit suffix) to milliseconds; null if invalid.
export function parseTtmlTime(expr, options = {}) {
  if (expr == null) return null;
  const value = String(expr).trim();
  if (!value) return null;

  const tickRate = options.tickRate || 10000000;
  const frameRate = options.effectiveFrameRate || 24;

  const tickMatch = /^(\d+(?:\.\d+)?)t$/i.exec(value);
  if (tickMatch) {
    return Math.round((Number.parseFloat(tickMatch[1]) / tickRate) * 1000);
  }

  const msMatch = /^(\d+(?:\.\d+)?)ms$/i.exec(value);
  if (msMatch) {
    return Math.round(Number.parseFloat(msMatch[1]));
  }

  const secMatch = /^(\d+(?:\.\d+)?)s$/i.exec(value);
  if (secMatch) {
    return Math.round(Number.parseFloat(secMatch[1]) * 1000);
  }

  const minMatch = /^(\d+(?:\.\d+)?)m$/i.exec(value);
  if (minMatch) {
    return Math.round(Number.parseFloat(minMatch[1]) * 60 * 1000);
  }

  const hrMatch = /^(\d+(?:\.\d+)?)h$/i.exec(value);
  if (hrMatch) {
    return Math.round(Number.parseFloat(hrMatch[1]) * 3600 * 1000);
  }

  // HH:MM:SS:FF
  const frameClockMatch = /^(\d+):(\d{2}):(\d{2}):(\d+(?:\.\d+)?)$/.exec(value);
  if (frameClockMatch) {
    const h = Number.parseInt(frameClockMatch[1], 10);
    const m = Number.parseInt(frameClockMatch[2], 10);
    const s = Number.parseInt(frameClockMatch[3], 10);
    const f = Number.parseFloat(frameClockMatch[4]);
    return Math.round((h * 3600 + m * 60 + s + f / frameRate) * 1000);
  }

  // HH:MM:SS(.mmm)
  const clockMatch = /^(\d+):(\d{2}):(\d{2})(?:[.,](\d+))?$/.exec(value);
  if (clockMatch) {
    const h = Number.parseInt(clockMatch[1], 10);
    const m = Number.parseInt(clockMatch[2], 10);
    const s = Number.parseInt(clockMatch[3], 10);
    const frac = clockMatch[4] ? Number.parseFloat(`0.${clockMatch[4]}`) : 0;
    return Math.round((h * 3600 + m * 60 + s + frac) * 1000);
  }

  // MM:SS(.mmm)
  const shortClockMatch = /^(\d{2}):(\d{2})(?:[.,](\d+))?$/.exec(value);
  if (shortClockMatch) {
    const m = Number.parseInt(shortClockMatch[1], 10);
    const s = Number.parseInt(shortClockMatch[2], 10);
    const frac = shortClockMatch[3] ? Number.parseFloat(`0.${shortClockMatch[3]}`) : 0;
    return Math.round((m * 60 + s + frac) * 1000);
  }

  return null;
}

function attributeByLocalName(element, localName) {
  const attributes = element?.attributes;
  if (!attributes) return null;
  for (let i = 0; i < attributes.length; i++) {
    const attr = attributes[i];
    const name = attr.localName ?? attr.name.split(':').pop();
    if (name === localName) return attr.value;
  }
  return null;
}

function nodeName(node) {
  return node.localName ?? String(node.nodeName).split(':').pop();
}

export function parseTtmlDocument(text, { DOMParserImpl = globalThis.DOMParser, toParserInput = (s) => s } = {}) {
  const doc = new DOMParserImpl().parseFromString(toParserInput(text), 'application/xml');
  if (!doc?.documentElement || doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('TTML parse error');
  }
  return doc;
}

function readTimingContext(root) {
  const tickRate = Number.parseFloat(attributeByLocalName(root, 'tickRate')) || 10_000_000;
  const frameRate = Number.parseFloat(attributeByLocalName(root, 'frameRate')) || 24;
  const multiplierParts = String(attributeByLocalName(root, 'frameRateMultiplier') || '')
    .trim()
    .split(/\s+/)
    .map(Number);
  const multiplier =
    multiplierParts.length === 2 && multiplierParts[0] > 0 && multiplierParts[1] > 0
      ? multiplierParts[0] / multiplierParts[1]
      : 1;
  return { tickRate, effectiveFrameRate: frameRate * multiplier };
}

// Ticks are normalized to 10 MHz regardless of the document's own tickRate.
function toTicks(expr, timing) {
  const ms = parseTtmlTime(expr, timing);
  return ms == null ? null : ms * TICKS_PER_MS;
}

// Splits a <p> into visual lines at <br/>, remembering the innermost <span> that carried each
// line's first visible text so its style (e.g. italics for off-screen voices) can be reapplied.
function readLines(paragraph) {
  const lines = [];
  const lineTemplates = [];
  let current = '';
  let currentTemplate = null;

  const flush = () => {
    const text = current.replace(/\s+/g, ' ').trim();
    if (text) {
      lines.push(text);
      lineTemplates.push(currentTemplate);
    }
    current = '';
    currentTemplate = null;
  };

  const walk = (node, enclosingSpan) => {
    const children = node.childNodes;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child.nodeType === TEXT_NODE || child.nodeType === CDATA_NODE) {
        if (child.data.trim() && !currentTemplate) currentTemplate = enclosingSpan;
        current += child.data;
      } else if (child.nodeType === ELEMENT_NODE) {
        const name = nodeName(child);
        if (name === 'br') flush();
        else walk(child, name === 'span' ? child : enclosingSpan);
      }
    }
  };

  walk(paragraph, null);
  flush();
  return { lines, lineTemplates };
}

export function extractCues(doc) {
  const timing = readTimingContext(doc.documentElement);
  const paragraphs = doc.getElementsByTagNameNS('*', 'p');
  const cues = [];
  for (let i = 0; i < paragraphs.length; i++) {
    const element = paragraphs[i];
    const { lines, lineTemplates } = readLines(element);
    if (lines.length === 0) continue;
    const beginTicks = toTicks(element.getAttribute('begin'), timing);
    const endTicks =
      toTicks(element.getAttribute('end'), timing) ??
      (beginTicks != null && element.getAttribute('dur')
        ? beginTicks + (toTicks(element.getAttribute('dur'), timing) ?? 0)
        : null);
    cues.push({ index: cues.length, element, lines, lineTemplates, beginTicks, endTicks });
  }
  return cues;
}

export function cueText(cue) {
  return cue.lines.join('\n');
}

function splitNearMiddle(line) {
  const middle = Math.floor(line.length / 2);
  let best = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === ' ' && (best === -1 || Math.abs(i - middle) < Math.abs(best - middle))) best = i;
  }
  if (best !== -1) return [line.slice(0, best), line.slice(best + 1)];
  // Unspaced scripts (CJK, Thai): split by code points, but never chop very short lines.
  const chars = Array.from(line);
  if (chars.length < MIN_UNSPACED_SPLIT_LENGTH) return null;
  const half = Math.ceil(chars.length / 2);
  return [chars.slice(0, half).join(''), chars.slice(half).join('')];
}

/**
 * Maps translated text onto exactly `targetCount` lines when possible.
 * Extra lines are merged into the last line; missing lines are produced by splitting the
 * longest line near its middle. Returns fewer lines only when nothing can be split sensibly.
 */
export function alignLines(targetCount, translatedText) {
  const lines = String(translatedText ?? '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return [];
  if (targetCount <= 1) return [lines.join(' ')];
  if (lines.length > targetCount) {
    return [...lines.slice(0, targetCount - 1), lines.slice(targetCount - 1).join(' ')];
  }
  while (lines.length < targetCount) {
    const longestIndex = lines.reduce((best, line, i) => (line.length > lines[best].length ? i : best), 0);
    const parts = splitNearMiddle(lines[longestIndex]);
    if (!parts) break;
    lines.splice(longestIndex, 1, ...parts);
  }
  return lines;
}

export function applyCueTranslation(cue, translatedText) {
  const lines = alignLines(cue.lines.length, translatedText);
  if (lines.length === 0) return;

  const paragraph = cue.element;
  const doc = paragraph.ownerDocument;
  // Same namespace and prefix as the <p>; a namespace-less <br> serializes as <br xmlns=""/>
  // and Cadmium drops the line break.
  const brName = paragraph.prefix ? `${paragraph.prefix}:br` : 'br';

  while (paragraph.firstChild) paragraph.removeChild(paragraph.firstChild);

  lines.forEach((line, i) => {
    if (i > 0) paragraph.appendChild(doc.createElementNS(paragraph.namespaceURI, brName));
    const textNode = doc.createTextNode(line);
    const template = cue.lineTemplates[Math.min(i, cue.lineTemplates.length - 1)];
    if (!template) {
      paragraph.appendChild(textNode);
      return;
    }
    const span = template.cloneNode(false);
    if (span.hasAttributeNS?.(XML_NS, 'id')) span.removeAttributeNS(XML_NS, 'id');
    span.appendChild(textNode);
    paragraph.appendChild(span);
  });
}

export function serializeTtml(doc, sourceText, { XMLSerializerImpl = globalThis.XMLSerializer } = {}) {
  const output = new XMLSerializerImpl().serializeToString(doc);
  const declaration = /^﻿?\s*(<\?xml[^?]*\?>)/.exec(sourceText)?.[1];
  return declaration && !output.startsWith('<?xml') ? `${declaration}\n${output}` : output;
}

export function fingerprintCues(cues) {
  let hash = 0x811c9dc5;
  for (const cue of cues) {
    const text = `${cueText(cue)}\u0001`;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return `${cues.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}
