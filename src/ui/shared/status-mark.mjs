import { t } from '../../i18n/ui.mjs';
/**
 * Shared 14×14 thin-line status mark (turning ring, tick, or exclamation).
 * Reuses the `.asub-hist-mark` visual grammar across sidebar, turns, headers,
 * settings, release notices, and alert banners.
 */
export function renderStatusMark(h, spec, options = {}) {
  const normalized = typeof spec === 'string'
    ? (spec === 'run' || spec === 'running' ? { kind: 'run', tone: 'running' }
      : spec === 'warn' ? { kind: 'alert', tone: 'warn' }
      : spec === 'err' || spec === 'danger' || spec === 'alert' ? { kind: 'alert', tone: 'err' }
      : spec === 'muted' ? { kind: 'done', tone: 'muted' }
      : { kind: 'done', tone: 'ok' })
    : (spec && typeof spec === 'object' ? spec : {});
  const tone = normalized.tone;
  const running = normalized.kind
    ? normalized.kind === 'run'
    : (normalized.status === 'running' && tone !== 'warn') || tone === 'running';
  const kind = normalized.kind
    || (running ? 'run' : (tone === 'warn' || tone === 'err' ? 'alert' : 'done'));
  const decorative = Boolean(options.decorative);
  const label = normalized.label || (kind === 'run' ? t('进行中') : kind === 'alert' ? t('需注意') : t('已完成'));
  const className = options.className ? `asub-hist-mark ${options.className}` : 'asub-hist-mark';
  const props = decorative
    ? { className, 'data-kind': kind, 'data-tone': tone || undefined, 'aria-hidden': true }
    : { className, 'data-kind': kind, 'data-tone': tone || undefined, title: label, role: 'img', 'aria-label': label };
  return h('span', props,
    h('svg', {
      width: 14, height: 14, viewBox: '0 0 16 16',
      fill: 'none', stroke: 'currentColor', strokeWidth: 1.4,
      strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': true,
      className: running ? 'asub-spin' : undefined
    },
      kind === 'run' ? h('path', { d: 'M8 2.2a5.8 5.8 0 1 1-5.6 4.3' })
        : kind === 'done' ? h('path', { d: 'm2.8 8.6 3.3 3.2 7.1-7.4' })
          : h('path', { d: 'M8 2.8v6.6M8 13v.01', strokeWidth: 1.7 })));
}
