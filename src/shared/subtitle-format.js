/**
 * TTML time expressions and SRT/VTT export.
 */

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

export function formatTimestamp(ms, separator = ',') {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3600000);
  const minutes = Math.floor((clamped % 3600000) / 60000);
  const seconds = Math.floor((clamped % 60000) / 1000);
  const millis = clamped % 1000;

  return (
    String(hours).padStart(2, '0') +
    ':' +
    String(minutes).padStart(2, '0') +
    ':' +
    String(seconds).padStart(2, '0') +
    separator +
    String(millis).padStart(3, '0')
  );
}

/** @param {{beginMs: number, endMs: number, text: string}[]} cues */
export function cuesToSrt(cues) {
  const blocks = cues
    .filter((cue) => cue.text)
    .map(
      (cue, i) =>
        `${i + 1}\n${formatTimestamp(cue.beginMs, ',')} --> ${formatTimestamp(cue.endMs, ',')}\n${cue.text}`
    );
  return blocks.join('\n\n') + (blocks.length ? '\n' : '');
}

/** @param {{beginMs: number, endMs: number, text: string}[]} cues */
export function cuesToVtt(cues) {
  const blocks = cues
    .filter((cue) => cue.text)
    .map(
      (cue) =>
        `${formatTimestamp(cue.beginMs, '.')} --> ${formatTimestamp(cue.endMs, '.')}\n${cue.text}`
    );
  return ['WEBVTT', ...blocks].join('\n\n') + '\n';
}
