import { getLanguageName } from './constants.js';

const formatCount = (n) => Number(n || 0).toLocaleString('en-US');

/**
 * The one status line in the popup.
 *
 * @returns {{tone: 'idle'|'busy'|'ready'|'warn', text: string, progress: number|null}}
 */
export function describeStatus({ enabled, onNetflix, settings, job, page }) {
  const target = getLanguageName(settings?.targetLang);
  const status = (tone, text, progress = null) => ({ tone, text, progress });

  if (!enabled) return status('idle', 'Off. Netflix shows only its own subtitles.');
  if (!onNetflix) return status('idle', 'Open a Netflix episode to translate its subtitles.');
  if (page?.status === 'native-exists') {
    return status('ready', `Netflix already has ${page.label || target}, nothing to translate.`);
  }
  if (page?.status === 'no-source') {
    return status('warn', 'This title only has image subtitles, which cannot be translated.');
  }
  if (job?.state === 'failed') return status('warn', job.error || 'Translation failed. Showing the original subtitles.');
  if (job?.state === 'running' && job.total > 0) {
    return status(
      'busy',
      `Translating ${formatCount(job.translated)} of ${formatCount(job.total)} lines`,
      job.translated / job.total
    );
  }
  if (job?.state === 'done') return status('ready', `Ready. Pick "${target} [Translated]" in the subtitle menu.`);
  return status('idle', 'Start an episode and its subtitles translate in the background.');
}

export function describeUsage(usage) {
  if (!usage || !(usage.limitChars > 0)) return null;
  return `Today: ${formatCount(usage.usedChars)} / ${formatCount(usage.limitChars)} characters`;
}
