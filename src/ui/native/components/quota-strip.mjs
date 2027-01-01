import { legacyResetLabel } from '../../../i18n/legacy.mjs';
import { t } from '../../../i18n/ui.mjs';
/** What is left of each account: name, percentage, a thin bar and the reset. The same strip in the overview, the panels and the home page. */
import { quotaSyncState } from '../../../shared/quota-display.mjs';
import { formatQuotaHealthPills, isActiveCooldown, normalizeQuotaDisplayMode, quotaUsedPercent, quotaWindows } from '../../shared/attention-inbox.mjs';
import { BACKEND_LABEL } from '../../shared/status-meta.mjs';
import { renderHoverTip, restTipEvents } from '../../shared/hover-tip.mjs';
import { fmtRelTime } from '../shared.mjs';
import { geminiModelLabel } from '../../../shared/gemini-models.mjs';

const ORDER = ['claude', 'codex', 'agy', 'gemini-desktop'];
const NAMES = { ...BACKEND_LABEL, agy: 'AGY' };

// Both surfaces can display a limit. Only the host's own health authorizes actions.
export function quotaPlaceholder(entry, now) {
  if (!entry) return null;
  const health = entry.cooldown ? { ...entry.cooldown, state: 'cooldown' } : entry;
  if (isActiveCooldown(health, now)) {
    const note = health.resetLabel ? t`${legacyResetLabel(health.resetLabel, t)} 恢复` : t('等待恢复');
    const model = geminiModelLabel(health.model);
    return { ...(model && { name: model }), value: t('用完'), left: 0, low: true, note, detail: t`${model}额度用完，${note}`.trimStart() };
  }
  const sync = quotaSyncState(entry);
  const value = sync === 'probing' ? t('刷新中') : sync === 'deferred-busy' || sync === 'pending-first-run' ? t('待同步') : '';
  return value ? { value, detail: value } : null;
}

export function quotaCells(backendHealth, now = Date.now(), displayMode = 'remaining') {
  const used = normalizeQuotaDisplayMode(displayMode) === 'used';
  const details = new Map(formatQuotaHealthPills(backendHealth, now, { displayMode }).map(pill => [pill.backend, pill.detail]));
  return ORDER.flatMap(backend => {
    const entry = backendHealth?.[backend];
    if (!entry) return [];
    const name = NAMES[backend] || backend;
    const pending = quotaPlaceholder(entry, now);
    // Gemini can only be read at times. Until then there is nothing to wait for, but an empty quota is news.
    if (pending && !pending.low && backend === 'gemini-desktop' && !entry.quota?.windows?.length) return [];
    if (pending) return [{ backend, name, ...pending, share: pending.low && used ? 100 : 0 }];
    const { windows, stale, expired } = quotaWindows(entry.quota, now);
    if (!windows.length || expired) return [];
    const short = windows.find(w => w.id === 'primary' || w.label === '5h') || windows[0];
    // A nearly empty week says more than a full five hours.
    const tight = windows.find(w => w !== short && w.usedPercent >= 80 && w.usedPercent > short.usedPercent);
    const shown = tight || short;
    const left = 100 - quotaUsedPercent(shown.usedPercent);
    const time = shown.resetLabel;
    const reset = time ? t.in('额度条')`${legacyResetLabel(time, t.in('额度条'))} 重置` : '';
    const fullReset = time && t`${legacyResetLabel(time, t)} 重置`;
    const detail = [details.get(backend), fullReset].filter(Boolean).join(' · ');
    return [{ backend, name, left, share: used ? 100 - left : left, value: `${used ? 100 - left : left}%`, low: left <= 15, stale,
      note: stale ? fmtRelTime(entry.quota.updatedAt) || t('较早的数据') : tight ? t`7 天${time ? ' · ' + t.in('周额度条')`${legacyResetLabel(time, t.in('额度条'))} 重置` : ''}` : reset, detail }];
  });
}

export function renderQuotaStrip(h, { backendHealth, now, displayMode, onOpen, testId = 'agysub-quota-strip' }) {
  const cells = quotaCells(backendHealth, now, displayMode);
  if (!cells.length) return null;
  return h('div', { className: 'asub-quota-strip', 'data-count': cells.length, 'data-testid': testId, role: 'group', 'aria-label': normalizeQuotaDisplayMode(displayMode) === 'used' ? t('已用额度') : t('剩余额度') },
    ...cells.map(cell => h(onOpen ? 'button' : 'span', {
      key: cell.backend, className: 'asub-quota-cell', 'data-backend': cell.backend, 'data-low': cell.low ? 'true' : undefined,
      'data-stale': cell.stale ? 'true' : undefined, ...restTipEvents,
      'aria-label': NAMES[cell.backend] + ' ' + (cell.detail || cell.value), role: onOpen ? undefined : 'img',
      ...(onOpen && { type: 'button', onClick: () => onOpen(cell.backend) })
    },
      h('span', { className: 'asub-quota-cell-top' }, h('span', null, cell.name), h('b', null, cell.value)),
      h('i', { 'aria-hidden': true }, h('i', { style: { width: `${cell.share}%` } })),
      h('small', null, cell.note || '\u00a0'), renderHoverTip(h, cell.detail || cell.value))));
}
