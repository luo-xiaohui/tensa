import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createNotificationTranslator } from '../i18n/notifications.mjs';
import { redactText } from '../shared/redact.mjs';

const HOST_DISPLAY = Object.freeze({
  antigravity: 'Antigravity',
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Antigravity'
});
const BACKEND_DISPLAY = Object.freeze({
  codex: 'Codex',
  claude: 'Claude',
  'gemini-desktop': 'Gemini',
  agy: 'Antigravity CLI'
});

function clean(value, limit) {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').trim().slice(0, limit).toWellFormed();
}

export function resolveLauncherBinary(home = homedir()) {
  const tensaBin = join(home, 'Applications', 'Tensa.app', 'Contents', 'MacOS', 'Tensa');
  if (existsSync(tensaBin)) return tensaBin;
  const legacyBin = join(home, 'Applications', 'Subagents.app', 'Contents', 'MacOS', 'Subagents');
  if (existsSync(legacyBin)) return legacyBin;
  return tensaBin;
}

export function formatNotificationSubtitle(meta = {}) {
  const host = HOST_DISPLAY[meta.hostKind] || '';
  const exec = BACKEND_DISPLAY[meta.backend] || '';
  if (host && exec) return `${host} → ${exec}`;
  return host || exec || '';
}

export function sendMacNotification(title, message, meta = {}) {
  if (process.platform !== 'darwin' || process.env.NODE_TEST_CONTEXT ||
      process.env.TENSA_DISABLE_MAC_NOTIFICATIONS === '1' ||
      process.env.AGY_SUBAGENTS_DISABLE_MAC_NOTIFICATIONS === '1') return;
  const cleanTitle = clean(title, 100) || 'Tensa';
  const cleanBody = clean(message, 240);
  const launcher = resolveLauncherBinary();
  if (existsSync(launcher)) {
    const payload = JSON.stringify({
      id: clean(meta?.id || `${meta?.sessionId || 'sub'}:${meta?.status || 'notice'}:${Date.now()}`, 128),
      title: cleanTitle,
      subtitle: clean(meta?.subtitle || formatNotificationSubtitle(meta), 100),
      body: cleanBody,
      hostKind: clean(meta?.hostKind || '', 32),
      backend: clean(meta?.backend || '', 32),
      status: clean(meta?.status || '', 40),
      sessionId: clean(meta?.sessionId || '', 128)
    });
    const child = execFile(launcher, ['--notify'], { timeout: 25000 }, () => {});
    try { child.stdin?.end(payload); } catch {}
    return;
  }
  const script = 'on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run';
  execFile('/usr/bin/osascript', ['-e', script, '--', cleanBody, cleanTitle], { timeout: 5000 }, () => {});
}

const events = new Map([
  ['completed', [1, t => t('任务已完成')]],
  ['batch-done', [1, (t, size) => t`${size} 个并行任务全部完成`]],
  ['quota_reset_reminder', [2, t => t('限额预计已恢复，可手动继续任务')]],
  ['quota_exceeded', [2, t => t('已进入限额冷却')]],
  ['approval_required', [3, t => t('需要审批')]],
  ['input_required', [3, t => t('需要补充输入')]],
  ['auth_required', [3, t => t('需要登录认证')]],
  ['cancel_unconfirmed', [3, t => t('停止超时未响应，可在概览中一键清理')]],
  ['failed', [4, t => t('任务失败')]]
]);

const MAX_TRACKED_CANCEL_RUNS = 512;
const RELEASED_CANCEL_RETENTION_MS = 5 * 60_000;

export function createDesktopNotifier({ settingsStore, send = sendMacNotification, now = Date.now, systemLanguages } = {}) {
  const recent = new Map();
  // runKey -> { notifiedAt: number, releasedAt: number | null }
  const cancelUnconfirmedRuns = new Map();

  function pruneCancelRuns(time) {
    for (const [k, entry] of cancelUnconfirmedRuns) {
      if (entry.releasedAt != null && time - entry.releasedAt >= RELEASED_CANCEL_RETENTION_MS) {
        cancelUnconfirmedRuns.delete(k);
      }
    }
    while (cancelUnconfirmedRuns.size > MAX_TRACKED_CANCEL_RUNS) {
      cancelUnconfirmedRuns.delete(cancelUnconfirmedRuns.keys().next().value);
    }
  }

  function rememberCancelRun(runKey, time, releasedAt = null) {
    if (!runKey) return;
    const prev = cancelUnconfirmedRuns.get(runKey);
    cancelUnconfirmedRuns.delete(runKey);
    cancelUnconfirmedRuns.set(runKey, {
      notifiedAt: prev?.notifiedAt ?? time,
      releasedAt: releasedAt ?? prev?.releasedAt ?? null
    });
    pruneCancelRuns(time);
  }

  function notify({ status, errorCode, runId, sessionId, title, role, backend, hostKind, conversationId, batchSize, batchId }) {
    if (errorCode === 'isolation-manually-released') return;
    if (status === 'paused_quota' || ['quota-exceeded', 'quota_exceeded', 'backend-quota-cooldown'].includes(errorCode || status)) status = 'quota_exceeded';
    if (status === 'waiting_approval') status = 'approval_required';
    const event = events.get(status);
    if (!event) return;
    const [level, message] = event;
    const settings = settingsStore?.get();
    const mode = settings?.global?.desktopNotifications ?? 'blockers';
    if (mode === 'off') return;
    if (mode === 'blockers' && level !== 2 && level !== 3) return;
    if (status === 'completed' && mode !== 'all') return;
    const batch = status === 'batch-done';
    if (batch && !(batchSize >= 2)) return;
    const time = now();
    for (const [id, previous] of recent) {
      if (time - previous.time >= 60_000) recent.delete(id);
    }
    pruneCancelRuns(time);

    if (status === 'cancel_unconfirmed') {
      const runKey = (typeof runId === 'string' && runId)
        ? `run:${runId}`
        : (typeof sessionId === 'string' && sessionId ? `sess:${sessionId}` : '');
      if (runKey && cancelUnconfirmedRuns.has(runKey)) {
        return;
      }
      const backendKey = backend ? `cancel_unconfirmed:${backend}` : (runKey || sessionId);
      if (backendKey && recent.get(backendKey)?.level >= level) {
        if (runKey) rememberCancelRun(runKey, time, null);
        return;
      }
      if (runKey) rememberCancelRun(runKey, time, null);
      if (backendKey) recent.set(backendKey, { time, level });
    } else {
      const key = batch
        ? 'batch:' + batchId
        : (status === 'quota_exceeded' && backend ? 'quota:' + backend : sessionId);
      if (recent.get(key)?.level >= level) return;
      recent.set(key, { time, level });
    }

    const t = createNotificationTranslator(settings, systemLanguages);
    const body = message(t, batchSize);
    const name = clean(redactText(title), 80) || clean(redactText(role), 80) || clean(backend, 80);
    const meta = {
      hostKind: hostKind || 'antigravity',
      backend: backend || '',
      status,
      ...(typeof runId === 'string' && runId ? { runId } : {}),
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      conversationId: typeof conversationId === 'string' ? conversationId : ''
    };
    try {
      const result = send(name ? 'Tensa · ' + name : 'Tensa', body, meta);
      result?.catch?.(() => {});
    } catch { /* Desktop notifications must never affect run completion. */ }
  }

  // A multi-run wait identifies a batch even on hosts without native wakeup.
  // Keep watching after a short wait times out, without grouping unrelated sessions.
  const batches = new Map();
  function trackBatch(ids, activeRuns, initialStates) {
    if (ids.length < 2) return;
    const pending = new Set(ids.filter(id => activeRuns.has(id)));
    if (!pending.size || ids.some(id => !pending.has(id) && initialStates.get(id) !== 'completed')) return;
    const key = JSON.stringify([...ids].sort());
    batches.set(key, { pending, size: ids.length });
    if (batches.size > 256) batches.delete(batches.keys().next().value);
  }

  function finish(event) {
    const time = now();
    const runKey = (typeof event?.runId === 'string' && event.runId)
      ? `run:${event.runId}`
      : (typeof event?.sessionId === 'string' && event.sessionId ? `sess:${event.sessionId}` : '');
    if (event?.errorCode === 'isolation-manually-released') {
      if (runKey) rememberCancelRun(runKey, time, time);
      for (const [batchId, batch] of batches) {
        if (batch.pending.delete(event.runId)) {
          batches.delete(batchId);
        }
      }
      return;
    }
    if (runKey && cancelUnconfirmedRuns.has(runKey) && event?.status !== 'cancel_unconfirmed') {
      rememberCancelRun(runKey, time, time);
    }
    notify(event);
    for (const [batchId, batch] of batches) {
      if (!batch.pending.delete(event.runId)) continue;
      if (event.status !== 'completed' || !batch.pending.size) {
        batches.delete(batchId);
        if (event.status === 'completed') notify({ ...event, status: 'batch-done', batchSize: batch.size, batchId });
      }
    }
  }
  return { notify, trackBatch, finish };
}
