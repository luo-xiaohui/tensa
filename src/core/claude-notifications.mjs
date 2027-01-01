import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensurePrivateDir, TERMINAL_RUN_STATUSES } from '../shared/constants.mjs';
import { wrapUntrusted } from '../shared/untrusted.mjs';
import { notificationHintPath, scopeDigest } from '../shared/daemon-client.mjs';
import { validRunId } from './run-watch.mjs';

const WEEK = 7 * 86400000;
const HINT_ITEMS = 3, WAKE_ITEMS = 16;
// Every wake is a turn that reads the whole conversation again, so results that finish close together arrive together.
export const WAKE_TIMING = { settleMs: 2000, batchMs: 60000, quotaMs: 30000, recheckMs: 60000 };
const URGENT = new Set(['failed', 'input_required', 'auth_required', 'cancel_unconfirmed']);
const labels = new Map(Object.entries({
  completed: '已完成', failed: '失败', paused_quota: '额度暂停', interrupted: '已中断',
  cancelled: '已取消', input_required: '需要输入', auth_required: '需要授权', cancel_unconfirmed: '取消待确认'
}));
// Hosts whose process stays after a turn. A one-shot "claude -p" ends and takes its hooks along.
const STAYING_ENTRYPOINTS = new Set(['cli', 'claude-desktop']);
const validConversation = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id);
const stamp = row => row.itemId ? 'queue:' + row.itemId + ':' + row.revision : [row.runId, row.status, row.endedAt].join(':');

export function notificationSummary(rows, limit = HINT_ITEMS, next = '请调用 subagent_wait 或 subagent_read 取回结果。') {
  const safe = rows.filter(row => validRunId(row.runId) && labels.has(row.status));
  if (!safe.length) return '';
  const lines = safe.slice(0, limit).map(row => row.runId + ' ' + labels.get(row.status));
  if (safe.length > limit) lines.push('另有 ' + (safe.length - limit) + ' 项');
  return wrapUntrusted(lines.join('\n')) + (next ? '\n' + next : '');
}

/** When these results should wake the conversation. */
export function wakeAt(rows, live, timing = WAKE_TIMING) {
  const ended = rows.filter(row => row.status !== 'paused_quota' && !URGENT.has(row.status)).map(row => row.endedAt);
  return Math.min(
    ...rows.filter(row => URGENT.has(row.status)).map(row => row.endedAt + timing.settleMs),
    // The user may switch accounts and go on, as with the other hosts.
    ...rows.filter(row => row.status === 'paused_quota').map(row => row.endedAt + timing.quotaMs),
    ...(ended.length ? [live ? Math.min(...ended) + timing.batchMs : Math.max(...ended) + timing.settleMs] : []));
}

function atomicWrite(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(data));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

export function createClaudeNotifications(options) {
  return createNotifications('claude', options);
}

export function createCodexNotifications(options) {
  return createNotifications('codex', options);
}

function createNotifications(ownerKey, { paths, db, logger, now = Date.now, timing = WAKE_TIMING, isAwaitingSwitch = () => false, settingsPath = join(homedir(), '.claude/settings.json') }) {
  const manifest = join(paths.stateDir, 'install-integrations-v1.json');
  const root = join(paths.stateDir, 'notifications');
  const dir = join(root, ownerKey + '-v1');
  const hintPath = id => notificationHintPath(paths, id, ownerKey);
  const hintPattern = new RegExp('^' + ownerKey + '-notify-[0-9a-f]{24}\\.hint$');
  // A running Codex may retain a command after uninstall. Recheck opt-in without restarting the daemon.
  function enabledSince() {
    if (ownerKey === 'claude') return -Infinity;
    try {
      const { codexHook: hook } = JSON.parse(readFileSync(manifest, 'utf8'));
      if (hook?.enabled === true && !hook.suspendedForRollback && Number.isSafeInteger(hook.since)) return hook.since;
    } catch {}
    return null;
  }
  const leases = new Map();
  const waiters = new Map();
  const aborting = new Set();
  let nextGc = 0;
  function gc() {
    if (now() < nextGc) return;
    ensurePrivateDir(root);
    ensurePrivateDir(dir);
    for (const name of readdirSync(dir)) {
      if (!/^[0-9a-f]{24}\.json(?:\.[a-f0-9-]+\.tmp)?$/.test(name)) continue;
      const file = join(dir, name);
      if (statSync(file).mtimeMs < now() - WEEK) rmSync(file, { force: true });
    }
    for (const name of readdirSync(paths.runtimeDir)) {
      if (!hintPattern.test(name)) continue;
      const file = join(paths.runtimeDir, name);
      if (statSync(file, { throwIfNoEntry: false })?.mtimeMs < now() - WEEK) rmSync(file, { force: true });
    }
    nextGc = now() + 86400000;
  }

  /** When the hook that wakes was installed, or null if it is not in Claude's settings now. Older results never wake anyone. */
  function wakeSince() {
    try {
      const since = JSON.parse(readFileSync(manifest, 'utf8')).claudeRewake?.since;
      const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
      const active = settings.disableAllHooks !== true && settings.hooks.Stop.some(group =>
        group.hooks?.some(hook => hook.asyncRewake === true && hook.command?.startsWith('TENSA_CLAUDE_REWAKE=1 ')));
      return active && Number.isSafeInteger(since) ? since : null;
    } catch { return null; }
  }

  // All read-modify-write operations are synchronous within the sole owner.
  function load(conversationId) {
    gc();
    const key = scopeDigest(conversationId, ownerKey);
    const file = join(dir, key + '.json');
    let state = { retrieved: {}, notified: {} };
    try { state = JSON.parse(readFileSync(file, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    for (const records of [state.retrieved, state.notified]) {
      for (const [id, time] of Object.entries(records)) if (time < now() - WEEK) delete records[id];
    }
    return { state, save: () => atomicWrite(file, state) };
  }

  async function record(runIds, retrieved) {
    if (!runIds.length) return;
    if (enabledSince() === null) {
      for (const id of runIds) aborting.delete(id);
      return;
    }
    const rows = await db.call('getWatchRows', { runIds });
    const changes = new Map();
    for (const row of rows) {
      if (row.ownerKey !== ownerKey || !validConversation(row.conversationId) ||
          !validRunId(row.runId) || !TERMINAL_RUN_STATUSES.has(row.status)) continue;
      if (!changes.has(row.conversationId)) changes.set(row.conversationId, []);
      changes.get(row.conversationId).push(row.runId);
    }
    const cancelled = new Set(rows.filter(row => ['cancelled', 'interrupted'].includes(row.status) && aborting.delete(row.runId)).map(row => row.runId));
    for (const [conversationId, all] of changes) {
      const ids = retrieved ? all : all.filter(id => cancelled.has(id));
      if (!ids.length) continue;
      const { state, save } = load(conversationId);
      for (const id of ids) state.retrieved[id] = now();
      save();
    }
    await Promise.all([...changes.keys()].map(id => refresh(id, { renew: !retrieved })));
    for (const id of changes.keys()) waiters.get(id)?.look();
  }

  async function rebuildHints() {
    const since = enabledSince();
    if (since === null) return;
    const sinceMs = Math.max(since, now() - WEEK);
    const sessions = await db.call('recentTerminalConversations', { ownerKey, sinceMs });
    for (const { conversationId } of sessions) {
      if (!validConversation(conversationId) || existsSync(hintPath(conversationId))) continue;
      // A broken notification record must not block other conversations.
      try { await refresh(conversationId, { sinceMs }); }
      catch (err) {
        logger?.warn('notification_hint_refresh_failed', { ownerKey, code: err?.code || 'refresh-error' });
      }
    }
  }

  async function refresh(conversationId, { renew = false, sinceMs = now() - WEEK } = {}) {
    const since = enabledSince();
    if (since === null) {
      rmSync(hintPath(conversationId), { force: true });
      return [];
    }
    // Include older pending rows even if recent results were already consumed.
    const previous = load(conversationId).state;
    const limit = 256 + Object.keys(previous.retrieved).length + Object.keys(previous.notified).length;
    const rows = await db.call('listTerminalRunsForConversation', {
      ownerKey, conversationId, sinceMs: Math.max(sinceMs, since), limit
    });
    const { state } = load(conversationId);
    const pending = rows.filter(row => validRunId(row.runId) && labels.has(row.status) &&
      !Object.hasOwn(state.retrieved, row.runId) && !state.notified[stamp(row)]);
    const hint = hintPath(conversationId);
    if (!pending.length) rmSync(hint, { force: true });
    else if (renew || !existsSync(hint)) atomicWrite(hint, now());
    return pending;
  }

  async function claim({ conversationId }) {
    if (!validConversation(conversationId)) return null;
    const pending = await refresh(conversationId);
    for (const [key, lease] of leases) if (lease.until <= now()) leases.delete(key);
    if (!pending.length || leases.has(conversationId)) return null;
    const leaseId = randomUUID();
    // Only what the summary names counts as told. The rest comes with the next one.
    leases.set(conversationId, { leaseId, until: now() + 30000, stamps: pending.slice(0, HINT_ITEMS).map(stamp) });
    return { leaseId, summary: notificationSummary(pending) };
  }

  /**
   * Holds until this conversation has results to wake for. Resolves to a lease, or to null when nothing is running
   * or a newer wait took over: the older one may belong to a process that is gone.
   */
  async function waitClaim({ conversationId }, isCancelled = () => false) {
    if (!validConversation(conversationId) || wakeSince() === null) return null;
    // Kept on disk, so that a restart of the service does not make Claude wait again.
    const { state: known, save } = load(conversationId);
    if (!(known.waited > wakeSince())) { known.waited = now(); save(); }
    let changed = false, resume = null, timer;
    const waiter = { look() { changed = true; resume?.(); } };
    const previous = waiters.get(conversationId);
    waiters.set(conversationId, waiter);
    previous?.look();
    try {
      while (waiters.get(conversationId) === waiter && !isCancelled()) {
        changed = false;
        const state = await db.call('conversationRunState', { ownerKey, conversationId, sinceMs: now() - WEEK });
        const all = await refresh(conversationId), since = wakeSince();
        if (since === null) return null;
        // The user is on the way to another account for these. They go on by themselves, so they count as running.
        const switching = all.filter(row => row.status === 'paused_quota' && isAwaitingSwitch(row.runId)).map(row => row.runId);
        const live = state.live + switching.length;
        const rows = all.filter(row => row.endedAt >= since && !switching.includes(row.runId));
        if (state.failures.length) {
          const { notified } = load(conversationId).state;
          for (const item of state.failures) {
            if (item.endedAt >= since && !notified[stamp(item)]) rows.push({ ...item, status: 'failed' });
          }
        }
        if (waiters.get(conversationId) !== waiter || isCancelled()) return null;
        if (changed) continue;
        if (!rows.length && !live && !state.queued) return null;
        const lease = leases.get(conversationId);
        // A paused run in its grace period stays out, even if others go now.
        const ready = rows.filter(row => row.status !== 'paused_quota' || row.endedAt + timing.quotaMs <= now());
        const due = Math.max(rows.length ? wakeAt(rows, live, timing) : Infinity, lease?.until ?? 0);
        if (due <= now()) {
          const told = ready.toSorted((a, b) => a.endedAt - b.endedAt).slice(0, WAKE_ITEMS);
          const leaseId = randomUUID();
          leases.set(conversationId, { leaseId, until: now() + 30000, stamps: told.map(stamp) });
          const runs = notificationSummary(told, WAKE_ITEMS, '');
          const paused = told.filter(row => row.itemId).map(item =>
            `sessionId=${item.sessionId} queueItemId=${item.itemId} expectedRevision=${item.revision} ${item.code}`);
          const summary = [];
          if (runs) summary.push(`子任务有结果了：\n${runs}\n请用 subagent_read 逐个取回，再接着做。`);
          if (paused.length) summary.push(`排队追问启动失败，已暂停：\n${wrapUntrusted(paused.join('\n'))}\n请先解决上述问题（额度冷却请等待恢复或切号），再用 subagent_run 的 enqueue_resume 继续。`);
          return { leaseId, summary: summary.join('\n') +
            (ready.length > told.length ? `\n还有 ${ready.length - told.length} 个也有结果，稍后再告诉你。` : '') +
            (live ? `\n还有 ${live} 个在运行，结束后会再叫醒你，不要为它们调用 subagent_wait。` : '') };
        }
        await new Promise(done => {
          resume = done;
          timer = setTimeout(done, Math.min(due - now(), timing.recheckMs));
        });
        clearTimeout(timer);
        resume = null;
      }
      return null;
    } finally {
      clearTimeout(timer);
      if (waiters.get(conversationId) === waiter) waiters.delete(conversationId);
    }
  }

  /** Whether this conversation is woken when it ends its turn: it already waited once, or it started after the hook was installed. */
  async function canWake({ conversationId, entrypoint, startedAt }, { runIds = [], sessionId = '' } = {}) {
    const since = STAYING_ENTRYPOINTS.has(entrypoint) ? wakeSince() : null;
    if (since === null || !(startedAt > since || load(conversationId).state.waited > since)) return false;
    // A result goes to the conversation that started the run, which need not be the one waiting for it.
    const rows = runIds.length ? await db.call('getWatchRows', { runIds }) : [];
    if (runIds.length && rows.every(row => TERMINAL_RUN_STATUSES.has(row.status))) return false;
    if (sessionId) {
      const session = await db.call('getSession', { sessionId, includeOwnerKey: true });
      if (!session || session.status === 'archived') return false;
      const { live, queued } = await db.call('conversationRunState', { ownerKey, conversationId });
      if (!live && !queued) return false;
      rows.push(session);
    }
    return rows.length === runIds.length + (sessionId ? 1 : 0) && rows.every(row => row.ownerKey === 'claude' && row.conversationId === conversationId);
  }

  async function ack({ conversationId, leaseId }) {
    const lease = leases.get(conversationId);
    if (!lease || lease.leaseId !== leaseId || lease.until <= now()) return { acked: false };
    const { state, save } = load(conversationId);
    for (const id of lease.stamps) state.notified[id] = now();
    save();
    leases.delete(conversationId);
    await refresh(conversationId);
    waiters.get(conversationId)?.look();
    return { acked: true };
  }
  /** Whoever cancels a run knows about it. Only a result that was there before still counts. */
  async function abort(runId, cancel) {
    aborting.add(runId);
    let result;
    try { result = await cancel(); }
    catch (error) { aborting.delete(runId); throw error; }
    if (result?.alreadyTerminal) aborting.delete(runId);
    else await record([runId], false).catch(() => {});
    return result;
  }

  const store = { abort, claim, ack, gc, rebuildHints,
    markRetrieved: ids => record(ids, true), onTerminal: id => record([id], false) };
  if (ownerKey === 'codex') return store;
  return { ...store, waitClaim, canWake, lookAgain: () => { for (const w of waiters.values()) w.look(); } };
}
