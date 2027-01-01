import { legacyResetLabel } from '../../i18n/legacy.mjs';
import { t } from '../../i18n/ui.mjs';
import { coolsModel, geminiModelLabel, otherGeminiModel } from '../../shared/gemini-models.mjs';
import { BACKEND_LABEL, getEffectiveStatus } from './status-meta.mjs';

export const LAST_VIEWED_KEY = 'agysub:last-viewed-v1';
const DAY = 24 * 60 * 60 * 1000;
const ACTIVE = new Set(['running', 'starting', 'queued', 'cancelling']);
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'canceled', 'interrupted', 'input_required', 'auth_required', 'cancel_unconfirmed', 'paused_quota']);
const MANUAL = new Set(['waiting_approval', 'approval_required', 'input_required', 'auth_required', 'paused_quota']);

const isArchived = s => s?.status === 'archived' || s?.archived === true;

function recent(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  return Object.fromEntries(Object.entries(map)
    .filter(([id, ts]) => id && Number.isFinite(ts) && ts > 0)
    .sort((a, b) => b[1] - a[1]).slice(0, 500));
}

export function readLastViewed() {
  try { return recent(JSON.parse(globalThis.localStorage?.getItem(LAST_VIEWED_KEY) || '{}')); }
  catch { return {}; }
}

// Return the updated map even if storage is unavailable, so the store can retain it in memory.
export function markSessionViewed(sessionId, ts = Date.now(), previous = {}) {
  if (!sessionId || !Number.isFinite(ts) || ts <= 0) return previous;
  const map = readLastViewed();
  for (const [id, at] of Object.entries(previous)) {
    if (at > (map[id] || 0)) map[id] = at;
  }
  const next = recent({ ...map, [sessionId]: Math.max(Number(map[sessionId]) || 0, ts) });
  try { globalThis.localStorage?.setItem(LAST_VIEWED_KEY, JSON.stringify(next)); } catch {}
  return next;
}

export function isCancelUnconfirmed(session) {
  return Boolean(session && (session.status === 'cancel_unconfirmed' || session.latestRunStatus === 'cancel_unconfirmed'));
}

export function isInboxRunning(session) {
  return session?.hasActiveRun === true || ACTIVE.has(session?.status) || ACTIVE.has(session?.latestRunStatus);
}

export function countRunningSessions(sessions, { includeHostNative = true } = {}) {
  if (!Array.isArray(sessions)) return 0;
  let count = 0;
  for (const s of sessions) {
    if (!s || isArchived(s)) continue;
    if (!includeHostNative && s.origin === 'host-native') continue;
    if (isCancelUnconfirmed(s)) continue;
    if (isInboxRunning(s)) count += 1;
  }
  return count;
}

export function needsIntervention(session) {
  const status = getEffectiveStatus(session);
  return !isArchived(session) && (MANUAL.has(status) || (!TERMINAL.has(status) && MANUAL.has(session?.latestStatusPhase)));
}

const endedAt = s => Number(s.latestEndedAt || s.endedAt || s.updatedAt || 0);

export function isUnreadCompleted(session, lastViewedMap = {}, now = Date.now()) {
  if (!session?.sessionId || isArchived(session) || session.origin === 'host-native' || isInboxRunning(session)
      || !TERMINAL.has(getEffectiveStatus(session))) return false;
  const ts = endedAt(session);
  return now - ts <= DAY && ts > (lastViewedMap[session.sessionId] || 0);
}

export function nextUnreadExpiry(sessions, lastViewedMap, now) {
  let next = Infinity;
  for (const s of sessions) {
    if (isUnreadCompleted(s, lastViewedMap, now)) next = Math.min(next, endedAt(s) + DAY + 1);
  }
  return next;
}

function priority(s) {
  if (isArchived(s)) return 3;
  if (needsIntervention(s)) return 0;
  if (isInboxRunning(s)) return 1;
  return 2;
}

export function compareAttentionFirst(a, b) {
  return priority(a) - priority(b)
    || Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
}

// Each session contributes at most once, even when a running task needs approval.
function inboxTone(s, lastViewedMap, now) {
  if (isArchived(s) || s.origin === 'host-native') return '';
  if (needsIntervention(s)) return 'attention';
  if (isInboxRunning(s)) return 'running';
  if (!isUnreadCompleted(s, lastViewedMap, now)) return '';
  return getEffectiveStatus(s) === 'failed' ? 'attention' : 'unread';
}

function badge({ attentionCount, unreadCount, runningCount }) {
  const tone = attentionCount ? 'attention' : unreadCount ? 'unread' : runningCount ? 'running' : '';
  const title = [
    attentionCount && t`${attentionCount} 个需处理`,
    unreadCount && t`${unreadCount} 个已结束未读`,
    runningCount && t`${runningCount} 个运行中`
  ].filter(Boolean).join(' · ');
  return { tone, count: attentionCount || unreadCount || runningCount, title };
}

export function summarizeByConversation(sessions, lastViewedMap, now = Date.now()) {
  const groups = new Map();
  for (const s of sessions) {
    if (!s.conversationId) continue;
    const tone = inboxTone(s, lastViewedMap, now);
    if (!tone) continue;
    const group = groups.get(s.conversationId) || { attentionCount: 0, runningCount: 0, unreadCount: 0 };
    group[tone + 'Count']++;
    groups.set(s.conversationId, group);
  }
  for (const group of groups.values()) Object.assign(group, badge(group));
  return groups;
}

export function summarizeInboxCounts(sessions, lastViewedMap, now = Date.now()) {
  const counts = { attentionCount: 0, runningCount: 0, unreadCount: 0 };
  for (const s of sessions) {
    const tone = inboxTone(s, lastViewedMap, now);
    if (tone) counts[tone + 'Count']++;
  }
  const { tone, count, title } = badge(counts);
  return {
    attentionCount: counts.attentionCount, unreadCount: counts.unreadCount, activeCount: counts.runningCount,
    badgeTone: tone, badgeCount: count, badgeTitle: title
  };
}

export function formatIdleBadge(idleMs, backend) {
  const desktop = backend === 'gemini-desktop';
  if (!Number.isFinite(idleMs) || idleMs < (desktop ? 120_000 : 90_000)) return null;
  return {
    text: t`静默 ${Math.max(1, Math.floor(idleMs / 60_000))}m`,
    tone: idleMs >= (desktop ? 360_000 : 300_000) ? 'warn' : 'muted',
    idleMs
  };
}

export function normalizeQuotaWindowLabel(w) {
  if (w?.windowMinutes !== undefined) {
    const minutes = w.windowMinutes;
    if (!Number.isSafeInteger(minutes) || minutes <= 0) return '';
    if (minutes % 1440 === 0) return `${minutes / 1440}d`;
    return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
  }
  const label = String(w?.label ?? '').trim();
  if (/^\d+(?:m|h|d|w)$/i.test(label)) return label.toLowerCase();
  if (/\p{Script=Han}/u.test(label)) return label;
  return '';
}

// A cached snapshot can outlive a reset while the UI stays open.
export function quotaWindows(quota, now) {
  const windows = (Array.isArray(quota?.windows) ? quota.windows : []).filter(w => Number.isFinite(w?.usedPercent))
    .map(w => ({ ...w, label: normalizeQuotaWindowLabel(w) }));
  const live = windows.filter(w => !w.resetAtMs || w.resetAtMs > now);
  const expired = windows.length > 0 && live.length === 0;
  const stale = Boolean(quota?.stale || expired || (quota?.updatedAt && now - quota.updatedAt > 30 * 60_000));
  const visible = live.length ? live : windows;
  const peak = visible.reduce((max, w) => !max || w.usedPercent > max.usedPercent ? w : max, null);
  const warning = !stale && Boolean(quota?.warning) && (peak?.usedPercent ?? 0) >= 85;
  return { windows: visible, peak, stale, expired, warning };
}

export const quotaUsedPercent = v => Math.max(0, Math.min(100, Math.round(v)));
export const isActiveCooldown = (health, now) => health?.state === 'cooldown'
  && !(Number(health.resetAtMs) > 0 && Number(health.resetAtMs) <= now);

export function normalizeQuotaDisplayMode(mode) {
  return mode === 'used' ? 'used' : 'remaining';
}

function formatQuotaWindow(w, mode, compact = false) {
  const prefix = w.label ? w.label + ' ' : '';
  const used = quotaUsedPercent(w.usedPercent);
  if (mode === 'used') return prefix + t`已用 ${used}%`;
  return prefix + (compact ? t`剩 ${100 - used}%` : t`剩余 ${100 - used}%`);
}

export function formatQuotaHealthPills(backendHealth, now = Date.now(), { displayMode = 'remaining' } = {}) {
  const mode = normalizeQuotaDisplayMode(displayMode);
  const pills = [];
  for (const [backend, health] of Object.entries(backendHealth || {})) {
    const name = BACKEND_LABEL[backend] || backend;
    if (isActiveCooldown(health, now)) {
      const target = health.model ? `${name} ${geminiModelLabel(health.model)}` : name;
      const label = health.resetLabel ? t`${target} 冷却至 ${legacyResetLabel(health.resetLabel, t)}` : t`${target} 冷却中`;
      pills.push({ backend, label, detail: health.model ? t`${label} · 可以换 ${geminiModelLabel(otherGeminiModel(health.model))}，或切换账号` : t`${label} · 切号后点击前往设置解除冷却或设置到点提醒`, tone: 'warn', stale: false, expired: false });
      continue;
    }
    const syncState = health?.quotaSync?.state || '';
    const switchedAt = Number(health?.account?.switchedAt || 0);
    const lastProbeAt = Number(health?.quotaSync?.lastProbeAt || 0);
    const recentlySwitched = switchedAt > 0 && (!lastProbeAt || switchedAt >= lastProbeAt);
    if (syncState === 'probing') {
      const label = recentlySwitched ? t`${name} 切号刷新中…` : t`${name} 同步额度中…`;
      const detail = recentlySwitched ? t('检测到账号切换，正在刷新额度…') : t('正在同步额度…');
      pills.push({ backend, label, detail, tone: 'muted', stale: false, expired: false, syncState });
      continue;
    }
    if (syncState === 'deferred-busy') {
      const label = t`${name} 任务结束后同步额度`;
      const detail = recentlySwitched ? t('检测到账号切换，将在当前任务结束后同步额度') : t('将在当前任务结束后同步额度');
      pills.push({ backend, label, detail, tone: 'muted', stale: false, expired: false, syncState });
      continue;
    }
    const { windows, peak, stale, expired, warning } = quotaWindows(health?.quota, now);
    if (!windows.length) {
      if (switchedAt > 0) {
        const label = t`${name} 刚切号，待同步额度`;
        const detail = syncState === 'error'
          ? t('切号后额度同步失败，可点击「刷新额度」重试')
          : t('检测到账号切换，暂无新账号额度缓存，可点击「刷新额度」同步');
        pills.push({ backend, label, detail, tone: 'muted', stale: false, expired: false, syncState: syncState || 'pending-first-run' });
      }
      continue;
    }
    const detail = windows.map(w => formatQuotaWindow(w, mode, false)).join(' · ') + (stale ? t(' · 较早的数据') : '');
    const pillWindow = windows.find(w => w.id === 'primary' || w.label === '5h') || peak;
    const label = expired ? t`${name} 额度参考` : `${name} ${formatQuotaWindow(pillWindow, mode, true)}`;
    pills.push({ backend, label, detail, tone: warning ? 'warn' : 'muted', stale, expired });
  }
  return pills;
}

export function describeBackendTrafficLight({ backend, model = '', profile, status, probes, quotaDisplayMode = 'remaining', now = Date.now() }) {
  const mode = normalizeQuotaDisplayMode(quotaDisplayMode);
  const health = status?.backendHealth?.[backend];
  const probe = probes?.[backend];
  if (!backend || profile?.enabled === false) {
    return { tone: 'err', label: t('当前未就绪'), detail: t('后端未启用') };
  }
  if (probe?.available === false) {
    return { tone: 'err', label: t('当前未就绪'), detail: probe.error || probe.reason || probe.message || t('探测不可用') };
  }
  if (isActiveCooldown(health, now) && coolsModel(health, backend, model)) {
    return { tone: 'warn', label: health.model ? t`${geminiModelLabel(health.model)} 冷却中` : t('冷却中'), detail: health.resetLabel ? t`预计 ${legacyResetLabel(health.resetLabel, t)} 恢复` : '' };
  }

  // status.get reports held slots by backend and a separate shared ceiling.
  const slots = status?.slots;
  const active = slots?.byBackend?.[backend] ?? profile?.activeSlots ?? 0;
  const max = profile?.maxConcurrent || slots?.max;
  const backendFull = max > 0 && active >= max;
  const globalFull = slots?.max > 0 && slots.held >= slots.max;
  if (backendFull || globalFull) {
    const count = backendFull ? `${active}/${max}` : `${slots.held}/${slots.max}`;
    return { tone: 'warn', label: t`槽位已满 ${count} · 将排队`, detail: backendFull ? t('后端槽位') : t('全局槽位') };
  }
  const tier = profile?.quotaTier;
  const quota = tier === 'scarce' ? t(' · 稀缺额度') : tier === 'abundant' ? t(' · 额度充裕') : '';
  const count = max > 0 ? ` ${active}/${max}` : '';
  const syncState = health?.quotaSync?.state || '';
  const switchedAt = Number(health?.account?.switchedAt || 0);
  const lastProbeAt = Number(health?.quotaSync?.lastProbeAt || 0);
  const recentlySwitched = switchedAt > 0 && (!lastProbeAt || switchedAt >= lastProbeAt);
  if (syncState === 'probing') {
    return { tone: 'ok', label: t`就绪${count}`, detail: recentlySwitched ? t('切号刷新中…') : t('同步额度中…') };
  }
  if (syncState === 'deferred-busy') {
    return { tone: 'ok', label: t`就绪${count}`, detail: t('任务结束后同步额度') };
  }
  if (health?.quota) {
    const { windows, stale, warning, peak } = quotaWindows(health.quota, now);
    if (windows.length && peak) {
      if (warning) return {
        tone: 'warn', label: t`就绪 · ${formatQuotaWindow(peak, mode, mode === 'remaining')}${count}`,
        detail: peak.resetLabel ? t`预计 ${legacyResetLabel(peak.resetLabel, t)} 重置` : ''
      };
      return { tone: 'ok', label: t`就绪${count}`,
        detail: stale ? t('额度数据较早') : windows.map(w => formatQuotaWindow(w, mode, false)).join(' · ') };
    }
  }
  if (switchedAt > 0) {
    return { tone: tier === 'scarce' ? 'warn' : 'ok', label: t`就绪${quota}${count}`, detail: t('刚切号，待同步额度') };
  }
  return { tone: tier === 'scarce' ? 'warn' : 'ok', label: t`就绪${quota}${count}`, detail: '' };
}
